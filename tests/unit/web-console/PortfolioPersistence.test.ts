import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealManagerSuite } from '../../helpers/di-mocks.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { CONSOLE_PORTFOLIO_ELEMENT_TYPES, PortfolioElementRenameUnsupportedError, PortfolioElementVersionConflictError } from '../../../src/web-console/stores/IPortfolioElementStore.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-09-28T00:00:00Z');
const directories: string[] = [];
const disposables: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
  jest.restoreAllMocks();
  for (const manager of disposables.splice(0)) await manager.dispose();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(existingDirectory?: string) {
  const directory = existingDirectory ?? fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-persistence-'));
  if (!existingDirectory) directories.push(directory);
  const suite = createRealManagerSuite(directory);
  const managers = { personas: suite.personaManager, skills: suite.skillManager, templates: suite.templateManager,
    agents: suite.agentManager, memories: suite.memoryManager, ensembles: suite.ensembleManager };
  disposables.push(...Object.values(managers));
  return { directory, managers, store: new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: () => USER_ID }) };
}

describe.each(CONSOLE_PORTFOLIO_ELEMENT_TYPES)('portfolio persistence: %s', type => {
  const input = { userId: USER_ID, type, name: 'persistence-example', displayName: 'persistence-example',
    metadata: { description: 'Persistence example', goal: 'Assist carefully', elements: [], instructions: 'Apply careful review.' },
    tags: ['original'], content: 'Original reference body', now: NOW };

  it('shows the authored description and updated tags from the index after a write and an edit', async () => {
    const { store, managers } = fixture();
    const created = await store.create(input);
    const manager = managers[type];
    manager.clearCache();
    const fullList = jest.spyOn(manager, 'listReport');
    const summary = await store.summarizeByUser(USER_ID, { type, tag: 'ORIGINAL' });
    expect(summary).toMatchObject({ complete: true, failures: [], items: [{
      type, name: input.name, description: input.metadata.description, tags: input.tags,
      validationStatus: 'unknown', updatedAt: expect.any(Date),
    }] });
    expect(fullList).not.toHaveBeenCalled();
    expect(summary.items[0]).not.toHaveProperty('metadata');
    expect(summary.items[0]).not.toHaveProperty('content');
    const updated = await store.update({ userId: USER_ID, type, canonicalName: created.canonicalName,
      expectedVersion: created.version, expectedContentHash: created.contentHash, now: NOW,
      metadata: { ...created.metadata, description: 'Fresh description' }, tags: ['edited'] });
    expect(updated).not.toBeNull();
    expect((await store.summarizeByUser(USER_ID, { type, tag: 'edited' })).items)
      .toMatchObject([{ description: 'Fresh description', tags: ['edited'] }]);
  });

  it.each(['Renamed Element', null])('refuses rename to %s atomically while ordinary edits still work', async displayName => {
    const { store, managers } = fixture();
    const created = await store.create({ ...input, name: 'original-name', displayName: 'Original Name' });
    const before = await store.findByName(USER_ID, type, created.canonicalName);
    const rawBefore = (await managers[type].findForUpdate(created.canonicalName))?.content;
    const allBefore = await store.listByUser(USER_ID);
    await expect(store.update({ userId: USER_ID, type, canonicalName: created.canonicalName,
      expectedContentHash: created.contentHash, displayName, tags: ['should-not-write'], now: NOW,
    })).rejects.toBeInstanceOf(PortfolioElementRenameUnsupportedError);
    expect(await store.findByName(USER_ID, type, created.canonicalName)).toMatchObject({
      name: before!.name, content: before!.content, contentHash: before!.contentHash, tags: before!.tags });
    expect((await managers[type].findForUpdate(created.canonicalName))?.content).toBe(rawBefore);
    const allAfter = await store.listByUser(USER_ID);
    expect(allAfter.complete).toBe(true);
    expect(allAfter.items.map(item => item.name)).toEqual(allBefore.items.map(item => item.name));
    expect(await store.findByName(USER_ID, type, 'renamed-element')).toBeNull();
    const updated = await store.update({ userId: USER_ID, type, canonicalName: created.canonicalName,
      expectedContentHash: before!.contentHash, tags: ['ordinary-edit'], now: NOW });
    expect(updated?.tags).toEqual(['ordinary-edit']);
  });

  it('honors exclusive create when another writer wins after the existence check', async () => {
    const { store, managers, directory } = fixture();
    // A separate lock owner models a writer outside this process's name mutex.
    const winner = fixture(directory).store;
    const manager = managers[type];
    const original = manager.save.bind(manager);
    jest.spyOn(manager, 'save').mockImplementationOnce(async (...args) => {
      await winner.create({ ...input, tags: ['winner'] });
      return original(...args);
    });
    await expect(store.create(input)).rejects.toThrow(/already exists/i);
    expect((await store.findByName(USER_ID, type, input.name))?.tags).toEqual(['winner']);
  });

});

