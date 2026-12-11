import { createOwnedDatabaseUsers } from './owned-database-users.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IUserPathResolver } from '../../../src/paths/IUserPathResolver.js';
import type { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import { createPortfolioModule } from '../../../src/web-console/modules/portfolio/PortfolioModule.js';
import { PORTFOLIO_IMPORT_PATH } from '../../../src/web-console/modules/portfolio/PortfolioImportRequest.js';
import { InMemoryPortfolioSyncJobStore } from '../../../src/web-console/stores/InMemoryPortfolioSyncJobStore.js';
import { afterAll, beforeAll, afterEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { env as runtimeEnv } from '../../../src/config/env.js';
import { createHttpTestEnvironment } from '../../helpers/httpTransportHelper.js';
import { TEST_DB_URL, TEST_DB_ADMIN_URL, isDatabaseAvailable, closeTestDb } from './test-db-helpers.js';
import { resolveSelfSignupUserContext } from '../../../src/web-console/WebConsoleRegistrar.js';
import { PortfolioStoreStarterPortfolioProvisioner } from '../../../src/web-console/signup/StarterPortfolioProvisioner.js';
import { ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { PortfolioService } from '../../../src/web-console/modules/portfolio/PortfolioService.js';
import type { ConsoleRequest } from '../../../src/web-console/platform/ConsolePlatformTypes.js';
import type { IUserIntegrationStore } from '../../../src/web-console/stores/IUserIntegrationStore.js';
import type { IPortfolioSyncJobStore } from '../../../src/web-console/stores/IPortfolioSyncJobStore.js';
import type { UserIdResolver } from '../../../src/database/UserContext.js';

import { AeadSecretEncryptionService, ConsolePortfolioSyncExecutor, InMemoryUserIntegrationStore, integrationSecretContext, type UserIntegrationRecord, type UserIntegrationProvider } from '../../../src/web-console/index.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { SessionActivationRegistry } from '../../../src/state/SessionActivationState.js';

import { ActivationService } from '../../../src/web-console/modules/activations/ActivationService.js';
import { PostgresSessionActivationStateAdapter } from '../../../src/web-console/modules/activations/PostgresSessionActivationStateAdapter.js';
import { PostgresRuntimeSessionControlStore } from '../../../src/web-console/services/runtime/PostgresRuntimeSessionControlStore.js';

const original = { DOLLHOUSE_MASTER_ENCRYPTION_KEY: runtimeEnv.DOLLHOUSE_MASTER_ENCRYPTION_KEY,
  DOLLHOUSE_STORAGE_BACKEND: runtimeEnv.DOLLHOUSE_STORAGE_BACKEND, DOLLHOUSE_DATABASE_URL: runtimeEnv.DOLLHOUSE_DATABASE_URL,
  DOLLHOUSE_DATABASE_ADMIN_URL: runtimeEnv.DOLLHOUSE_DATABASE_ADMIN_URL, DOLLHOUSE_DATABASE_SSL: runtimeEnv.DOLLHOUSE_DATABASE_SSL };
afterEach(() => {
  runtimeEnv.DOLLHOUSE_STORAGE_BACKEND = original.DOLLHOUSE_STORAGE_BACKEND;
  jest.restoreAllMocks();
});

describe('database console callers', () => {
  let available = false;
  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL unavailable');
    if (!available) process.stdout.write('Skipping database console callers: PostgreSQL unavailable\n');
  });
  afterAll(closeTestDb);
  afterEach(() => { if (available) Object.assign(runtimeEnv, original); });

  it('runs database console authoring, activation, signup starter and sync callers', async () => {
    if (!available) return;
    Object.assign(runtimeEnv, { DOLLHOUSE_MASTER_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      DOLLHOUSE_STORAGE_BACKEND: 'database', DOLLHOUSE_DATABASE_URL: TEST_DB_URL,
      DOLLHOUSE_DATABASE_ADMIN_URL: TEST_DB_ADMIN_URL, DOLLHOUSE_DATABASE_SSL: 'disable' });
    const owned = await createOwnedDatabaseUsers(2);
    const starterUserId = owned.ids[1];
    let env: Awaited<ReturnType<typeof createHttpTestEnvironment>> | undefined;
    try {
      env = await createHttpTestEnvironment();
      const root = env.container;
      const userId = root.resolve<string>('CurrentUserId');
      expect(userId).toBe(owned.ids[0]);
      const managers = { personas: root.resolve('PersonaManager'), skills: root.resolve('SkillManager'),
        templates: root.resolve('TemplateManager'), agents: root.resolve('AgentManager'),
        ensembles: root.resolve('EnsembleManager'), memories: root.resolve('MemoryManager') } as ManagerBackedPortfolioManagers;
      const store = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: root.resolve<UserIdResolver>('UserIdResolver') });
      const withUserContext = resolveSelfSignupUserContext(root, () => new Date())!;
      const service = new PortfolioService(store, {} as IUserIntegrationStore, {} as IPortfolioSyncJobStore);
      const req = { params: {}, query: {}, headers: {}, body: {}, consoleAuthentication: { userId,
        sessionIdHash: Buffer.alloc(32, 7), authSub: 'console-fixture', authzVersion: 1,
        grantedCapabilities: ['console:self'], elevation: null } } as unknown as ConsoleRequest;
      await withUserContext(userId, async () => {
        req.body = { name: 'contextual-console', metadata: { description: 'Console fixture' }, content: 'Original instructions' };
        const created = await service.createElement(req, 'skills');
        expect(created.status).toBe(201);
        const now = new Date(), sid = randomUUID();
        const runtimeStore = new PostgresRuntimeSessionControlStore(root.resolve('SystemDatabaseInstance'));
        await runtimeStore.registerPresence({ sessionId: sid, userId, accountCorrelationId: randomUUID(),
          replicaId: 'fixture', transport: 'streamable-http', clientInfo: { name: 'fixture' },
          startedAt: now, lastActiveAt: now, leaseUntil: new Date(now.getTime() + 60000) });
        const activationState = new PostgresSessionActivationStateAdapter(root.resolve('SystemDatabaseInstance'));
        const activation = new ActivationService({ runtimeStore, portfolioStore: store, activationState });
        req.body = { type: 'skills', name: 'contextual-console' };
        expect((await activation.activate(req, sid)).status).toBe(200);
        expect(await activationState.list(sid)).toEqual([expect.objectContaining({ type: 'skills', name: 'contextual-console' })]);
        expect((await activation.deactivate(req, sid, 'skills', 'contextual-console')).status).toBe(200);

        req.headers['if-match'] = String(created.headers!.ETag);
        req.body = { content: 'Updated instructions' };
        const updated = await service.updateElement(req, 'skills', 'contextual-console');
        expect(updated.status).toBe(200);
        req.headers['if-match'] = String(updated.headers!.ETag);
        expect((await service.deleteElement(req, 'skills', 'contextual-console')).status).toBe(200);
      });
      const starter = new PortfolioStoreStarterPortfolioProvisioner({ portfolioStore: store, withUserContext,
        loadStarterElements: async () => [{ elementType: 'skills', name: 'contextual-starter',
          rawContent: '---\nname: contextual-starter\ndescription: Starter fixture\n---\nStarter instructions' }] });
      expect(await starter.provisionForUser(starterUserId)).toEqual({ provisionedCount: 1, skippedExisting: false });
      const secretEncryption = new AeadSecretEncryptionService({ keyId: 'integration-test-key', key: Buffer.alloc(32, 7) });
      const USER_ID = starterUserId, INTEGRATION_ID = randomUUID(), NOW = new Date();
      function integrationRecord(overrides: Partial<UserIntegrationRecord> = {}): UserIntegrationRecord {
        return {
          id: INTEGRATION_ID,
          userId: USER_ID,
          provider: 'github' as UserIntegrationProvider,
          externalAccountLabel: 'alice',
          externalInstallationId: 'installation-123',
          authorizedPermissions: {
            repository_selection: 'selected',
            permissions: { contents: 'write' },
          },
          accessTokenCiphertext: secretEncryption.encrypt(
            Buffer.from('ghu_test_token', 'utf8'),
            integrationSecretContext('access_token', USER_ID, 'github'),
          ),
          refreshTokenCiphertext: null,
          credentialKeyVersion: 'integration-test-key',
          status: 'connected',
          errorReason: null,
          cleanupAttemptCount: 0,
          cleanupNextAttemptAt: null,
          cleanupLeaseId: null,
          cleanupLeaseExpiresAt: null,
          connectedAt: NOW,
          lastSyncAt: null,
          revokedAt: null,
          ...overrides,
        };
      }

      function syncJob(overrides: {
        readonly direction: 'pull' | 'push' | 'bidirectional';
        readonly conflictPolicy: 'fail' | 'prefer_local' | 'prefer_remote';
      }) {
        return {
          id: '6c490ce1-86b5-4d5a-bec8-4b681a528d38',
          userId: USER_ID,
          integrationId: INTEGRATION_ID,
          direction: overrides.direction,
          conflictPolicy: overrides.conflictPolicy,
          status: 'running' as const,
          claimVersion: 1,
          claimedByWorkerId: 'worker-a',
          leaseUntil: new Date('2026-05-31T12:01:00.000Z'),
          attemptCount: 1,
          resultSummary: null,
          operationalErrorCode: null,
          createdAt: new Date('2026-05-31T11:59:00.000Z'),
          startedAt: NOW,
          completedAt: null,
        };
      }

      const remote = jest.fn<typeof fetch>(async (_input, init) => new Response(JSON.stringify(
        init?.method === 'PUT' ? { content: { path: 'skills/contextual-starter.md' } } : {}),
        { status: init?.method === 'PUT' ? 200 : 404 }));
      const sync = new ConsolePortfolioSyncExecutor({ portfolioStore: store, secretEncryption,
        integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]), fetch: remote,
        contextTracker: root.resolve<ContextTracker>('ContextTracker'),
        sessionActivationRegistry: root.resolve<SessionActivationRegistry>('SessionActivationRegistry') });
      expect(await sync.execute(syncJob({ direction: 'push', conflictPolicy: 'prefer_local' })))
        .toMatchObject({ status: 'succeeded', resultSummary: { pushed: 1 } });
      expect(remote.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true);

    } finally {
      try { await env?.cleanup(); }
      finally { await owned.dispose(); }
    }
  }, 45000);
});

