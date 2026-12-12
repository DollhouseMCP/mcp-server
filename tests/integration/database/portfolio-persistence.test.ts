import { elements } from '../../../src/database/schema/elements.js';
import type { IWritableStorageLayer } from '../../../src/storage/IStorageLayer.js';
import { eq } from 'drizzle-orm';
import { withUserContext, withUserRead } from '../../../src/database/rls.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';
import { beforeAll, afterAll, afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealManagerSuite } from '../../helpers/di-mocks.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { CONSOLE_PORTFOLIO_ELEMENT_TYPES, PortfolioElementRenameUnsupportedError, PortfolioElementVersionConflictError } from '../../../src/web-console/stores/IPortfolioElementStore.js';

let USER_ID: string;
beforeAll(async () => { USER_ID = await ensureTestUser(); });
afterAll(async () => { await closeTestDb(); });
const NOW = new Date('2026-09-28T00:00:00Z');
const directories: string[] = [];
const disposables: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
  jest.restoreAllMocks();
  for (const manager of disposables.splice(0)) await manager.dispose();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  await cleanupAllTestData();
});

function fixture(backend = 'database') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-persistence-'));
  directories.push(directory);
  const factory = new DatabaseStorageLayerFactory(getTestDb(), () => USER_ID);
  const storageLayers = new Map<string, IWritableStorageLayer>();
  const suite = createRealManagerSuite(directory, backend === 'file' ? undefined : { storageLayerFactory: {
    createForElement(elementType, fileOptions) {
      const storage = factory.createForElement(elementType, fileOptions) as IWritableStorageLayer;
      storageLayers.set(elementType, storage);
      return storage;
    },
  } });
  const managers = { personas: suite.personaManager, skills: suite.skillManager, templates: suite.templateManager,
    agents: suite.agentManager, memories: suite.memoryManager, ensembles: suite.ensembleManager };
  disposables.push(...Object.values(managers));
  return { directory, managers, storageLayers, store: new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: () => USER_ID }) };
}

describe.each(CONSOLE_PORTFOLIO_ELEMENT_TYPES)('PostgreSQL portfolio persistence: %s', type => {
  const input = { get userId() { return USER_ID; }, type, name: 'persistence-example', displayName: 'persistence-example',
    metadata: { description: 'Persistence example', goal: 'Assist carefully', elements: [], instructions: 'Apply careful review.' },
    tags: ['original'], content: 'Original reference body', now: NOW };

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
    const { store, managers } = fixture();
    // A separate lock owner models another process competing at the unique index.
    const winner = fixture().store;
    const manager = managers[type];
    const publisher = (manager as any)._persister;
  const original = publisher.saveAndCache.bind(publisher);
    jest.spyOn(publisher, 'saveAndCache').mockImplementationOnce(async (...args) => {
      await winner.create({ ...input, tags: ['winner'] });
      return original(...args);
    });
    await expect(store.create(input)).rejects.toThrow(/already exists/i);
    expect((await store.findByName(USER_ID, type, input.name))?.tags).toEqual(['winner']);
  });

  it('deletes the resolved definition through the console projection', async () => {
    const { store } = fixture();
    const created = await store.create(input);
    await expect(store.delete({ userId: USER_ID, type, canonicalName: created.canonicalName,
      expectedVersion: created.version, expectedContentHash: created.contentHash, now: NOW,
    })).resolves.toMatchObject({ name: created.name });
    await expect(store.findByName(USER_ID, type, created.canonicalName)).resolves.toBeNull();
  });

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