it('lists mixed imported definitions from a single summary per type, without reading details', async () => {
  const { directory, managers, store } = fixture();
  const long = 'Résumé '.repeat(40) + 'end';
  const summaries = CONSOLE_PORTFOLIO_ELEMENT_TYPES.map(type => {
    const dir = path.join(directory, type);
    fs.mkdirSync(dir, { recursive: true });
    const header = `name: ${type}\nmetadata:\n  description: |-\n    ${long}\n    ${type}\n`;
    const raw = type === 'agents' ? header + 'goal: Assist carefully\n' : `---\n${header}---\nPrivate body\n`;
    fs.writeFileSync(path.join(dir, type === 'memories' ? 'example.yaml' : 'example.md'), raw);
    return jest.spyOn(managers[type], 'summaryReport');
  });
  const details = jest.spyOn(store, 'findByName');
  const validated = jest.spyOn(store, 'listByUser');
  const report = await store.summarizeByUser(USER_ID);
  expect(report.complete).toBe(true);
  expect(report.items).toHaveLength(CONSOLE_PORTFOLIO_ELEMENT_TYPES.length);
  for (const type of CONSOLE_PORTFOLIO_ELEMENT_TYPES) {
    expect(report.items).toContainEqual(expect.objectContaining({ type, description: `${long} ${type}` }));
  }
  expect(JSON.stringify(report.items)).not.toContain('Private body');
  for (const summary of summaries) expect(summary).toHaveBeenCalledTimes(1);
  expect(details).not.toHaveBeenCalled();
  expect(validated).not.toHaveBeenCalled();
});

it('lists the logical memory name without changing the stored spelling or loading a definition', async () => {
  const { directory, managers, store } = fixture();
  const dir = path.join(directory, 'memories');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'legacy.yaml'), 'metadata: {name: "R&D", description: Research notes}\nentries: []\n');
  const load = jest.spyOn(managers.memories, 'load');
  const report = await store.summarizeByUser(USER_ID, { type: 'memories' });
  expect(report).toMatchObject({ complete: true, failures: [], items: [{
    name: 'RD', canonicalName: 'rd', displayName: 'R&D', description: 'Research notes',
  }] });
  expect((await managers.memories.summaryReport()).items).toMatchObject([{ name: 'R&D' }]);
  expect(load).not.toHaveBeenCalled();
});

it('reports an invalid memory name without exposing its card or dropping a readable neighbor', async () => {
  const { directory, store } = fixture();
  const dir = path.join(directory, 'memories');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bad.yaml'), 'metadata: {name: "!!!", description: Private notes}\nentries: []\n');
  fs.writeFileSync(path.join(dir, 'good.yaml'), 'metadata: {name: Good}\nentries: []\n');
  const report = await store.summarizeByUser(USER_ID, { type: 'memories' });
  expect(report).toMatchObject({ complete: false, items: [{ name: 'Good' }], failures: [{ reference: 'bad.yaml' }] });
  expect(report.failures[0].error.failures[0].reason).toBe('name has an invalid field value');
  expect(JSON.stringify(report)).not.toContain('Private notes');
});

it('refuses an indexed row belonging to a different user', async () => {
  const { managers, store } = fixture();
  jest.spyOn(managers.memories, 'summaryReport').mockResolvedValue({ complete: true, failures: [], items: [{
    filePath: 'foreign.yaml', name: 'Foreign', description: 'Other owner', version: '1.0.0',
    userId: '00000000-0000-4000-8000-000000000002', tags: [], author: '', mtimeMs: 1, sizeBytes: 1,
  }] });
  await expect(store.summarizeByUser(USER_ID, { type: 'memories' })).rejects.toThrow('index owner');
});

