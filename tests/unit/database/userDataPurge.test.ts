import { env } from '../../../src/config/env.js';
import { describe, expect, it } from '@jest/globals';
import { createHmac, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';

import {
  collectDeletionIdentity,
  getRegisteredUserScopedPurgeHooks,
  purgeNonCascadeUserIdentity,
  purgeUserScopedData,
  registerUserScopedPurgeHook,
  unregisterUserScopedPurgeHook,
} from '../../../src/database/userDataPurge.js';
import {
  auditHmacKeys,
  approvalAuditEvents,
  accountAllowlistEntries,
  authAllowlist,
  authIdentityEvents,
  authKv,
  companionAlertReplies,
  companionAuthChallenges,
  companionIngestTokens,
  companionPushDevices,
  consoleLoginTransactions,
  consoleSessions,
  dangerZoneBlocks,
  dangerZoneBlockEvidence,
  elements,
  hookDeviceAuthorizations,
  integrationProviderDescriptors,
  portfolioSyncJobs,
  runtimeSessionPresence,
  securityInvalidationEvents,
  sessionActivationEvents,
  sessionActivityEvents,
  sessions,
  userIntegrations,
  userOauthTokens,
  userSettings,
} from '../../../src/database/schema/index.js';
import type { DrizzleTx } from '../../../src/database/db-utils.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const ADMIN_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb2';
const DELETED_AT = new Date('2026-08-19T12:00:00.000Z');

const key = randomBytes(32);
env.DOLLHOUSE_DB_SECRET_KEK_ID = 'purge';
env.DOLLHOUSE_DB_SECRET_KEK = randomBytes(32).toString('base64');

function expectedDigest(kind: string, value: string) {
  return 'hmac-sha256:v1:' + createHmac('sha256', key)
    .update(`allowlist-deny-v1\0${kind}\0${value}`).digest('hex');
}

function captureTx(
  grantRows: readonly { id: string }[] = [],
  keyRows: readonly { secret: string; format: number }[] = [{ secret: key.toString('base64'), format: 1 }],
) {
  const deletes: { readonly table: unknown; readonly predicate: unknown }[] = [];
  const updates: { readonly table: unknown; readonly values: unknown; readonly predicate: unknown }[] = [];
  const inserts: { readonly table: unknown; readonly values: unknown }[] = [];
  const executes: unknown[] = [];
  const tx = {
    execute: (statement: unknown) => {
      executes.push(statement);
      return Promise.resolve([]);
    },
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === auditHmacKeys) return { limit: async () => keyRows };
          if (table === accountAllowlistEntries) return { limit: async () => [{ id: 'deny' }] };
          return Promise.resolve(grantRows);
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (predicate: unknown) => {
        deletes.push({ table, predicate });
        return Promise.resolve();
      },
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: (predicate: unknown) => {
          updates.push({ table, values, predicate });
          return Promise.resolve();
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        inserts.push({ table, values });
        return Promise.resolve();
      },
    }),
  };
  return { tx: tx as unknown as DrizzleTx, deletes, updates, inserts, executes };
}

describe('collectDeletionIdentity', () => {
  it('gathers deduped, lowercased identity values from the account and its logins', () => {
    const identity = collectDeletionIdentity('User@Example.com', [
      { sub: 'sub-1', provider: 'github', externalSub: '42', email: 'GH@x.com', rawProfile: { login: 'OctoCat' } },
      { sub: 'sub-2', provider: 'google', externalSub: 'g-1', email: null, rawProfile: null },
    ]);

    expect(identity.subs).toEqual(['sub-1', 'sub-2']);
    expect([...identity.emails].sort((a, b) => a.localeCompare(b))).toEqual(['gh@x.com', 'user@example.com']);
    expect(identity.githubIds).toEqual(['42']);
    expect(identity.githubLogins).toEqual(['octocat']);
  });

  it('handles an account with no email or github login', () => {
    const identity = collectDeletionIdentity(null, [
      { sub: 's', provider: 'local', externalSub: 'x', email: null, rawProfile: null },
    ]);
    expect(identity).toEqual({
      subs: ['s'],
      emails: [],
      githubIds: [],
      githubLogins: [],
      accountAllowlistIdentities: [],
    });
  });

  it('reads the projected GitHub username persisted under rawProfile.user', () => {
    const identity = collectDeletionIdentity(null, [{
      sub: 'github_42',
      provider: 'github',
      externalSub: '42',
      email: null,
      rawProfile: { user: { id: 42, login: 'Insomnolence', name: 'Todd' } },
    }]);

    expect(identity.githubLogins).toEqual(['insomnolence']);
  });

  it('uses allowlist canonicalization for deletion identities', () => {
    const identity = collectDeletionIdentity(' Cafe\u0301@Example.com ', [
      {
        sub: 'sub-1',
        provider: 'github',
        externalSub: ' 184286 ',
        email: 'CAF\u00c9@EXAMPLE.COM',
        rawProfile: { login: ' Octo\u0301Cat ' },
      },
    ]);

    expect(identity.emails).toEqual([
      'caf\u00e9@example.com',
      ' cafe\u0301@example.com ',
    ]);
    expect(identity.githubIds).toEqual(['184286', ' 184286 ']);
    expect(identity.githubLogins).toEqual([
      'oct\u00f3cat',
      ' octo\u0301cat ',
    ]);
    expect(identity.accountAllowlistIdentities).toEqual([
      { kind: 'email', normalizedValue: 'caf\u00e9@example.com' },
      { kind: 'email', normalizedValue: 'caf\u00c9@example.com' },
      { kind: 'github_id', normalizedValue: '184286' },
      { kind: 'github_username', normalizedValue: 'oct\u00f3cat' },
    ]);
  });

  it('retains a legacy NFD spelling so deletion removes pre-canonicalization rows', () => {
    const identity = collectDeletionIdentity('cafe\u0301@example.com', []);

    expect(identity.emails).toEqual([
      'caf\u00e9@example.com',
      'cafe\u0301@example.com',
    ]);
  });

  it('preserves non-ASCII email case in console allowlist deletion keys', () => {
    const identity = collectDeletionIdentity('CAF\u00c9@EXAMPLE.COM', []);

    expect(identity.emails).toContain('caf\u00e9@example.com');
    expect(identity.accountAllowlistIdentities).toEqual([
      { kind: 'email', normalizedValue: 'caf\u00c9@example.com' },
    ]);
  });
});

