import { randomBytes } from 'node:crypto';
import { afterEach, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { checkAllowlistGate, type AtomicAccountProvisioningInput } from '../../../../src/auth/embedded-as/allowlistGate.js';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { logger } from '../../../../src/utils/logger.js';
import { authAccounts, authIdentityEvents, authKv } from '../../../../src/database/schema/auth.js';
import { auditHmacKeys } from '../../../../src/database/schema/auditHmacKeys.js';
import { tombstoneDigest } from '../../../../src/database/allowlistTombstone.js';
import { accountAllowlistEntries } from '../../../../src/database/schema/webConsole.js';
import { PostgresConsoleAccountAllowlistStore } from '../../../../src/web-console/stores/PostgresConsoleAccountAllowlistStore.js';
import { denyKeyRow, useAllowlistDenyKey } from '../../../helpers/web-console/allowlistDenyKey.js';

const SUB = 'github_42';
const EMAIL = 'signup@example.test';
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const identity = { sub: SUB, method: 'github' as const, provider: 'github', externalSub: '42', email: EMAIL };
const account = {
  sub: SUB, provider: 'github', externalSub: '42', email: EMAIL, emailVerified: true,
  displayName: 'Signup Fixture', createdAt: NOW, updatedAt: NOW,
};

function allowanceDb(tombstoned: boolean) {
  const key = randomBytes(32);
  const keyRow = denyKeyRow(key);
  const digest = tombstoneDigest(key, 'email', EMAIL);
  const dialect = new PgDialect();
  const accountWrites = jest.fn();
  const auditWrites = jest.fn((_event: Record<string, unknown>) => Promise.resolve());
  const handleIdentityLookup = (table: unknown, filter: SQL) => {
    const { sql, params } = dialect.sqlToQuery(filter);
    if (table === accountAllowlistEntries && tombstoned && sql.includes('is not null') && params.includes(digest)) {
      return [{ authorityOrder: 1 }];
    }
    return [];
  };
  const where = (table: unknown, filter: SQL) => ({
    orderBy: () => ({
      limit: () => ({ for: () => Promise.resolve(handleIdentityLookup(table, filter)) }),
    }),
    limit: () => table === auditHmacKeys ? [keyRow] : ({
      for: () => {
        expect(table).toBe(authKv);
        return Promise.resolve([]);
      },
    }),
  });
  const runTransaction = (work: (transaction: unknown) => Promise<unknown>) => work(tx);
  const tx = {
    execute: () => Promise.resolve([{ canBypassRls: true, currentUser: 'postgres', allowed: true }]),
    select: () => ({
      from: (table: unknown) => ({ where: (filter: SQL) => where(table, filter) }),
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, unknown>) => {
        if (table === authIdentityEvents) return auditWrites(row);
        expect(table).toBe(authAccounts);
        accountWrites(row);
        return {
          onConflictDoUpdate: () => ({ returning: () => Promise.resolve([{ sub: SUB }]) }),
        };
      },
    }),
    transaction: jest.fn(runTransaction),
  };
  const database = { transaction: runTransaction } as unknown as DatabaseInstance;
  return { database, accountWrites, auditWrites, savepoint: tx.transaction };
}

describe('PostgresConsoleAccountAllowlistStore self-signup authority', () => {
  useAllowlistDenyKey();
  afterEach(() => { jest.restoreAllMocks(); });

  it('reports a failed success insert once and propagates it to the enclosing transaction', async () => {
    const { database, accountWrites, auditWrites, savepoint } = allowanceDb(false);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = new Error(EMAIL);
    auditWrites.mockRejectedValueOnce(error);
    const store = new PostgresConsoleAccountAllowlistStore(database);
    await expect(store.provisionAccountIfAllowed({
      identity, account, required: true, selfSignupEnabled: true, existingAccount: true,
      successAuditEvent: { type: 'auth.social.identity_changed', sub: SUB, timestamp: NOW },
    })).rejects.toBe(error);
    expect(savepoint).not.toHaveBeenCalled();
    expect(accountWrites).toHaveBeenCalledTimes(1);
    expect(auditWrites).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([['auth.identity_audit_write_failed', { stage: 'committed', method: 'github' }]]);
  });

  it.each([
    { enabled: false, verified: true, existing: false, tombstone: false, allowed: false },
    { enabled: false, verified: false, existing: true, tombstone: false, allowed: false },
    { enabled: true, verified: true, existing: false, tombstone: false, allowed: true },
    { enabled: true, verified: false, existing: true, tombstone: false, allowed: true },
    { enabled: true, verified: true, existing: false, tombstone: true, allowed: false },
    { enabled: true, verified: false, existing: true, tombstone: true, allowed: false },
    { enabled: true, verified: false, existing: false, tombstone: false, allowed: false },
  ])('applies the allowlist and tombstone rules for %j', async ({ enabled, verified, existing, tombstone, allowed }) => {
    const { database, accountWrites, auditWrites } = allowanceDb(tombstone);
    const store = new PostgresConsoleAccountAllowlistStore(database);
    const input: AtomicAccountProvisioningInput = {
      identity, account, required: true, selfSignupEnabled: enabled, selfSignupVerified: verified, existingAccount: existing,
      successAuditEvent: { type: 'auth.social.identity_changed', sub: SUB, timestamp: NOW },
    };

    await expect(store.provisionAccountIfAllowed(input)).resolves.toMatchObject({ allowed });
    expect(accountWrites).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(accountWrites).toHaveBeenCalledWith(expect.objectContaining({ sub: SUB, email: EMAIL }));
    expect(auditWrites).toHaveBeenCalledTimes(1);
    expect(auditWrites).toHaveBeenCalledWith(expect.objectContaining({
      type: allowed ? 'auth.social.identity_changed' : 'auth.allowlist_denied',
      sub: SUB,
    }));
  });

  it('preserves the denial on a failed savepoint insert with one redacted warning', async () => {
    const { database, accountWrites, auditWrites, savepoint } = allowanceDb(true);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    auditWrites.mockRejectedValueOnce(new Error(EMAIL));
    const store = new PostgresConsoleAccountAllowlistStore(database);
    await expect(store.provisionAccountIfAllowed({
      identity, account, required: true, selfSignupEnabled: true, existingAccount: true,
    })).resolves.toMatchObject({ allowed: false });
    expect(savepoint).toHaveBeenCalledTimes(1);
    expect(auditWrites).toHaveBeenCalledTimes(1);
    expect(accountWrites).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['auth.identity_audit_write_failed', { stage: 'denied', method: 'github' }]]);
  });

  it('blocks returning users when the non-Postgres signup gate is disabled', async () => {
    await expect(checkAllowlistGate(identity, {
      storage: new InMemoryAuthStorageLayer(), required: true, selfSignupEnabled: false, existingAccount: true,
    })).resolves.toMatchObject({ allowed: false });
  });
});
