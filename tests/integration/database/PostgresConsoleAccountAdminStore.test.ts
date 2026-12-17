import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import { lockAuthPrincipalsWithTx } from '../../../src/database/authPrincipalLock.js';
import { updateSubjectDenialsWithTx } from '../../../src/database/allowlistTombstone.js';
import { verifyAdminAuditRow, type AdminAuditChainMaterial } from '../../../src/web-console/audit/AdminAuditChain.js';
import { env } from '../../../src/config/env.js';
import { AccountAdminIdentityService } from '../../../src/web-console/modules/account-admin/AccountAdminIdentityService.js';
import { PostgresAccountAdminMutationTransactionRunner } from '../../../src/web-console/modules/account-admin/AccountAdminMutationTransaction.js';
import type { ConsoleRequest, ConsoleRouteDefinition } from '../../../src/web-console/platform/ConsolePlatformTypes.js';
import * as schema from '../../../src/database/schema/index.js';
import { PostgresConsoleAccountAdminStore } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { TEST_DB_ADMIN_URL } from './test-db-helpers.js';

const required = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
const TIED_AT = new Date('2099-12-11T12:00:00.123Z');
const LATER_AT = new Date('2099-12-11T12:00:00.124Z');
const BEFORE_FIXTURES = new Date('2099-12-11T12:00:00.122Z');

required('PostgresConsoleAccountAdminStore cursor pagination', () => {
  const cursorParameters: unknown[][] = [];
  const client = postgres(TEST_DB_ADMIN_URL, {
    ssl: false,
    debug: (_connection, query, params) => {
      if (query.includes('::timestamptz')) {
        cursorParameters.push([...params]);
      }
    },
  });
  const db = drizzle(client, { schema });
  const store = new PostgresConsoleAccountAdminStore(db);

  afterAll(async () => {
    await client.end();
  });

  it('pages principals in timestamp and UUID order across a tie', async () => {
    const prefix = `pagination-${randomUUID()}`;
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()].sort();
    cursorParameters.length = 0;
    await db.insert(schema.users).values([
      { id: third, username: `${prefix}-latest`, createdAt: LATER_AT },
      { id: second, username: `${prefix}-second`, createdAt: TIED_AT },
      { id: first, username: `${prefix}-first`, createdAt: TIED_AT },
    ]);

    try {
      const page1 = await store.listPrincipals({ search: prefix, limit: 1 });
      expect(page1.items.map(item => item.userId)).toEqual([first]);
      expect(page1.nextCursor).toEqual({ createdAt: TIED_AT, userId: first });

      const page2 = await store.listPrincipals({ search: prefix, limit: 2, after: page1.nextCursor! });
      expect(page2.items.map(item => item.userId)).toEqual([second, third]);
      expect(page2.nextCursor).toBeNull();
      expect(cursorParameters).toEqual([expect.arrayContaining([TIED_AT.toISOString(), first])]);
      expect(cursorParameters.flat().some(parameter => parameter instanceof Date)).toBe(false);
    } finally {
      await db.delete(schema.users).where(inArray(schema.users.id, [first, second, third]));
    }
  });

  it('pages unlinked identities in timestamp and subject order across a tie', async () => {
    const prefix = `pagination-${randomUUID()}`;
    const rows = [
      { externalSub: `${prefix}-c`, createdAt: LATER_AT },
      { externalSub: `${prefix}-b`, createdAt: TIED_AT },
      { externalSub: `${prefix}-a`, createdAt: TIED_AT },
    ].map(row => ({ ...row, provider: 'github', sub: `github_${row.externalSub}` }));
    const [third, second, first] = rows.map(row => row.sub);
    cursorParameters.length = 0;
    await db.insert(schema.authAccounts).values(rows);

    try {
      const page1 = await store.listUnlinkedIdentities({
        limit: 1,
        after: { createdAt: BEFORE_FIXTURES, sub: 'github_pagination-start' },
      });
      expect(page1.items.map(item => item.sub)).toEqual([first]);
      expect(page1.nextCursor).toEqual({ createdAt: TIED_AT, sub: first });

      const page2 = await store.listUnlinkedIdentities({ limit: 2, after: page1.nextCursor! });
      expect(page2.items.map(item => item.sub)).toEqual([second, third]);
      expect(page2.nextCursor).toBeNull();
      expect(cursorParameters).toHaveLength(2);
      expect(cursorParameters[1]).toEqual(expect.arrayContaining([TIED_AT.toISOString(), first]));
      expect(cursorParameters.flat().some(parameter => parameter instanceof Date)).toBe(false);
    } finally {
      await db.delete(schema.authAccounts).where(inArray(schema.authAccounts.sub, [first, second, third]));
    }
  });
});