it('imports and replaces personal elements without a registered session container', async () => {
  runtimeEnv.DOLLHOUSE_STORAGE_BACKEND = 'file';
  const env = await createHttpTestEnvironment();
  try {
    const root = env.container;
    const userId = randomUUID();
    const tracker = root.resolve<ContextTracker>('ContextTracker');
    const registry = root.resolve<SessionContainerRegistry>('SessionContainerRegistry');
    const managers = { personas: root.resolve('PersonaManager'), skills: root.resolve('SkillManager'),
      templates: root.resolve('TemplateManager'), agents: root.resolve('AgentManager'),
      ensembles: root.resolve('EnsembleManager'), memories: root.resolve('MemoryManager') } as ManagerBackedPortfolioManagers;
    const store = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: root.resolve<UserIdResolver>('UserIdResolver') });
    const module = createPortfolioModule({ portfolioStore: store, integrationStore: new InMemoryUserIntegrationStore(),
      syncJobStore: new InMemoryPortfolioSyncJobStore(), enablePortfolioWriteRoutes: true });
    const route = module.routes.find(candidate => candidate.path === PORTFOLIO_IMPORT_PATH)!;
    const service = new PortfolioService(store, new InMemoryUserIntegrationStore(), new InMemoryPortfolioSyncJobStore());
    const req = { params: {}, query: {}, headers: {}, body: {}, consoleAuthentication: { userId,
      sessionIdHash: Buffer.alloc(32, 7), authSub: 'console-fixture', authzVersion: 1,
      grantedCapabilities: ['console:self'], elevation: null } } as unknown as ConsoleRequest;
    root.resolve('BackupService');
    const context = tracker.createSessionContext('llm-request', { userId, sessionId: randomUUID(),
      tenantId: null, transport: 'http', createdAt: Date.now() });
    await tracker.runAsync(context, async () => {
      expect(registry.getRegisteredSession()).toBeUndefined();
      const item = { type: 'skills', name: 'contextual-import', metadata: { description: 'Import fixture' }, content: 'Original import body' };
      req.body = { mode: 'dry_run', items: [item] };
      expect(await route.handler(req)).toMatchObject({ status: 200, body: { totals: { created: 1 } } });
      req.body = { mode: 'commit', items: [item] };
      expect(await route.handler(req)).toMatchObject({ status: 200, body: { totals: { created: 1 } } });
      const paths = root.resolve<IUserPathResolver>('UserPathResolver');
      const target = path.join(paths.getUserPortfolioDir(userId), 'skills', 'contextual-import.md');
      const originalContent = await fs.readFile(target, 'utf8');
      expect(originalContent).toContain('Original import body');
      const exported = await service.exportPortfolio(req);
      const bundle = exported.body as { elements: { content: string }[] };
      expect(bundle.elements).toHaveLength(1);
      bundle.elements[0].content = 'Replacement import body';
      req.body = { ...bundle, mode: 'commit', onConflict: 'overwrite' };
      expect(await route.handler(req)).toMatchObject({ status: 200, body: { totals: { updated: 1 } } });
      expect(await fs.readFile(target, 'utf8')).toContain('Replacement import body');
      const backupRoot = paths.getUserBackupsDir(userId);
      const backups: string[] = [];
      for (const entry of await fs.readdir(backupRoot, { recursive: true })) {
        const file = path.join(backupRoot, entry);
        if ((await fs.stat(file)).isFile()) backups.push(await fs.readFile(file, 'utf8'));
      }
      expect(backups).toContain(originalContent);
      await expect(fs.access(path.join(env.testDir, '.backups'))).rejects.toThrow();
      await expect(fs.access(path.join(env.testDir, 'skills', 'contextual-import.md'))).rejects.toThrow();
    });
  } finally { await env.cleanup(); }
}, 45000);
