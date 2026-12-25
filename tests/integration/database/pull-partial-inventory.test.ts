import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { safeDescription } from '../../../src/security/contentRejection.js';
import { sql } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { PortfolioSyncComparer } from '../../../src/sync/PortfolioSyncComparer.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const definition = (name: string) => `---\nname: ${name}\ndescription: Partial inventory fixture\n---\nBody\n`;
const broken = '---\nname: [invalid\n---\nDo not overwrite';
afterAll(closeTestDb);
describe.each(['file', 'database'])('%s partial pull inventory', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let lookup: ElementManagerLookup;
  let skills: any;
  let pull: PortfolioPullHandler;
  let entries: Map<ElementType, any[]>;
  let download: jest.Mock<any>;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
    }
    lookup = env.container.resolve('ElementManagerLookup');
    skills = lookup.managerFor(ElementType.SKILL);
    entries = new Map([[ElementType.PERSONA, [{name: 'New Persona', path: 'personas/new-persona.md'}]]]);
    download = jest.fn(async (_repo: unknown, remotePath: string) => ({content: definition(remotePath.includes('personas') ? 'New Persona' : 'Foo')}));
    pull = new PortfolioPullHandler({portfolioManager: env.portfolioManager,
      portfolioRepoManager: {}, githubIndexer: {getIndex: async () => ({elements: entries, totalElements: 1, username: 'u', repository: 'r'})},
      indexManager: env.container.resolve('PortfolioIndexManager'), managerLookup: lookup,
      syncComparer: new PortfolioSyncComparer(), downloader: {downloadFromGitHub: download},
      fileOperations: env.container.resolve('FileOperationsService'),
    } as any);
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); await cleanupAllTestData(); });

  async function unreadable(reference = 'foo.md', name = 'Foo', indexed = true) {
    if (backend === 'file') {
      await mkdir(path.dirname(path.join(env.portfolioDir, 'skills', reference)), {recursive: true});
      if (indexed) {
        await skills.save(await skills.importElement(definition(name)), reference);
        await skills.listSummaries(); // retain name attribution before corruption
      }
      await writeFile(path.join(env.portfolioDir, 'skills', reference), broken);
      skills.storageLayer.invalidate();
      return async () => readFile(path.join(env.portfolioDir, 'skills', reference), 'utf8');
    }
    await skills.save(await skills.importElement(definition(name)), reference);
    const target = await skills.findForUpdate(name);
    const read = skills.storageLayer.readCollection.bind(skills.storageLayer);
    // DB summaries don't parse raw_content. Inject discovery failure evidence at
    // the storage boundary, while real managers and writes remain in use (#743).
    jest.spyOn(skills.storageLayer, 'readCollection').mockImplementation(async (...args: unknown[]) => {
      const snapshot = await read(...args);
      return {...snapshot, entries: snapshot.entries.filter((e: any) => e.name !== name), complete: false,
        unindexed: new Map([[target.path, {reason: 'Private inventory diagnostic', name: 'Error', candidateNames: [name], elementName: name,
          unattributed: false, shadowsSurvivors: true}]])};
    });
    return async () => skills.storageLayer.readContent(target.path);
  }
  const text = async (mode = 'additive', dryRun = false) => (await pull.executePull({direction: 'pull', mode, dryRun, force: true}, '', 'test-token')).content[0].text;

  it.each([false, true])('adds unrelated persona with failure notice (dryRun=%s)', async dryRun => {
    await unreadable();
    const result = await text('additive', dryRun);
    expect(result).toContain('local definition unreadable: skills/');
    const report = await skills.summaryReport();
    const classified = report.failures[0].error.failures[0];
    if (backend === 'file') {
      expect(safeDescription(classified.loadIssue)).toBe('content is not valid YAML');
      expect(classified.reason).toBe('content is not valid YAML');
    } else {
      expect(classified.loadIssue).toBeUndefined();
      expect(result).not.toContain('Private inventory diagnostic');
    }
    expect(result).toContain('skills/' + report.failures[0].reference + ' — ' + classified.reason);
    expect(result).not.toContain('name: [invalid');
    expect(result).not.toContain('Do not overwrite');
    expect(result).not.toContain('Failed to pull portfolio');
    expect(result).toContain(dryRun ? 'To Add' : 'Added: 1');
    expect(download).toHaveBeenCalledTimes(dryRun ? 0 : 1);
  });
  it('skips a corrupt X instead of overwriting its filename', async () => {
    const read = await unreadable('x.md', 'X', false); const before = await read();
    entries.set(ElementType.SKILL, [{name: 'X', path: 'skills/x.md'}]);
    const result = await text();
    expect(result).toContain('Skipped skills/X: local definition unreadable: skills/');
    expect(download.mock.calls.map(call => call[1])).toEqual(['personas/new-persona.md']);
    expect(await read()).toBe(before);
  });
  it.each(['additive', 'mirror', 'backup'])('protects candidate-named corrupt record in %s', async mode => {
    const read = await unreadable('custom.md');
    const before = await read();
    entries.set(ElementType.SKILL, [{name: 'Foo', path: 'skills/foo.md'}]);
    const result = await text(mode);
    expect(result).toContain('local definition unreadable: skills/');
    expect(result).not.toContain('Failed to pull portfolio');
    expect(download.mock.calls.map(call => call[1])).toEqual(['personas/new-persona.md']);
    expect(await read()).toBe(before);
  });
  it('mirror deletes healthy local-only Bar and reports incomplete mirror', async () => {
    const read = await unreadable(); const before = await read();
    await skills.save(await skills.importElement(definition('Bar')), 'bar.md');
    const result = await text('mirror');
    expect(result).toContain('Deleted: 1');
    expect(result.match(/Mirroring incomplete/g)).toHaveLength(1);
    expect(result).toContain('⚠️ **Portfolio Pull Incomplete**');
    expect(result).not.toContain('✅ **Portfolio Pull Complete**');
    expect(result).not.toContain('now synchronized');
    expect(await read()).toBe(before);
    expect(await skills.findByName('Bar')).toBeUndefined();
  });
  it('blocks a type with an unattributed storage failure while adding another type', async () => {
    await skills.save(await skills.importElement(definition('Bar')), 'bar.md');
    entries.set(ElementType.SKILL, [{name: 'Foo', path: 'skills/foo.md'}]);
    jest.spyOn(skills.storageLayer, 'readCollection').mockRejectedValue(Object.assign(new Error('storage failed'), {code: 'EIO'}));
    const result = await text('mirror');
    expect(result).toContain('local definition unreadable: skills/collection');
    expect(result).toContain('Added: 1');
    expect(result).not.toContain('Deleted:');
    expect(download.mock.calls.map(call => call[1])).toEqual(['personas/new-persona.md']);
  });
  if (backend === 'database') {
    it.each(['additive', 'backup', 'mirror'])('keeps a hydration-invalid row isolated during %s', async mode => {
      await skills.save(await skills.importElement(definition('Foo')), 'foo.md');
      const target = await skills.findForUpdate('Foo');
      await withUserContext(getTestDb(), await ensureTestUser(), tx => tx.execute(sql`UPDATE elements SET raw_content = ${broken}, updated_at = NOW() WHERE id = ${target.path}::uuid`));
      if (mode === 'backup') entries.set(ElementType.SKILL, [{name: 'Foo', path: 'skills/foo.md'}]);
      const hydrate = jest.spyOn(skills, 'load');
      const result = await text(mode);
      expect(result).toContain('Added: 1');
      expect(result).not.toContain('Failed to pull portfolio');
      if (mode === 'additive') {
        expect(hydrate).not.toHaveBeenCalled();
      } else {
        expect(result).toContain('Refused: 1');
        expect(result).toContain('skills/Foo: ' + target.path + ': content is not valid YAML');
        expect(result).not.toContain('name: [invalid');
        expect(result).not.toContain('now synchronized');
      }
      expect(await skills.storageLayer.readContent(target.path)).toBe(broken);
    });
  }
  it('planning never hydrates or activates local memories', async () => {
    const memory: any = lookup.managerFor(ElementType.MEMORY);
    const element = await memory.importElement('metadata:\n  name: Quiet\n  description: Fixture\nentries: []\n');
    await memory.save(element, 'quiet.yaml');
    memory.getActivationSet().add(element.metadata.name);
    const activate = jest.spyOn(element, 'activate');
    const load = jest.spyOn(memory, 'load');
    const report = jest.spyOn(memory, 'listReport');
    expect(await text('additive', true)).toContain('Dry Run');
    expect(load).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
});
