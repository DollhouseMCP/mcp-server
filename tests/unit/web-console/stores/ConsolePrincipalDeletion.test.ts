import { describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';

import { WouldOrphanAccountsAdminError } from '../../../../src/web-console/stores/IConsoleAccountAdminStore.js';
import { deleteConsolePrincipalWithTx } from '../../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import {
  accountAllowlistEntries,
  auditHmacKeys,
  authKv,
  companionAuthChallenges,
  companionPushDevices,
  elements,
  portfolioSyncJobs,
  userIntegrations,
  users,
} from '../../../../src/database/schema/index.js';
import type { DrizzleTx } from '../../../../src/database/db-utils.js';
import { tombstoneDigest } from '../../../../src/database/allowlistTombstone.js';
import { denyKeyRow, useAllowlistDenyKey } from '../../../helpers/web-console/allowlistDenyKey.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const ADMIN_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb2';
const DELETED_AT = new Date('2026-07-07T12:00:00.000Z');
const ACCOUNTS = [
  { sub: 'sub-1', provider: 'github', externalSub: '42', email: 'a@b.com', rawProfile: { login: 'octo' } },
];

interface SelectNode {
  where(): SelectNode;
  limit(): SelectNode;
  for(): Promise<unknown>;
  then(resolve: (value: unknown) => void, reject: (error: unknown) => void): Promise<unknown>;
}

// A tx where the hard `DELETE FROM users` raises a 23503 FK violation unless hardDelete is set,
// forcing the anonymize-tombstone branch. Both selects (users, auth_accounts) are served.
function txMock({ hardDelete = false, transactionError, executeRows }: {
  hardDelete?: boolean;
  transactionError?: unknown;
  executeRows?: unknown[][];
} = {}) {
  let executeCall = 0;
  const denyKey = randomBytes(32);
  const keyRow = denyKeyRow(denyKey);
  const events: string[] = [];
  const deletes: { readonly table: unknown; readonly predicate: unknown }[] = [];
  const inserts: { readonly table: unknown; readonly values: unknown }[] = [];
  const from = (table: unknown): SelectNode => {
    let rows: unknown[] = ACCOUNTS;
    if (table === users) {
      rows = [{ id: USER_ID, email: 'a@b.com' }];
    } else if (table === auditHmacKeys) {
      rows = [keyRow];
    } else if (table === accountAllowlistEntries) {
      rows = [];
    }
    const node: SelectNode = {
      where: () => node,
      limit: () => node,
      for: () => {
        if (table === users) events.push('select:users:for_update');
        return Promise.resolve(rows);
      },
      then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
    };
    return node;
  };
  const tx = {
    execute: (query: unknown) => {
      const chunks = (query as { queryChunks?: Array<{ value?: string[] }> } | undefined)?.queryChunks ?? [];
      const sqlText = chunks.flatMap(chunk => chunk?.value ?? []).join('');
      events.push(sqlText.includes('pg_advisory_xact_lock') ? 'execute:advisory_lock' : 'execute:query');
      return Promise.resolve(executeRows?.[executeCall++] ?? []);
    },
    select: () => ({ from }),
    delete: (table: unknown) => ({
      where: (predicate: unknown) => {
        deletes.push({ table, predicate });
        return Promise.resolve();
      },
    }),
    transaction: () => {
      if (hardDelete) return Promise.resolve();
      return Promise.reject(transactionError ?? { code: '23503' });
    },
    update: () => ({
      set: () => ({ where: () => ({ returning: () => Promise.resolve([{ authzVersion: 5 }]) }) }),
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        inserts.push({ table, values });
        return Promise.resolve();
      },
    }),
  };
  return { tx: tx as unknown as DrizzleTx, deletes, inserts, events, denyKey };
}