describe('purgeUserScopedData', () => {
  it('purges the whole user-owned cascade closure, scoped to the user, sync-jobs before integrations', async () => {
    const { tx, deletes } = captureTx();

    await purgeUserScopedData(tx, USER_ID);

    const tables = deletes.map(d => d.table);
    for (const table of [
      sessionActivityEvents, portfolioSyncJobs, userIntegrations, userOauthTokens,
      integrationProviderDescriptors, securityInvalidationEvents, runtimeSessionPresence,
      sessionActivationEvents, approvalAuditEvents, consoleLoginTransactions, consoleSessions,
      hookDeviceAuthorizations, companionAlertReplies, companionAuthChallenges, companionPushDevices, companionIngestTokens,
      sessions, userSettings, elements, dangerZoneBlocks, dangerZoneBlockEvidence,
    ]) {
      expect(tables).toContain(table);
    }
    // Scope: each purge targets exactly this user.
    expect(deletes.find(d => d.table === elements)?.predicate).toEqual(eq(elements.userId, USER_ID));
    expect(deletes.find(d => d.table === hookDeviceAuthorizations)?.predicate)
      .toEqual(eq(hookDeviceAuthorizations.userId, USER_ID));
    expect(deletes.find(d => d.table === companionAlertReplies)?.predicate)
      .toEqual(eq(companionAlertReplies.userId, USER_ID));
    expect(deletes.find(d => d.table === companionAuthChallenges)?.predicate)
      .toEqual(eq(companionAuthChallenges.userId, USER_ID));
    expect(deletes.find(d => d.table === companionPushDevices)?.predicate)
      .toEqual(eq(companionPushDevices.userId, USER_ID));
    expect(deletes.find(d => d.table === companionIngestTokens)?.predicate)
      .toEqual(eq(companionIngestTokens.userId, USER_ID));
    expect(deletes.find(d => d.table === integrationProviderDescriptors)?.predicate)
      .toEqual(eq(integrationProviderDescriptors.ownerUserId, USER_ID));
    // Ordering: RESTRICT dependency.
    expect(tables.indexOf(portfolioSyncJobs)).toBeLessThan(tables.indexOf(userIntegrations));
  });

  it('runs registered and per-call deletion hooks before core table deletes without domain coupling', async () => {
    const { tx, deletes } = captureTx();
    const order: string[] = [];
    const hookName = 'test-domain-hook';
    registerUserScopedPurgeHook(hookName, async (_innerTx, id) => {
      expect(id).toBe(USER_ID);
      expect(deletes).toHaveLength(0);
      order.push('registered');
    });
    try {
      expect(getRegisteredUserScopedPurgeHooks()).toContain(hookName);
      await purgeUserScopedData(tx, USER_ID, [async (_innerTx, id) => {
        expect(id).toBe(USER_ID);
        expect(deletes).toHaveLength(0);
        order.push('extra');
      }]);
      expect(order).toEqual(['registered', 'extra']);
      expect(deletes.length).toBeGreaterThan(0);
    } finally {
      unregisterUserScopedPurgeHook(hookName);
    }
    expect(getRegisteredUserScopedPurgeHooks()).not.toContain(hookName);
  });
});