it.each([false, true])('does not insert or overwrite a replacement after deletion (recreate=%s)', async recreate => {
  const { store, storageLayers } = fixture();
  const created = await store.create({ userId: USER_ID, type: 'skills', name: 'identity-guard', displayName: null,
    metadata: { description: 'Identity guard', instructions: 'Review carefully.' }, content: 'Original reference', tags: [], now: NOW });
  const storage = storageLayers.get('skills')!;
  const identity = await storage.resolveContentIdentity('skills', created.name);
  expect(identity).toBeDefined();
  const write = storage.writeContent.bind(storage);
  let replacementId: string | undefined;
  jest.spyOn(storage, 'writeContent').mockImplementationOnce(async (type, name, content, metadata, options) => {
    expect(options?.expectedIdentity).toEqual(identity);
    await storage.deleteContentByIdentity(type, identity!.id);
    if (recreate) replacementId = await write(type, name, content.replace('Edited reference', 'Replacement reference'),
      { ...metadata, tags: ['replacement'] }, { exclusive: true });
    return write(type, name, content, metadata, options);
  });
  await expect(store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'Edited reference', now: NOW })).resolves.toBeNull();
  const rows = await withUserRead(getTestDb(), USER_ID, tx => tx.select().from(elements).where(eq(elements.name, created.name)));
  expect(rows).toHaveLength(recreate ? 1 : 0);
  if (recreate) {
    expect(rows[0].id).toBe(replacementId);
    expect(rows[0].id).not.toBe(identity!.id);
    expect(rows[0].rawContent).toContain('Replacement reference');
    expect(rows[0].rawContent).not.toContain('Edited reference');
  }
});

it('keeps persisted skill identity stable across cold reads and conditional updates', async () => {
  const {store,managers}=fixture();
  let clock=NOW.getTime();
  jest.spyOn(Date,'now').mockImplementation(()=>clock++);
  const created=await store.create({userId:USER_ID,type:'skills',name:'stable-projection',displayName:null,metadata:{description:'Stable projection',instructions:'Review carefully.'},content:'Original reference',tags:[],now:NOW});
  managers.skills.clearCache();
  const first=await store.findByName(USER_ID,'skills',created.canonicalName);
  managers.skills.clearCache();
  const second=await store.findByName(USER_ID,'skills',created.canonicalName);
  expect(first?.metadata.unique_id).toBe(created.metadata.unique_id);
  expect(second).toEqual(first);
  expect(first?.contentHash).toBe(created.contentHash);
  const updated = await store.update({userId:USER_ID,type:'skills',canonicalName:created.canonicalName,expectedVersion:1,expectedContentHash:first!.contentHash,content:'Edited reference',now:NOW});
  managers.skills.clearCache();
  expect((await store.findByName(USER_ID,'skills',created.canonicalName))?.contentHash).toBe(updated?.contentHash);
});

