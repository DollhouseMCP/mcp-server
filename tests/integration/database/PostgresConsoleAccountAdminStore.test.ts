import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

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
