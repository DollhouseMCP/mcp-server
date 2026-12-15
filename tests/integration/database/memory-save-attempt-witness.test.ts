import { BaseElementManager } from '../../../src/elements/base/BaseElementManager.js';
import { afterAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import yaml from 'js-yaml';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import path from 'node:path';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { ElementPersister } from '../../../src/elements/base/ElementPersister.js';
import { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import { MemoryUpgradeLifecycle } from '../../../src/lifecycle/MemoryUpgradeLifecycle.js';
import { PortfolioManager } from '../../../src/portfolio/PortfolioManager.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { SerializationService } from '../../../src/services/SerializationService.js';
import { ValidationRegistry } from '../../../src/services/validation/ValidationRegistry.js';
import { TriggerValidationService } from '../../../src/services/validation/TriggerValidationService.js';
import { ValidationService } from '../../../src/services/validation/ValidationService.js';
import { ElementEventDispatcher } from '../../../src/events/ElementEventDispatcher.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseMemoryStorageLayer } from '../../../src/storage/DatabaseMemoryStorageLayer.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import type { ElementSaveOptions, SaveAttemptWitness } from '../../../src/storage/IStorageLayer.js';
import { createTestMetadataService } from '../../helpers/di-mocks.js';
import { createTestStorageFactory } from '../../helpers/createTestStorageFactory.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const authoredExtensions = { custom: { values: ['one', 2, null], nested: { optional: null, enabled: true } } };
const raw = (instructions: string) => `metadata:\n  name: attempt-memory\n  description: Attempt fixture\nentries: []\ninstructions: ${instructions}\n`;

type Fixture = { user: string; manager: MemoryManager; lifecycle: MemoryUpgradeLifecycle; mutate: () => Promise<void>; read: () => Promise<string> };
async function owned(backend: string, body: (fixture: Fixture) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'memory-save-attempt-'));
  const metadata = createTestMetadataService();
  const locks = new FileLockManager();
  const files = new FileOperationsService(locks);
  const lifecycle = new MemoryUpgradeLifecycle();
  const user = await ensureTestUser();
  const factory = backend === 'database' ? new DatabaseStorageLayerFactory(getTestDb(), () => user) : createTestStorageFactory();
  const manager = new MemoryManager({ portfolioManager: new PortfolioManager(files, { baseDir: directory }),
    fileLockManager: locks, fileOperationsService: files,
    validationRegistry: new ValidationRegistry(new ValidationService(), new TriggerValidationService(), metadata),
    serializationService: new SerializationService(), metadataService: metadata,
    eventDispatcher: new ElementEventDispatcher(), storageLayerFactory: factory, memoryUpgradeLifecycle: lifecycle,
    getCurrentUserId: backend === 'database' ? () => user : undefined });
  const layer = new DatabaseMemoryStorageLayer(getTestDb(), () => user);
  const file = path.join(directory, ElementType.MEMORY, 'alternate.yaml');
  try {
    await manager.save(await manager.importElement(raw('original')), 'alternate.yaml');
    const rows = backend === 'database' ? await layer.listSummaries() : [];
    const id = rows[0]?.filePath;
    const mutate = async () => {
      if (backend === 'database') await layer.writeContent(ElementType.MEMORY, 'attempt-memory', raw('concurrent'),
        { author: '', version: '1.0.0', tags: [] });
      else await writeFile(file, raw('concurrent'));
    };
    const read = () => backend === 'database' ? layer.readContent(id!) : readFile(file, 'utf8');
    await body({ user, manager, lifecycle, mutate, read });
  } finally {
    jest.restoreAllMocks();
    // Retention is deliberately real; disposable fixtures only replace its keepalive timer.
    if (lifecycle.getSummary().failedWrites) {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'Date', 'performance', 'hrtime'] });
      try {
        await expect(lifecycle.quiesceAndDrain()).rejects.toMatchObject({ code: 'EMEMORYDRAIN' });
        expect(lifecycle.getSummary().retainedOwners).toBeGreaterThan(0);
      } finally { jest.useRealTimers(); }
    } else {
      await lifecycle.quiesceAndDrain();
      await manager.dispose();
    }
    await rm(directory, { recursive: true, force: true });
    await cleanupAllTestData();
  }
}