it('excludes a file rejected by the loader even when the lightweight index accepted it', async () => {
  const { directory, managers, store } = fixture();
  const file = path.join(directory, 'skills', 'bad.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '---\nname: Example\ndescription: [secret]\n---\nBody');
  const manager = managers.skills;
  expect((await manager.listReport()).complete).toBe(false);
  expect(manager.getInvalidElements()).toContainEqual(expect.objectContaining({
    filePath: 'bad.md', clientSafeReason: 'description has an invalid field value',
  }));
  const report = await store.summarizeByUser(USER_ID, { type: 'skills' });
  expect(report).toMatchObject({ complete: false, items: [], failures: [{ reference: 'bad.md' }] });
  expect(report.failures[0].error.failures[0].reason).toBe('description has an invalid field value');
  expect(JSON.stringify(report)).not.toContain('secret');
  fs.writeFileSync(file, '---\nname: Example\ndescription: Repaired file\n---\nBody');
  manager['storageLayer'].invalidate();
  expect(await store.summarizeByUser(USER_ID, { type: 'skills' })).toMatchObject({
    complete: true, failures: [], items: [{ description: 'Repaired file' }],
  });
});

it('preserves indexed survivors and failure evidence in filtered browsing without exposing bodies', async () => {
  const { directory, store } = fixture();
  const dir = path.join(directory, 'skills');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'wrapped.md'), [
    '---', 'name: Wrapped', 'description: "  "', 'metadata:', '  description: |',
    '    Imported café', '    notes', 'author: Reviewer', 'category: Code', 'version: 2.1.0',
    'tags: [review]', '---', 'Private instructions',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'broken.md'), '---\nname: [broken\n---\nPrivate content');
  const report = await store.summarizeByUser(USER_ID, { type: 'skills', tag: 'REVIEW' });
  expect(report).toMatchObject({ complete: false, failures: [{ reference: 'broken.md' }], items: [{
    name: 'Wrapped', description: 'Imported café notes', author: 'Reviewer', category: 'Code', elementVersion: '2.1.0',
  }] });
  expect(JSON.stringify(report.items)).not.toContain('Private');
});

it('preserves a skill reference body through console import and save', async () => {
  const { store } = fixture();
  const created = await store.create({ userId: USER_ID, type: 'skills', name: 'reference-example', displayName: null,
    metadata: { description: 'Reference example', instructions: 'Review carefully.' }, content: 'My original reference', tags: [], now: NOW });
  expect(created.content.trim()).toBe('My original reference');
  const updated = await store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'My edited reference', now: NOW });
  expect(updated?.content.trim()).toBe('My edited reference');
  expect((await store.findByName(USER_ID, 'skills', created.canonicalName))?.content.trim()).toBe('My edited reference');
});

it('refuses an explicitly empty procedure on a v2 skill with reference content', async () => {
  const { store } = fixture();
  await expect(store.create({ userId: USER_ID, type: 'skills', name: 'body-only', displayName: null,
    metadata: { description: 'Body-only skill', format_version: 'v2', instructions: '' },
    content: 'Reference without directives', tags: [], now: NOW })).rejects.toMatchObject({
      code: 'element_request_invalid', issues: [{message: 'Skill instructions cannot be empty'}],
    });
});

it('promotes a legacy v2 skill body when instructions are absent', async () => {
  const { directory, managers, store } = fixture();
  fs.mkdirSync(path.join(directory, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'skills', 'legacy-v2.md'),
    '---\nname: legacy-v2\ndescription: Legacy v2 skill\nformat_version: v2\n---\n\nReview this request carefully.');
  const loaded = await managers.skills.load('legacy-v2.md');
  expect(loaded.instructions.trim()).toBe('Review this request carefully.');
  expect((await store.findByName(USER_ID, 'skills', 'legacy-v2'))?.validationStatus).toBe('valid');
});


it('preserves projection hash preconditions for skill updates and deletes', async () => {
  const { store } = fixture();
  const created = await store.create({ userId: USER_ID, type: 'skills', name: 'hash-guard', displayName: null,
    metadata: { description: 'Hash guard', instructions: 'Review carefully.' }, content: 'Original reference', tags: [], now: NOW });
  const updated = await store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'Edited reference', now: NOW });
  expect(updated?.contentHash).not.toBe(created.contentHash);
  expect(await store.findByName(USER_ID, 'skills', created.canonicalName)).toEqual(updated);
  await expect(store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'Stale edit', now: NOW })).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
  await expect(store.delete({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, now: NOW })).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
  expect(await store.findByName(USER_ID, 'skills', created.canonicalName)).toEqual(updated);
  await expect(store.delete({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: updated!.contentHash, now: NOW })).resolves.toBeTruthy();
});

