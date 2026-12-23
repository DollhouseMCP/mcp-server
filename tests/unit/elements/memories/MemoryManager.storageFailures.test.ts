import { ElementLoader } from '../../../../src/elements/base/ElementLoader.js';
import { MemorySaveHandler } from '../../../../src/handlers/mcp-aql/MemorySaveHandler.js';
import { refusedElementContent } from '../../../../src/services/validation/ElementRequestValidationError.js';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { access, mkdtemp, mkdir, lstat, readdir, readlink, realpath, symlink, rm, writeFile, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { PathValidator } from '../../../../src/security/pathValidator.js';
import { MemoryType } from '../../../../src/elements/memories/types.js';
import { MemoryManager } from '../../../../src/elements/memories/MemoryManager.js';
import { Memory } from '../../../../src/elements/memories/Memory.js';
import { MemoryUpgradeLifecycle, MemoryWriteOutcomeError } from '../../../../src/lifecycle/MemoryUpgradeLifecycle.js';
import { PortfolioManager } from '../../../../src/portfolio/PortfolioManager.js';
import { FileLockManager } from '../../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../../src/services/FileOperationsService.js';
import { SerializationService } from '../../../../src/services/SerializationService.js';
import { ValidationRegistry } from '../../../../src/services/validation/ValidationRegistry.js';
import { ValidationService } from '../../../../src/services/validation/ValidationService.js';
import { TriggerValidationService } from '../../../../src/services/validation/TriggerValidationService.js';
import { ElementEventDispatcher } from '../../../../src/events/ElementEventDispatcher.js';
import { ElementCreateConflict } from '../../../../src/storage/ElementCreateConflict.js';
import { StorageScanError } from '../../../../src/storage/StorageScanError.js';
import { MemoryStorageLayer } from '../../../../src/storage/MemoryStorageLayer.js';
import { ElementReadError } from '../../../../src/elements/base/ElementReadError.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';
import { supportsFileSymlinks } from '../../../helpers/file-symlink-support.js';
import { createTestStorageFactory } from '../../../helpers/createTestStorageFactory.js';

async function fixture(tracked = true) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'memory-failure-')));
  const dir = path.join(root, 'memories');
  await mkdir(dir);
  const locks = new FileLockManager();
  const files = new FileOperationsService(locks);
  const metadata = createTestMetadataService();
  const dispatcher = new ElementEventDispatcher();
  const lifecycle = tracked ? new MemoryUpgradeLifecycle() : undefined;
  const manager = new MemoryManager({ portfolioManager: new PortfolioManager(files, { baseDir: root }),
    fileLockManager: locks, fileOperationsService: files, metadataService: metadata,
    serializationService: new SerializationService(),
    validationRegistry: new ValidationRegistry(new ValidationService(), new TriggerValidationService(), metadata),
    eventDispatcher: dispatcher, storageLayerFactory: createTestStorageFactory(files),
    memoryUpgradeLifecycle: lifecycle });
  const layer = manager['storageLayer'] as MemoryStorageLayer;
  return { manager, layer, locks, files, dir, metadata, dispatcher, lifecycle, cleanup: async (allowRetained = false) => {
    if (allowRetained && manager.hasRetainedMemoryWork()) await expect(manager.dispose()).rejects.toThrow('retain');
    else await manager.dispose();
    await layer.dispose();
    await rm(root, { recursive: true, force: true });
  } };
}

afterEach(() => { jest.restoreAllMocks(); });

