import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { users } from '../../../src/database/schema/users.js';
import { hookCredentials } from '../../../src/database/schema/hookCredentials.js';
import { PostgresHookStore } from '../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { parseHookCredentialInput } from '../../../src/web-console/modules/hooks/HookTypes.js';
import { closeTestDb, getTestAdminDb, isDatabaseAvailable } from './test-db-helpers.js';

const required = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
required('PostgreSQL hook usage timestamp throttling', () => {
  const owner = randomUUID();
  let store: PostgresHookStore;
  beforeAll(async () => {
    if (!await isDatabaseAvailable()) throw new Error('Required PostgreSQL fixture unavailable');
    await getTestAdminDb().insert(users).values({ id: owner, username: 'hook-throttle-' + owner });
    store = new PostgresHookStore(getTestAdminDb());
  });
  afterAll(async () => {
    await getTestAdminDb().delete(users).where(eq(users.id, owner));
    await closeTestDb();
  });
  const issue = () => store.issue(owner, parseHookCredentialInput({ hostPlatform: 'codex' }));
  async function snapshot(id: string) {
    const rows = await getTestAdminDb().select({ used: hookCredentials.lastUsedAt, version: sql<string>`xmin::text` })
      .from(hookCredentials).where(eq(hookCredentials.id, id));
    return rows[0];
  }

  it('records first use, performs no fresh-row writes, and refreshes an expired window', async () => {
    const c = await issue();
    expect((await snapshot(c.credential.id)).used).toBeNull();
    expect(await store.verify('Bearer ' + c.token)).not.toBeNull();
    const first = await snapshot(c.credential.id);
    expect(first.used).toBeInstanceOf(Date);
    expect((await Promise.all(Array.from({ length: 8 }, () => store.verify('Bearer ' + c.token)))).every(Boolean)).toBe(true);
    // xmin changes even for an UPDATE that writes the same timestamp: equality
    // proves the rapid requests did not write this credential row at all.
    expect(await snapshot(c.credential.id)).toEqual(first);
    const stale = new Date(Date.now() - 61_000);
    await getTestAdminDb().update(hookCredentials).set({ lastUsedAt: stale }).where(eq(hookCredentials.id, c.credential.id));
    expect((await Promise.all(Array.from({ length: 8 }, () => store.verify('Bearer ' + c.token)))).every(Boolean)).toBe(true);
    const refreshed = await snapshot(c.credential.id);
    expect(refreshed.used!.getTime()).toBeGreaterThan(stale.getTime());
    expect(await store.verify('Bearer ' + c.token)).not.toBeNull();
    expect(await snapshot(c.credential.id)).toEqual(refreshed);
  });

  it('checks account invalidation and revocation inside the fresh-use window', async () => {
    const c = await issue();
    expect(await store.verify('Bearer ' + c.token)).not.toBeNull();
    const before = await snapshot(c.credential.id);
    await getTestAdminDb().update(users).set({ authzVersion: 2 }).where(eq(users.id, owner));
    expect(await store.verify('Bearer ' + c.token)).toBeNull();
    await getTestAdminDb().update(users).set({ authzVersion: 1, disabledAt: new Date() }).where(eq(users.id, owner));
    expect(await store.verify('Bearer ' + c.token)).toBeNull();
    await getTestAdminDb().update(users).set({ disabledAt: null, activationState: 'pending_activation' }).where(eq(users.id, owner));
    expect(await store.verify('Bearer ' + c.token)).toBeNull();
    await getTestAdminDb().update(users).set({ activationState: 'active', deletedAt: new Date() }).where(eq(users.id, owner));
    expect(await store.verify('Bearer ' + c.token)).toBeNull();
    await getTestAdminDb().update(users).set({ deletedAt: null }).where(eq(users.id, owner));
    expect(await snapshot(c.credential.id)).toEqual(before);
    expect(await store.revoke(owner, c.credential.id)).toBe(true);
    expect(await store.verify('Bearer ' + c.token)).toBeNull();
  });
});
