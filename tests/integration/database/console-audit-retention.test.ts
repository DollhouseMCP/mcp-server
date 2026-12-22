import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import { hookCredentials, users } from '../../../src/database/schema/index.js';
import { ConsoleStoreCleanupScheduler } from '../../../src/web-console/lifecycle/ConsoleStoreCleanupScheduler.js';
import { createHookCredential, parseHookCredentialInput } from '../../../src/web-console/modules/hooks/HookTypes.js';
import { PostgresConsoleAuditRetentionStore } from '../../../src/web-console/stores/PostgresConsoleAuditRetentionStore.js';
import { closeTestDb, getTestAdminDb, getTestDb } from './test-db-helpers.js';

const required = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
// Keep the cutoff well before other suites' events in the shared test database.
const before = new Date('1990-01-01T00:00:00Z');
const db = getTestAdminDb;

function sweep() {
  const unused = { sweepExpired: async () => 0 };
  return new ConsoleStoreCleanupScheduler({
    now: () => before,
    stores: {
      sessionStore: unused,
      loginTransactionStore: unused,
      idempotencyStore: unused,
      sessionActivityStore: new PostgresConsoleAuditRetentionStore(db(), 'sessionActivityEvents'),
      approvalAuditStore: new PostgresConsoleAuditRetentionStore(db(), 'approvalAuditEvents'),
      hookDecisionStore: new PostgresConsoleAuditRetentionStore(db(), 'hookDecisions'),
      sessionActivationStore: new PostgresConsoleAuditRetentionStore(db(), 'sessionActivationEvents'),
      dangerZoneBlockStore: new PostgresConsoleAuditRetentionStore(db(), 'dangerZoneBlocks'),
    },
  }).runOnce();
}

function counts(count: number) {
  return {
    sessionActivityEvents: count, approvalAuditEvents: count, hookDecisions: count,
    sessionActivationEvents: count, dangerZoneBlocks: count,
  };
}

async function seed(userId: string, ages: number[], copies = 1) {
  await db().execute(sql`
    WITH events AS (
      SELECT ${userId}::uuid AS owner, age::text || '-' || n AS label,
             ${before.toISOString()}::timestamptz - age * interval '24 hours' AS at
      FROM unnest(ARRAY[${sql.join(ages.map(age => sql`${age}::int`), sql`, `)}]) AS age
      CROSS JOIN generate_series(1, ${copies}::int) AS n
    ), activity AS (
      INSERT INTO session_activity_events (user_id, session_id, occurred_at, level, subsystem, event)
      SELECT owner, label, at, 'info', 'test', 'test' FROM events
    ), approval AS (
      INSERT INTO approval_audit_events (id, user_id, session_id, occurred_at, account_correlation_id, tool_name, result)
      SELECT gen_random_uuid()::text, owner, label, at, gen_random_uuid(), 'test', 'approved' FROM events
    ), hooks AS (
      INSERT INTO hook_decisions (id, user_id, credential_id, installation_id, tool_name, input_hash, decision, reason_code, created_at)
      SELECT gen_random_uuid(), owner, c.id, c.installation_id, label, 'fixture', 'allow', 'policy', at
      FROM events JOIN hook_credentials c ON c.user_id = owner
    ), activation AS (
      INSERT INTO session_activation_events (user_id, session_id, occurred_at, element_type, element_name, action)
      SELECT owner, label, at, 'skills', 'test', 'activated' FROM events
    )
    INSERT INTO danger_zone_blocks (user_id, agent_name, blocked_at, block)
    SELECT owner, label, at, '{}'::jsonb FROM events
  `);
}

async function survivors(userId: string) {
  const rows = await db().execute(sql`
    SELECT session_id AS label FROM session_activity_events WHERE user_id = ${userId}
    UNION ALL SELECT session_id FROM approval_audit_events WHERE user_id = ${userId}
    UNION ALL SELECT tool_name FROM hook_decisions WHERE user_id = ${userId}
    UNION ALL SELECT session_id FROM session_activation_events WHERE user_id = ${userId}
    UNION ALL SELECT agent_name FROM danger_zone_blocks WHERE user_id = ${userId}
  `);
  return rows.map(row => row.label).sort();
}

required('scheduled PostgreSQL audit retention', () => {
  const [free, pro, fallback, zero, high, queue] = Array.from({ length: 6 }, () => randomUUID());
  const ids = [free, pro, fallback, zero, high, queue];
  beforeAll(async () => {
    await db().insert(users).values(ids.map(id => ({ id, username: `ttl-${id}` })));
    const input = parseHookCredentialInput({ hostPlatform: 'custom' });
    await db().insert(hookCredentials).values(ids.map(id => createHookCredential(id, input, 1).credential));
    await db().execute(sql`
      INSERT INTO entitlements (user_id, effective_tier, retention_days, max_elements, max_storage_bytes,
        max_sessions, supervision_credits_monthly, over_limit_policy, policy_digest)
      SELECT id, tier, days, 1, 1, 1, 1, 'human_confirm_fallback', repeat('a', 64)
      FROM (VALUES (${free}::uuid, 'free', 7), (${pro}::uuid, 'pro', 30),
        (${zero}::uuid, 'free', 0), (${high}::uuid, 'team', 365)) AS plans(id, tier, days)
    `);
  });

  afterAll(async () => {
    try {
      await db().delete(users).where(inArray(users.id, ids));
    } finally {
      await closeTestDb();
    }
  });

  it('applies individual windows, clamping, fallback and strict boundaries on every table', async () => {
    await seed(free, [7, 8]);
    await seed(pro, [15, 31]);
    await seed(fallback, [90, 91]);
    await seed(zero, [1, 2]);
    await seed(high, [90, 91]);
    await expect(sweep()).resolves.toMatchObject({ errors: [], removed: counts(5) });
    for (const [id, age] of [[free, 7], [pro, 15], [fallback, 90], [zero, 1], [high, 90]] as const) {
      expect(await survivors(id)).toEqual(Array(5).fill(`${age}-1`));
    }
  });

  it('skips locked candidates, commits multiple batches and leaves excess rows for the next tick', async () => {
    await seed(queue, [100], 5002);
    await db().transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM danger_zone_blocks WHERE user_id = ${queue} AND agent_name = '100-1' FOR UPDATE`);
      await tx.execute(sql`SELECT 1 FROM hook_decisions WHERE user_id = ${queue} AND tool_name = '100-1' FOR UPDATE`);
      await expect(sweep()).resolves.toMatchObject({ errors: [], removed: counts(5000) });
      await expect(sweep()).resolves.toMatchObject({ errors: [], removed: { ...counts(2), dangerZoneBlocks: 1, hookDecisions: 1 } });
    });
    expect(await survivors(queue)).toEqual(['100-1', '100-1']);
    await expect(sweep()).resolves.toMatchObject({ errors: [], removed: { ...counts(0), dangerZoneBlocks: 1, hookDecisions: 1 } });
    expect(await survivors(queue)).toEqual([]);
  });

  it.each(['approvalAuditEvents', 'hookDecisions'] as const)('refuses to sweep %s under the tenant role', async target => {
    const store = new PostgresConsoleAuditRetentionStore(getTestDb(), target);
    await expect(store.sweepExpired(before)).rejects.toThrow('BYPASSRLS');
  });
});
