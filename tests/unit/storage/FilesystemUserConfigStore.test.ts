import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { FilesystemUserConfigStore } from '../../../src/storage/userConfig/FilesystemUserConfigStore.js';
import { DEFAULT_USER_CONFIG, UserConfigConflictError } from '../../../src/storage/userConfig/IUserConfigStore.js';

describe('FilesystemUserConfigStore conditional saves', () => {
  let rootDir: string;
  let fileOperations: FileOperationsService;
  let store: FilesystemUserConfigStore;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'user-config-save-'));
    fileOperations = new FileOperationsService(new FileLockManager());
    store = new FilesystemUserConfigStore({ rootDir, fileOperations });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('serializes the version check and write across instances sharing a user directory', async () => {
    const other = new FilesystemUserConfigStore({ rootDir, fileOperations });
    await store.save('alice', DEFAULT_USER_CONFIG);
    const { updatedAt: expectedUpdatedAt } = await store.load('alice');
    const winner = { ...DEFAULT_USER_CONFIG, displayConfig: { verbose_logging: true } };
    const writes = jest.spyOn(fileOperations, 'writeFile');
    const results = await Promise.allSettled([
      store.save('alice', winner, { expectedUpdatedAt }),
      other.save('alice', DEFAULT_USER_CONFIG, { expectedUpdatedAt }),
    ]);
    expect(results).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: expect.any(UserConfigConflictError) },
    ]);
    expect(writes).toHaveBeenCalledTimes(1);
    const saved = await store.load('alice');
    expect(saved.displayConfig).toEqual(winner.displayConfig);
    expect(saved.updatedAt).toBeGreaterThan(expectedUpdatedAt);
  });

  it('lets other users proceed and releases the queue after a failed write', async () => {
    let rejectWrite!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { rejectWrite = reject; });
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    jest.spyOn(fileOperations, 'writeFile').mockImplementationOnce(() => {
      started();
      return pending;
    });
    const first = store.save('alice', DEFAULT_USER_CONFIG, { expectedUpdatedAt: 0 });
    await writing;
    const retry = store.save('alice', DEFAULT_USER_CONFIG, { expectedUpdatedAt: 0 });
    await store.save('bob', DEFAULT_USER_CONFIG, { expectedUpdatedAt: 0 });
    rejectWrite(new Error('write failed'));
    await expect(first).rejects.toThrow('write failed');
    await expect(retry).resolves.toBeUndefined();
  });
});
