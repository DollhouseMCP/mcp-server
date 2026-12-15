import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { PostgresHookStore } from '../../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { createHookCredential, newHookToken, parseHookCredentialInput } from '../../../../src/web-console/modules/hooks/HookTypes.js';

const now = new Date('2026-12-01T12:00:00Z');
beforeEach(() => jest.useFakeTimers({ now }));
afterEach(() => jest.useRealTimers());

function fixture(lastUsedAt: Date | null) {
  const issued = createHookCredential(randomUUID(), parseHookCredentialInput({ hostPlatform: 'codex' }), 1, now);
  const row = { credential: { ...issued.credential, lastUsedAt }, userVersion: 1 };
  const limit = jest.fn<() => Promise<unknown[]>>().mockImplementation(async () => [row]);
  const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, limit };
  const updateWhere = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const set = jest.fn(() => ({ where: updateWhere }));
  const select = jest.fn(() => chain), update = jest.fn(() => ({ set }));
  const tx = { select, update, execute: async () => [{ currentUser: 'fixture_admin', canBypassRls: true }] };
  const database = { transaction: async (work: (transaction: unknown) => Promise<unknown>) => work(tx) } as unknown as DatabaseInstance;
  return { row, select, update, set, store: new PostgresHookStore(database), token: issued.token };
}

describe('hook last-use write throttling keeps authentication uncached', () => {
  it('writes first use and refreshes only after the 60-second window', async () => {
    const f = fixture(null);
    expect(await f.store.verify('Bearer ' + f.token)).not.toBeNull();
    expect(f.set).toHaveBeenCalledWith({ lastUsedAt: now });
    f.row.credential.lastUsedAt = now;
    jest.setSystemTime(now.getTime() + 60_000);
    expect(await f.store.verify('Bearer ' + f.token)).not.toBeNull();
    expect(f.update).toHaveBeenCalledTimes(1);
    jest.setSystemTime(now.getTime() + 60_001);
    expect(await f.store.verify('Bearer ' + f.token)).not.toBeNull();
    expect(f.update).toHaveBeenCalledTimes(2);
    expect(f.set).toHaveBeenLastCalledWith({ lastUsedAt: new Date(now.getTime() + 60_001) });
    expect(f.select).toHaveBeenCalledTimes(3);
  });

  it('skips UPDATE entirely for repeated fresh uses but still reads credentials every time', async () => {
    const f = fixture(new Date(now.getTime() - 30_000));
    await f.store.verify('Bearer ' + f.token);
    await f.store.verify('Bearer ' + f.token);
    expect(f.select).toHaveBeenCalledTimes(2);
    expect(f.update).not.toHaveBeenCalled();
  });

  it('does not cache authzVersion, scope or secret validity during the fresh-use window', async () => {
    const f = fixture(now);
    f.row.userVersion++;
    expect(await f.store.verify('Bearer ' + f.token)).toBeNull();
    f.row.userVersion--;
    Object.assign(f.row.credential, { scope: 'other' });
    expect(await f.store.verify('Bearer ' + f.token)).toBeNull();
    Object.assign(f.row.credential, { scope: 'permission:evaluate' });
    expect(await f.store.verify('Bearer ' + newHookToken(f.row.credential.id))).toBeNull();
    expect(f.select).toHaveBeenCalledTimes(3);
    expect(f.update).not.toHaveBeenCalled();
  });
});