afterAll(closeTestDb);
it('retains a memory published before an EEXIST audit failure', () => owned('file', async ({ manager, lifecycle }) => {
  const audit = SecurityMonitor.logSecurityEvent.bind(SecurityMonitor);
  jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(event => {
    if (event.type === 'FILE_WRITTEN' && event.details.includes('published.yaml')) {
      throw Object.assign(new Error('published audit failed'), { code: 'EEXIST' });
    }
    audit(event);
  });
  const failure = await manager.writeDefinitionContent(raw('published before audit failure').replace('attempt-memory', 'published-memory'),
    { kind: 'create', path: 'published.yaml' }).catch(error => error);
  const published = (await manager.findByName('published-memory'))!;
  expect(await manager.readDefinitionContent(published)).toContain('published before audit failure');
  expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 1, retainedOwners: 1 });
  expect(failure).toMatchObject({ outcome: 'unknown', cause: { code: 'EEXIST' } });
}));

it('publishes source memory at the resolved subdirectory path', () => owned('file', async ({ manager, lifecycle }) => {
  const source = raw('resolved source').replace('attempt-memory', 'resolved-memory');
  const publish = jest.spyOn(BaseElementManager.prototype as any, 'saveDefinitionSource');
  const saved = await manager.writeDefinitionContent(source, { kind: 'create', path: 'system/./resolved-source.yaml' });
  expect(publish).toHaveBeenCalledWith(expect.anything(), 'system/resolved-source.yaml', source, expect.anything());
  expect(saved.getFilePath()).toBe('system/resolved-source.yaml');
  expect(await manager.readDefinitionContent(saved)).toBe(source);
  const cold = (await manager.findForUpdate('resolved-memory'))!;
  expect(cold.path).toBe('system/resolved-source.yaml');
  expect(cold.content).toBe(source);
  expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0 });
}));

