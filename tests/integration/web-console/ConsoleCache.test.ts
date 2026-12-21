import { beforeAll, describe, expect, it } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { InMemoryOperatorConfigStore } from '../../../src/storage/operatorConfig/InMemoryOperatorConfigStore.js';
import { InMemorySigningKeyStore } from '../../../src/storage/signingKeys/InMemorySigningKeyStore.js';
import { InMemoryUserConfigStore } from '../../../src/storage/userConfig/InMemoryUserConfigStore.js';
import { ConsolePortfolioExportRateLimiter } from '../../../src/web-console/services/rate-limit/ConsolePortfolioExportRateLimiter.js';
import {
  assembleSecuredConsoleRouter,
  ConsoleModuleRegistry,
  createOperationsModule,
  createPortfolioModule,
  createSecurityAdminModule,
  createSelfServiceModule,
  HmacConsoleOpaqueValueService,
  InMemoryAdminAuditWriter,
  InMemoryConsoleAccountAdminStore,
  InMemoryConsoleAuthPolicyStore,
  InMemoryConsoleFactorStore,
  InMemoryConsoleIdentityResolver,
  InMemoryConsoleSecurityInvalidationStore,
  InMemoryConsoleSessionStore,
  InMemoryConsoleTelemetryQuery,
  InMemoryIdempotencyStore,
  InMemoryPortfolioElementStore,
  InMemoryPortfolioSyncJobStore,
  InMemoryRuntimeSessionControlStore,
  InMemoryUserIntegrationStore,
} from '../../../src/web-console/index.js';

const userId = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const authSub = 'github_user-7';
const session = 'console-cache-test';
const themePath = '/api/v1/me/settings/display_config.theme';
const now = new Date('2026-06-01T12:00:00Z');
const expiresAt = new Date('2026-06-01T12:30:00Z');
const app = express();

beforeAll(async () => {
  const opaqueValues = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 7));
  const sessionStore = new InMemoryConsoleSessionStore();
  const capabilities = ['console:admin:operate', 'console:admin:security'] as const;
  await sessionStore.create({
    idHash: opaqueValues.hashOpaqueValue(session), csrfTokenHash: opaqueValues.hashOpaqueValue('csrf'),
    userId, authSub, grantedCapabilities: ['console:self', ...capabilities],
    elevation: { capabilities, expiresAt, acr: 'urn:dollhouse:acr:admin-stepup', amr: ['otp'], authTime: now },
    createdAt: now, lastUsedAt: now, idleExpiresAt: expiresAt, absoluteExpiresAt: expiresAt,
    revokedAt: null, lastIp: null, userAgent: null,
  });

  const registry = new ConsoleModuleRegistry();
  registry.register(createSelfServiceModule({
    accountAdminStore: new InMemoryConsoleAccountAdminStore([{
      userId, primarySub: authSub, username: 'alice', displayName: 'Alice', email: 'alice@example.test',
      emailVerified: true, authMethods: ['github'], roles: ['account_admin'], disabledAt: null,
      createdAt: now, lastLoginAt: now, adminFactorEnrolled: true, authzVersion: 1,
      accountCorrelationId: '7d0e5e89-52d0-4f88-a7bc-8f2f65a708b8',
    }]),
    userConfigStore: new InMemoryUserConfigStore(),
  }));
  registry.register(createPortfolioModule({
    portfolioStore: new InMemoryPortfolioElementStore([{
      userId, type: 'skills', name: 'example', canonicalName: 'example', displayName: 'Example',
      version: 1, updatedAt: now, validationStatus: 'valid', tags: [], metadata: {}, content: 'Private content',
    }]),
    integrationStore: new InMemoryUserIntegrationStore(),
    syncJobStore: new InMemoryPortfolioSyncJobStore(),
  }));
  registry.register(createOperationsModule({
    operatorConfigStore: new InMemoryOperatorConfigStore(),
    telemetry: new InMemoryConsoleTelemetryQuery(),
    healthChecks: {
      database: () => true, authServer: () => true, gatekeeper: () => true,
      runtimeControl: () => true, securityInvalidation: () => true, apiMount: () => true,
    },
  }));
  const authPolicyStore = new InMemoryConsoleAuthPolicyStore();
  registry.register(createSecurityAdminModule({
    authPolicyStore,
    signingKeyStore: new InMemorySigningKeyStore(),
    factorStore: new InMemoryConsoleFactorStore(),
    invalidationStore: new InMemoryConsoleSecurityInvalidationStore(),
  }));
  app.use(express.json());
  app.use(assembleSecuredConsoleRouter(registry, {
    sessionStore, opaqueValues, authPolicyStore,
    identityResolver: new InMemoryConsoleIdentityResolver([{ sub: authSub, userId, disabledAt: null, authzVersion: 1 }]),
    consoleOrigin: 'https://console.example.test',
    adminAuditWriter: new InMemoryAdminAuditWriter(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    runtimeStore: new InMemoryRuntimeSessionControlStore(),
    portfolioExportRateLimiter: new ConsolePortfolioExportRateLimiter({
      store: new InMemoryRateLimitStore(), selectorHmacKey: Buffer.alloc(32, 12),
    }),
    idleTimeoutMs: 600_000,
    now: () => now,
  }));
});

describe('authenticated console caching', () => {
  it.each([
    '/api/v1/me/profile',
    '/api/v1/me/settings',
    themePath,
    '/api/v1/me/portfolio/elements/skills/example',
    '/api/v1/admin/operate/config/enhanced_index.enabled',
    '/api/v1/admin/security/auth-policy',
  ])('returns full uncached JSON even with a matching ETag on %s', async path => {
    const read = () => request(app).get(path).set('Cookie', `dh_session=${session}`);
    const first = await read().expect(200).expect('Content-Type', /json/);
    expect(first.headers.etag).toBeTruthy();
    const repeat = await read().set('If-None-Match', first.headers.etag).expect(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(repeat.headers['cache-control']).toBe('no-store');
    expect(repeat.headers.etag).toBe(first.headers.etag);
    expect(repeat.body).toEqual(first.body);
  });

  it('still accepts the current If-Match on writes and rejects stale versions', async () => {
    const current = await request(app).get(themePath).set('Cookie', `dh_session=${session}`).expect(200);
    const update = (key: string) => request(app).put(themePath)
      .set('Cookie', [`dh_session=${session}`, 'dh_csrf=csrf'])
      .set('X-CSRF-Token', 'csrf')
      .set('X-Console-Request', '1')
      .set('Origin', 'https://console.example.test')
      .set('Idempotency-Key', key)
      .set('If-Match', current.headers.etag)
      .send({ value: 'dark' });
    const saved = await update('a51d7564-c85e-4e11-b319-dbc156d26f70').expect(200);
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(saved.headers.etag).not.toBe(current.headers.etag);
    await update('b51d7564-c85e-4e11-b319-dbc156d26f71').expect(412);
  });
});