describe.each([true, false])('generated memory paths with tracking=%s', tracked => {
  it('rejects invalid live fields before conflicting modes or reference checks', async () => {
    const f = await fixture(tracked);
    const memory = new Memory({name: 'blocked', description: 'Blocked memory'}, f.metadata);
    const lock = jest.spyOn(f.locks, 'withLock');
    const emit = jest.spyOn(f.dispatcher, 'emit');
    const mkdir = jest.spyOn(f.files, 'createDirectory');
    const saveAttempt = {};
    try {
      memory.version = 'bad';
      await expect(f.manager['_persister'].save(memory, '../bad', {saveAttempt, exclusive: true, updateOnly: true}))
        .rejects.toMatchObject({code: 'element_request_invalid', issues: [{path: 'version'}]});
      expect(saveAttempt).toMatchObject({refusedBeforeWrite: true});
      memory.version = '1.0.0';
      await expect(f.manager['_persister'].save(memory, '../bad', {exclusive: true, updateOnly: true}))
        .rejects.toThrow('update-only');
      expect(lock).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });

  it('preserves the backup access error when the directory exists but cannot be searched', async () => {
    const f = await fixture(tracked);
    const memory = new Memory({name: 'blocked', description: 'Blocked memory', memoryType: MemoryType.SYSTEM}, f.metadata);
    try {
      await mkdir(path.join(f.dir, 'system'));
      const denied = Object.assign(new Error('Cannot search'), {code: 'EACCES'});
      const accessFailure = new StorageScanError(denied);
      jest.spyOn(f.files, 'exists').mockRejectedValueOnce(accessFailure);
      jest.spyOn(PathValidator, 'validateElementPathOnly').mockRejectedValueOnce(denied);
      const result = await f.manager.save(memory).catch((error: unknown) => error);
      jest.restoreAllMocks();
      await f.manager.save(memory);
      if (tracked) expect(result).toMatchObject({outcome: 'refused-before-write', cause: accessFailure});
      else expect(result).toBe(accessFailure);
    } finally { await f.cleanup(); }
  });

  describe.each([true, false])('exclusive=%s', exclusive => {
    async function checkFailure(block: (files: FileOperationsService, dir: string) => Promise<Error>) {
      const f = await fixture(tracked);
      const memory = new Memory({name: 'blocked', description: 'Blocked memory', memoryType: MemoryType.SYSTEM}, f.metadata);
      const dir = path.join(f.dir, 'system');
      const save = () => f.manager.save(memory, undefined, {exclusive});
      try {
        const expected = await block(f.files, dir);
        const failure = await save().catch((error: unknown) => error);
        jest.restoreAllMocks();
        f.files.setSessionContainerRegistryProvider(() => undefined);
        await rm(dir, {recursive: true, force: true});
        await save();
        if (tracked) {
          expect(failure).toMatchObject({ name: 'MemoryWriteOutcomeError', outcome: 'refused-before-write', message: new MemoryWriteOutcomeError('refused-before-write', expected).message });
        }
        const cause = tracked ? (failure as Error).cause : failure;
        expect(cause).toMatchObject({...expected, message: expected.message});
      } finally { await f.cleanup(); }
    }

    it.each(['file', 'dangling link'])('preserves the native mkdir error for a %s', async blocker => {
      await checkFailure(async (_files, dir) => {
        if (blocker === 'file') await writeFile(dir, 'occupied');
        else await symlink(path.join(dir, '..', 'absent'), dir, 'junction');
        try {
          await mkdir(dir, {recursive: true});
        } catch (error) {
          expect(error).toMatchObject({syscall: 'mkdir'});
          return error as Error;
        }
        throw new Error('Expected a blocked directory');
      });
    });

    it.each(['EACCES', 'EPERM', 'EROFS'])('preserves mkdir %s even when inspection would fail', async code => {
      await checkFailure(async (files, dir) => {
        const failure = Object.assign(new Error(code + ' mkdir ' + dir), {code, path: dir, syscall: 'mkdir'});
        jest.spyOn(files, 'createDirectory').mockRejectedValueOnce(failure);
        jest.spyOn(PathValidator, 'validateElementPathOnly').mockRejectedValueOnce(Object.assign(new Error('Cannot inspect'), {code}));
        return failure;
      });
    });

    it('moves an occupied file only on a non-exclusive save and preserves rename failures', async () => {
      const f = await fixture(tracked);
      const dir = path.join(f.dir, 'system');
      const target = path.join(dir, 'blocked.yaml');
      const memory = new Memory({name: 'blocked', description: 'Blocked memory', memoryType: MemoryType.SYSTEM}, f.metadata);
      try {
        await mkdir(dir);
        await writeFile(target, 'name: Original\n');
        const failure = Object.assign(new Error('Cannot move backup'), {code: 'EROFS', syscall: 'rename'});
        const rename = jest.spyOn(f.files, 'renameFile').mockRejectedValueOnce(failure);
        const save = () => f.manager.save(memory, undefined, {exclusive});
        const result = await save().catch((error: unknown) => error);
        const moves = rename.mock.calls.length;
        rename.mockRestore();
        expect(await readFile(target, 'utf8')).toBe('name: Original\n');
        await rm(target);
        await save();
        expect(moves).toBe(exclusive ? 0 : 1);
        if (exclusive) expect(result).toMatchObject({code: 'EEXIST'});
        else if (tracked) expect(result).toMatchObject({outcome: 'refused-before-write', cause: failure});
        else expect(result).toBe(failure);
      } finally { await f.cleanup(); }
    });

    it('preserves the write policy refusal for a type directory linked outside the memory root', async () => {
      await checkFailure(async (files, dir) => {
        const outside = path.resolve(dir, '../../sibling');
        await mkdir(outside);
        await symlink(outside, dir, 'junction');
        const policy = new PathValidator({writeDirs: [path.dirname(dir)]});
        files.setSessionContainerRegistryProvider(() => ({getActiveContainer: () => ({resolve: <T>() => policy as T})}));
        return new Error('Path access denied');
      });
    });
  });
});

const leafCases = [
  // target, allowlist, normal save, exclusive create, update only
  ['inside', false, 'saved', 'occupied', 'missing'],
  ['outside', false, 'saved', 'invalid', 'missing'],
  ['inside', true, 'dangling', 'occupied', 'dangling'],
  ['outside', true, 'denied', 'invalid', 'denied'],
  ['dangling', false, 'dangling', 'dangling', 'dangling'],
  ['dangling', true, 'dangling', 'dangling', 'dangling'],
  ['dangling outside', false, 'dangling', 'dangling', 'dangling'],
  ['dangling outside', true, 'dangling', 'dangling', 'dangling'],
] as const;

type LeafResult = typeof leafCases[number][2 | 3 | 4];
type MemoryFixture = Awaited<ReturnType<typeof fixture>>;

function observeSave(f: MemoryFixture) {
  const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  const start = jest.spyOn(f.dispatcher, 'emit');
  const end = jest.spyOn(f.dispatcher, 'emitAsync');
  return (success: boolean) => {
    const types = audit.mock.calls.map(([event]) => event.type);
    expect(types.filter(type => type === 'ELEMENT_EDITED')).toHaveLength(1);
    expect(types.filter(type => type === 'MEMORY_SAVE_FAILED')).toHaveLength(success ? 0 : 1);
    expect(start.mock.calls.map(([event]) => event)).toContain('element:save:start');
    expect(end.mock.calls.map(([event]) => event)).toContain(success ? 'element:save:success' : 'element:save:error');
  };
}

function checkOutcome(f: MemoryFixture, error: unknown, outcome?: 'unknown' | 'refused-before-write') {
  const retained = Boolean(f.lifecycle && outcome);
  expect(f.manager.hasRetainedMemoryWork()).toBe(retained);
  if (f.lifecycle) {
    const count = retained ? 1 : 0;
    expect(f.lifecycle.getSummary()).toMatchObject({writes: 0, failedWrites: count, retainedOwners: count});
  }
  if (!outcome || !f.lifecycle) return error;
  expect(error).toBeInstanceOf(MemoryWriteOutcomeError);
  expect(error).toMatchObject({outcome});
  const cause = (error as Error).cause;
  expect((error as Error).message).toBe(new MemoryWriteOutcomeError(outcome, cause).message);
  return cause;
}

async function checkLeafError(f: MemoryFixture, error: unknown, result: LeafResult, leaf: string) {
  switch (result) {
    case 'saved':
      expect(checkOutcome(f, error)).toBeUndefined();
      break;
    case 'occupied':
      expect(checkOutcome(f, error)).toBeInstanceOf(ElementCreateConflict);
      expect(error).toMatchObject({code: 'EEXIST', message: "Memory 'Original' already exists at 'system/blocked.yaml'"});
      break;
    case 'missing':
      expect(checkOutcome(f, error)).toMatchObject({code: 'ENOENT', path: leaf, syscall: 'stat'});
      await expect(f.files.stat(leaf)).rejects.toMatchObject({message: (error as Error).message});
      break;
    case 'denied':
      expect(checkOutcome(f, error, 'refused-before-write')).toMatchObject({name: 'Error', message: 'Path access denied'});
      break;
    case 'invalid':
      expect(checkOutcome(f, error, 'unknown')).toMatchObject({name: 'ValidationError', message: 'Invalid memory path: Path access denied'});
      break;
    case 'dangling':
      expect(checkOutcome(f, error, 'unknown')).toMatchObject({name: 'ElementUnreadableError', code: 'EIO',
        message: 'Element read failed: "system/blocked.yaml": Cannot inspect storage path (EIO)'});
      break;
  }
}

// Native access can see the link itself even when its referent is missing.
// Probe the fixture independently of the manager's existence check.
async function accessibleLink(leaf: string): Promise<boolean> {
  try {
    await access(leaf);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function checkBackup(dir: string, moved: boolean, policy: boolean, target: string, dangling: boolean) {
  const root = path.join(dir, 'backups', 'user');
  const entries = await readdir(root, {recursive: true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const backups = entries.filter(file => file.endsWith('.yaml'));
  expect(backups).toHaveLength(moved ? 1 : 0);
  if (!moved) return;
  const backup = path.join(root, backups[0]);
  const link = dangling || !policy;
  expect((await lstat(backup)).isSymbolicLink()).toBe(link);
  if (link) expect(await readlink(backup)).toBe(target);
  if (dangling) await expect(realpath(backup)).rejects.toMatchObject({code: 'ENOENT'});
  else expect(await readFile(backup, 'utf8')).toBe('name: Original\n');
}

const symlinkTest = supportsFileSymlinks() ? it : it.skip;
const scenarios = leafCases.flatMap(([location, policy, save, exclusive, update]) => [
  {location, policy, mode: 'save', result: save},
  {location, policy, mode: 'exclusive', result: exclusive},
  {location, policy, mode: 'update', result: update},
]);

describe.each([true, false])('generated file destination with tracking=%s', tracked => {
  symlinkTest.each(scenarios)('$mode with $location link and policy=$policy', async ({location, policy, mode, result: expected}) => {
    const f = await fixture(tracked);
    const dir = path.join(f.dir, 'system');
    const leaf = path.join(dir, 'blocked.yaml');
    const dangling = location.startsWith('dangling');
    const target = path.resolve(f.dir, location.endsWith('outside') ? '../original.yaml' : 'original.yaml');
    try {
      await mkdir(dir);
      if (!dangling) await writeFile(target, 'name: Original\n');
      await symlink(target, leaf, 'file');
      if (policy) {
        const validator = new PathValidator({writeDirs: [f.dir]});
        f.files.setSessionContainerRegistryProvider(() => ({getActiveContainer: () => ({resolve: <T>() => validator as T})}));
      }
      const events = observeSave(f);
      const memory = new Memory({name: 'blocked', description: 'Blocked memory', memoryType: MemoryType.SYSTEM}, f.metadata);
      const options = {exclusive: mode === 'exclusive', updateOnly: mode === 'update'};
      const moveLink = dangling && !options.exclusive && await accessibleLink(leaf);
      let result: LeafResult = expected;
      if (moveLink) result = options.updateOnly ? 'missing' : 'saved';
      const error = await f.manager.save(memory, undefined, options).catch((cause: unknown) => cause);
      await checkLeafError(f, error, result, leaf);
      events(result === 'saved');
      const moved = moveLink || (!options.exclusive && !dangling && result !== 'denied');
      await checkBackup(f.dir, moved, policy, target, dangling);
      if (dangling || (policy && moved)) await expect(lstat(target)).rejects.toMatchObject({code: 'ENOENT'});
      else expect(await readFile(target, 'utf8')).toBe('name: Original\n');
      if (result === 'saved') {
        expect((await lstat(leaf)).isFile()).toBe(true);
        const bytes = await readFile(leaf);
        expect(bytes).toEqual(Buffer.from(await f.manager['serializeElement'](memory), 'utf8'));
        expect(bytes.toString('utf8')).toContain('Blocked memory');
      } else if (result === 'missing') {
        await expect(lstat(leaf)).rejects.toMatchObject({code: 'ENOENT'});
      } else {
        expect(await readlink(leaf)).toBe(target);
      }
    } finally { await f.cleanup(true); }
  });

  it.each([true, false])('allocates before update-only stat with parent blocked=%s', async blocked => {
    const f = await fixture(tracked);
    const dir = path.join(f.dir, 'system');
    const leaf = path.join(dir, 'blocked.yaml');
    const memory = new Memory({name: 'blocked', description: 'Blocked memory', memoryType: MemoryType.SYSTEM}, f.metadata);
    try {
      if (blocked) await writeFile(dir, 'occupied');
      const events = observeSave(f);
      const error = await f.manager.save(memory, undefined, {updateOnly: true}).catch((cause: unknown) => cause);
      if (blocked) {
        const cause = checkOutcome(f, error, 'refused-before-write') as Error;
        await expect(mkdir(dir, {recursive: true})).rejects.toMatchObject({...cause, syscall: 'mkdir', message: cause.message});
        expect(await readFile(dir, 'utf8')).toBe('occupied');
      } else {
        await checkLeafError(f, error, 'missing', leaf);
        expect(await readdir(dir)).toEqual([]);
      }
      events(false);
    } finally { await f.cleanup(true); }
  });
});

// Hold the first caller at the serialization boundary until its peer arrives.
// The lifecycle queues tracked saves before they can reach the element lock.
async function savePair(f: MemoryFixture, first: Memory, second: Memory, exclusive: boolean) {
  let arrived!: () => void;
  let release!: () => void;
  const firstReady = new Promise<void>(resolve => { arrived = resolve; });
  const bothReady = new Promise<void>(resolve => { release = resolve; });
  const keys: string[] = [];
  const run = f.lifecycle ? f.lifecycle.runTarget.bind(f.lifecycle) : f.locks.withLock.bind(f.locks);
  const gate = async (key: string, operation: () => Promise<unknown>) => {
    keys.push(key);
    if (keys.length === 1) arrived();
    else release();
    // Waiters on this promise resume in registration order into the real FIFO.
    await bothReady;
    return run(key, operation);
  };
  const queue = f.lifecycle ? jest.spyOn(f.lifecycle, 'runTarget') : jest.spyOn(f.locks, 'withLock');
  queue.mockImplementationOnce(gate).mockImplementationOnce(gate);

  const one = f.manager.save(first, undefined, {exclusive});
  await Promise.race([firstReady, one]);
  expect(keys).toHaveLength(1);
  const two = f.manager.save(second, undefined, {exclusive}).finally(release);
  const results = await Promise.allSettled([one, two]);
  const expectedKey = f.lifecycle
    ? JSON.stringify(['file', f.dir])
    : `element:${path.join(f.dir, 'system', 'pair.yaml')}`;
  expect(keys).toEqual([expectedKey, expectedKey]);
  return results;
}

async function checkBlockedBackup(f: MemoryFixture, result: PromiseSettledResult<void>, directory: string) {
  if (result.status !== 'rejected') throw new Error('Expected a failed backup');
  const error = checkOutcome(f, result.reason, 'refused-before-write') as NodeJS.ErrnoException;
  expect(error).toMatchObject({syscall: 'mkdir'});
  await expect(mkdir(directory, {recursive: true})).rejects.toMatchObject({...error, message: error.message});
}

const pairs = [true, false].flatMap(tracked => [true, false].flatMap(exclusive =>
  [false, true].map(blocked => ({tracked, exclusive, blocked}))));

describe.each([false, true])('concurrent generated first saves with policy=%s', policy => {
  it.each(pairs)('tracked=$tracked exclusive=$exclusive backups blocked=$blocked', async ({tracked, exclusive, blocked}) => {
    const f = await fixture(tracked);
    const backups = path.join(f.dir, 'backups');
    const leaf = path.join(f.dir, 'system', 'pair.yaml');
    const candidate = (description: string) => new Memory({name: 'pair', description, memoryType: MemoryType.SYSTEM}, f.metadata);
    const first = candidate('First definition');
    const second = candidate('Second definition');
    try {
      if (policy) {
        const validator = new PathValidator({writeDirs: [f.dir]});
        f.files.setSessionContainerRegistryProvider(() => ({getActiveContainer: () => ({resolve: <T>() => validator as T})}));
      }
      if (blocked) await writeFile(backups, 'occupied');
      const mkdirCalls = jest.spyOn(f.files, 'createDirectory');
      const [one, two] = await savePair(f, first, second, exclusive);
      expect(one.status).toBe('fulfilled');
      const original = Buffer.from(await f.manager['serializeElement'](first));
      const replacement = Buffer.from(await f.manager['serializeElement'](second));
      expect(await readFile(leaf)).toEqual(exclusive || blocked ? original : replacement);
      if (blocked) expect(await readFile(backups, 'utf8')).toBe('occupied');
      if (exclusive) {
        expect(two).toMatchObject({status: 'rejected', reason: {code: 'EEXIST'}});
        expect(f.manager.hasRetainedMemoryWork()).toBe(false);
        if (!blocked) await expect(lstat(backups)).rejects.toMatchObject({code: 'ENOENT'});
      } else if (blocked) {
        const target = mkdirCalls.mock.calls.find(([dir]) => dir.startsWith(backups + path.sep));
        if (!target) throw new Error('Missing attempt to create the user backup directory');
        await checkBlockedBackup(f, two, target[0]);
      } else {
        expect(two.status).toBe('fulfilled');
        const entries = await readdir(path.join(backups, 'user'), {recursive: true});
        const files = entries.filter(file => file.endsWith('.yaml'));
        expect(files).toHaveLength(1);
        expect(await readFile(path.join(backups, 'user', files[0]))).toEqual(original);
      }
    } finally { await f.cleanup(tracked && blocked && !exclusive); }
  });
});

describe('memory storage failure consumers', () => {
  it('retains both acknowledged entries when the coalesced save fails its final read check', async () => {
    const f = await fixture(false);
    const handler = new MemorySaveHandler({memoryManager: f.manager} as ConstructorParameters<typeof MemorySaveHandler>[0], name => name);
    const memory = new Memory({name: 'queued', description: 'Coalesced entries'}, f.metadata);
    const target = path.join(f.dir, 'queued.yaml');
    jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate']});
    try {
      await f.manager.save(memory, 'queued.yaml');
      const original = await readFile(target, 'utf8');
      const check = jest.spyOn(ElementLoader.prototype, 'assertDefinitionReadable');
      for (const content of ['First note', 'Second note']) {
        await handler.dispatch('addEntry', {element_name: 'queued', content});
      }
      expect(check).toHaveBeenCalledTimes(2);
      const preview = check.mock.calls[1][0];
      expect(preview).toContain('First note');
      expect(preview).toContain('Second note');
      check.mockRejectedValueOnce(refusedElementContent({path: 'content', reason: 'definition_unreadable', message: 'Cannot reload'}));
      await handler.flushPendingSaves();
      expect(check).toHaveBeenCalledTimes(3);
      expect(check.mock.calls[2][0]).toBe(preview);
      expect(await readFile(target, 'utf8')).toBe(original);
      await handler.flushPendingSaves();
      expect(await readFile(target, 'utf8')).toBe(preview);
    } finally {
      jest.useRealTimers();
      await handler.dispose();
      await f.cleanup();
    }
  });

  it.each([['system', 'system'], ['adapters', 'adapter']])('infers the memory type from the selected %s path', async (folder, memoryType) => {
    const f = await fixture();
    try {
      await mkdir(path.join(f.dir, folder));
      await writeFile(path.join(f.dir, folder, 'legacy.yaml'), 'name: Legacy memory\n');
      expect((await f.manager.load(`${folder}/legacy.yaml`)).metadata).toMatchObject({ memoryType });
    } finally { await f.cleanup(); }
  });

  it.each(['root', 'date'])('reports a denied %s directory in load diagnostics', async directory => {
    const f = await fixture();
    try {
      jest.spyOn(f.manager as any, 'getDateFolders').mockResolvedValue(directory === 'date' ? ['2026-10-28'] : []);
      jest.spyOn(f.files, 'listDirectory').mockImplementation(async target => {
        if (target === path.join(f.dir, directory === 'date' ? '2026-10-28' : '')) {
          throw Object.assign(new Error('Private directory failure'), { code: 'EACCES' });
        }
        return [];
      });
      const result = await f.manager.getLoadStatus();
      expect(result.failed).toBe(1);
      expect(result.failures).toEqual([{ file: directory === 'date' ? '2026-10-28' : '.', error: expect.stringContaining('EACCES') }]);
      expect(result.loaded).toBe(0);
      expect(JSON.stringify(result)).not.toContain('Private directory failure');
    } finally { await f.cleanup(); }
  });

  it('reports a date folder that is a file instead of counting it as empty', async () => {
    const f = await fixture();
    try {
      // A genuine ENOTDIR: the date-shaped entry exists but is a file, so its listing cannot be empty.
      await writeFile(path.join(f.dir, '2026-10-28'), 'not a directory');
      const result = await f.manager.getLoadStatus();
      expect(result.failed).toBe(1);
      expect(result.failures).toEqual([{ file: '2026-10-28', error: expect.stringContaining('ENOTDIR') }]);
      expect(JSON.stringify(result)).not.toContain(f.dir);
    } finally { await f.cleanup(); }
  });

  it.each(['list', 'getAutoLoadMemories'] as const)('%s uses one pinned snapshot and audits a rejected definition once', async method => {
    const f = await fixture();
    try {
      await writeFile(path.join(f.dir, 'broken.yaml'), 'metadata: [broken');
      SecurityMonitor.clearAllEventsForTesting();
      const snapshot = jest.spyOn(f.layer, 'readCollection');
      const paths = jest.spyOn(f.layer, 'getIndexedPaths');
      const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      if (method === 'list') {
        await expect(f.manager.list()).rejects.toBeInstanceOf(ElementReadError);
        await expect(f.manager.list()).rejects.toBeInstanceOf(ElementReadError);
      } else {
        await expect(f.manager.getAutoLoadMemories()).rejects.toBeInstanceOf(ElementReadError);
        await expect(f.manager.getAutoLoadMemories()).rejects.toBeInstanceOf(ElementReadError);
      }
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(paths).not.toHaveBeenCalled();
      expect(audit.mock.calls.filter(([event]) => event.type === 'MEMORY_LIST_ITEM_FAILED')).toHaveLength(1);
    } finally { await f.cleanup(); }
  });

  it.each([false, true])('returns discovery errors with auto-load survivors (healthy memory: %s)', async healthy => {
    const f = await fixture();
    try {
      await writeFile(path.join(f.dir, 'broken.yaml'), 'metadata: [broken');
      if (healthy) await writeFile(path.join(f.dir, 'healthy.yaml'), 'name: Healthy\ndescription: Useful memory information\nautoLoad: true\nentries: []\n');
      jest.spyOn(f.manager, 'installSeedMemories').mockResolvedValue(undefined);
      const result = await f.manager.loadAndActivateAutoLoadMemories();
      expect(result.loaded).toBe(healthy ? 1 : 0);
      expect(result.errors).toEqual([expect.stringContaining('broken.yaml')]);
    } finally { await f.cleanup(); }
  });

  it('preserves a read failure code at the loader seam', async () => {
    const f = await fixture();
    try {
      const file = path.join(f.dir, 'denied.yaml');
      await writeFile(file, 'name: Denied');
      const read = f.files.readFile.bind(f.files);
      jest.spyOn(f.files, 'readFile').mockImplementation((target, options) => {
        if (target === file) return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
        return read(target, options);
      });
      const report = await f.manager.listReport();
      expect(report.complete).toBe(false);
      expect(report.failures).toEqual([expect.objectContaining({ reference: 'denied.yaml', error: expect.any(ElementReadError) })]);
      expect(report.failures[0].error.message).toContain('EACCES');
    } finally { await f.cleanup(); }
  });

  it('runs a fresh mutation beside a sibling that cannot be parsed, and refuses one a broken copy could hold', async () => {
    const f = await fixture();
    try {
      await writeFile(path.join(f.dir, 'healthy.yaml'), 'name: Healthy');
      await writeFile(path.join(f.dir, 'broken.yaml'), 'metadata: [broken');
      const mutate = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      // The broken file can hold only its filename key ('broken'), so it does not block 'Healthy'.
      await expect(f.manager.runFreshMemoryMutation('Healthy', mutate)).resolves.toBeUndefined();
      expect(mutate).toHaveBeenCalledTimes(1);
      // A never-parsed copy whose filename could hold the requested name still refuses it.
      await mkdir(path.join(f.dir, '2026-10-27'), { recursive: true });
      await writeFile(path.join(f.dir, '2026-10-27', 'healthy.yaml'), 'metadata: [broken');
      mutate.mockClear();
      await expect(f.manager.runFreshMemoryMutation('Healthy', mutate)).rejects.toMatchObject({ name: 'ElementIndeterminateError',
        failures: [expect.objectContaining({ reference: '2026-10-27/healthy.yaml' })] });
      expect(mutate).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });

  it('certifies a literal reference for fresh mutation beside a failed same-name copy', async () => {
    const f = await fixture();
    try {
      await writeFile(path.join(f.dir, 'healthy.yaml'), 'name: Healthy');
      await mkdir(path.join(f.dir, '2026-10-27'));
      await writeFile(path.join(f.dir, '2026-10-27', 'healthy.yaml'), 'metadata: [broken');
      const mutate = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      await expect(f.manager.runFreshMemoryMutation('healthy.yaml', mutate)).resolves.toBeUndefined();
      expect(mutate).toHaveBeenCalledTimes(1);
      await expect(f.manager.runFreshMemoryMutation('Healthy', mutate)).rejects.toMatchObject({ kind: 'indeterminate' });
      await expect(f.manager.runFreshMemoryMutation('2026-10-27/healthy.yaml', mutate)).rejects.toBeInstanceOf(ElementReadError);
    } finally { await f.cleanup(); }
  });

  it('keeps the fresh-mutation ambiguous-target refusal', async () => {
    const f = await fixture();
    try {
      await writeFile(path.join(f.dir, 'first.yaml'), 'name: Shared');
      await writeFile(path.join(f.dir, 'second.yaml'), 'name: Shared');
      const mutate = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      await expect(f.manager.runFreshMemoryMutation('Shared', mutate)).rejects.toMatchObject({ name: 'MemoryDrainRefusedError' });
      expect(mutate).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });

  it('refuses a denied backup-before-overwrite probe without moving the existing file', async () => {
    const f = await fixture();
    try {
      const memory = new Memory({ name: 'Existing' }, f.metadata);
      const file = f.manager['generateMemoryPath'](memory);
      await mkdir(path.dirname(file), {recursive: true});
      await writeFile(file, 'original');
      const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
      jest.spyOn(f.files, 'exists').mockRejectedValue(denied);
      const rename = jest.spyOn(f.files, 'renameFile');
      await expect(f.manager.save(memory)).rejects.toMatchObject({outcome: 'refused-before-write', cause: denied});
      expect(rename).not.toHaveBeenCalled();
      expect(await readFile(file, 'utf8')).toBe('original');
      jest.restoreAllMocks();
      await f.manager.save(memory);
    } finally { await f.cleanup(); }
  });
});