it('does not recreate a skill deleted after lookup and before the locked save', async () => {
  const { store, managers, directory } = fixture();
  const created = await store.create({ userId: USER_ID, type: 'skills', name: 'deleted-skill', displayName: null,
    metadata: { description: 'Deleted skill', instructions: 'Review carefully.' }, content: 'Original reference', tags: [], now: NOW });
  const save = managers.skills.save.bind(managers.skills);
  jest.spyOn(managers.skills, 'save').mockImplementationOnce(async (...args) => {
    expect(args[2]).toEqual({ updateOnly: true, onPublished: expect.any(Function), expectedFileSnapshot: {
      dev: expect.any(Number), ino: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    } });
    await managers.skills.delete(args[1]);
    return save(...args);
  });
  await expect(store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'Edited reference', now: NOW })).resolves.toBeNull();
  expect(fs.existsSync(path.join(directory, 'skills', 'deleted-skill.md'))).toBe(false);
  expect(await store.findByName(USER_ID, 'skills', created.canonicalName)).toBeNull();
});

it('preserves a same-path recreation against a stale guarded update', async () => {
  const { store, managers, directory } = fixture();
  const input = { userId: USER_ID, type: 'skills' as const, name: 'recreated-skill', displayName: null,
    metadata: { description: 'Recreated skill', instructions: 'Review carefully.' },
    content: 'Original reference', tags: [], now: NOW };
  const created = await store.create(input);
  const save = managers.skills.save.bind(managers.skills);
  jest.spyOn(managers.skills, 'save').mockImplementationOnce(async (...args) => {
    await managers.skills.delete(args[1]);
    await store.create({ ...input, content: 'Replacement reference' });
    expect(fs.readFileSync(path.join(directory, 'skills', args[1]), 'utf8')).toContain('Replacement reference');
    return save(...args);
  });
  await expect(store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'Stale update', now: NOW })).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
  expect(fs.readdirSync(path.join(directory, 'skills')).filter(file => file.endsWith('.md'))).toEqual(['recreated-skill.md']);
  const raw = fs.readFileSync(path.join(directory, 'skills', 'recreated-skill.md'), 'utf8');
  expect(raw).not.toContain('Stale update');
  expect(raw).toContain('Replacement reference');
  expect((await store.listByUser(USER_ID, { type: 'skills' })).items).toHaveLength(1);
});

it.each([['one', 'two'], ['alpha', 'alternate']])('lists same-name files %s and %s distinctly without a second storage resolution', async (first, second) => {
  const { directory, managers, store } = fixture();
  fs.mkdirSync(path.join(directory, 'personas'), {recursive: true});
  for (const tag of [first, second]) fs.writeFileSync(path.join(directory, 'personas', `${tag}.md`),
    `---\nname: Alpha\ndescription: Same name fixture\ntags: [${tag}]\n---\nBody ${tag}`);
  const guarded = jest.spyOn(managers.personas, 'findForUpdate');
  const report = await store.listByUser(USER_ID, {type: 'personas'});
  expect(report.failures).toEqual([]);
  expect(report.items.map(item => item.tags).sort()).toEqual([[first], [second]].sort());
  expect(report.items.every(item => item.contentHash === undefined)).toBe(true);
  expect(guarded).not.toHaveBeenCalled();
});

it('keeps a readable non-skill summary when storage becomes unreadable after discovery', async () => {
  const {store, managers, directory} = fixture();
  const manager = managers.personas;
  const element = await manager.importElement('---\nname: Available\ndescription: Fixture\n---\nBody');
  await manager.save(element, 'available.md');
  const report = await manager.listReport();
  fs.unlinkSync(path.join(directory, 'personas', 'available.md'));
  jest.spyOn(manager, 'listReport').mockResolvedValue(report);
  const listed = await store.listByUser(USER_ID, {type: 'personas'});
  expect(listed.complete).toBe(true);
  expect(listed.items).toMatchObject([{name: 'Available'}]);
  expect(listed.failures).toEqual([]);
});