describe.each(['file', 'database'])('%s memory save-attempt evidence', backend => {
  it('reports return hydration failure after lifecycle commit without retaining or replaying', () => owned(backend, async ({ manager, lifecycle, read }) => {
    const source = '# committed source\n' + raw('return hydration');
    const target = (await manager.findForUpdate('attempt-memory'))!;
    const host = manager as any;
    const hydrate = host.hydrateDefinitionFromContent.bind(host);
    const spy = jest.spyOn(host, 'hydrateDefinitionFromContent').mockImplementation(async (...args: any[]) => {
      if (args[2]?.captureReadSnapshot !== false) throw new Error('return hydration failed');
      return hydrate(...args);
    });
    await expect(manager.writeDefinitionContent(source, { kind: 'replace', target })).rejects.toMatchObject({
      code: 'EDEFINITIONCOMMITTED', locator: target.path,
    });
    expect(await read()).toBe(source);
    expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0 });
    spy.mockRestore();
    await lifecycle.quiesceAndDrain();
    expect(lifecycle.getSummary().state).toBe('drained');
  }));

  it('retains the exact source candidate after a real committed publication fails', () => owned(backend, async ({ manager, lifecycle, read }) => {
    const source = '# Preserve this authored comment\n' + raw('exact candidate');
    const target = (await manager.findForUpdate('attempt-memory'))!;
    jest.spyOn(manager as any, 'afterSave').mockRejectedValueOnce(new Error('post-publication failure'));
    await expect(manager.writeDefinitionContent(source, { kind: 'replace', target })).rejects.toBeDefined();
    expect(await read()).toBe(source);
    const failures = (lifecycle as unknown as { failedWrites: Map<symbol, { identity: { candidate: string } }> }).failedWrites;
    expect([...failures.values()].map(failure => failure.identity.candidate)).toEqual([source]);
  }));

  it.each(['publication', 'name'] as const)('exclusive %s refusal leaves the lifecycle writable and drainable', site => owned(backend, async ({ manager, lifecycle, read }) => {
    const original = await read();
    const save = jest.spyOn(ElementPersister.prototype as any, 'saveAndCache');
    // Hide the already-existing DB row from the name precheck to exercise the atomic insert race.
    if (site === 'publication' && backend === 'database') jest.spyOn(manager, 'nameTakenBy').mockResolvedValueOnce(undefined);
    const name = site === 'publication' && backend === 'file' ? 'different-memory' : 'attempt-memory';
    const result = await manager.writeDefinitionContent(raw('collision').replace('attempt-memory', name),
      { kind: 'create', path: 'alternate.yaml' }).catch(error => error);
    expect(result).toMatchObject({ code: 'EEXIST' });
    if (site === 'name') expect(save).not.toHaveBeenCalled();
    else expect((save.mock.calls[0]?.[3] as ElementSaveOptions)?.saveAttempt?.refusedBeforeWrite).toBe(true);
    expect(await read()).toBe(original);
    expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0 });
    await manager.writeDefinitionContent(raw('another write').replace('attempt-memory', 'another-memory'),
      { kind: 'create', path: 'another.yaml' });
    await lifecycle.quiesceAndDrain();
    expect(lifecycle.getSummary().state).toBe('drained');
  }));

  it.each(['manager', 'console'] as const)('%s metadata-only update preserves populated memory', route => owned(backend, async ({ manager, read, user }) => {
    const populated = await manager.importElement(raw('Keep all root instructions'));
    populated.importDefinitionExtensions(authoredExtensions);
    for (const content of ['first entry', 'second entry', 'third entry']) await populated.addEntry(content);
    await manager.save(populated, 'alternate.yaml');
    const before = yaml.load(await read()) as Record<string, unknown>;
    if (route === 'manager') {
      const target = (await manager.findForUpdate('attempt-memory'))!;
      target.element.metadata.description = 'Updated description';
      await manager.save(target.element, target.path, target.options);
    } else {
      const store = new ManagerBackedPortfolioElementStore({ getCurrentUserId: () => user,
        managers: { memories: manager } as any });
      await store.update({ userId: user, type: 'memories', canonicalName: 'attempt-memory',
        tags: ['updated'], now: new Date() });
    }
    const after = yaml.load(await read()) as Record<string, unknown>;
    expect(after.entries).toEqual(before.entries);
    expect(after.instructions).toBe(before.instructions);
    expect(after.extensions).toEqual(authoredExtensions);
    expect(after.metadata).toMatchObject(route === 'manager'
      ? { description: 'Updated description' } : { tags: ['updated'] });
  }));

  it.each([['create', 'flat'], ['create', 'nested'], ['update', 'flat'], ['update', 'nested']] as const)(
    'console %s preserves authored fields from %s content', (operation, form) => owned(backend, async ({ manager, user }) => {
      const store = new ManagerBackedPortfolioElementStore({ getCurrentUserId: () => user,
        managers: { memories: manager } as any });
      const name = operation === 'create' ? 'created-memory' : 'attempt-memory';
      const metadata = { name, description: 'Populated fixture' };
      const entries = ['first entry', 'second entry', 'third entry'].map((content, i) => ({
        id: `entry-${i}`, content, timestamp: new Date('2026-11-27T00:00:00.000Z'), tags: [],
        source: 'loaded', trustLevel: 'untrusted',
      }));
      const fields = { entries, instructions: 'Keep root instructions', extensions: authoredExtensions };
      const nested = { metadata, ...fields };
      if (operation === 'update') await manager.save(await manager.importElement(yaml.dump(nested)), 'alternate.yaml');
      const content = yaml.dump(form === 'flat' ? { ...metadata, ...fields } : nested);
      if (operation === 'create') {
        await store.create({ userId: user, type: 'memories', name, displayName: name, metadata,
          content, tags: ['created'], now: new Date() });
      } else {
        await store.update({ userId: user, type: 'memories', canonicalName: name,
          content, tags: ['updated'], now: new Date() });
      }
      const element = (await manager.findByName(name))!;
      const saved = yaml.load(await manager.readDefinitionContent(element)) as Record<string, unknown>;
      expect({ entries: saved.entries, instructions: saved.instructions, extensions: saved.extensions })
        .toEqual(fields);
      expect(saved.metadata).toMatchObject({ tags: [operation === 'create' ? 'created' : 'updated'] });
    }));

  it.each(['create', 'replace'] as const)('%s publishes a live memory with audit and indexed additions', kind => owned(backend, async ({manager}) => {
    const source = kind === 'create' ? raw('live').replace('attempt-memory', 'created-memory') : raw('live');
    const target = kind === 'replace' ? await manager.findForUpdate('attempt-memory') : undefined;
    const written = await manager.writeDefinitionContent(source, target
      ? {kind: 'replace', target} : {kind: 'create', path: 'created.yaml'});
    const found = await manager.findByName(written.metadata.name);
    expect(found).toBeDefined();
    for (const memory of new Set([written, found!])) {
      const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      await memory.clearAll(true);
      const cleared = events.mock.calls.some(([event]) => event.type === 'MEMORY_CLEARED' && event.severity === 'HIGH');
      for (let i = 0; i < 100; i++) await memory.addEntry(`seed index item ${i}`);
      await (memory as any).searchIndex.buildIndex(memory.getEntries());
      const entry = await memory.addEntry('roundsevenindexprobe');
      const matches = await memory.search({query: 'roundsevenindexprobe'});
      expect({appendCandidate: (memory as any).appendCandidate, cleared, indexCount: (memory as any).searchIndex.getStats().entryCount, findsEntry: matches.some(item => item.id === entry.id)})
        .toEqual({appendCandidate: false, cleared: true, indexCount: 101, findsEntry: true});
      events.mockRestore();
    }
  }));

  it('refuses a stale replacement and drains without retaining the candidate', () => owned(backend, async ({ manager, lifecycle, mutate, read }) => {
    const target = await manager.findForUpdate('attempt-memory');
    expect(target).toBeDefined();
    await mutate();
    const refusal = await manager.writeDefinitionContent(raw('replacement'), { kind: 'replace', target: target! })
      .then(() => undefined, error => error);
    expect(refusal?.code).toBe('ECONTENTCONFLICT');
    expect(await read()).toContain('concurrent');
    expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0 });
    await lifecycle.quiesceAndDrain();
    expect(lifecycle.getSummary().state).toBe('drained');
  }));

  it('refuses a different authored identity before entering the memory lifecycle', () => owned(backend, async ({ manager, lifecycle, read }) => {
    const target = await manager.findForUpdate('attempt-memory');
    const original = await read();
    await expect(manager.writeDefinitionContent(raw('replacement').replace('attempt-memory', 'other-memory'),
      { kind: 'replace', target: target! })).rejects.toMatchObject({ code: 'EIDENTITYCHANGE', expectedName: 'attempt-memory', incomingName: 'other-memory' });
    expect(await read()).toBe(original);
    expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0 });
    await lifecycle.quiesceAndDrain();
    expect(lifecycle.getSummary().state).toBe('drained');
  }));

  it('writes a matching snapshot and drains normally', () => owned(backend, async ({ manager, lifecycle, read }) => {
    const target = await manager.findForUpdate('attempt-memory');
    await manager.writeDefinitionContent(raw('matching replacement'), { kind: 'replace', target: target! });
    expect(await read()).toContain('matching replacement');
    await lifecycle.quiesceAndDrain();
    expect(lifecycle.getSummary().state).toBe('drained');
  }));

  it('allows a fresh guarded edit after replacement and refuses an intervening change', () => owned(backend, async ({manager, mutate, read}) => {
    const target = await manager.findForUpdate('attempt-memory');
    await manager.writeDefinitionContent(raw('matching replacement'), {kind: 'replace', target: target!});
    const fresh = await manager.findForUpdate('attempt-memory');
    fresh!.element.instructions = 'following edit';
    await manager.save(fresh!.element, fresh!.path, fresh!.options);
    expect(await read()).toContain('following edit');
    const stale = await manager.findForUpdate('attempt-memory');
    await mutate();
    const concurrent = await read();
    stale!.element.instructions = 'stale edit';
    await expect(manager.save(stale!.element, stale!.path, stale!.options)).rejects.toMatchObject({code: 'ECONTENTCONFLICT'});
    expect(await read()).toBe(concurrent);
  }));

  it('retains an EEXIST-shaped failure after exclusive publication', () => owned(backend, async ({ manager, lifecycle }) => {
    const host = manager as unknown as { afterSave: (...args: unknown[]) => Promise<void> };
    const afterSave = host.afterSave.bind(manager);
    jest.spyOn(host, 'afterSave').mockImplementation(async (...args) => {
      await afterSave(...args);
      throw Object.assign(new Error('failure after exclusive publication'), { code: 'EEXIST' });
    });
    await expect(manager.writeDefinitionContent(raw('published').replace('attempt-memory', 'published-memory'),
      { kind: 'create', path: 'published.yaml' })).rejects.toMatchObject({ outcome: 'unknown', cause: { code: 'EEXIST' } });
    const published = (await manager.findByName('published-memory'))!;
    expect(await manager.readDefinitionContent(published)).toContain('published');
    expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 1, retainedOwners: 1 });
  }));

  it.each(['same-code', 'stale-evidence'])('retains a post-write failure with %s from another attempt', mode => owned(backend, async ({ manager, lifecycle, mutate, read }) => {
    const publisher = ElementPersister.prototype as any;
    const baseSave = publisher.saveAndCache;
    let refusedOptions: ElementSaveOptions | undefined;
    const observe = jest.spyOn(publisher, 'saveAndCache').mockImplementation(function (this: unknown, ...args: unknown[]) {
      refusedOptions = args[3] as ElementSaveOptions;
      return baseSave.apply(this, args);
    });
    const stale = await manager.findForUpdate('attempt-memory');
    await mutate();
    const refusal = await manager.writeDefinitionContent(raw('refused'), { kind: 'replace', target: stale! })
      .then(() => undefined, error => error);
    expect(refusal?.code).toBe('ECONTENTCONFLICT');
    expect(lifecycle.getSummary().failedWrites).toBe(0);
    expect(refusedOptions?.saveAttempt?.refusedBeforeWrite).toBe(true);
    observe.mockRestore();
    const target = await manager.findForUpdate('attempt-memory');
    const candidate = await manager.importElement(raw('written before failure'));
    const host = manager as unknown as { afterSave: (...args: unknown[]) => Promise<void> };
    const afterSave = host.afterSave.bind(manager);
    jest.spyOn(host, 'afterSave').mockImplementation(async (...args) => {
      await afterSave(...args);
      throw Object.assign(new Error('post-write conflict-shaped failure'), { code: 'ECONTENTCONFLICT' });
    });
    const options: ElementSaveOptions = { ...target!.options,
      ...(mode === 'stale-evidence' ? { saveAttempt: refusedOptions!.saveAttempt } : {}) };
    await expect(manager.save(candidate, target!.path, options)).rejects.toMatchObject({
      outcome: 'unknown', cause: { code: 'ECONTENTCONFLICT' },
    });
    expect(await read()).toContain('written before failure');
    expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 1, retainedOwners: 1 });
  }));
});