describe('deleteConsolePrincipalWithTx', () => {
  useAllowlistDenyKey();

  it.each(['23503', '23001'])('anonymizes and purges only the target when a retained reference raises %s', async code => {
    const { tx, deletes, inserts } = txMock({ transactionError: { cause: { code } } });
    const deletionTransactionStartedAt = Date.now();

    const outcome = await deleteConsolePrincipalWithTx(tx, {
      userId: USER_ID,
      deletedByUserId: ADMIN_ID,
      deletedAt: DELETED_AT,
    });

    expect(outcome).toMatchObject({ userId: USER_ID, outcome: 'anonymized' });
    const tables = deletes.map(d => d.table);
    // Cascade-closure content is purged (via purgeUserScopedData), scoped to this user...
    expect(tables).toContain(elements);
    expect(deletes.find(d => d.table === elements)?.predicate).toEqual(eq(elements.userId, USER_ID));
    for (const table of [companionAuthChallenges, companionPushDevices]) {
      expect(deletes.find(d => d.table === table)?.predicate).toEqual(eq(table.userId, USER_ID));
    }
    expect(tables.indexOf(portfolioSyncJobs)).toBeLessThan(tables.indexOf(userIntegrations));
    // ...and the non-FK identity/credential tables are purged too (via purgeNonCascadeUserIdentity).
    expect(tables).toContain(authKv);
    expect(inserts).toEqual([expect.objectContaining({ table: accountAllowlistEntries })]);
    const tombstones = inserts[0]?.values as Array<{ revokedAt: Date }>;
    expect(tombstones[0]?.revokedAt.getTime()).toBeGreaterThanOrEqual(deletionTransactionStartedAt);
    expect(tombstones[0]?.revokedAt).not.toEqual(DELETED_AT);
  });

  it('hard-deletes (users row removed) when nothing RESTRICT-references the user', async () => {
    const { tx } = txMock({ hardDelete: true });

    const outcome = await deleteConsolePrincipalWithTx(tx, {
      userId: USER_ID,
      deletedByUserId: ADMIN_ID,
      deletedAt: DELETED_AT,
    });

    expect(outcome).toMatchObject({ userId: USER_ID, outcome: 'deleted' });
  });

  it('propagates a non-FK error from the hard-delete attempt (the whole tx then rolls back)', async () => {
    const { tx } = txMock({ transactionError: { code: '40001' } }); // serialization failure, not 23503

    await expect(deleteConsolePrincipalWithTx(tx, {
      userId: USER_ID,
      deletedByUserId: ADMIN_ID,
      deletedAt: DELETED_AT,
    }))
      .rejects.toMatchObject({ code: '40001' });
  });

  it('retains only keyed allowlist deny tombstones by default (admin deletion)', async () => {
    const { tx, inserts, denyKey } = txMock();
    await deleteConsolePrincipalWithTx(tx, { userId: USER_ID, deletedByUserId: ADMIN_ID, deletedAt: DELETED_AT });
    const rows = inserts[0].values as { normalizedValue: string; displayValue: string }[];
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.normalizedValue)).toEqual(expect.arrayContaining([
      tombstoneDigest(denyKey, 'email', 'a@b.com'),
      tombstoneDigest(denyKey, 'github_id', '42'),
      tombstoneDigest(denyKey, 'github_username', 'octo'),
    ]));
    for (const row of rows) {
      expect(row.normalizedValue).toMatch(/^hmac-sha256:v1:[a-f0-9]{64}$/);
      expect(row.displayValue).toBe(row.normalizedValue);
    }
  });

  it('writes NO plaintext allowlist deny tombstone when createAllowlistDenyTombstone is false (self-serve GDPR Art. 17)', async () => {
    const { tx, deletes, inserts } = txMock();
    await deleteConsolePrincipalWithTx(tx, {
      userId: USER_ID,
      deletedByUserId: USER_ID,
      deletedAt: DELETED_AT,
      createAllowlistDenyTombstone: false,
    });
    expect(inserts.filter(entry => entry.table === accountAllowlistEntries)).toEqual([]);
    expect(deletes.map(d => d.table)).toContain(accountAllowlistEntries);
  });

  it('enforces the atomic last-admin guard for every deletion mode and deletes nothing when it trips', async () => {
    const { tx, deletes, events } = txMock({
      executeRows: [
        [], // pg_advisory_xact_lock
        [{ disabled_at: null, is_account_admin: true }],
        [{ id: USER_ID }],
      ],
    });
    await expect(deleteConsolePrincipalWithTx(tx, {
      userId: USER_ID,
      deletedByUserId: USER_ID,
      deletedAt: DELETED_AT,
    })).rejects.toThrow(WouldOrphanAccountsAdminError);
    expect(deletes).toHaveLength(0);
    // Advisory serialization lock must be acquired BEFORE locking any `users` row to prevent AB/BA deadlocks.
    expect(events.indexOf('execute:advisory_lock')).toBe(0);
    expect(events.indexOf('select:users:for_update')).toBeGreaterThan(0);
  });

  it('allows deleting an account administrator when another enabled administrator remains', async () => {
    const { tx, events } = txMock({
      hardDelete: true,
      executeRows: [
        [], // pg_advisory_xact_lock
        [{ disabled_at: null, is_account_admin: true }],
        [{ id: USER_ID }, { id: ADMIN_ID }],
      ],
    });
    await expect(deleteConsolePrincipalWithTx(tx, {
      userId: USER_ID,
      deletedByUserId: ADMIN_ID,
      deletedAt: DELETED_AT,
    })).resolves.toMatchObject({ outcome: 'deleted' });
    expect(events.indexOf('execute:advisory_lock')).toBe(0);
  });
});
