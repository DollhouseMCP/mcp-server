import { afterAll, beforeAll, afterEach, describe, expect, it } from '@jest/globals';
import { createOwnedDatabaseUsers } from './owned-database-users.js';
import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import { DatabaseTenantMemoryRegistry } from '../../../src/storage/DatabaseTenantMemoryRegistry.js';
import { DATABASE_MEMORY_LEGACY_PROFILE } from '../../../src/storage/DatabaseMemoryLegacyMutationGuard.js';
import type { DatabaseMemoryManagerDepsFactory } from '../../../src/di/registrars/ElementManagerServiceRegistrar.js';
import { randomUUID, randomBytes } from 'node:crypto';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { closeTestDb, isDatabaseAvailable, getTestDb, getTestAdminDb } from './test-db-helpers.js';
import { createHttpTestEnvironment, connectHttpClient } from '../../helpers/httpTransportHelper.js';
import { env as runtimeEnv } from '../../../src/config/env.js';
import { TEST_DB_URL, TEST_DB_ADMIN_URL } from './test-db-helpers.js';
import type { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { DatabaseDangerZoneBlockStore } from '../../../src/state/DatabaseDangerZoneBlockStore.js';
import type { DangerZoneEnforcer } from '../../../src/security/DangerZoneEnforcer.js';
import type { AutonomyContext } from '../../../src/elements/agents/types.js';
import { evaluateAutonomy } from '../../../src/elements/agents/autonomyEvaluator.js';

const original = { DOLLHOUSE_MASTER_ENCRYPTION_KEY: runtimeEnv.DOLLHOUSE_MASTER_ENCRYPTION_KEY,
  DOLLHOUSE_STORAGE_BACKEND: runtimeEnv.DOLLHOUSE_STORAGE_BACKEND, DOLLHOUSE_DATABASE_URL: runtimeEnv.DOLLHOUSE_DATABASE_URL,
  DOLLHOUSE_DATABASE_ADMIN_URL: runtimeEnv.DOLLHOUSE_DATABASE_ADMIN_URL, DOLLHOUSE_DATABASE_SSL: runtimeEnv.DOLLHOUSE_DATABASE_SSL };
afterEach(() => { Object.assign(runtimeEnv, original); });
afterAll(closeTestDb);
describe('Contextual user block persistence', () => {
  let available = false;
  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL unavailable');
    if (!available) process.stdout.write('Skipping contextual user block persistence: PostgreSQL unavailable\n');
  });
  it('initializes a database memory tenant first encountered inside HTTP context', async () => {
    if (!available) return;
    const owned = await createOwnedDatabaseUsers(1);
    const userId = owned.ids[0];
    let env: Awaited<ReturnType<typeof createIntegrationContainer>> | undefined;
    let memories: DatabaseTenantMemoryRegistry | undefined;
    try {
      env = await createIntegrationContainer();
      const admin = getTestAdminDb();
      const container = env.container;
      // Durable admission rows reject DELETE: keep this fixture's row in a rolled-back transaction.
      const rollback = new Error('Owned tenant fixture rollback');
      try {
        await admin.transaction(async tx => {
          await tx.execute(sql`INSERT INTO memory_backend_modes(user_id,backend,protocol_version,profile,mode,generation)
            VALUES (${userId}::uuid,'database',1,${DATABASE_MEMORY_LEGACY_PROFILE},'legacy',1)`);
          await tx.execute(sql`SET LOCAL ROLE dollhouse_app`);
          const tracker = container.resolve<ContextTracker>('ContextTracker');
          const session = { userId, sessionId: randomUUID(), tenantId: null, transport: 'http' as const, createdAt: Date.now() };
          memories = new DatabaseTenantMemoryRegistry({ db: tx as unknown as DatabaseInstance, getEffectiveTenant: () => userId,
            createManagerDeps: container.resolve<DatabaseMemoryManagerDepsFactory>('DatabaseMemoryManagerDepsFactory'),
            getAttribution: () => ({ contextRoot: 'fixture', sessionId: session.sessionId, transport: 'http' }),
          });
          const registry = memories;
          await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
            const capture = registry.capture();
            expect(await registry.resolve(capture)).toBeDefined();
          });
          throw rollback;
        });
      } catch (error) { if (error !== rollback) throw error; }
      expect(await admin.execute(sql`SELECT user_id FROM memory_backend_modes WHERE user_id = ${userId}::uuid`)).toHaveLength(0);
    } finally {
      try { memories?.close(); await env?.dispose(); }
      finally { await owned.dispose(); }
    }
  });

  it('keeps a resumed block with its database user when the session is no longer registered', async () => {
    if (!available) return;
    const ownedUsers = await createOwnedDatabaseUsers(3);
    const [, userId, thirdUser] = ownedUsers.ids;
    Object.assign(runtimeEnv, { DOLLHOUSE_MASTER_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      DOLLHOUSE_STORAGE_BACKEND: 'database', DOLLHOUSE_DATABASE_URL: TEST_DB_URL,
      DOLLHOUSE_DATABASE_ADMIN_URL: TEST_DB_ADMIN_URL, DOLLHOUSE_DATABASE_SSL: 'disable' });
    let env: Awaited<ReturnType<typeof createHttpTestEnvironment>> | undefined;
    let handle: Awaited<ReturnType<typeof connectHttpClient>> | undefined;
    try {
      env = await createHttpTestEnvironment({ userIdSequence: [userId] });
      const root = env.container;
      const startupUser = root.resolve<string>('CurrentUserId');
      expect(startupUser).toBe(ownedUsers.ids[0]);
      expect(startupUser).not.toBe(userId);
      const db = getTestDb();
      handle = await connectHttpClient(env.runtime);
      const registry = root.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const tracker = root.resolve<ContextTracker>('ContextTracker');
      const session = env.sessionContexts[0];
      const owner = registry.get(session.sessionId)!.resolve<DangerZoneEnforcer>('DangerZoneEnforcer');
      const agentName = `scoped-${randomUUID()}`;
      const manager = root.resolve<{
        _dangerZoneEnforcer: AutonomyContext['dangerZoneEnforcer'];
        _verificationStore: AutonomyContext['verificationStore'];
      }>('AgentManager');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const pending = tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
        await gate;
        return evaluateAutonomy({ agentName, stepCount: 1, currentStepDescription: 'Completed review',
          currentStepOutcome: 'success', nextActionHint: 'drop database production', riskScore: 100,
          sessionId: session.sessionId, sessionTransport: 'http',
          dangerZoneEnforcer: manager._dangerZoneEnforcer, verificationStore: manager._verificationStore });
      });
      await handle.disconnect();
      expect(registry.get(session.sessionId)).toBeUndefined();
      release();
      await expect(pending).rejects.toMatchObject({ code: 'SESSION_SCOPE_UNAVAILABLE' });
      expect(await owner.flush()).toBe(true);
      const owned = await new DatabaseDangerZoneBlockStore(db, userId).load();
      const startup = await new DatabaseDangerZoneBlockStore(db, startupUser).load();
      expect(owned.status).toBe('loaded');
      expect(startup.status).toBe('loaded');
      if (owned.status !== 'loaded' || startup.status !== 'loaded') throw new Error('Expected readable block snapshots');
      expect(owned.value[agentName]).toBeDefined();
      expect(startup.value[agentName]).toBeUndefined();
      const third = await new DatabaseDangerZoneBlockStore(db, thirdUser).load();
      expect(third.status).toBe('loaded');
      if (third.status === 'loaded') expect(third.value[agentName]).toBeUndefined();
    } finally {
      try { await handle?.disconnect(); }
      finally { try { await env?.cleanup(); } finally { await ownedUsers.dispose(); } }
    }
  }, 30000);
});
