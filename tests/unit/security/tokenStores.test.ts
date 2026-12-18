import { randomBytes, randomUUID } from 'node:crypto';
import { openToken, sealToken } from '../../../src/security/tokenStores/DatabaseTokenStore.js';
import { describe, it, expect, jest } from '@jest/globals';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { FileTokenStore } from '../../../src/security/tokenStores/FileTokenStore.js';
import { EnvVarMasterKeyProvider } from '../../../src/security/keys/EnvVarMasterKeyProvider.js';

function createMockFileOperationsService() {
  return {
    readFile: jest.fn().mockResolvedValue(''),
    readElementFile: jest.fn().mockResolvedValue(''),
    writeFile: jest.fn().mockResolvedValue(undefined),
    deleteFile: jest.fn().mockResolvedValue(undefined),
    createDirectory: jest.fn().mockResolvedValue(undefined),
    listDirectory: jest.fn().mockResolvedValue([]),
    listDirectoryWithTypes: jest.fn().mockResolvedValue([]),
    renameFile: jest.fn().mockResolvedValue(undefined),
    exists: jest.fn().mockResolvedValue(false),
    stat: jest.fn().mockResolvedValue({} as any),
    resolvePath: jest.fn().mockReturnValue(''),
    validatePath: jest.fn().mockReturnValue(true),
    createFileExclusive: jest.fn().mockResolvedValue(true),
    copyFile: jest.fn().mockResolvedValue(undefined),
    chmod: jest.fn().mockResolvedValue(undefined),
    appendFile: jest.fn().mockResolvedValue(undefined),
  };
}

describe('FileTokenStore', () => {
  it.each(['retrieveToken', 'deleteToken'] as const)('propagates a denied probe from %s', async method => {
    const files = createMockFileOperationsService();
    const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
    files.exists.mockRejectedValue(denied);
    const store = new FileTokenStore(files as any, { getUserAuthDir: () => path.join(tmpdir(), 'denied-token') });
    await expect(store[method]('alice')).rejects.toBe(denied);
    expect(files.readFile).not.toHaveBeenCalled();
    expect(files.deleteFile).not.toHaveBeenCalled();
  });

  it('does not capture a path-like string at construction', () => {
    const store = new FileTokenStore(createMockFileOperationsService() as any, {
      getUserAuthDir: (userId?: string) => `/tmp/auth/${userId}`,
    });

    const stringFields = Object.values(store as unknown as Record<string, unknown>)
      .filter((value): value is string => typeof value === 'string');

    expect(stringFields).toEqual([]);
  });

  it('resolves the user auth directory per call for two users', async () => {
    const fileOps = createMockFileOperationsService();
    const authRoot = path.join(tmpdir(), 'dollhouse-test');
    const store = new FileTokenStore(fileOps as any, {
      getUserAuthDir: (userId?: string) => path.join(authRoot, userId ?? '', 'auth'),
    });

    await store.storeToken('alice', 'ghp_ALICETOKEN000000000000000000000000000001');
    await store.storeToken('bob', 'ghp_BOBTOKEN00000000000000000000000000000002');

    expect(fileOps.writeFile).toHaveBeenNthCalledWith(
      1,
      path.join(authRoot, 'alice', 'auth', 'github_token.enc'), // NOSONAR — assertion arg against mocked writeFile; never touches disk
      expect.any(String),
      expect.any(Object),
    );
    expect(fileOps.writeFile).toHaveBeenNthCalledWith(
      2,
      path.join(authRoot, 'bob', 'auth', 'github_token.enc'), // NOSONAR — assertion arg against mocked writeFile; never touches disk
      expect.any(String),
      expect.any(Object),
    );
  });
});

describe('EnvVarMasterKeyProvider', () => {
  it('accepts a base64 32-byte key and returns a defensive copy', async () => {
    const encoded = Buffer.alloc(32, 7).toString('base64');
    const provider = new EnvVarMasterKeyProvider(encoded, 3);

    const first = await provider.getCurrentKey();
    first.key.fill(0);
    const second = await provider.getKey(3);

    expect(second.version).toBe(3);
    expect(second.key.equals(Buffer.alloc(32, 7))).toBe(true);
  });

  it('fails loud for missing or invalid keys', () => {
    expect(() => new EnvVarMasterKeyProvider(undefined)).toThrow(/DOLLHOUSE_MASTER_ENCRYPTION_KEY/);
    expect(() => new EnvVarMasterKeyProvider(Buffer.alloc(31).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('Token format and owner authentication', () => {
  const userId = randomUUID();
  const secret = randomBytes(32).toString('base64');
  const provider = new EnvVarMasterKeyProvider(secret, 3, '2=' + secret);
  const bytes = randomBytes(40);

  it('reads explicit v1 and binds v2 to canonical UUID and wrapping version', async () => {
    const legacy = await sealToken(userId, bytes, provider, 1);
    expect(await openToken(userId, legacy, provider)).toEqual(bytes);
    const row = await sealToken(userId.toUpperCase(), bytes, provider, 2);
    expect(await openToken(userId, row, provider)).toEqual(bytes);
    expect(row.dekIv).not.toEqual(row.tokenIv);
    await expect(openToken(randomUUID(), row, provider)).rejects.toThrow();
    await expect(openToken(userId, { ...row, keyVersion: 2 }, provider)).rejects.toThrow();
    await expect(openToken(userId, { ...row, formatVersion: 1 }, provider)).rejects.toThrow();
    await expect(openToken(userId, { ...row, formatVersion: 3 }, provider)).rejects.toThrow();
    await expect(openToken('invalid', row, provider)).rejects.toThrow(/UUID/);
  });

  it('rejects either truncated tag, splicing, and full bundle substitution', async () => {
    const row = await sealToken(userId, bytes, provider, 2);
    const other = await sealToken(randomUUID(), bytes, provider, 2);
    await expect(openToken(userId, { ...other, userId }, provider)).rejects.toThrow();
    await expect(openToken(userId, { ...row, tokenTag: row.tokenTag.subarray(0, 12) }, provider)).rejects.toThrow();
    await expect(openToken(userId, { ...row, dekTag: row.dekTag.subarray(0, 12) }, provider)).rejects.toThrow();
    await expect(openToken(userId, { ...row, tokenCiphertext: other.tokenCiphertext }, provider)).rejects.toThrow();
  });
});
