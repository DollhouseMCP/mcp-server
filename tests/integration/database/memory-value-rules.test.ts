import { dropMemoryRequestKeys, requestOnlyMemoryKeys } from '../../../src/elements/memories/memoryValues.js';
import { createHash } from 'node:crypto';
import { ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers, projectStoredMemory } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { ConsolePortfolioSyncExecutor } from '../../../src/web-console/services/portfolio-sync/ConsolePortfolioSyncExecutor.js';
import { prepareStoredMemory } from '../../../src/elements/memories/storedMemoryValues.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';
import { impreciseMemory } from '../../../src/web-console/stores/IPortfolioElementStore.js';
import { MemoryRetentionStrategy } from '../../../src/services/retention/strategies/MemoryRetentionStrategy.js';
import { logger } from '../../../src/utils/logger.js';
import { eq } from 'drizzle-orm';
import { withUserRead } from '../../../src/database/rls.js';
import { elements } from '../../../src/database/schema/elements.js';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { upgradeElement } from '../../../src/handlers/element-crud/upgradeElement.js';
import { createElement } from '../../../src/handlers/element-crud/createElement.js';
import { editElement } from '../../../src/handlers/element-crud/editElement.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseMemoryStorageLayer } from '../../../src/storage/DatabaseMemoryStorageLayer.js';
import { GitHubPortfolioIndexer } from '../../../src/portfolio/GitHubPortfolioIndexer.js';
import { PortfolioSyncManager } from '../../../src/portfolio/PortfolioSyncManager.js';
import { jest, afterAll, afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import type { Memory } from '../../../src/elements/memories/Memory.js';
import type { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

it('drops exactly the request aliases at both definition locations, preserving opaque siblings', () => {
  expect([...requestOnlyMemoryKeys].sort()).toEqual(['max_entries', 'retentionPolicy', 'retention_days']);
  const fields = {max_entries: 'bad', retention_days: -1, retentionPolicy: {default: '12 days', custom: true}};
  const doc = {...structuredClone(fields), metadata: structuredClone(fields), extensions: structuredClone(fields)};
  expect(dropMemoryRequestKeys(doc)).toBe(true);
  const remaining = {retentionPolicy: {custom: true}};
  expect(doc).toEqual({...remaining, metadata: remaining, extensions: fields});
  expect(dropMemoryRequestKeys(doc)).toBe(false);
});

afterAll(closeTestDb);
describe.each(['file', 'database'])('%s memory value admission', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let manager: MemoryManager;
  let database: DatabaseMemoryStorageLayer | undefined;
  let tenant: string;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    if (backend === 'database') {
      const user = await ensureTestUser();
      tenant = user;
      database = new DatabaseMemoryStorageLayer(getTestDb(), () => user);
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
    }
    manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.MEMORY) as MemoryManager;
  });
  afterEach(async () => { await env.dispose(); await cleanupAllTestData(); });

  const name = 'notes';
  const stored = (config: string) => [
    'name: notes', 'description: Stored notes', config, 'entries:', '  - id: first',
    '    content: Original note', '    timestamp: "2026-01-01T00:00:00.000Z"',
    '    expiresAt: "2030-05-15T12:00:00.000Z"', '    privacyLevel: sensitive',
  ].join('\n') + '\n';

  async function seed(raw: string) {
    if (database) {
      await database.writeContent('memories', name, raw, {description: 'Stored notes', version: '1.0.0', author: '', tags: []});
    } else {
      const dir = path.join(env.portfolioDir, 'memories');
      await mkdir(dir, {recursive: true});
      await writeFile(path.join(dir, 'notes.yaml'), raw);
    }
    manager.clearCache();
    const target = await manager.findForUpdate(name);
    expect(target?.content).toBe(raw);
    return target!;
  }

  async function edit(metadata: Record<string, unknown>) {
    return editElement({memoryManager: manager, getManagerForType: () => manager,
      ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY, input: {metadata}});
  }

  it.each([
    ['maxEntries: 0', 'maxEntries', 1000],
    ['maxEntries: .nan', 'maxEntries', 1000],
    ['maxEntries: "37"', 'maxEntries', 37],
    ['maxEntries: 5000', 'maxEntries', 1000],
    ['privacy_level: unknown', 'privacyLevel', 'private'],
    ['privacyLevel: bogus', 'privacyLevel', 'private'],
    ['on_full: unknown', 'onFull', 'error'],
    ['onFull: null\non_full: evict_oldest', 'onFull', 'error'],
    ['storage_backend: indexed', 'storageBackend', 'indexed'],
    ['retentionDays: "30"', 'retentionDays', 30],
    ['retentionDays: false', 'retentionDays', 999999],
    ['retentionDays: "30d"', 'retentionDays', 999999],
    ['retentionDays: 0\nretention_policy: {default: 7}', 'retentionDays', 7],
    ['retention_policy: {default: "7days"}', 'retentionDays', 7],
    ['retention_policy: {default: "1 year"}', 'retentionDays', 999999],
  ] as const)('corrects %s only in memory until a successful edit', async (config, key, expected) => {
    const raw = stored(config);
    const target = await seed(raw);
    expect(target.element.metadata).toMatchObject({[key]: expected});
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    if (key === 'retentionDays') expect(target.element.getOnFullPolicy()).toBe(expected === 999999 ? 'error' : 'evict_oldest');
    await edit({description: 'Edited notes'});
    manager.clearCache();
    const fresh = await manager.findForUpdate(name);
    expect(fresh?.content).toContain('Edited notes');
    expect(fresh?.element.metadata).toMatchObject({[key]: expected});
    expect((yaml.load(fresh!.content) as {metadata: object}).metadata).toMatchObject({[key]: expected});
    const first = await fresh!.element.getEntry('first');
    expect(first?.expiresAt?.toISOString()).toBe('2030-05-15T12:00:00.000Z');
    expect(first?.privacyLevel).toBe('sensitive');
  });

  it.each([
    ['storage_backend: unsupported\nstorageBackend: memory', 'storageBackend', 'indexed', 'storageBackend'],
    ['storageBackend: unsupported', 'storage_backend', 'file', 'storageBackend'],
    ['retentionDays: 0', 'retentionDays', '30', 'retentionDays'],
    ['retentionDays: "  "', 'retentionDays', 30, 'retentionDays'],
    ['retentionDays: "1e2"', 'retentionDays', 30, 'retentionDays'],
    ['retentionDays: "1.5"', 'retentionDays', 30, 'retentionDays'],
    ['maxEntries: -1', 'maxEntries', 20, 'maxEntries'],
    ['priority: 100', 'priority', 20, 'priority'],
  ] as const)('requires repair of %s via %s', async (config, spelling, value, key) => {
    const raw = stored(config);
    const target = await seed(raw);
    const before = target.element.serialize();
    await expect(target.element.addEntry('Blocked')).rejects.toThrow(key);
    expect(target.element.serialize()).toBe(before);
    await expect(edit({description: 'Unrelated'})).rejects.toThrow(new RegExp(key, 'iu'));
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    await edit({[spelling]: value});
    manager.clearCache();
    const fresh = await manager.findForUpdate(name);
    expect(fresh?.element.metadata).toMatchObject({[key]: key === 'retentionDays' ? 30 : value});
    const written = yaml.load(fresh!.content) as {metadata: Record<string, unknown>};
    expect(written.metadata).not.toHaveProperty('storage_backend');
    expect(written.metadata[key]).toBe(key === 'retentionDays' ? 30 : value);
    expect(fresh?.content).toContain('Original note');
  });

  it.each(['9007199254740993', '-0.0', '0.10000000000000001'])('loads and edits a corrected memory containing %s', async token => {
    const raw = stored('maxEntries: 0').replace('    content:', '    metadata: {counter: ' + token + '}\n    content:');
    await manager.validateDefinitionRequest(raw, {kind: 'create'}, 'stored');
    await manager.assertDefinitionReadable(raw, 'notes.yaml', {}, true);
    const plan = await manager.prepareDefinitionImport(raw, {kind: 'create', path: 'notes.yaml'}, true);
    expect((await plan.publish()).content).toBe(raw);
    manager.clearCache();
    const loaded = (await manager.findForUpdate(name))!;
    expect(loaded.content).toBe(raw);
    expect(loaded.element.metadata.maxEntries).toBe(1000);
    await edit({description: 'Updated notes'});
    manager.clearCache();
    const edited = (await manager.findForUpdate(name))!;
    expect(edited.element.metadata.description).toBe('Updated notes');
    await manager.save(edited.element, edited.path);
    const broken = await seed(raw.replace('maxEntries:', 'priority: 0\nmaxEntries:'));
    expect(broken.element.metadata.priority).toBe(0);
    await edit({priority: 1});
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.element.metadata).toMatchObject({priority: 1, maxEntries: 1000});
  });

  it.each(['retentionDays', 'retention_policy'])('repairs %s without dropping per-tag siblings', async spelling => {
    await seed(stored('retentionDays: 0\nretention_policy: {default: -1, by_tag: {work: "30d"}}'));
    await edit({[spelling]: spelling === 'retentionDays' ? 22 : {default: '22 days'}});
    manager.clearCache();
    const fresh = await manager.findForUpdate(name);
    expect(fresh?.element.metadata).toMatchObject({retentionDays: 22, retention_policy: {by_tag: {work: '30d'}}});
    expect(fresh?.content).not.toContain('default: -1');
  });

  async function downloadFixture() {
    const type = ElementType.MEMORY;
    const indexer = new GitHubPortfolioIndexer();
    const files = ['notes.md', 'notes.yml', 'notes.yaml'].map(file => ({type: 'file', path: 'memories/' + file, name: file}));
    const batch = await indexer['createIndexEntriesBatch'](type, files);
    expect(batch.items.map(entry => entry.path)).toEqual(['memories/notes.md']);
    const sync = new PortfolioSyncManager({
      configManager: {getConfig: () => ({sync: {individual: {require_confirmation: true}, bulk: {download_enabled: true}}})},
      tokenManager: {getUserGitHubToken: async () => 'token'},
      indexer: {getIndex: async () => ({elements: new Map([[type, batch.items]])})},
      managerLookup: {managerFor: () => manager},
    } as never);
    const fetch = jest.spyOn(sync as any, 'fetchRemoteElementContent');
    const download = (force: boolean) => sync['downloadElement'](name, type, undefined, force, 'token');
    return {sync, type, download, fetch};
  }

  const oversized = () => stored('maxEntries: 17') + '# ' + 'x'.repeat(270000) + '\n';

  it.each(['flat', 'wrapped', 'frontmatter'])('compares the published %s target on consecutive indexed downloads', async shape => {
    const target = await seed(stored('retentionDays: 7'));
    const {sync, type, download, fetch} = await downloadFixture();
    const [head, entries] = stored(shape === 'flat' ? 'retentionDays: 30d' : ruled).split('entries:');
    const formats = {
      flat: head + 'entries:' + entries,
      wrapped: 'metadata:\n' + head.trim().split('\n').map(line => '  ' + line).join('\n') + '\nentries:' + entries,
      frontmatter: '---\n' + head + 'entries:' + entries + '---\n',
    };
    const raw = formats[shape as keyof typeof formats];
    fetch.mockResolvedValue(raw);
    const write = jest.spyOn(manager, 'writeDefinitionContent');
    const read = jest.spyOn(manager, 'findForUpdate');
    expect(await download(true)).toMatchObject({success: true});
    expect(write).toHaveBeenCalledTimes(1);
    manager.clearCache();
    const published = await manager.findForUpdate(name);
    // Observe the ordinary row directly. The guarded reader requires a pure
    // YAML entry projection and is not the read path for a frontmatter file.
    const observedRow = () => withUserRead(getTestDb(), tenant, tx => tx.select({
      content: elements.rawContent, version: elements.storageRevision, dirty: elements.memoryEntriesOutOfSync,
    }).from(elements).where(eq(elements.id, target.path)));
    const snapshot = database && await observedRow();
    if (snapshot) expect(snapshot).toEqual([{content: published?.content, version: expect.any(BigInt), dirty: shape === 'frontmatter'}]);
    expect(published?.path).toBe(target.path);
    expect(published?.content).toContain('retentionDays: 999999');
    read.mockClear();
    fetch.mockClear();
    manager.clearCache();
    expect(await download(false)).toMatchObject({success: true, skipped: true});
    expect(read).toHaveBeenCalledWith(name);
    expect(await read.mock.results[0].value).toMatchObject({path: target.path, content: published?.content});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await sync['bulkDownload'](type, true)).toMatchObject({data: {skipped: [name]}});
    fetch.mockResolvedValue(raw.replace('30d', '1y').replace('perpetual', 'forever'));
    expect(await download(true)).toMatchObject({skipped: true});
    expect(write).toHaveBeenCalledTimes(1);
    expect(await sync['bulkDownload'](type, true)).toMatchObject({
      success: true, data: {skipped: [name], downloaded: [], failed: []},
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect((await manager.findForUpdate(name))?.content).toEqual(published?.content);
    if (snapshot) expect(await observedRow()).toEqual(snapshot);
    fetch.mockResolvedValue(raw.replace('Stored notes', 'Remote change'));
    expect(await download(true)).toMatchObject({success: true});
    expect(write).toHaveBeenCalledTimes(2);
    expect((await manager.findForUpdate(name))?.content).toContain('Remote change');
    for (const config of ['maxEntries: 0\nextra: 9007199254740993', 'extra: 9007199254740992', 'extra: 9007199254740993']) {
      const source = stored(config);
      fetch.mockResolvedValue(source);
      expect(await download(true)).toMatchObject({success: true});
      expect((await manager.findForUpdate(name))?.content).toBe(source);
    }
    write.mockClear();
    expect(await download(false)).toMatchObject({success: true, skipped: true});
    expect(await sync['bulkDownload'](type, true)).toMatchObject({data: {skipped: [name]}});
    expect(write).not.toHaveBeenCalled();
    await seed(oversized());
    fetch.mockResolvedValue(stored('maxEntries: 23'));
    expect(await download(true)).toMatchObject({success: true});
    expect(write).toHaveBeenCalledTimes(1);
    expect((await manager.findForUpdate(name))?.content).toBe(stored('maxEntries: 23'));
  });

  function pullFixture(method: 'executeBoundSyncActions' | 'executeSyncActions', original: {path: string}) {
    const type = ElementType.MEMORY;
    const remote = stored('maxEntries: 0');
    const fetch = jest.fn(async () => ({content: remote}));
    const write = jest.spyOn(manager, 'writeDefinitionContent');
    const pull = new PortfolioPullHandler({
      portfolioManager: {}, githubIndexer: new GitHubPortfolioIndexer(),
      indexManager: {rebuildIndex: async () => undefined}, managerLookup: {managerFor: () => manager},
      downloader: {downloadFromGitHub: fetch},
    } as never);
    const toDelete: {type: ElementType; name: string; action: string}[] = [];
    const actions = {toAdd: [], toDelete, toSkip: [], toUpdate: [
      {type, name, path: 'memories/notes.md', action: 'update', localReference: original.path},
    ]};
    const messages: string[] = [];
    const run = () => pull[method](actions as never, 'owner', 'repo', messages, 'token');
    return {run, fetch, write, messages, remote, toDelete};
  }

  const ruled = [
    'maxEntries: 0', 'privacy_level: invalid', 'on_full: unknown', 'storage_backend: null',
    'retentionDays: 30d', 'retention_policy: {default: perpetual}', 'priority: 5',
  ].join('\n');

  it.each(['executeBoundSyncActions', 'executeSyncActions'] as const)(
    'settles every corrected memory field on the second pull through %s', async method => {
      const {run, write, fetch} = pullFixture(method, await seed(stored('maxEntries: 17')));
      const source = stored(ruled + '\nmax_entries: 12\nretention_days: 12\nretentionPolicy: {default: "12 days"}');
      expect(prepareStoredMemory(source)).toBe(prepareStoredMemory(stored(ruled)));
      fetch.mockResolvedValue({content: source});
      expect(await run()).toMatchObject({updated: 1});
      manager.clearCache();
      expect((await manager.findForUpdate(name))?.content).toBe(prepareStoredMemory(source));
      expect(await run()).toMatchObject({skipped: 1, updated: 0});
      fetch.mockResolvedValue({content: source.replace('30d', '1y').replace('perpetual', 'forever')});
      expect(await run()).toMatchObject({skipped: 1, updated: 0});
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(write).toHaveBeenCalledTimes(1);
    });

  it('stops the bound mirror before a queued deletion when the author is refused', async () => {
    const source = stored('author: ' + 'a'.repeat(101) + '\nmaxEntries: 0');
    const local = prepareStoredMemory(source);
    const {run, fetch, write, toDelete} = pullFixture('executeBoundSyncActions', await seed(local));
    toDelete.push({type: ElementType.MEMORY, name: 'only-local', action: 'delete'});
    jest.spyOn(manager, 'resolveDeletionTarget').mockResolvedValue({} as never);
    const remove = jest.spyOn(manager, 'deleteResolved').mockResolvedValue({} as never);
    fetch.mockResolvedValue({content: source});
    await expect(run()).rejects.toMatchObject({failedAction: {refused: true, reason: expect.stringContaining('not saved')},
      cause: {message: expect.stringContaining('author')},
      counts: {update: 0, delete: 0}});
    expect(write).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    fetch.mockResolvedValue({content: local});
    expect(await run()).toMatchObject({skipped: 1, deleted: 1});
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('compares ensemble sources by byte identity', () => {
    const ensemble = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.ENSEMBLE);
    const source = '---\nname: team\nelements: []\n---\nTeam notes';
    expect(ensemble.matchesStoredSource(source, source)).toBe(true);
    expect(ensemble.matchesStoredSource(source, source + '\n')).toBe(false);
  });

  it('retains validator events for accepted mixed-script descriptions on a corrected match', () => {
    function checkMatch(description: string) {
      const source = stored('maxEntries: 0').replace('Stored notes', description);
      const local = prepareStoredMemory(source);
      expect(local).not.toBe(source);
      SecurityMonitor.clearAllEventsForTesting();
      expect(manager.matchesStoredSource(source, local)).toBe(true);
    }
    checkMatch('Stored notes');
    expect(SecurityMonitor.getRecentEvents()).toHaveLength(0);
    checkMatch('Привет');
    const alerts = SecurityMonitor.getEventsBySeverity('HIGH').map(event => event.type);
    expect(alerts).toHaveLength(2);
    expect(alerts).toEqual(expect.arrayContaining(['UNICODE_MIXED_SCRIPT', 'CONTENT_INJECTION_ATTEMPT']));
  });

  it('rejects unsafe identical bytes before direct and bulk download comparisons', async () => {
    const source = stored('author: "<script>alert(1)</script>"');
    await seed(source);
    const {sync, type, download, fetch} = await downloadFixture();
    fetch.mockResolvedValue(source);
    const compare = jest.spyOn(manager, 'matchesStoredSource');
    const error = expect.stringContaining('Security issue detected in remote content');
    expect(await download(true)).toMatchObject({success: false, message: error});
    expect(await sync['bulkDownload'](type, true)).toMatchObject({
      data: {skipped: [], downloaded: [], failed: [{name, error}]},
    });
    expect(compare).not.toHaveBeenCalled();
    expect(manager.matchesStoredSource(source, source)).toBe(true);
    expect(compare).toHaveBeenCalledWith(source, source);
  });

  it('checks matching prepared bytes without logging a benign match or scanning a different publication', () => {
    const source = stored(ruled);
    const local = prepareStoredMemory(source);
    const unsafe = stored('author: "<script>alert(1)</script>"\nmaxEntries: 0');
    const monitor = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    try {
      expect(manager.matchesStoredSource(source, local)).toBe(true);
      expect(manager.matchesStoredSource(unsafe, local)).toBe(false);
      expect(manager.matchesStoredSource(unsafe, unsafe)).toBe(true);
      expect(monitor).not.toHaveBeenCalled();
      expect(manager.matchesStoredSource(unsafe, prepareStoredMemory(unsafe))).toBe(false);
      expect(monitor).toHaveBeenCalledWith(expect.objectContaining({type: 'CONTENT_INJECTION_ATTEMPT'}));
    } finally { monitor.mockRestore(); }
  });

  it('reports a refused prepared match and records one deduplicated injection event', async () => {
    const source = stored('author: "<script>alert(1)</script>"\nmaxEntries: 0');
    const local = prepareStoredMemory(source);
    const {run, fetch, write} = pullFixture('executeBoundSyncActions', await seed(local));
    fetch.mockResolvedValue({content: source});
    SecurityMonitor.clearAllEventsForTesting();
    const monitor = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    try {
      await expect(run()).rejects.toMatchObject({failedAction: {refused: true, reason: expect.stringContaining('not saved')},
        cause: {message: expect.stringContaining('security checks')}});
      expect(write).toHaveBeenCalledTimes(1);
      expect(monitor.mock.calls.filter(([event]) => event.type === 'CONTENT_INJECTION_ATTEMPT')).toHaveLength(4);
      expect(SecurityMonitor.getEventsByType('CONTENT_INJECTION_ATTEMPT')).toHaveLength(1);
    } finally { monitor.mockRestore(); }
    expect((await manager.findForUpdate(name))?.content).toBe(local);
  });

  it('checks the size after correcting the incoming capacity at the write limit', async () => {
    const prefix = '---\nname: notes\ndescription: Stored notes\nmaxEntries: 0\nentries: []\n---\n';
    const source = prefix + ' '.repeat(262144 - prefix.length);
    const local = prepareStoredMemory(source);
    expect(source).toHaveLength(262144);
    expect(local).toHaveLength(262147);
    const {run, fetch, write} = pullFixture('executeBoundSyncActions', await seed(local));
    fetch.mockResolvedValue({content: source});
    await expect(run()).rejects.toMatchObject({failedAction: {refused: true, reason: expect.stringContaining('not saved')},
      cause: {message: expect.stringContaining('maximum size')}});
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(['modified', 'omitted identity'])('writes a change in %s once', async change => {
    const source = stored('maxEntries: 19\nmodified: "2025-01-01T00:00:00.000Z"');
    const local = change === 'modified' ? source.replace('2025-', '2024-') : 'unique_id: old-id\n' + source;
    const {run, write, fetch} = pullFixture('executeSyncActions', await seed(local));
    fetch.mockResolvedValue({content: source});
    expect(await run()).toMatchObject({updated: 1, skipped: 0});
    expect((await manager.findForUpdate(name))?.content).toBe(source);
    expect(await run()).toMatchObject({updated: 0, skipped: 1});
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('routes unnamed sources through the writer', async () => {
    const source = stored('maxEntries: 0').replace('name: notes\n', '');
    const {run, fetch, write} = pullFixture('executeSyncActions', await seed(stored('maxEntries: 17')));
    expect(manager.matchesStoredSource(source, prepareStoredMemory(source))).toBe(false);
    fetch.mockResolvedValue({content: source});
    expect(await run()).toMatchObject({skipped: 0, updated: 1});
    expect(write).toHaveBeenCalledWith(source, expect.anything(), expect.anything());
  });

  it('records a preparation warning before the writer reports a malformed source', async () => {
    const source = 'metadata: [';
    const target = await seed(stored('maxEntries: 17'));
    const {run, fetch, write} = pullFixture('executeSyncActions', target);
    fetch.mockResolvedValue({content: source});
    SecurityMonitor.clearAllEventsForTesting();
    expect(manager.matchesStoredSource(source, target.content)).toBe(false);
    expect(SecurityMonitor.getEventsByType('YAML_PARSING_WARNING')).toHaveLength(1);
    const compare = jest.spyOn(manager, 'matchesStoredSource');
    expect(await run()).toMatchObject({skipped: 0, refused: 1});
    expect(compare).toHaveBeenCalledWith(source, target.content);
    expect(write).toHaveBeenCalledWith(source, expect.anything(), expect.anything());
  });

  it.each(['executeBoundSyncActions', 'executeSyncActions'] as const)(
    'reports a confirmed refusal before replacing an existing target through %s', async method => {
      const raw = stored('priority: 0\nmaxEntries: 1000');
      const {run, fetch, messages} = pullFixture(method, await seed(raw));
      fetch.mockResolvedValue({content: raw.replace('1000', '0')});
      if (method === 'executeBoundSyncActions') {
        await expect(run()).rejects.toMatchObject({failedAction: {refused: true, reason: expect.stringMatching(/priority.*not saved/u)},
          message: expect.not.stringContaining('may also have changed')});
      } else {
        expect(await run()).toMatchObject({refused: 1, updated: 0, incomplete: true});
        expect(messages).toContainEqual(expect.stringMatching(/priority.*not saved/u));
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      expect((await manager.findForUpdate(name))?.content).toBe(raw);
    });

  it('sends corrected-equal oversized framed input to normal pull admission', async () => {
    const raw = '---\n' + stored('maxEntries: 1000') + '---\n' + ' '.repeat(270000);
    const {run, fetch, write} = pullFixture('executeSyncActions', await seed(raw));
    fetch.mockResolvedValue({content: raw.replace('1000', '0')});
    expect(await run()).toMatchObject({refused: 1, updated: 0, skipped: 0});
    expect(write).toHaveBeenCalledTimes(1);
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
  });

  it.each(['executeBoundSyncActions', 'executeSyncActions'] as const)(
    'replaces a readable oversized target through %s', async method => {
      const {run, write} = pullFixture(method, await seed(oversized()));
      expect(await run()).toMatchObject({updated: 1, skipped: 0});
      expect(write).toHaveBeenCalledTimes(1);
      expect((await manager.findForUpdate(name))?.content).toContain('maxEntries: 1000');
    });

  it.each(['executeBoundSyncActions', 'executeSyncActions'] as const)(
    'skips a mirror update across midnight and applies a later authored change through %s', async method => {
      const original = await seed(stored('maxEntries: 17'));
      const {run, write, fetch, remote} = pullFixture(method, original);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-28T23:59:00Z'));
      try {
        expect(await run()).toMatchObject({updated: 1, skipped: 0});
        const published = await manager.findForUpdate(name);
        expect(published?.content).toContain('maxEntries: 1000');
        const lookup = jest.spyOn(manager, 'findForUpdate');
        manager.clearCache();
        clock.mockReturnValue(Date.parse('2026-09-29T00:01:00Z'));
        expect(await run()).toMatchObject({updated: 0, skipped: 1, refused: 0});
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(await lookup.mock.results[0].value).toMatchObject({path: original.path, content: published?.content});
        expect(write).toHaveBeenCalledTimes(1);
        fetch.mockResolvedValue({content: remote.replace('Original note', 'Changed note')});
        expect(await run()).toMatchObject({updated: 1, skipped: 0});
        expect(write).toHaveBeenCalledTimes(2);
        expect((await manager.findForUpdate(name))?.content).toContain('Changed note');
        for (const config of ['maxEntries: 0\nextra: 9007199254740993', 'extra: 9007199254740992', 'extra: 9007199254740993']) {
          const source = stored(config);
          fetch.mockResolvedValue({content: source});
          expect(await run()).toMatchObject({updated: 1, skipped: 0});
          expect((await manager.findForUpdate(name))?.content).toBe(source);
        }
        write.mockClear();
        fetch.mockClear();
        expect(await run()).toMatchObject({skipped: 1, updated: 0});
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(write).not.toHaveBeenCalled();
      } finally { clock.mockRestore(); }
    });

  it.each([
    ['maxEntries: 0\npriority: 0', 'priority', 1, 'priority'],
    ['maxEntries: 1.5', 'maxEntries', 24, 'maxEntries'],
    ['storage_backend: invalid', 'storageBackend', 'indexed', 'storageBackend'],
    ['storageBackend: invalid', 'storage_backend', 'file', 'storageBackend'],
    ['retentionDays: 0', 'retentionDays', 7, 'retentionDays'],
  ] as const)('repairs %s in the ordinary console via %s', async (config, key, value, field) => {
    const raw = stored(config);
    await seed(raw);
    const {store, userId} = ordinaryConsole();
    const before = (await store.findByName(userId, 'memories', name))!;
    const input = {userId, type: 'memories' as const, canonicalName: name, expectedVersion: 1,
      expectedContentHash: before.contentHash, now: new Date()};
    await expect(store.update({...input, metadata: {description: 'Not repaired'}})).rejects.toThrow();
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    await store.update({...input, metadata: {[key]: value}});
    manager.clearCache();
    const after = await manager.findForUpdate(name);
    expect(after!.element.metadata).toMatchObject({[field]: value});
    expect(after!.content).toContain('Original note');
  });

  it.each(['12', '-1', '"12"'])('omits request-only fields from read and unchanged save with capacity %s', async value => {
    const raw = stored('max_entries: ' + value + '\nretention_days: 12\nretentionPolicy: {default: "12 days", custom: keep}');
    await seed(raw);
    const {store, userId} = ordinaryConsole();
    const current = (await store.findByName(userId, 'memories', name))!;
    for (const fields of [current.metadata, yaml.load(current.content)]) {
      expect(fields).not.toHaveProperty('max_entries');
      expect(fields).not.toHaveProperty('retention_days');
      expect(fields).toHaveProperty('retentionPolicy', {custom: 'keep'});
    }
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    await store.update({userId, type: 'memories', canonicalName: current.canonicalName,
      expectedVersion: current.version, expectedContentHash: current.contentHash, now: new Date(),
      metadata: current.metadata, content: current.content});
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    expect(saved.content).not.toMatch(/max_entries|retention_days|12 days/u);
    expect(saved.element.metadata).toMatchObject({maxEntries: 1000, retentionDays: 999999, retentionPolicy: {custom: 'keep'}});
  });

  it.each(['bare', 'metadata', 'console', 'content.', 'content.metadata.'].flatMap(route =>
    ['', 'maxEntries: 8', 'maxEntries: 1.5'].map(config => ({route, config}))))(
    'applies retries of hidden keys on $route with $config', async ({route, config}) => {
      const raw = stored([config, 'max_entries: 12', 'retention_days: "30"', 'retentionPolicy: {default: "30 days"}'].join('\n'));
      await seed(raw);
      const {store, userId} = ordinaryConsole();
      const current = (await store.findByName(userId, 'memories', name))!;
      const prefix = route.startsWith('content') ? route : route === 'bare' ? '' : 'metadata.';
      const send = (fields: Record<string, unknown>) => {
        if (route === 'bare' || route === 'metadata') return editElement({memoryManager: manager, getManagerForType: () => manager,
          ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY,
          input: route === 'bare' ? fields : {metadata: fields}});
        const {entries} = yaml.load(current.content) as {entries: unknown[]};
        const body = route === 'content.' ? fields : {metadata: fields};
        return store.update({userId, type: 'memories', canonicalName: current.canonicalName, expectedVersion: 1,
          expectedContentHash: current.contentHash, now: new Date(),
          metadata: route === 'console' ? fields : current.metadata,
          content: route === 'console' ? current.content : yaml.dump({...body, entries})});
      };
      for (const [field, fields] of [['max_entries', {max_entries: -1}], ['retention_days', {retention_days: '30d'}],
        ['retentionPolicy.default', {retentionPolicy: {default: '30d'}}]] as const) {
        await expect(send({...fields, priority: 4})).rejects.toMatchObject({
          issues: [expect.objectContaining({path: prefix + field})],
        });
        expect((await manager.findForUpdate(name))?.content).toBe(raw);
      }
      await send({max_entries: 12, retention_days: '30', retentionPolicy: {default: '30 days'}, priority: 4});
      manager.clearCache();
      const saved = (await manager.findForUpdate(name))!;
      expect(saved.element.metadata).toMatchObject({maxEntries: 12, retentionDays: 30, retention_policy: {default: '30 days'}, priority: 4});
      expect(saved.content).not.toMatch(/max_entries|retention_days|retentionPolicy/u);
    });

  it('compares each structured leaf with its own location during an entry edit', async () => {
    await seed(stored('maxEntries: 8\nretentionDays: 7'));
    const {store, userId} = ordinaryConsole();
    const current = (await store.findByName(userId, 'memories', name))!;
    const request = {userId, type: 'memories' as const, canonicalName: name, expectedVersion: 1,
      expectedContentHash: current.contentHash, now: new Date()};
    const content = current.content.replace('Original note', 'Changed entry');
    const metadata = {...current.metadata, maxEntries: 12};
    await expect(store.update({...request, metadata, content: content.replace('maxEntries: 8', 'maxEntries: 3')}))
      .rejects.toMatchObject({issues: [expect.objectContaining({path: 'content.maxEntries'})]});
    await store.update({...request, metadata, content: content.replace('retentionDays: 7', 'retentionDays: 30')});
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    expect(saved.element.metadata).toMatchObject({maxEntries: 12, retentionDays: 30});
    expect(saved.content).toContain('Changed entry');
  });

  it.each(['bare', 'metadata', 'console'].flatMap(route =>
    ['retention_policy', 'retentionPolicy'].map(parent => ({route, parent}))))(
    'preserves opaque $parent children on a default-only $route edit', async ({route, parent}) => {
      await seed(stored('retentionDays: 7\n' + parent + ': {custom: keep, extra: {nested: true}}'));
      const fields = {[parent]: {default: '30 days'}};
      if (route === 'console') {
        const {store, userId} = ordinaryConsole();
        const current = (await store.findByName(userId, 'memories', name))!;
        await store.update({userId, type: 'memories', canonicalName: name, expectedVersion: 1,
          expectedContentHash: current.contentHash, now: new Date(), content: current.content, metadata: fields});
      } else {
        await editElement({memoryManager: manager, getManagerForType: () => manager,
          ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY,
          input: route === 'bare' ? fields : {metadata: fields}});
      }
      manager.clearCache();
      const saved = (await manager.findForUpdate(name))!;
      expect(saved.element.metadata).toMatchObject({retentionDays: 30, retention_policy: {default: '30 days'}});
      expect(saved.element.metadata).toHaveProperty(parent + '.custom', 'keep');
      expect(yaml.load(saved.content)).toHaveProperty('metadata.' + parent + '.extra.nested', true);
    });

  async function liveEdit(route: string, metadata: Record<string, unknown>): Promise<Memory> {
    if (route === 'mcp') {
      const replace = jest.spyOn(manager, 'replaceEditedElement');
      await edit(metadata);
      expect(replace).toHaveBeenCalledTimes(1);
      return replace.mock.calls[0][0];
    }
    const {store, userId} = ordinaryConsole();
    const current = (await store.findByName(userId, 'memories', name))!;
    const write = jest.spyOn(manager, 'writeOrdinaryDefinitionContent');
    await store.update({userId, type: 'memories', canonicalName: name, now: new Date(),
      expectedVersion: current.version, expectedContentHash: current.contentHash, metadata, content: current.content});
    expect(write).toHaveBeenCalledTimes(1);
    const published = write.mock.results[0];
    if (published.type !== 'return') throw new Error('Expected a published memory');
    return (await published.value).element;
  }

  it.each(['mcp', 'console'].flatMap(route => ['privacy_level', 'privacyLevel'].map(key => ({route, key}))))(
    'applies $key and settings to the published live $route memory', async ({route, key}) => {
      await seed(stored('privacyLevel: public\nmaxEntries: 8\nonFull: error\nstorageBackend: memory\nretentionDays: 7'));
      const live = await liveEdit(route, {[key]: 'sensitive', max_entries: 1, storage_backend: 'indexed',
        retention_days: 14, on_full: 'evict_oldest'});
      expect(live.getEntries().has('first')).toBe(true);
      const entry = await live.addEntry('Live note');
      expect(entry.privacyLevel).toBe('sensitive');
      const expiry = new Date(entry.timestamp);
      expiry.setDate(expiry.getDate() + 14);
      expect(entry.expiresAt?.toDateString()).toBe(expiry.toDateString());
      expect(live.getEntries().has('first')).toBe(false);
      expect(live.getEntries().has(entry.id)).toBe(true);
      expect(live.getOnFullPolicy()).toBe('evict_oldest');
      expect(JSON.parse(live.captureAppendState().fingerprint)).toMatchObject({
        privacyLevel: 'sensitive', storageBackend: 'indexed', maxEntries: 1, retentionDays: 14});
    });

  const nestedRows = ['bare', 'metadata', 'console', 'content', 'content.metadata'].flatMap(location =>
    ['retention_policy', 'retentionPolicy'].flatMap(parent =>
      [{work: '14 days'}, {school: '3 days'}, {work: null}].map(byTag => ({location, parent, byTag}))));

  it.each(nestedRows)(
    'preserves nested policy $parent siblings on $location edit $byTag', async ({location, parent, byTag}) => {
      const original = {work: '7 days', personal: '90 days'};
      await seed(stored(yaml.dump({retention_policy: {default: '30 days'}, [parent]: {
        ...(parent === 'retention_policy' ? {default: '30 days'} : {}), byTag: original}})));
      await submitPolicy({mode: 'update', location}, {[parent]: {byTag}});
      manager.clearCache();
      const saved = (await manager.findForUpdate(name))!;
      const written = (yaml.load(saved.content!) as {metadata: Record<string, unknown>}).metadata;
      for (const fields of [written, saved.element.metadata]) {
        expect(fields).toHaveProperty(parent + '.byTag', {...original, ...byTag});
        expect(fields).toHaveProperty('retention_policy.default', '30 days');
        expect(fields).toHaveProperty('retentionDays', 30);
      }
    });

  const replacementRows = ['retention_policy', 'retentionPolicy'].flatMap(parent => [
    {parent, scenario: 'null before partial echo', custom: null, echo: {custom: {left: 1}}},
    {parent, scenario: 'array before partial echo', custom: ['new'], echo: {custom: {right: 2}}},
    {parent, scenario: 'scalar', custom: 'replaced', echo: {}},
    {parent, scenario: 'new empty object', custom: {left: 1, right: 2}, echo: {added: {}}},
  ]);

  it.each(replacementRows)('stores nested policy replacement $parent $scenario', async ({parent, custom, echo}) => {
    await seed(stored(yaml.dump({[parent]: {custom: {left: 1, right: 2}}})));
    await editElement({memoryManager: manager, getManagerForType: () => manager,
      ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY, input: {
      [parent]: {custom}, metadata: {[parent]: echo},
    }});
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    const written = (yaml.load(saved.content!) as {metadata: Record<string, unknown>}).metadata;
    const expected = 'added' in echo ? {custom, added: {}} : {custom};
    expect(written[parent]).toEqual(expected);
    expect(saved.element.metadata).toHaveProperty(parent, expected);
  });

  it('merges changes across nested policy locations without replaying echoed tags', async () => {
    await seed(stored('retention_policy: {default: "30 days", byTag: {work: "7 days", personal: "90 days"}}'));
    await editElement({memoryManager: manager, getManagerForType: () => manager,
      ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY, input: {
      retention_policy: {byTag: {work: '14 days', personal: '90 days'}},
      metadata: {retention_policy: {byTag: {work: '7 days', personal: '60 days'}}},
    }});
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.element.metadata).toHaveProperty('retention_policy.byTag',
      {work: '14 days', personal: '60 days'});
  });

  it('drops request keys after direct mutation without activating them', async () => {
    const {element, path: reference} = await seed(stored('maxEntries: 8\nretentionDays: 7'));
    Object.assign(element.metadata, {max_entries: 1, retention_days: 20, retentionPolicy: {default: '30 days', custom: 'keep'}});
    await manager.save(element, reference);
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    const written = (yaml.load(saved.content!) as {metadata: Record<string, unknown>}).metadata;
    expect(written).toMatchObject({maxEntries: 8, retentionDays: 7});
    expect(written.retentionPolicy).toEqual({custom: 'keep'});
    expect(written).not.toHaveProperty('max_entries');
    expect(written).not.toHaveProperty('retention_days');
    expect(JSON.parse(saved.element.captureAppendState().fingerprint)).toMatchObject({maxEntries: 8, retentionDays: 7});
  });

  it('describes the per-tag grammar when refusing a duration', async () => {
    const check = (work: string) => manager.validateCreateRequest({name, description: 'Stored notes',
      retention_policy: {byTag: {work}}});
    expect((await check('6m')).isValid).toBe(true);
    const invalid = await check('bogus');
    expect(invalid.isValid).toBe(false);
    expect(invalid.errors.join(' ')).toMatch(/tag 'work'.*6m/u);
  });

  it('warns only once for repeated blocked cleanup', async () => {
    const {element} = await seed(stored('priority: 1'));
    Object.assign(element.metadata, {priority: 0});
    const notice = jest.spyOn(logger, 'warn');
    try {
      expect(await element.enforceRetentionPolicy()).toBe(0);
      expect(await element.enforceRetentionPolicy()).toBe(0);
      expect(notice.mock.calls.filter(([message]) => /Skipping retention.*notes.*priority/u.test(String(message)))).toHaveLength(1);
    } finally {
      notice.mockRestore();
    }
  });

  it.each([
    ['storage_backend', 'storageBackend', 'File', 'memory'],
    ['privacy_level', 'privacyLevel', 'sensitive', 'public'],
    ['on_full', 'onFull', 'evict_oldest', 'error'],
  ])('checks single snake %s on MCP create and edit', async (alias, key, value, initial) => {
    const fields = {[alias]: value};
    const description = 'Stored notes';
    const context = {memoryManager: manager, getManagerForType: () => manager, getPersonaIndicator: () => '',
      portfolioManager: env.portfolioManager, ensureInitialized: async () => undefined} as never;
    expect((await manager.validateCreateRequest({name, description, ...fields})).isValid).toBe(true);
    expect((await manager.validateCreateRequest({name, description, [alias]: 'bad'})).isValid).toBe(false);
    await createElement(context, {name, type: ElementType.MEMORY, description, content: 'Note', metadata: fields});
    manager.clearCache();
    const created = (await manager.findForUpdate(name))!.element;
    expect(created.metadata).toHaveProperty(key, value);
    await edit({[key]: initial});
    const changed = (await manager.findForUpdate(name))!.element;
    expect(changed.metadata).toHaveProperty(key, initial);
    expect((await manager.validateEditRequest(changed, fields)).isValid).toBe(true);
    expect((await manager.validateEditRequest(changed, {[alias]: 'bad'})).isValid).toBe(false);
    await edit(fields);
    manager.clearCache();
    expect((await manager.findForUpdate(name))!.element.metadata).toHaveProperty(key, value);
  });

  const policyRows = ['create', 'update'].flatMap(mode =>
    ['bare', 'metadata', 'console', 'content', 'content.metadata'].flatMap(location =>
      ['retention_policy', 'retentionPolicy', 'both'].flatMap(parent =>
        ['absent', 'echoed', 'new', 'tied'].flatMap(value =>
          ['absent', 'echoed', 'changed', 'added', 'null'].map(child => ({mode, location, parent, value, child}))))));

  const siblingInputs: Record<string, Record<string, unknown>> = {
    absent: {}, echoed: {custom: 'keep'}, changed: {custom: 'new'}, added: {extra: 'added'}, null: {custom: null},
  };

  function policyInput({parent, value, child}: typeof policyRows[number]) {
    const fields: Record<string, Record<string, unknown>> = {};
    const parents = parent === 'both' ? ['retention_policy', 'retentionPolicy'] : [parent];
    for (const key of parents) fields[key] = {...siblingInputs[child]};
    if (value === 'tied') {
      const first = parents[0];
      const second = first === 'retention_policy' ? 'retentionPolicy' : 'retention_policy';
      fields[first].default = first === 'retention_policy' ? '1 day' : '1 days';
      fields[second] = {...fields[second], default: first === 'retention_policy' ? '1 days' : '1 day'};
    } else if (value !== 'absent') {
      fields[parents.at(-1)!].default = value === 'echoed' ? '7 days' : '30 days';
    }
    return fields;
  }

  async function submitPolicy(row: {mode: string; location: string}, fields: Record<string, unknown>) {
    const create = row.mode === 'create';
    const context = {memoryManager: manager, getManagerForType: () => manager, getPersonaIndicator: () => '',
      portfolioManager: env.portfolioManager, ensureInitialized: async () => undefined} as never;
    const description = 'Stored notes';
    if (row.location === 'bare' || row.location === 'metadata') {
      const input = {description, ...fields};
      if (!create) return editElement(context, {name, type: ElementType.MEMORY,
        input: row.location === 'bare' ? input : {metadata: input}});
      if (row.location === 'bare') return manager.create({name, ...input});
      return createElement(context, {name, type: ElementType.MEMORY, description, content: 'Note', metadata: fields});
    }
    const {store, userId} = ordinaryConsole();
    const current = create ? undefined : (await store.findByName(userId, 'memories', name))!;
    const metadata = row.location === 'console' ? {description, ...fields} : {description};
    const content = row.location === 'console' ? current?.content ?? 'Note' :
      yaml.dump({...(row.location === 'content' ? fields : {metadata: fields}), entries: []});
    const request = {userId, type: 'memories' as const, now: new Date(), content, metadata};
    if (create) return store.create({...request, name, displayName: name, tags: []});
    return store.update({...request, canonicalName: name, expectedVersion: 1, expectedContentHash: current!.contentHash});
  }

  it.each(policyRows)('stores policy $mode $location $parent default=$value child=$child', async row => {
    const updating = row.mode === 'update';
    const existing = {custom: 'keep', retained: {nested: true}};
    if (updating) await seed(stored(yaml.dump({retentionDays: 7,
      retention_policy: {default: '7 days', ...existing}, retentionPolicy: existing}, {noRefs: true})));
    await submitPolicy(row, policyInput(row));
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    const written = (yaml.load(saved.content) as {metadata: Record<string, unknown>}).metadata;
    const expectedDays = {absent: updating ? 7 : 999999, echoed: 7, new: 30, tied: 1}[row.value];
    const first = row.parent === 'retentionPolicy' ? '1 days' : '1 day';
    const expectedText = {absent: updating ? '7 days' : undefined, echoed: '7 days', new: '30 days', tied: first}[row.value];
    for (const result of [written, saved.element.metadata as Record<string, unknown>]) {
      expect(result.retentionDays).toBe(expectedDays);
      for (const key of ['retention_policy', 'retentionPolicy']) {
        const children = row.parent === key || row.parent === 'both' ? siblingInputs[row.child] : {};
        const policy = key === 'retention_policy' && expectedText ? {default: expectedText} : {};
        expect(result[key] ?? {}).toEqual({...(updating ? existing : {}), ...children, ...policy});
      }
    }
  });

  it.each(['retention_policy', 'retentionPolicy'])('merges simultaneous %s children from body and metadata', async parent => {
    const {store, userId} = ordinaryConsole();
    await store.create({userId, type: 'memories', name, displayName: name, tags: [], now: new Date(),
      metadata: {description: 'Stored notes', [parent]: {custom: 'header'}},
      content: yaml.dump({[parent]: {other: 'body', default: '7 days'}, entries: []})});
    manager.clearCache();
    const before = (await store.findByName(userId, 'memories', name))!;
    expect(before.metadata[parent]).toMatchObject({custom: 'header', other: 'body'});
    expect(before.metadata).toMatchObject({retentionDays: 7, retention_policy: {default: '7 days'}});
    const body = yaml.load(before.content) as Record<string, unknown>;
    body[parent] = {default: '30 days', custom: 'header', other: 'edited'};
    await store.update({userId, type: 'memories', canonicalName: name, expectedVersion: 1, expectedContentHash: before.contentHash,
      now: new Date(), metadata: {[parent]: {custom: 'new', other: 'body'}}, content: yaml.dump(body)});
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    expect(saved.element.metadata).toMatchObject({retentionDays: 30});
    expect(saved.element.metadata).toHaveProperty('retention_policy.default', '30 days');
    expect(saved.element.metadata).toHaveProperty(parent + '.custom', 'new');
    expect(saved.element.metadata).toHaveProperty(parent + '.other', 'edited');
  });

  it.each(['retention_policy', 'retentionPolicy'])('preserves days when %s has no default', async parent => {
    await seed(stored('retentionDays: 7'));
    await edit({[parent]: {custom: 'added'}});
    manager.clearCache();
    const after = (await manager.findForUpdate(name))!;
    expect(after.element.metadata.retentionDays).toBe(7);
    expect(after.element.metadata).toHaveProperty(parent + '.custom', 'added');
    expect(after.element.metadata).not.toHaveProperty('retention_policy.default');
  });

  it.each([{autoLoad: true, priority: 80}, {metadata: {autoLoad: true, priority: 80}}, {autoLoad: true, metadata: {priority: 80}},
    {priority: 80, metadata: {autoLoad: true, priority: 5}}])(
    'warns on new high auto-load priority %j', async fields => {
      await seed(stored('autoLoad: false\npriority: 5'));
      const result = await editElement({memoryManager: manager, getManagerForType: () => manager,
        ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY, input: fields});
      expect(result.content[0].text).toContain('High priority (> 50) memories will load very early in the session');
      manager.clearCache();
      expect((await manager.findForUpdate(name))?.element.metadata).toMatchObject({autoLoad: true, priority: 80});
    });

  it('omits the priority warning when the high priority is an echo', async () => {
    await seed(stored('autoLoad: false\npriority: 80'));
    const result = await editElement({memoryManager: manager, getManagerForType: () => manager,
      ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY,
      input: {priority: 5, metadata: {autoLoad: true, priority: 80}}});
    expect(result.content[0].text).not.toContain('High priority');
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.element.metadata).toMatchObject({autoLoad: true, priority: 5});
  });

  it.each(['bare', 'metadata', 'console'])('compares only new retention declarations on %s edit', async route => {
    const raw = stored('retentionDays: 7\nretention_policy: {default: "7 days", byTag: {work: "2 days"}}');
    await seed(raw);
    const {store, userId} = ordinaryConsole();
    const current = (await store.findByName(userId, 'memories', name))!;
    const send = (fields: Record<string, unknown>) => {
      if (route === 'console') return store.update({userId, type: 'memories', canonicalName: name,
        expectedVersion: 1, expectedContentHash: current.contentHash, now: new Date(), metadata: fields, content: current.content});
      return editElement({memoryManager: manager, getManagerForType: () => manager,
        ensureInitialized: async () => undefined} as never, {name, type: ElementType.MEMORY,
        input: route === 'bare' ? fields : {metadata: fields}});
    };
    const prefix = route === 'bare' ? '' : 'metadata.';
    await expect(send({retentionDays: '7', retention_policy: {default: '30 days'}})).rejects.toMatchObject({
      issues: [expect.objectContaining({path: prefix + 'retention_policy.default'})],
    });
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    await send({retentionDays: 7, retention_policy: {default: '7 days'}, retentionPolicy: {default: '30 days'}});
    manager.clearCache();
    const after = (await manager.findForUpdate(name))!;
    expect(after.element.metadata).toMatchObject({retentionDays: 30,
      retention_policy: {default: '30 days', byTag: {work: '2 days'}}});
    expect(after.content).not.toContain('retentionPolicy');
  });

  it.each([7, 30])('reclassifies original retention values on a fresh fork from %i days', async original => {
    const fresh = original === 7 ? 30 : 7;
    const source = (days: number) => stored('retentionDays: ' + days + '\nretention_policy: {default: "' + days + ' days"}');
    await seed(source(original));
    const evaluateAndFork = jest.fn(async () => { await seed(source(fresh)); });
    await editElement({memoryManager: manager, getManagerForType: () => manager,
      ensureInitialized: async () => undefined, forkOnEditStrategy: {evaluateAndFork}} as never,
    {name, type: ElementType.MEMORY, input: {metadata: {retentionDays: 7, retention_policy: {default: '30 days'}}}});
    expect(evaluateAndFork).toHaveBeenCalledTimes(1);
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.element.metadata.retentionDays).toBe(original);
  });

  it.each(['maxEntries', 'max_entries'])('drops a stored capacity alias on the next save before a %s edit', async spelling => {
    const raw = stored('maxEntries: 8\nmax_entries: -1\nonFull: error');
    expect(prepareStoredMemory(raw)).not.toContain('max_entries');
    const initial = await seed(raw);
    expect(initial.element.metadata.maxEntries).toBe(8);
    await edit({description: 'Changed notes'});
    manager.clearCache();
    const afterEdit = (await manager.findForUpdate(name))!;
    expect(afterEdit.content).not.toContain('max_entries');
    const {store, userId} = ordinaryConsole();
    const current = (await store.findByName(userId, 'memories', name))!;
    const request = {userId, type: 'memories' as const, canonicalName: current.canonicalName,
      expectedVersion: current.version, expectedContentHash: current.contentHash, now: new Date()};
    const echoed = (await store.update({...request, content: current.content,
      metadata: {...current.metadata, description: 'Still unchanged'}}))!;
    expect(echoed.metadata).toMatchObject({maxEntries: 8});
    expect(echoed.metadata).not.toHaveProperty('max_entries');
    await store.update({...request, expectedContentHash: echoed.contentHash, content: echoed.content,
      metadata: {...echoed.metadata, [spelling]: 1}});
    manager.clearCache();
    const repaired = (await manager.findForUpdate(name))!;
    expect(repaired.content).not.toContain('max_entries');
    expect(repaired.element.metadata.maxEntries).toBe(1);
    await expect(repaired.element.addEntry('Over capacity')).rejects.toThrow('is full');
  });

  it('applies a lowered request capacity to the next live append', async () => {
    const target = await seed(stored('maxEntries: 8\nonFull: error'));
    jest.spyOn(manager, 'findForUpdate').mockResolvedValueOnce(target);
    await edit({max_entries: 1});
    expect(target.element.metadata.maxEntries).toBe(1);
    await expect(target.element.addEntry('Over capacity')).rejects.toThrow('is full');
  });

  it('checks new body declarations against metadata and names a bad nested spelling', async () => {
    const raw = stored('maxEntries: 8\nretentionDays: 7');
    await seed(raw);
    const {store, userId} = ordinaryConsole();
    const current = (await store.findByName(userId, 'memories', name))!;
    const request = {userId, type: 'memories' as const, canonicalName: current.canonicalName,
      expectedVersion: current.version, expectedContentHash: current.contentHash, now: new Date()};
    const body = (limit: number) => yaml.dump({metadata: {max_entries: limit}, entries: []});
    await expect(store.update({...request, content: body(-1)})).rejects.toMatchObject({
      issues: [expect.objectContaining({path: 'content.metadata.max_entries'})],
    });
    await expect(store.update({...request, metadata: {maxEntries: 21}, content: body(22)})).rejects.toMatchObject({
      issues: [expect.objectContaining({path: 'content.metadata.max_entries'})],
    });
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    await store.update({...request, metadata: {...current.metadata, retention_days: '30'}, content: body(22)});
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.element.metadata).toMatchObject({maxEntries: 22, retentionDays: 30});
  });

  function ordinaryConsole() {
    const userId = tenant ?? 'e82f735c-1687-45af-a9da-cffdf26cc2a1';
    const store = new ManagerBackedPortfolioElementStore({getCurrentUserId: () => userId,
      managers: {memories: manager} as unknown as ManagerBackedPortfolioManagers});
    return {store, userId};
  }

  function consoleSync(conflictPolicy: string, initial = '') {
    const {store, userId} = ordinaryConsole();
    const list = store.listByUser.bind(store);
    jest.spyOn(store, 'listByUser').mockImplementation(id => list(id, {type: 'memories'}));
    const executor = new ConsolePortfolioSyncExecutor({portfolioStore: store} as never);
    let content = initial;
    const putFile = jest.fn(async (_path: string, bytes: string) => { content = bytes; });
    const getFile = jest.fn(async () => content ? {content, sha: 'remote-sha'} : null);
    const file = {name: 'notes.yaml', path: 'memories/notes.yaml'};
    const listFiles = async (type: string) => type === 'memories' ? [file] : [];
    const readElementFile = jest.fn(async () => {
      const parsed = SecureYamlParser.parse(content, {validateFields: false});
      return {source: content, name, displayName: name, canonicalName: name, tags: [],
        metadata: parsed.data, content: parsed.content.trimStart()};
    });
    const client = {getFile, putFile, listFiles, readElementFile};
    const update = jest.spyOn(store, 'update');
    const sync = async (direction: string) => {
      const counts = {pulled: 0, pushed: 0, updated: 0, skipped: 0, conflicts: 0};
      await executor['syncDirections']({userId, conflictPolicy, direction} as never, client as never, counts,
        {paths: new Set(), identities: new Set()});
      return counts;
    };
    return {sync, store, userId, getFile, putFile, readElementFile, update, bytes: () => content};
  }

  it('removes remote request keys on push and skips the next push', async () => {
    const raw = stored('maxEntries: 8\nmax_entries: 12\nretention_days: 12\nretentionPolicy: {default: "12 days", custom: keep}');
    await seed(raw);
    const {sync, bytes, putFile} = consoleSync('prefer_local', '---\nname: notes\nmax_entries: 12\n---\n\n' + raw);
    expect(await sync('push')).toMatchObject({pushed: 1});
    expect(bytes()).not.toMatch(/max_entries|retention_days|12 days/u);
    expect(bytes()).toContain('custom: keep');
    expect(bytes()).toContain('maxEntries: 8');
    expect(await sync('push')).toMatchObject({skipped: 1});
    expect(putFile).toHaveBeenCalledTimes(1);
  });

  it.each(['fail', 'prefer_local', 'prefer_remote'])('skips identical manager-backed syncs under %s', async policy => {
    await seed(stored('maxEntries: 0\nextra: 9007199254740993'));
    const {sync, store, userId, getFile, putFile, readElementFile, update, bytes} = consoleSync(policy);
    expect((await store.findByName(userId, 'memories', name))?.[impreciseMemory]).toBe(true);
    expect(await sync('push')).toMatchObject({pushed: 1});
    expect(bytes()).toContain('Original note');
    manager.clearCache();
    expect(await sync('push')).toMatchObject({pushed: 0, skipped: 1, conflicts: 0});
    expect(getFile).toHaveBeenCalledTimes(2);
    expect(putFile).toHaveBeenCalledTimes(1);
    expect(await sync('pull')).toMatchObject({updated: 0, skipped: 1});
    expect(await sync('pull')).toMatchObject({updated: 0, skipped: 1});
    expect(readElementFile).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });

  const framed = (header: string, body: string) =>
    '---\nname: notes\ndescription: Stored notes\ntags: []\n' + header + '\n---\n\n' + body;

  async function pullProjection(stray: boolean) {
    await seed(stored('maxEntries: 17'));
    const metadata = {name, description: 'Stored notes', maxEntries: 8,
      ...(stray ? {max_entries: 12, retention_days: '12', retentionPolicy: {default: '12 days'}} : {})};
    const dump = (data: object) => yaml.dump(data, {lineWidth: -1, noRefs: true});
    const source = '---\n' + dump({...metadata, tags: []}) + '---\n\n' + dump({...metadata, entries: []});
    const {sync, update, readElementFile, store, userId} = consoleSync('prefer_remote', source);
    expect(await sync('pull')).toMatchObject({updated: 1});
    manager.clearCache();
    const saved = (await manager.findForUpdate(name))!;
    expect(saved.element.metadata).toMatchObject({maxEntries: 8, retentionDays: 999999});
    expect(saved.content).not.toMatch(/max_entries|retention_days|retentionPolicy/u);
    const record = (await store.findByName(userId, 'memories', name))!;
    const second = await sync('pull');
    expect(readElementFile).toHaveBeenCalledTimes(2);
    const remote = projectStoredMemory(await readElementFile.mock.results[1].value, true);
    const differences = [...new Set([...Object.keys(remote.metadata), ...Object.keys(record.metadata)])].filter(key =>
      JSON.stringify(record.metadata[key]) !== JSON.stringify(remote.metadata[key]));
    return {metadata: record.metadata, content: record.content, second, differences, writes: update.mock.calls.length,
      bodyDiffers: record.content !== remote.content, tags: record.tags, incoming: remote.metadata, body: remote.content};
  }

  it('compares the same fields after pulling with or without request keys', async () => {
    jest.useFakeTimers({now: new Date('2026-12-01T00:00:00Z'), doNotFake: [
      'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
      'nextTick', 'queueMicrotask', 'hrtime', 'performance',
    ]});
    try {
      const control = await pullProjection(false);
      expect(await pullProjection(true)).toEqual(control);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the ordinary read, change token and sync comparison stable without request keys', async () => {
    const body = 'maxEntries: 0\nentries: []\n';
    const raw = framed('maxEntries: 0', body);
    await seed(raw);
    const metadata = {name, description: 'Stored notes', tags: [], maxEntries: 0};
    const projection = JSON.stringify({type: 'memories',
      metadata: {description: 'Stored notes', maxEntries: 0, name, tags: []}, content: body});
    const {store, userId, sync, bytes, putFile, update} = consoleSync('fail');
    const record = await store.findByName(userId, 'memories', name);
    expect(record).toEqual({userId, type: 'memories', name, canonicalName: name, displayName: name, version: 1,
      metadata, tags: [], content: body, storageBytes: Buffer.byteLength(raw), updatedAt: expect.any(Date),
      validationStatus: 'valid', contentHash: createHash('sha256').update(projection).digest('hex')});
    expect(await sync('push')).toMatchObject({pushed: 1});
    expect(bytes()).toBe(raw);
    expect(await sync('push')).toMatchObject({skipped: 1});
    expect(await sync('pull')).toMatchObject({skipped: 1});
    expect(putFile).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    const equivalent = consoleSync('fail', raw.replaceAll('maxEntries: 0', 'maxEntries: 1000'));
    expect(await equivalent.sync('pull')).toMatchObject({skipped: 1});
    expect(await equivalent.sync('push')).toMatchObject({skipped: 1});
    expect(equivalent.update).not.toHaveBeenCalled();
    expect(equivalent.putFile).not.toHaveBeenCalled();
  });

  it.each(['fail', 'prefer_local', 'prefer_remote'])('reports invalid corrected-equal input and suppresses push under %s', async policy => {
    const local = framed('priority: 0\nmaxEntries: 1000', 'Original note');
    await seed(local);
    const source = local.replace('1000', '0').replace('name: notes', 'name: notes # remote');
    const {sync, bytes, update, readElementFile, putFile} = consoleSync(policy, source);
    await expect(sync('bidirectional')).rejects.toMatchObject({detail: {field: 'metadata.priority'}});
    expect(readElementFile).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(putFile).not.toHaveBeenCalled();
    expect(bytes()).toBe(source);
    expect((await manager.findForUpdate(name))?.content).toBe(local);
  });

  it.each([0, 1])('checks corrected-equal structured console body with priority %i', async priority => {
    const local = framed('maxEntries: 1000', 'priority: ' + priority + '\nmaxEntries: 1000\nentries: []');
    await seed(local);
    const {sync, update, readElementFile} = consoleSync('fail', local.replaceAll('1000', '0'));
    if (priority === 0) await expect(sync('pull')).rejects.toMatchObject({detail: {field: 'metadata.priority'}});
    else expect(await sync('pull')).toMatchObject({updated: 0, skipped: 1});
    expect(readElementFile).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('uses the corrected console base for an unrelated metadata edit', async () => {
    await seed(stored('maxEntries: 0\nextra: 9007199254740993'));
    const {store, userId} = ordinaryConsole();
    const before = (await store.findByName(userId, 'memories', name))!;
    await store.update({userId, type: 'memories', canonicalName: name, expectedVersion: 1,
      expectedContentHash: before.contentHash, now: new Date(), metadata: {retentionDays: 27}});
    manager.clearCache();
    const after = await manager.findForUpdate(name);
    expect(after?.element.metadata).toMatchObject({maxEntries: 1000, retentionDays: 27});
    expect(after?.content).toContain('Original note');
  });

  it.each(['portable', 'ordinary', 'replication'])('ignores stored max_entries during %s import', async route => {
    const {store, userId} = ordinaryConsole();
    const content = stored('max_entries: -1');
    await manager.validateDefinitionRequest(content, {kind: 'create'}, 'stored');
    const input = {userId, type: 'memories' as const, name, displayName: name, now: new Date(), content,
      tags: [], metadata: {description: 'Stored notes', max_entries: -1}};
    if (route === 'replication') await store.create({...input, writeIntent: 'replication'});
    else await (await store.prepareImport(input, null, route === 'portable')).publish();
    manager.clearCache();
    const after = await manager.findForUpdate(name);
    expect(after?.element.metadata.maxEntries).toBe(1000);
    expect(after?.content).not.toContain('max_entries');
  });

  it.each(['portable', 'ordinary', 'replication'])('corrects decoded console %s input despite rounding', async route => {
    const {store, userId} = ordinaryConsole();
    const content = stored('maxEntries: 0').replace('    content:', '    metadata: {counter: 9007199254740993}\n    content:');
    const input = {userId, type: 'memories' as const, name, displayName: name, now: new Date(), content,
      tags: [], metadata: {description: 'Stored notes', maxEntries: 0}};
    if (route === 'replication') await store.create({...input, writeIntent: 'replication'});
    else await (await store.prepareImport(input, null, route === 'portable')).publish();
    manager.clearCache();
    const after = await manager.findForUpdate(name);
    expect(after?.content).toContain('maxEntries: 1000');
    expect(after?.content).toContain('counter: 9007199254740992');
  });

  it('repairs a stored capacity with a full replacement body', async () => {
    const raw = stored('maxEntries: 1.5');
    await seed(raw);
    const {store, userId} = ordinaryConsole();
    const before = (await store.findByName(userId, 'memories', name))!;
    await store.update({userId, type: 'memories', canonicalName: name, expectedVersion: 1,
      expectedContentHash: before.contentHash, now: new Date(), content: before.content.replace('maxEntries: 1.5', 'maxEntries: 42')});
    manager.clearCache();
    const after = await manager.findForUpdate(name);
    expect(after?.content).toContain('maxEntries: 42');
    expect(after?.content).toContain('Original note');
  });

  it('preserves implicit eviction during projection and uses live decimal days for subsequent entries', async () => {
    const {element} = await seed(stored('retentionDays: 30'));
    const projected = projectStoredMemory({metadata: {...element.metadata}, content: ''});
    expect(projected.metadata.onFull).toBeUndefined();
    expect(element.getOnFullPolicy()).toBe('evict_oldest');
    Object.assign(element.metadata, {retentionDays: 999999});
    expect(element.getOnFullPolicy()).toBe('error');
    Object.assign(element.metadata, {retentionDays: '7'});
    expect(element.getOnFullPolicy()).toBe('evict_oldest');
    const entry = await element.addEntry('A week');
    const expected = new Date(entry.timestamp);
    expected.setDate(expected.getDate() + 7);
    expect(Math.abs(entry.expiresAt!.getTime() - expected.getTime())).toBeLessThan(1000);
    expect((await element.getEntry('first'))?.expiresAt?.toISOString()).toBe('2030-05-15T12:00:00.000Z');
    await manager.save(element);
    manager.clearCache();
    expect((await manager.findForUpdate(name))!.element.metadata.retentionDays).toBe(7);
  });

  it('checks the stored definition before assigning upgrade instructions or repairing a name', async () => {
    const raw = stored('priority: 0');
    const target = await seed(raw);
    const read = jest.spyOn(manager, 'findForUpdate').mockResolvedValueOnce(target);
    const context = {memoryManager: manager, getManagerForType: () => manager, ensureInitialized: async () => undefined};
    const original = target.element.instructions;
    await expect(upgradeElement(context as never, {name, type: ElementType.MEMORY, instructions_override: 'Replacement'}))
      .rejects.toThrow('priority');
    expect(read).toHaveBeenCalledWith(name);
    expect(target.element.instructions).toBe(original);
    const backup = 'notes.backup-2025-11-14-22-40-57-303';
    target.element.metadata.name = backup;
    jest.spyOn(manager, 'list').mockResolvedValueOnce([target.element]);
    const save = jest.spyOn(manager, 'save');
    expect(await manager.repairCorruptedNames()).toMatchObject({errors: 1, repaired: 0});
    expect(save).not.toHaveBeenCalled();
    expect(target.element.metadata.name).toBe(backup);
    await expect(manager.save(target.element)).rejects.toThrow('priority');
    expect(target.element.metadata.name).toBe(backup);
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
  });

  it('leaves an expired entry intact until its memory is repaired', async () => {
    const raw = stored('priority: 0').replace('2030-', '2020-');
    const notice = jest.spyOn(logger, 'warn');
    const {element} = await seed(raw);
    const cleanup = new MemoryRetentionStrategy();
    expect(cleanup.getRetainableItems(element).size).toBe(0);
    expect(notice).toHaveBeenCalledWith(expect.stringMatching(/Skipping retention.*notes.*priority/u));
    notice.mockClear();
    expect(await element.enforceRetentionPolicy()).toBe(0);
    expect(notice).not.toHaveBeenCalledWith(expect.stringMatching(/Skipping retention.*notes.*priority/u));
    notice.mockRestore();
    await expect(element.clearAll(true)).rejects.toThrow('priority');
    await expect(element.deleteEntry('first')).rejects.toThrow('priority');
    expect(() => element.removeEntry('first')).toThrow('priority');
    expect(element.getEntries().has('first')).toBe(true);
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
    Object.assign(element.metadata, {priority: 1});
    expect(cleanup.getRetainableItems(element).size).toBe(1);
    expect(await element.enforceRetentionPolicy()).toBe(1);
  });

  async function installedEnsemble(config: string) {
    const type = ElementType.ENSEMBLE;
    const ensemble = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const raw = ['---', 'name: team', 'description: Stored ensemble', 'elements: []', config, '---', 'Team notes'].join('\n');
    if (database) {
      const layer = new DatabaseStorageLayer(getTestDb(), () => tenant, type);
      await layer.writeContent(type, 'team', raw, {description: 'Stored ensemble', version: '1.0.0', author: '', tags: []});
    } else {
      const dir = path.join(env.portfolioDir, 'ensembles');
      await mkdir(dir, {recursive: true});
      await writeFile(path.join(dir, 'team.md'), raw);
    }
    const read = async () => {
      ensemble.clearCache();
      const target = await ensemble.findForUpdate('team');
      expect(target).toBeDefined();
      return target!;
    };
    const update = (metadata: object) => editElement({memoryManager: manager, getManagerForType: () => ensemble,
      ensureInitialized: async () => undefined} as never, {name: 'team', type, input: {metadata}});
    expect((await read()).content).toBe(raw);
    return {raw, read, update};
  }

  it.each(['maxNestingDepth', 'max_nesting_depth'])('keeps zero %s visible until explicitly repaired', async key => {
    const {read, update, raw} = await installedEnsemble(key + ': 0');
    expect((await read()).element.metadata).toMatchObject({maxNestingDepth: 0});
    await expect(update({description: 'Unrelated edit'})).rejects.toThrow('maxNestingDepth');
    expect((await read()).content).toBe(raw);
    await update({[key === 'maxNestingDepth' ? 'max_nesting_depth' : 'maxNestingDepth']: 2});
    const repaired = await read();
    expect(repaired.content).not.toContain('max_nesting_depth:');
    expect(repaired.content).toContain('maxNestingDepth: 2');
    expect(repaired.element.metadata).toMatchObject({maxNestingDepth: 2});
  });

  it.each([
    ['resource_limits', 'max_memory_mb', 'resourceLimits', 'maxMemoryMb'],
    ['resourceLimits', 'maxMemoryMb', 'resource_limits', 'max_memory_mb'],
    ['resource_limits', 'max_execution_time_ms', 'resourceLimits', 'maxExecutionTimeMs'],
    ['resourceLimits', 'maxExecutionTimeMs', 'resource_limits', 'max_execution_time_ms'],
  ])('repairs %s.%s through %s.%s while retaining the active sibling', async (container, leaf, next, replacement) => {
    const key = leaf.includes('_') ? replacement : leaf;
    const {read, update, raw} = await installedEnsemble(container + ':\n  ' + leaf + ': -2\n  maxActiveElements: 3');
    expect((await read()).element.metadata).toMatchObject({resourceLimits: {[key]: -2, maxActiveElements: 3}});
    await expect(update({description: 'Unrelated edit'})).rejects.toThrow(key);
    expect((await read()).content).toBe(raw);
    await update({[next]: {[replacement]: 64}});
    const repaired = await read();
    expect(repaired.element.metadata).toMatchObject({resourceLimits: {[key]: 64, maxActiveElements: 3}});
    expect(repaired.content).not.toContain('resource_limits:');
    expect(repaired.content).not.toContain(': -2');
    expect(repaired.content).toContain(key + ': 64');
  });

  it.each(['max_execution_time_ms', 'memoryMB', 'maxConcurrent'])('refuses raw and direct %s before projection', async key => {
    const {read, raw} = await installedEnsemble('maxNestingDepth: 3');
    const owner = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.ENSEMBLE);
    const target = await read();
    const invalid = raw.replace('elements: []', 'elements: []\nresourceLimits: {' + key + ': 0}');
    await expect(owner.writeOrdinaryDefinitionContent(invalid, {kind: 'replace', target})).rejects.toThrow();
    expect((await read()).content).toBe(raw);
    Object.assign(target.element.metadata, {resourceLimits: {[key]: -4}});
    await expect(owner.save(target.element, target.path)).rejects.toThrow();
    expect((await read()).content).toBe(raw);
  });

  it.each(['max_execution_time_ms', 'memoryMB'])('loads stored fallback %s and identifies retained invalid limits', async key => {
    const {read, raw} = await installedEnsemble('maxNestingDepth: 3');
    const owner = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.ENSEMBLE);
    const fallback = raw.replace('elements: []', 'elements: []\nresourceLimits: {' + key + ': 0}');
    await owner.validateDefinitionRequest(fallback, {kind: 'create'}, 'stored');
    await owner.writeDefinitionContent(fallback, {kind: 'replace', target: await read()});
    expect((await read()).content).toBe(fallback);
    const write = {kind: 'replace' as const, target: await read()};
    const invalid = fallback.replace(key + ': 0', 'max_memory_mb: -7');
    await expect(owner.prepareDefinitionImport(invalid, write, true)).rejects.toThrow(/team.*maxMemoryMb/iu);
  });

  it('rejects contradictory depth aliases before changing either stored field', async () => {
    const {read, update, raw} = await installedEnsemble('maxNestingDepth: 3');
    await expect(update({maxNestingDepth: 2, max_nesting_depth: 4})).rejects.toThrow();
    expect((await read()).content).toBe(raw);
  });

  it.each(['privacy_level', 'privacyLevel', 'on_full', 'onFull', 'retentionDays', 'storageBackend', 'storage_backend'])(
    'keeps a cold valid document intact after refusal of %s', async spelling => {
      const raw = stored('maxEntries: 23');
      await seed(raw);
      const write = jest.spyOn(manager, 'save');
      await expect(edit({[spelling]: 'bad-value'})).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
      expect((await manager.findForUpdate(name))?.content).toBe(raw);
      manager.clearCache();
      expect((await manager.findForUpdate(name))?.content).toBe(raw);
    });

  it.each(['flat', 'wrapped', 'markdown'])('keeps unchanged %s source bytes through portable publication', async shape => {
    const fields = 'name: notes\ndescription: "Unchanged source" # comment\nretentionDays: 30\n';
    const sources = {
      flat: fields + 'entries: []\n',
      wrapped: 'metadata:\n' + fields.trimEnd().split('\n').map(field => '  ' + field).join('\n') + '\nentries: []\n',
      markdown: '---\n' + fields + 'entries: []\n---\n',
    };
    const raw = sources[shape as keyof typeof sources];
    const plan = await manager.prepareDefinitionImport(raw, {kind: 'create', path: 'notes.yaml'}, true);
    expect(plan.storageBytes).toBe(Buffer.byteLength(raw));
    const result = await plan.publish();
    expect(result.content).toBe(raw);
    manager.clearCache();
    const target = await manager.findForUpdate(name);
    expect(target?.content).toBe(raw);
    await manager.writeDefinitionContent(raw, {kind: 'replace', target: target!});
    manager.clearCache();
    expect((await manager.findForUpdate(name))?.content).toBe(raw);
  });

  it.each([
    ['privacy_level', 'privacyLevel', 'sensitive'],
    ['privacyLevel', 'privacy_level', 'sensitive'],
    ['on_full', 'onFull', 'evict_oldest'],
    ['onFull', 'on_full', 'evict_oldest'],
    ['storageBackend', 'storage_backend', 'sqlite'],
    ['storage_backend', 'storageBackend', 'indexed'],
  ])('edits a stored %s via %s without leaving a shadowed spelling', async (oldKey, key, value) => {
    const raw = stored(oldKey + ': unknown\nretention_policy: {default: "30 days", by_tag: {work: "1y"}}');
    await seed(raw);
    await edit({[key]: value});
    manager.clearCache();
    const target = await manager.findForUpdate(name);
    const written = yaml.load(target!.content) as {metadata: Record<string, unknown>};
    const canonical = key.includes('_') ? oldKey : key;
    const alias = key.includes('_') ? key : oldKey;
    expect(written.metadata[canonical]).toBe(value);
    expect(written.metadata).not.toHaveProperty(alias);
    expect(written.metadata.retention_policy).toEqual({default: '30 days', by_tag: {work: '1y'}});
    expect(target?.element.metadata).toMatchObject({[canonical]: value});
  });

  it.each([
    ['maxEntries', 0], ['maxEntries', 1001], ['privacyLevel', 'unknown'], ['onFull', 'unknown'],
    ['storageBackend', 'unknown'], ['priority', 100], ['retentionDays', '3d'],
  ] as const)('rejects manual %s=%p on a new element without allocating storage', async (key, value) => {
    await expect(manager.create({name, description: 'Manual input', [key]: value})).rejects.toThrow(key);
    manager.clearCache();
    expect(await manager.findForUpdate(name)).toBeUndefined();
    const valid = await manager.create({name, description: 'Valid replacement'});
    expect((await manager.findForUpdate(name))?.element.id).toBe(valid.id);
  });

  it.each([
    ['retentionDays: ""', 999999], ['retentionDays: "+NaN"', 999999],
    ['retentionDays: "-nAn"', 999999], ['retentionDays: "0007"', 7],
    ['retentionDays: 5\nretention_policy: {default: 0}', 5],
    ['retentionDays: 5\nretention_policy: {default: "0 days"}', 999999],
    ['retention_policy: {default: "30"}', 999999],
    ['retention_policy: {default: "perpetual"}', 999999],
    ['retention_policy: {default: "365 days"}', 365],
  ] as const)('retains entry dates and implicit eviction for %s', async (config, days) => {
    const existing = await seed(stored(config));
    expect(existing.element.getOnFullPolicy()).toBe(days === 999999 ? 'error' : 'evict_oldest');
    const added = await existing.element.addEntry('New note');
    const expiry = new Date(added.timestamp);
    expiry.setDate(expiry.getDate() + days);
    expect(Math.abs(added.expiresAt!.getTime() - expiry.getTime())).toBeLessThan(1000);
    await manager.save(existing.element);
    manager.clearCache();
    const fresh = (await manager.findForUpdate(name))!.element;
    expect(fresh.getOnFullPolicy()).toBe(existing.element.getOnFullPolicy());
    expect((await fresh.getEntry('first'))?.expiresAt?.toISOString()).toBe('2030-05-15T12:00:00.000Z');
    expect((await fresh.getEntry(added.id))?.expiresAt).toEqual(added.expiresAt);
  });

  it('rejects bad declarations before storage and keeps the prior entries', async () => {
    const name = 'Value admission';
    const description = 'A memory with one existing entry';
    const memory = await manager.create({name, description, content: 'First entry'});
    const before = await manager.findForUpdate(name);
    expect(before?.content).toContain('First entry');
    for (const patch of [
      {maxEntries: 0}, {maxEntries: 1.5}, {maxEntries: Number.NaN}, {maxEntries: Infinity},
      {privacyLevel: 'unknown'}, {retentionDays: 0}, {retentionDays: '30d'}, {retentionDays: Number.NaN},
      {retention_policy: {default: '1y'}}, {onFull: 'remove'}, {priority: 100}, {storageBackend: 'unknown'},
    ]) {
      const field = Object.keys(patch)[0];
      await expect(manager.create({name: 'Rejected', description, ...patch} as never)).rejects.toThrow(new RegExp(field, 'iu'));
      const candidate = memory.createPersistenceCandidate();
      Object.assign(candidate.metadata, patch);
      await expect(manager.save(candidate)).rejects.toThrow(new RegExp(field, 'iu'));
    }
    manager.clearCache();
    expect(await manager.findByName('Rejected')).toBeFalsy();
    expect((await manager.findForUpdate(name))?.content).toEqual(before?.content);
  });

  it.each([
    ['maxEntries: 1.5', 'maxEntries'],
    ['maxEntries: "not a number"', 'maxEntries'],
    ['maxEntries: -.inf', 'maxEntries'],
    ['retentionDays: "0"', 'retentionDays'],
    ['retentionDays: "  "', 'retentionDays'],
    ['retentionDays: .inf', 'retentionDays'],
    ['priority: 0', 'priority'],
    ['priority: 100', 'priority'],
    ['maxEntries: -1', 'maxEntries'],
    ['retentionDays: "1e2"', 'retentionDays'],
    ['retentionDays: "-1"', 'retentionDays'],
    ['priority: .nan', 'priority'],
    ['storage_backend: unsupported', 'storageBackend'],
  ])('refuses a portable replacement with %s before changing the target', async (config, field) => {
    const raw = stored('maxEntries: 20');
    const target = await seed(raw);
    const source = stored(config).replace('Original note', 'Unpublished note');
    await expect(manager.prepareDefinitionImport(source, {kind: 'replace', target}, true))
      .rejects.toThrow(new RegExp(field, 'iu'));
    manager.clearCache();
    const unchanged = await manager.findForUpdate(name);
    expect(unchanged?.content).toBe(raw);
    expect(unchanged?.element.metadata.maxEntries).toBe(20);
    expect((await unchanged?.element.getEntry('first'))?.content).toBe('Original note');
  });

  it.each(['flat', 'wrapped'])('corrects %s portable source and only its matching mirrors', async shape => {
    const [header, entries] = stored([
      'maxEntries: .nan',
      'privacy_level: unknown',
      'retentionDays: "30"',
      'retention_policy: {by_tag: {work: "1y"}}',
    ].join('\n')).split('entries:');
    const fields = shape === 'flat' ? header : 'metadata:\n' +
      header.trimEnd().split('\n').map(line => '  ' + line).join('\n') + '\n';
    const source = fields + 'extensions:\n' +
      '  maxEntries: .nan\n  privacyLevel: unknown\n  retentionDays: "30"\n' +
      '  custom: {maxEntries: 0, retentionDays: "30d"}\nentries:' + entries;
    const prepared = await manager.prepareDefinitionImport(source, {kind: 'create', path: 'notes.yaml'}, true);
    const published = await prepared.publish();
    expect(prepared.storageBytes).toBe(Buffer.byteLength(published.content));
    const decoded = yaml.load(published.content) as Record<string, unknown>;
    expect(shape === 'flat' ? decoded : decoded.metadata).toMatchObject({
      maxEntries: 1000,
      privacy_level: 'private',
      retentionDays: 30,
      retention_policy: {by_tag: {work: '1y'}},
    });
    expect(decoded.extensions).toEqual({
      maxEntries: 1000,
      privacyLevel: 'private',
      retentionDays: 30,
      custom: {maxEntries: 0, retentionDays: '30d'},
    });
    manager.clearCache();
    const reread = await manager.findForUpdate(name);
    expect(reread?.content).toBe(published.content);
    expect(reread?.element.metadata).toMatchObject({maxEntries: 1000, privacyLevel: 'private', retentionDays: 30});
    expect((await reread?.element.getEntry('first'))?.content).toBe('Original note');
  });

  it('updates edited mirrors while preserving independently authored extension fields', async () => {
    const raw = stored('maxEntries: 10\non_full: error\nextensions: {maxEntries: 10, onFull: error, custom: keep, searchable: false}');
    await seed(raw);
    await edit({on_full: 'evict_oldest', maxEntries: 20});
    manager.clearCache();
    const target = await manager.findForUpdate(name);
    expect(yaml.load(target!.content)).toMatchObject({
      metadata: {maxEntries: 20, onFull: 'evict_oldest'},
      extensions: {maxEntries: 20, onFull: 'evict_oldest', custom: 'keep', searchable: false},
    });
  });

  it('publishes and reports the corrected portable bytes exactly once', async () => {
    const source = 'name: Legacy Limit\ndescription: Stored configuration\nmaxEntries: 0\nprivacy_level: unknown\nretentionDays: "30"\nentries: []\n';
    const prepared = await manager.prepareDefinitionImport(source, {kind: 'create', path: 'legacy-limit.yaml'}, true);
    const published = await prepared.publish();
    expect(prepared.storageBytes).toBe(Buffer.byteLength(published.content));
    expect(published.content).toContain('maxEntries: 1000');
    expect(published.content).toContain('privacy_level: private');
    expect(published.content).toContain('retentionDays: 30');
    manager.clearCache();
    const observed = await manager.findForUpdate('Legacy Limit');
    expect(observed?.content).toBe(published.content);
    expect(observed?.element.metadata).toMatchObject({maxEntries: 1000, privacyLevel: 'private', retentionDays: 30});
  });
});