required('PostgresConsoleAccountAdminStore audited links', () => {
  const connect = () => postgres(TEST_DB_ADMIN_URL, { ssl: false, max: 1 });
  const first = connect();
  const second = connect();
  const observer = connect();
  const db = drizzle(first, { schema });
  const contender = drizzle(second, { schema });
  const material = { keyId: 'link-audit-test', key: randomBytes(32) };
  const route: ConsoleRouteDefinition = {
    method: 'POST', path: '/api/v1/admin/accounts/users/:user_id/identities/link', audience: 'admin',
    requiredCapability: 'console:admin:accounts', auditOperation: 'accounts.identities.link',
    auditExecution: 'handler_transaction', idempotency: 'required', elevation: 'admin_5m',
    handler: async () => ({ status: 200 }),
  };

  afterAll(async () => {
    await Promise.all([first.end(), second.end(), observer.end()]);
  });

  async function fixture(provider = 'github') {
    const [actor, target, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(schema.users).values([actor, target, other].map(id => ({ id, username: 'link-' + id })));
    const externalSub = randomBytes(32).toString('base64url');
    const sub = provider + '_' + externalSub;
    await db.insert(schema.authAccounts).values({ sub, provider, externalSub, unlinkedAt: BEFORE_FIXTURES });
    return { actor, target, other, sub };
  }

  function attempt(database: typeof db, actor: string, userId: string, sub: string) {
    const correlationId = randomUUID();
    const requestKey = randomUUID();
    const req = {
      body: { sub },
      get: (name: string) => name.toLowerCase() === 'idempotency-key' ? requestKey : undefined,
      consoleContext: { correlationId, receivedAt: TIED_AT },
      consoleAuthentication: {
        userId: actor, authSub: 'local_' + actor, sessionIdHash: randomBytes(32), authzVersion: 1,
        grantedCapabilities: ['console:admin:accounts'], elevation: null,
      },
    } as unknown as ConsoleRequest;
    const run = (resolve = async () => material) => new AccountAdminIdentityService({
      accountAdminStore: new PostgresConsoleAccountAdminStore(database),
      transactionRunner: new PostgresAccountAdminMutationTransactionRunner({ db: database, hmacKeyResolver: { resolve } }),
      now: () => TIED_AT,
    }).linkIdentity(req, route, userId);
    return { run, correlationId };
  }

  async function checkAudit(correlationId: string, targetUserId: string | null, result: string, errorCode: string | null) {
    const rows = await db.select().from(schema.adminAuditEvents).where(eq(schema.adminAuditEvents.correlationId, correlationId));
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      targetUserId, result, errorCode, resourceId: null, operation: 'accounts.identities.link', occurredAt: TIED_AT,
    });
    expect(row.argsRedacted).toEqual({ operation: 'link' });
    expect(row.resultDetailRedacted).toEqual({ linked: result === 'approved' });
    expect(verifyAdminAuditRow(row as AdminAuditChainMaterial, material)).toEqual({ status: 'verified', reason: null });
  }

  // Each writer has its own single-connection pool. Observe real contention
  // before releasing the first transaction, without relying on a timed sleep.
  async function waitForBlock(pid: number) {
    for (let i = 0; i < 200; i++) {
      const [row] = await observer`SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS waiting`;
      if (row.waiting) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('link did not wait for the first transaction');
  }

  it.each(['already_linked', 'linked_elsewhere'])('serializes two attempts and signs the %s decision', async conflict => {
    const { actor, target, other, sub } = await fixture();
    const secondTarget = conflict === 'already_linked' ? target : other;
    const winner = attempt(db, actor, target, sub);
    const loser = attempt(contender, actor, secondTarget.toUpperCase(), sub);
    const [{ pid }] = await second`SELECT pg_backend_pid() AS pid`;
    let waiting: ReturnType<typeof loser.run> | undefined;
    // The key resolver runs after the guarded update, while the locks are held.
    const response = await winner.run(async () => {
      waiting = loser.run();
      await waitForBlock(pid);
      return material;
    });
    expect(response).toEqual({ status: 200, body: { user_id: target, sub, linked: true } });
    expect(await waiting).toMatchObject({ status: 409, body: { code: conflict } });
    expect(await db.select().from(schema.authAccounts).where(eq(schema.authAccounts.sub, sub)))
      .toMatchObject([{ userId: target, unlinkedAt: null, updatedAt: TIED_AT }]);
    await checkAudit(winner.correlationId, target, 'approved', null);
    await checkAudit(loser.correlationId, secondTarget, 'conflict', conflict);
  });

  it.each(['delete', 'tombstone', 'remove login'])('handles concurrent %s before lock acquisition', async change => {
    const { actor, target, sub } = await fixture();
    const link = attempt(contender, actor, target, sub);
    const [{ pid }] = await second`SELECT pg_backend_pid() AS pid`;
    let waiting: ReturnType<typeof link.run> | undefined;
    const removeLogin = change === 'remove login';
    await db.transaction(async tx => {
      if (removeLogin) {
        await tx.delete(schema.authAccounts).where(eq(schema.authAccounts.sub, sub));
      } else {
        const user = eq(schema.users.id, target);
        await tx.select().from(schema.users).where(user).for('update');
        if (change === 'delete') await tx.delete(schema.users).where(user);
        else await tx.update(schema.users).set({ deletedAt: TIED_AT, disabledAt: TIED_AT }).where(user);
      }
      waiting = link.run();
      await waitForBlock(pid);
    });
    expect(await waiting).toMatchObject({ status: 404, body: { code: 'not_found' } });
    await checkAudit(link.correlationId, removeLogin ? target : null, 'failed', removeLogin ? 'identity_missing' : 'principal_missing');
    const logins = await db.select().from(schema.authAccounts).where(eq(schema.authAccounts.sub, sub));
    expect(logins).toMatchObject(removeLogin ? [] : [{ userId: null, unlinkedAt: BEFORE_FIXTURES }]);
  });

  it('allows administrative attachment without re-enabling a disabled account', async () => {
    const { actor, target, sub } = await fixture();
    await db.update(schema.users).set({ disabledAt: BEFORE_FIXTURES }).where(eq(schema.users.id, target));
    const link = attempt(db, actor, target, sub);
    expect(await link.run()).toEqual({ status: 200, body: { user_id: target, sub, linked: true } });
    expect(await db.select().from(schema.users).where(eq(schema.users.id, target)))
      .toMatchObject([{ disabledAt: BEFORE_FIXTURES }]);
    await checkAudit(link.correlationId, target, 'approved', null);
  });

  it('rolls back the mapping and detach marker when key resolution fails after the update', async () => {
    const { actor, target, sub } = await fixture();
    const link = attempt(db, actor, target, sub);
    await expect(link.run(async () => { throw new Error('key unavailable'); })).rejects.toThrow('key unavailable');
    expect(await db.select().from(schema.authAccounts).where(eq(schema.authAccounts.sub, sub)))
      .toMatchObject([{ userId: null, unlinkedAt: BEFORE_FIXTURES }]);
    expect(await db.select().from(schema.adminAuditEvents).where(eq(schema.adminAuditEvents.correlationId, link.correlationId)))
      .toEqual([]);
  });

  it.each(['apple', 'microsoft'] as const)('preserves the %s subject ban and detach marker', async provider => {
    const { actor, target, sub } = await fixture(provider);
    await db.transaction(async tx => {
      await lockAuthPrincipalsWithTx(tx, [sub]);
      await updateSubjectDenialsWithTx(tx, provider, [sub], true);
    });
    try {
      const link = attempt(db, actor, target, sub);
      expect(await link.run()).toMatchObject({ status: 422, body: { code: 'identity_link_not_allowed' } });
      await checkAudit(link.correlationId, target, 'rejected', 'policy_denied');
      expect(await db.select().from(schema.authAccounts).where(eq(schema.authAccounts.sub, sub)))
        .toMatchObject([{ userId: null, unlinkedAt: BEFORE_FIXTURES }]);
    } finally {
      await db.transaction(async tx => {
        await lockAuthPrincipalsWithTx(tx, [sub]);
        await updateSubjectDenialsWithTx(tx, provider, [sub], false);
      });
    }
  });
});

