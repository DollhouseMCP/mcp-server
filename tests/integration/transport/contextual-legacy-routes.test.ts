import { createOwnedDatabaseUsers } from '../database/owned-database-users.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PathValidator } from '../../../src/security/pathValidator.js';
import type { IUserPathResolver } from '../../../src/paths/IUserPathResolver.js';
import type { PathService } from '../../../src/paths/PathService.js';
import { afterAll, beforeAll, afterEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { randomUUID, randomBytes } from 'node:crypto';
import { createHttpTestEnvironment } from '../../helpers/httpTransportHelper.js';
import { preConfirmAllOperations } from '../../helpers/portfolioTestHelper.js';
import { TEST_DB_URL, TEST_DB_ADMIN_URL, isDatabaseAvailable, closeTestDb } from '../database/test-db-helpers.js';
import { env as runtimeEnv } from '../../../src/config/env.js';
import { createGatewayApiRoutes } from '../../../src/web/routes.js';
import { registerPermissionRoutes } from '../../../src/web/routes/permissionRoutes.js';
import type { MCPAQLHandler } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import type { GitHubClient } from '../../../src/collection/GitHubClient.js';
import type { FileOperationsService } from '../../../src/services/FileOperationsService.js';

import { ConsoleTokenStore } from '../../../src/web/console/consoleToken.js';
import { createAuthMiddleware } from '../../../src/web/middleware/authMiddleware.js';

const original = {
  DOLLHOUSE_SHARED_POOL_ENABLED: runtimeEnv.DOLLHOUSE_SHARED_POOL_ENABLED,
  DOLLHOUSE_MASTER_ENCRYPTION_KEY: runtimeEnv.DOLLHOUSE_MASTER_ENCRYPTION_KEY,
  DOLLHOUSE_STORAGE_BACKEND: runtimeEnv.DOLLHOUSE_STORAGE_BACKEND,
  DOLLHOUSE_DATABASE_URL: runtimeEnv.DOLLHOUSE_DATABASE_URL,
  DOLLHOUSE_DATABASE_ADMIN_URL: runtimeEnv.DOLLHOUSE_DATABASE_ADMIN_URL,
  DOLLHOUSE_DATABASE_SSL: runtimeEnv.DOLLHOUSE_DATABASE_SSL,
};
afterEach(() => {
  runtimeEnv.DOLLHOUSE_STORAGE_BACKEND = original.DOLLHOUSE_STORAGE_BACKEND;
  runtimeEnv.DOLLHOUSE_SHARED_POOL_ENABLED = original.DOLLHOUSE_SHARED_POOL_ENABLED;
  jest.restoreAllMocks();
});

describe('Legacy gateway contextual services', () => {
  it.each([false, true])('preserves file install refusal with shared pool %s', async shared => {
    runtimeEnv.DOLLHOUSE_STORAGE_BACKEND = 'file';
    runtimeEnv.DOLLHOUSE_SHARED_POOL_ENABLED = shared;
    const env = await createHttpTestEnvironment();
    try {
      const root = env.container;
      const tracker = root.resolve<ContextTracker>('ContextTracker');
      const handler = root.resolve<MCPAQLHandler>('mcpAqlHandler');
      const github = root.resolve<GitHubClient>('GitHubClient');
      const content = '---\nname: Gateway Context Skill\ndescription: Context route fixture\nversion: 1.0.0\n---\nUse these instructions for a context fixture.\n';
      jest.spyOn(github, 'fetchFromGitHub').mockResolvedValue({ type: 'file', size: content.length,
        content: Buffer.from(content).toString('base64') });
      const validator = jest.spyOn(PathValidator.prototype, 'enforceWritablePath');
      const registry = root.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const scopes = jest.spyOn(registry, 'getActiveContainer');
      const before = await fs.readdir(env.testDir, { recursive: true });
      const session = { userId: 'gateway-user', sessionId: randomUUID(), tenantId: null, transport: 'http' as const, createdAt: Date.now() };
      const app = express();
      app.use((req, res, next) => tracker.run(tracker.createSessionContext('llm-request', session), () => {
        preConfirmAllOperations(root);
        next();
      }));
      app.use('/api', createGatewayApiRoutes(handler, env.testDir));
      const installed = await request(app).post('/api/install').send({ path: 'library/skills/gateway-context.md', name: 'Gateway Context Skill', type: 'skill' });
      expect(installed.status).toBe(422);
      expect(installed.body).toEqual({ error: 'Invalid collection path format. Expected: library/[element-type]/[element].[ext]' });
      expect(await fs.readdir(env.testDir, { recursive: true })).toEqual(before);
      expect(scopes).not.toHaveBeenCalled();
      const paths = root.resolve<IUserPathResolver>('UserPathResolver');
      const personal = path.join(paths.getUserPortfolioDir(session.userId), 'skills', 'gateway-context.md');
      const sharedPath = path.join(root.resolve<PathService>('PathService').resolveDataDir('shared-pool'), 'skills', 'Gateway Context Skill.md');
      await expect(fs.access(personal)).rejects.toThrow();
      await expect(fs.access(sharedPath)).rejects.toThrow();
      expect(validator).not.toHaveBeenCalled();
      await expect(fs.access(paths.getUserBackupsDir(session.userId))).rejects.toThrow();
      await expect(fs.access(path.join(env.testDir, '.backups'))).rejects.toThrow();
    } finally { await env.cleanup(); }
  }, 45000);

  it.each(['console-token', 'invalid-file-subject'])('preserves the legacy refusal for %s', async mode => {
    runtimeEnv.DOLLHOUSE_STORAGE_BACKEND = 'file';
    const env = await createHttpTestEnvironment();
    try {
      const root = env.container;
      const tracker = root.resolve<ContextTracker>('ContextTracker');
      const registry = root.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const scope = jest.spyOn(registry, 'getActiveContainer');
      const handler = root.resolve<MCPAQLHandler>('mcpAqlHandler');
      const tokenStore = new ConsoleTokenStore(path.join(env.testDir, 'console-token.json'));
      const token = await tokenStore.ensureInitialized('fixture');
      const app = express();
      if (mode === 'console-token') {
        app.use(createAuthMiddleware({ store: tokenStore, enabled: true }));
        app.use((_req, res, next) => {
          expect(res.locals.tokenEntry).toBeDefined();
          expect(res.locals.authClaims).toBeUndefined();
          expect(tracker.getSessionContext()).toBeUndefined();
          next();
        });
      } else {
        app.use((_req, _res, next) => tracker.run(tracker.createSessionContext('llm-request', {
          userId: 'provider|123', sessionId: randomUUID(), tenantId: null, transport: 'http', createdAt: Date.now(),
        }), next));
      }
      app.use('/api', createGatewayApiRoutes(handler, env.testDir));
      const response = await request(app).post('/api/install').set('Authorization', 'Bearer ' + token.token)
        .send({ path: 'library/skills/context.md', name: 'Context', type: 'skill' });
      expect(response.status).toBe(422);
      expect(response.body).toEqual({ error: 'Invalid collection path format. Expected: library/[element-type]/[element].[ext]' });
      expect(scope).not.toHaveBeenCalled();
    } finally { await env.cleanup(); }
  }, 45000);

  describe('database routes', () => {
    let available = false;
    beforeAll(async () => {
      available = await isDatabaseAvailable();
      if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL unavailable');
      if (!available) process.stdout.write('Skipping database legacy route variants: PostgreSQL unavailable\n');
    });
    afterAll(closeTestDb);
    afterEach(() => { if (available) Object.assign(runtimeEnv, original); });
    it.each(['provider|123', 'provider-123'])('keeps database route lookups independent of filesystem identity for %s', async userId => {
      if (!available) return;
      Object.assign(runtimeEnv, { DOLLHOUSE_MASTER_ENCRYPTION_KEY: randomBytes(32).toString('base64'), DOLLHOUSE_STORAGE_BACKEND: 'database', DOLLHOUSE_DATABASE_URL: TEST_DB_URL,
        DOLLHOUSE_DATABASE_ADMIN_URL: TEST_DB_ADMIN_URL, DOLLHOUSE_DATABASE_SSL: 'disable' });
      const owned = await createOwnedDatabaseUsers(1);
      let env: Awaited<ReturnType<typeof createHttpTestEnvironment>> | undefined;
      try {
        env = await createHttpTestEnvironment();
        const root = env.container;
        const registry = root.resolve<SessionContainerRegistry>('SessionContainerRegistry');
        const scope = jest.spyOn(registry, 'getActiveContainer');
        const tracker = root.resolve<ContextTracker>('ContextTracker');
        const handler = root.resolve<MCPAQLHandler>('mcpAqlHandler');
        const bootUser = root.resolve<string>('CurrentUserId');
        expect(root.scopeOf('CurrentUserId')).toBe('user');
        const diagnosticContext = tracker.createSessionContext('llm-request', { userId, sessionId: randomUUID(), tenantId: null, transport: 'http', createdAt: Date.now() });
        tracker.run(diagnosticContext, () => { expect(() => root.resolve('CurrentUserId')).toThrow('unavailable in this scope'); });
        root.replace('CurrentUserId', () => bootUser, { scope: root.scopeOf('CurrentUserId') });
        tracker.run(diagnosticContext, () => { expect(() => root.resolve('CurrentUserId')).toThrow('unavailable in this scope'); });

        const github = root.resolve<GitHubClient>('GitHubClient');
        const content = '---\nname: Gateway Context Skill\ndescription: Context route fixture\nversion: 1.0.0\n---\nUse these instructions for a context fixture.\n';
        jest.spyOn(github, 'fetchFromGitHub').mockResolvedValue({ type: 'file', size: content.length,
          content: Buffer.from(content).toString('base64') });
        const files = root.resolve<FileOperationsService>('FileOperationsService');
        const write = jest.spyOn(files, 'writeFile');
        const create = jest.spyOn(files, 'createFileExclusive');
        const mkdir = jest.spyOn(files, 'createDirectory');
        const resolve = jest.spyOn(root, 'resolve');
        const app = express();
        app.use((req, res, next) => {
          const session = { userId, sessionId: randomUUID(), tenantId: null, transport: 'http' as const, createdAt: Date.now() };
          tracker.run(tracker.createSessionContext('llm-request', session), () => {
            preConfirmAllOperations(root);
            next();
          });
        });
        app.use('/api', createGatewayApiRoutes(handler, env.testDir));
        const permissions = express.Router();
        registerPermissionRoutes(permissions, handler, { autoRepairHookAssets: false });
        app.use('/api', permissions);
        const install = await request(app).post('/api/install').send({ path: 'library/skills/gateway-context.md', name: 'Gateway Context Skill', type: 'skill' });
        expect(install.status).toBe(422);
        expect(JSON.stringify(install.body)).not.toContain('unavailable in this scope');
        const policy = await request(app).get('/api/permissions/status');
        expect(policy.status).toBe(200);
        expect(scope).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(mkdir).not.toHaveBeenCalled();
        expect(resolve.mock.calls.filter(([name]) => ['BackupService', 'DangerZoneEnforcer'].includes(name))).toEqual([]);
      } finally {
        try { await env?.cleanup(); } finally { await owned.dispose(); }
      }
    }, 45000);
  });
});
