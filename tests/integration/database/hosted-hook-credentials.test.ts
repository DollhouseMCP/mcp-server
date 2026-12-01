import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { getTestDb, getTestAdminDb, ensureTestUser, ensureTestUserB, isDatabaseAvailable, closeTestDb } from './test-db-helpers.js';
import { withUserContext } from '../../../src/database/rls.js';
import { hookCredentials, hookDecisions } from '../../../src/database/schema/hookCredentials.js';
import { PostgresHookStore } from '../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { PostgresHookWindowStore } from '../../../src/web-console/modules/hooks/PostgresHookWindowStore.js';
import { HookRateLimiter } from '../../../src/web-console/modules/hooks/HookRateLimiter.js';
import { parseHookCredentialInput } from '../../../src/web-console/modules/hooks/HookTypes.js';

describe('PostgreSQL hosted hook credentials, RLS, quotas and audit', () => {
  let available = false, a: string, b: string, store: PostgresHookStore;
  const owned: string[] = [];
  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL fixture unavailable');
    if (!available) return;
    a = await ensureTestUser(); b = await ensureTestUserB(); store = new PostgresHookStore(getTestAdminDb());
  });
  afterAll(async () => {
    if (available) for (const id of owned) await getTestAdminDb().delete(hookCredentials).where(eq(hookCredentials.id, id));
    await closeTestDb();
  });
  it('stores hashes only, enforces tenant RLS and composite tenant foreign keys', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'claude_code' })); owned.push(issued.credential.id);
    const verified = await store.verify('Bearer ' + issued.token); expect(verified?.userId).toBe(a);
    const rows = await withUserContext(getTestDb(), a, tx => tx.select().from(hookCredentials).where(eq(hookCredentials.id, issued.credential.id)));
    expect(rows).toHaveLength(1); expect(JSON.stringify(rows)).not.toContain(issued.token);
    expect(rows[0].lastUsedAt).toBeInstanceOf(Date);
    expect(await withUserContext(getTestDb(), b, tx => tx.select().from(hookCredentials).where(eq(hookCredentials.id, issued.credential.id)))).toEqual([]);
    expect(await store.revoke(b, issued.credential.id)).toBe(false);
    const audit = { id: randomUUID(), userId: b, credentialId: issued.credential.id, installationId: issued.credential.installationId,
      toolName: 'Bash', inputHash: 'fixture:hmac-only', decision: 'deny' as const, reasonCode: 'policy' as const, sessionIds: [], createdAt: new Date() };
    await expect(store.audit(audit)).rejects.toThrow();
    await store.audit({ ...audit, userId: a });
    expect(await withUserContext(getTestDb(), b, tx => tx.select().from(hookDecisions).where(eq(hookDecisions.credentialId, issued.credential.id)))).toEqual([]);
    expect(JSON.stringify(await store.decisions(a))).not.toContain(issued.token);
    const schema = await getTestAdminDb().execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'hook_decisions'`);
    expect(JSON.stringify(schema)).not.toMatch(/raw_input|command|tool_input|response|token_hash/u);
  });
  it('rotates without unpinning disconnected sessions, rejects prior tokens, expiry, revocation and single-use replay', async () => {
    if (!available) return;
    const input = parseHookCredentialInput({ hostPlatform: 'codex', pinnedSessionId: randomUUID() });
    const issued = await store.issue(a, input); owned.push(issued.credential.id);
    const rotated = await store.update(a, issued.credential.id, parseHookCredentialInput({ hostPlatform: 'codex' }), true);
    expect(rotated?.credential.pinnedSessionId).toBe(input.pinnedSessionId);
    expect(await store.verify('Bearer ' + issued.token)).toBeNull();
    expect(await store.verify('Bearer ' + rotated!.token)).not.toBeNull();
    const id = randomUUID();
    expect((await Promise.all(Array.from({ length: 8 }, () => store.claimApproval(a, issued.credential.id, id)))).filter(Boolean)).toHaveLength(1);
    await store.revoke(a, issued.credential.id); expect(await store.verify('Bearer ' + rotated!.token)).toBeNull();
    const exp = await store.issue(a, input); owned.push(exp.credential.id);
    await getTestAdminDb().execute(sql`UPDATE hook_credentials SET created_at = NOW() - interval '2 days', expires_at = NOW() - interval '1 day' WHERE id = ${exp.credential.id}`);
    expect(await store.verify('Bearer ' + exp.token)).toBeNull();
  });
  it('admits a concurrent 60-call burst across independent limiter instances without CAS retry loss', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'antigravity' })); owned.push(issued.credential.id);
    const c = (await store.verify('Bearer ' + issued.token))!;
    let now = Date.now();
    const left = new HookRateLimiter(new PostgresHookWindowStore(getTestAdminDb()), () => now);
    const right = new HookRateLimiter(new PostgresHookWindowStore(getTestAdminDb()), () => now);
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? left : right).consume(c)));
    expect(results.filter(Boolean)).toHaveLength(60); expect(await left.consume(c)).toBe(false);
    now += 5001; expect(await right.consume(c)).toBe(true);
  });
});