required('PostgresConsoleAccountAdminStore unlink invariant', () => {
  // Dedicated one-connection clients ensure concurrent transactions cannot share a connection.
  const clients = [0, 1].map(() => postgres(TEST_DB_ADMIN_URL, { ssl: false, max: 1 }));
  const databases = clients.map(client => drizzle(client, { schema }));
  const store = new PostgresConsoleAccountAdminStore(databases[0]);
  const services = databases.map(db => new AccountAdminIdentityService({
    accountAdminStore: new PostgresConsoleAccountAdminStore(db),
    transactionRunner: new PostgresAccountAdminMutationTransactionRunner({
      db, hmacKeyResolver: { resolve: () => Promise.resolve({ keyId: 'unlink-test', key: Buffer.alloc(32, 7) }) },
    }),
  }));
  const route = {
    method: 'POST', path: '/api/v1/admin/accounts/users/:user_id/identities/unlink',
    requiredCapability: 'console:admin:accounts', auditOperation: 'accounts.identities.unlink',
  } as ConsoleRouteDefinition;

  afterAll(async () => {
    await Promise.all(clients.map(client => client.end()));
  });

  const authConfig = {
    DOLLHOUSE_AUTH_ENABLED: env.DOLLHOUSE_AUTH_ENABLED,
    DOLLHOUSE_AUTH_PROVIDER: env.DOLLHOUSE_AUTH_PROVIDER,
    DOLLHOUSE_AUTH_METHODS: env.DOLLHOUSE_AUTH_METHODS,
  };
  afterEach(() => { Object.assign(env, authConfig); });

  async function fixture(secondProvider: string) {
    Object.assign(env, { DOLLHOUSE_AUTH_ENABLED: true, DOLLHOUSE_AUTH_PROVIDER: 'embedded', DOLLHOUSE_AUTH_METHODS: ['github'] });
    const userId = randomUUID();
    const rows = ['github', secondProvider].map(provider => {
      const externalSub = randomUUID();
      return { provider, externalSub, sub: `${provider}_${externalSub}`, userId };
    });
    // The append-only audit chain retains its referenced principal until test DB teardown.
    await databases[0].insert(schema.users).values({ id: userId, username: `unlink-${userId}` });
    await databases[0].insert(schema.authAccounts).values(rows);
    const unlink = (index: number) => services[index].unlinkIdentity({
      body: { sub: rows[index].sub }, get: () => undefined,
      consoleContext: { correlationId: randomUUID(), receivedAt: new Date() },
      consoleAuthentication: { userId, authSub: rows[0].sub, sessionIdHash: Buffer.alloc(32), elevation: null },
    } as unknown as ConsoleRequest, route, userId);
    const audit = () => clients[0]`SELECT result, error_code, resource_id FROM admin_audit_events
      WHERE target_user_id = ${userId} AND operation = 'accounts.identities.unlink' ORDER BY sequence_id`;
    return { userId, rows, unlink, audit };
  }

  it('commits just one detach and records both outcomes on concurrent connections', async () => {
    const { userId, rows, unlink, audit } = await fixture('github');
    const results = await Promise.all([unlink(0), unlink(1)]);
    expect(results.map(result => result.status).sort()).toEqual([200, 422]);
    const winner = results.findIndex(result => result.status === 200);
    expect(results[1 - winner].body).toMatchObject({ code: 'cannot_unlink_last_identity' });
    expect(await store.listLinkedIdentities(userId)).toMatchObject([{ sub: rows[1 - winner].sub, provider: 'github' }]);
    expect(await audit()).toEqual([
      { result: 'approved', error_code: null, resource_id: rows[winner].sub },
      { result: 'rejected', error_code: 'cannot_unlink_last_identity', resource_id: rows[1 - winner].sub },
    ]);
  });

  it('rejects unlink when only a disabled provider would remain', async () => {
    const { userId, rows, unlink, audit } = await fixture('magic-link');
    expect(await unlink(0)).toMatchObject({ status: 422, body: { code: 'cannot_unlink_last_identity' } });
    expect(await store.listLinkedIdentities(userId)).toHaveLength(2);
    expect(await audit()).toEqual([
      { result: 'rejected', error_code: 'cannot_unlink_last_identity', resource_id: rows[0].sub },
    ]);
  });
});