describe.each(['memory', 'generic'])('%s conditional row refusal evidence', writer => {
  it('marks name mismatch and zero-row conflicts but rejects revision without identity', () => owned('database', async () => {
    const user = await ensureTestUser();
    const type = writer === 'memory' ? ElementType.MEMORY : ElementType.PERSONA;
    const layer = writer === 'memory' ? new DatabaseMemoryStorageLayer(getTestDb(), () => user)
      : new DatabaseStorageLayer(getTestDb(), () => user, type);
    const name = 'guard-evidence';
    const content = writer === 'memory' ? raw('original').replace('attempt-memory', name)
      : `---\nname: ${name}\ndescription: Guard fixture\n---\noriginal`;
    const metadata = { author: '', version: '1.0.0', tags: [] };
    const id = await layer.writeContent(type, name, content, metadata);
    const exclusive: SaveAttemptWitness = {};
    await expect(layer.writeContent(type, name, content, metadata, { exclusive: true, saveAttempt: exclusive }))
      .rejects.toMatchObject({ code: 'EEXIST' });
    expect(exclusive.refusedBeforeWrite).toBe(true);
    const snapshot = await layer.readContentForUpdate(id);
    const mismatch: SaveAttemptWitness = {};
    await expect(layer.writeContent(type, name, content, metadata, {
      expectedIdentity: { id, name: 'different-name' }, saveAttempt: mismatch,
    })).rejects.toMatchObject({ code: 'ESTALE' });
    expect(mismatch.refusedBeforeWrite).toBe(true);
    await expect(layer.writeContent(type, name, content, metadata, { expectedStorageRevision: snapshot.revision }))
      .rejects.toThrow('A guarded revision requires row identity');
    await layer.writeContent(type, name, content + '\n# concurrent', metadata);
    const stale: SaveAttemptWitness = {};
    await expect(layer.writeContent(type, name, content, metadata, {
      expectedIdentity: snapshot.identity, expectedStorageRevision: snapshot.revision, saveAttempt: stale,
    })).rejects.toMatchObject({ code: 'ECONTENTCONFLICT' });
    expect(stale.refusedBeforeWrite).toBe(true);
    expect(await layer.readContent(id)).toContain('# concurrent');
    const missing: SaveAttemptWitness = {};
    await expect(layer.writeContent(type, name, content, metadata, {
      expectedIdentity: { id: '00000000-0000-4000-8000-000000000001', name }, saveAttempt: missing,
    })).rejects.toMatchObject({ code: 'ESTALE' });
    expect(missing.refusedBeforeWrite).toBe(true);
  }));
});