it.each(['edit', 'same-content-ABA'] as const)('preserves a DB skill %s committed after its public hash check', async race => {
  const { store, managers, storageLayers } = fixture();
  const created = await store.create({ userId: USER_ID, type: 'skills', name: 'public-cas', displayName: null,
    metadata: { description: 'Public CAS', instructions: 'Review carefully.' }, content: 'Original reference', tags: [], now: NOW });
  const storage = storageLayers.get('skills')!;
  const identity = await storage.resolveContentIdentity('skills', created.name);
  const original = await storage.readContent(identity!.id);
  let reached!: () => void;
  let release!: () => void;
  const atWrite = new Promise<void>(resolve => { reached = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  const writeDefinition = managers.skills.writeOrdinaryDefinitionContent.bind(managers.skills);
  jest.spyOn(managers.skills, 'writeOrdinaryDefinitionContent').mockImplementationOnce(async (...args) => {
    reached();
    await resumed;
    return writeDefinition(...args);
  });
  const pending = store.update({ userId: USER_ID, type: 'skills', canonicalName: created.canonicalName,
    expectedVersion: 1, expectedContentHash: created.contentHash, content: 'Generated replacement', now: NOW });
  try {
    await atWrite;
    const metadata = { author: 'integration-test-user', description: 'Public CAS', version: '1.0.0', tags: [] };
    await storage.writeContent('skills', created.name, original.replace('Original reference', 'Concurrent reference'), metadata);
    if (race === 'same-content-ABA') await storage.writeContent('skills', created.name, original, metadata);
    const accepted = await storage.readContent(identity!.id);
    expect(accepted).toContain(race === 'edit' ? 'Concurrent reference' : 'Original reference');
    release();
    await expect(pending).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
    expect(await storage.readContent(identity!.id)).toBe(accepted);
  } finally { release(); }
});


describe.each(['file', 'database'])('%s console accepted definition formats', backend => {
  it.each(['personas', 'templates'] as const)('reads, updates with the returned token, and deletes body-only %s', async type => {
    const { store, managers, storageLayers, directory } = fixture(backend);
    const raw = 'Helpful reference body';
    let name = 'body-only';
    if (backend === 'database') {
      const layer = storageLayers.get(type)!;
      const id = await layer.writeContent(type, name, raw, { author: '', version: '1.0.0', tags: [] });
      // Body-only DB hydration derives identity from its UUID reference. Match the
      // indexed name to that existing rule; this fixture does not change name policy.
      name = id;
      await withUserContext(getTestDb(), USER_ID, tx => tx.update(elements).set({ name }).where(eq(elements.id, id)));
    } else {
      fs.mkdirSync(path.join(directory, type), { recursive: true });
      fs.writeFileSync(path.join(directory, type, 'body-only.md'), raw);
    }
    const detail = await store.findByName(USER_ID, type, name);
    expect(detail?.content).toBe(raw);
    expect(await managers[type].readDefinitionContent((await managers[type].findByName(name))!)).toBe(raw);
    const updated = await store.update({ userId: USER_ID, type, canonicalName: detail!.canonicalName,
      expectedContentHash: detail!.contentHash, tags: ['edited'], now: NOW });
    expect(updated?.tags).toEqual(['edited']);
    await expect(store.delete({ userId: USER_ID, type, canonicalName: updated!.canonicalName,
      expectedContentHash: detail!.contentHash, now: NOW })).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
    await expect(store.delete({ userId: USER_ID, type, canonicalName: updated!.canonicalName,
      expectedContentHash: updated!.contentHash, now: NOW })).resolves.toBeTruthy();
    expect(await store.findByName(USER_ID, type, name)).toBeNull();
  });

  it.each(['personas', 'templates'] as const)('keeps frontmatter detail and token edits for %s', async type => {
    const { store, managers } = fixture(backend);
    const raw = '---\nname: framed\ndescription: Reference\n---\nHelpful reference body';
    await managers[type].writeDefinitionContent(raw, { kind: 'create', path: 'framed.md' });
    const detail = (await store.findByName(USER_ID, type, 'framed'))!;
    expect(detail.content).toBe('Helpful reference body');
    expect(detail.metadata.description).toBe('Reference');
    const updated = await store.update({ userId: USER_ID, type, canonicalName: detail.canonicalName,
      expectedContentHash: detail.contentHash, tags: ['edited-frame'], now: NOW });
    expect(updated?.tags).toEqual(['edited-frame']);
    await expect(store.delete({ userId: USER_ID, type, canonicalName: updated!.canonicalName,
      expectedContentHash: updated!.contentHash, now: NOW })).resolves.toBeTruthy();
  });
});


describe.each(['file', 'database'])('%s console authoring identity', backend => {
  it.each(CONSOLE_PORTFOLIO_ELEMENT_TYPES)('%s creates fresh ids and keeps them on updates', async type => {
    const { store, managers } = fixture(backend);
    const created = await store.create({userId: USER_ID, type, name: 'identity-example', displayName: 'identity-example',
      metadata: {unique_id: 'caller_id', description: 'Identity fixture', instructions: 'Follow detailed instructions', elements: [], goal: 'Assist carefully'},
      content: 'Reference material', tags: [], now: NOW});
    const before = (await managers[type].findForUpdate(created.canonicalName))!;
    expect(before.element.id).not.toBe('caller_id');
    expect(before.element.id).toMatch(type === 'personas'
      ? /^identity-example_\d{8}-\d{9}-[a-z0-9]+_.+$/
      : new RegExp(`^${type}_identity-example_\\d+$`));
    expect(before.content).toContain(`unique_id: ${before.element.id}`);
    for (const identity of [before.element.id, undefined, 'different_id']) {
      const current = (await store.findByName(USER_ID, type, created.canonicalName))!;
      const metadata = {...current.metadata, description: 'Updated identity fixture'};
      if (identity === undefined) delete metadata.unique_id;
      else metadata.unique_id = identity;
      const updated = await store.update({userId: USER_ID, type, canonicalName: created.canonicalName,
        metadata, expectedContentHash: current.contentHash, now: NOW});
      expect(updated).not.toBeNull();
      const after = (await managers[type].findForUpdate(created.canonicalName))!;
      expect(after.element.id).toBe(before.element.id);
      expect(after.content).toContain(`unique_id: ${before.element.id}`);
    }
  });
});
