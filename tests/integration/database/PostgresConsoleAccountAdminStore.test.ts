import { afterAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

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