describe('purgeNonCascadeUserIdentity', () => {
  it('writes non-ASCII email tombstones with the console normalization rule', async () => {
    const { tx, inserts } = captureTx();

    await purgeNonCascadeUserIdentity(
      tx,
      collectDeletionIdentity('CAF\u00c9@EXAMPLE.COM', []),
      ADMIN_ID,
      DELETED_AT,
    );

    expect(inserts).toEqual([{
      table: accountAllowlistEntries,
      values: [expect.objectContaining({
        kind: 'email',
        normalizedValue: expectedDigest('email', 'caf\u00c9@example.com'),
        revokedAt: DELETED_AT,
      })],
    }]);
  });

  it('purges auth_kv per subject, identity events by sub, and allowlist by matched identity', async () => {
    const { tx, deletes, updates, inserts, executes } = captureTx();

    await purgeNonCascadeUserIdentity(tx, {
      subs: ['sub-1', 'sub-2'],
      emails: ['a@b.com'],
      githubIds: ['42'],
      githubLogins: ['octo'],
      accountAllowlistIdentities: [
        { kind: 'email', normalizedValue: 'a@b.com' },
        { kind: 'github_id', normalizedValue: '42' },
        { kind: 'github_username', normalizedValue: 'octo' },
      ],
    }, ADMIN_ID, DELETED_AT);

    // Each subject clears a matching bootstrap claim and its account-linked K/V rows.
    expect(deletes.filter(d => d.table === authKv)).toHaveLength(4);
    expect(deletes.filter(d => d.table === authIdentityEvents)).toHaveLength(1);
    expect(deletes.filter(d => d.table === authAllowlist)).toHaveLength(1);
    expect(updates).toEqual([]);
    expect(deletes.filter(d => d.table === accountAllowlistEntries)).toHaveLength(1);
    expect(inserts).toEqual([{
      table: accountAllowlistEntries,
      values: [
        ['email', 'a@b.com'], ['github_id', '42'], ['github_username', 'octo'],
      ].map(([kind, value]) => expect.objectContaining({
        kind, normalizedValue: expectedDigest(kind, value), displayValue: expectedDigest(kind, value),
        revokedAt: DELETED_AT, revokedByUserId: ADMIN_ID,
      })),
    }]);
    // Two subject locks plus one lock for each canonical allowlist identity.
    expect(executes).toHaveLength(5);
  });

  it.each([
    [[], 'missing'],
    [[{ secret: randomBytes(8).toString('base64'), format: 1 }], 'expected at least'],
    [[{ secret: 'v2:Ag==', format: 2 }], 'envelope'],
    [[{ secret: 'v2:Ag==', format: 1 }], 'format'],
  ] as const)('fails closed if existing deny keys are missing or invalid (%s)', async (rows, message) => {
    const { tx, inserts } = captureTx([], rows);
    await expect(purgeNonCascadeUserIdentity(
      tx, collectDeletionIdentity('a@b.com', []), ADMIN_ID, DELETED_AT,
    )).rejects.toThrow(message);
    expect(inserts).toEqual([]);
  });

  it('also purges auth_kv rows linked to the account\'s grants by grantId', async () => {
    const { tx, deletes } = captureTx([{ id: 'grant-1' }, { id: 'grant-2' }]);

    await purgeNonCascadeUserIdentity(
      tx,
      { subs: ['sub-1'], emails: [], githubIds: [], githubLogins: [], accountAllowlistIdentities: [] },
      ADMIN_ID,
      DELETED_AT,
    );

    // one subject → bootstrap claim + two grant-linked deletes + one accountId delete.
    expect(deletes.filter(d => d.table === authKv)).toHaveLength(4);
  });

  it('deletes matching account_allowlist_entries and writes zero plaintext PII tombstones when createAllowlistDenyTombstone is false (GDPR Art. 17 self-serve erasure)', async () => {
    const { tx, deletes, updates, inserts } = captureTx();

    await purgeNonCascadeUserIdentity(tx, {
      subs: ['sub-1'],
      emails: ['alice@example.test'],
      githubIds: ['42'],
      githubLogins: ['octo'],
      accountAllowlistIdentities: [
        { kind: 'email', normalizedValue: 'alice@example.test' },
        { kind: 'github_id', normalizedValue: '42' },
        { kind: 'github_username', normalizedValue: 'octo' },
      ],
    }, USER_ID, DELETED_AT, { createAllowlistDenyTombstone: false });

    expect(inserts).toEqual([]);
    expect(updates).toEqual([]);
    expect(deletes.filter(d => d.table === accountAllowlistEntries)).toHaveLength(1);
    expect(deletes.filter(d => d.table === authAllowlist)).toHaveLength(1);
    expect(deletes.filter(d => d.table === authIdentityEvents)).toHaveLength(1);
    expect(deletes.filter(d => d.table === authKv)).toHaveLength(2);
  });

  it('deletes nothing when the account has no resolvable identity', async () => {
    const { tx, deletes, updates, inserts, executes } = captureTx();
    await purgeNonCascadeUserIdentity(
      tx,
      { subs: [], emails: [], githubIds: [], githubLogins: [], accountAllowlistIdentities: [] },
      ADMIN_ID,
      DELETED_AT,
    );
    expect(deletes).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(inserts).toHaveLength(0);
    expect(executes).toHaveLength(0);
  });
});
