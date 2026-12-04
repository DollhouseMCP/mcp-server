import { randomUUID } from 'node:crypto';
import { Duplex } from 'node:stream';
import http from 'node:http';
import { describe, expect, it, jest } from '@jest/globals';
import express, { type Response } from 'express';

import {
  LocalEntitlements,
  catalogDigest,
  deriveSnapshot,
  type Grant,
  type PlanCatalog,
  type Snapshot,
} from '../../../../src/billing/model.js';
import {
  EntitlementReader,
  type EntitlementStore,
} from '../../../../src/billing/EntitlementReader.js';
import {
  PostgresBilling,
  UserScopedPostgresBillingReader,
} from '../../../../src/billing/PostgresBilling.js';
import { EntitlementEnforcer } from '../../../../src/billing/EntitlementEnforcer.js';
import {
  createConsoleEntitlementMiddleware,
  createPrincipalQuotaLock,
  createRouteEntitlementMiddleware,
  createStoreBackedUsageProvider,
  estimatePortfolioElementPayloadBytes,
  isPortfolioExportSyncRequest,
  resolveWebConsoleEntitlementEnforcement,
  serializedPortfolioElementByteLength,
  type ConsoleQuotaAdmissionLock,
  type ConsoleUsageProvider,
} from '../../../../src/web-console/middleware/entitlementEnforcement.js';
import type { DiContainerFacade } from '../../../../src/di/DiContainerFacade.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { entitlements, moduleEntitlements } from '../../../../src/database/schema/billing.js';
import { elements } from '../../../../src/database/schema/elements.js';
import { CONSOLE_CSRF_COOKIE, CONSOLE_SESSION_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import { ConsoleModuleRegistry } from '../../../../src/web-console/platform/ConsoleModuleRegistry.js';
import { assembleSecuredConsoleRouter } from '../../../../src/web-console/platform/ConsoleSecuredRouterAssembler.js';
import type { ConsoleRequest, ConsoleRouteDefinition } from '../../../../src/web-console/platform/ConsolePlatformTypes.js';
import { InMemoryAdminAuditWriter } from '../../../../src/web-console/audit/InMemoryAdminAuditWriter.js';
import { InMemoryConsoleIdentityResolver } from '../../../../src/web-console/identity/InMemoryConsoleIdentityResolver.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import { InMemoryIdempotencyStore } from '../../../../src/web-console/stores/InMemoryIdempotencyStore.js';
import type { IPortfolioElementStore } from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { rawContentFromInput } from '../../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { InMemoryPortfolioSyncJobStore } from '../../../../src/web-console/stores/InMemoryPortfolioSyncJobStore.js';
import { InMemoryUserIntegrationStore } from '../../../../src/web-console/stores/InMemoryUserIntegrationStore.js';
import {
  GITHUB_USER_INTEGRATION_PROVIDER,
  type UserIntegrationProvider,
} from '../../../../src/web-console/stores/IUserIntegrationStore.js';
import type {
  IRuntimeSessionControlStore,
  RuntimeSessionPresence,
} from '../../../../src/web-console/services/runtime/IRuntimeSessionControlStore.js';
import { InMemoryRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import { PostgresRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/PostgresRuntimeSessionControlStore.js';
import { ConsolePortfolioSyncExecutor } from '../../../../src/web-console/services/portfolio-sync/ConsolePortfolioSyncExecutor.js';
import { AeadSecretEncryptionService } from '../../../../src/web-console/security/SecretEncryption.js';
import { integrationSecretContext } from '../../../../src/web-console/modules/integrations/IntegrationSecretContext.js';
import { createPortfolioModule } from '../../../../src/web-console/modules/portfolio/PortfolioModule.js';
import {
  createCollectionModule,
  type CollectionInstallPort,
} from '../../../../src/web-console/modules/collection/index.js';
import type { ConsoleCollectionFetchRateLimiter } from '../../../../src/web-console/services/rate-limit/ConsoleCollectionFetchRateLimiter.js';
import { createHookConsoleModule } from '../../../../src/web-console/modules/hooks/HookConsoleModule.js';
import type { HookStore } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import type { HostedHookService } from '../../../../src/web-console/modules/hooks/HostedHookService.js';
import { ElementReadError } from '../../../../src/elements/base/ElementReadError.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const CONSOLE_ORIGIN = 'https://console.example.test';
const PORTAL_URL = 'https://console.example.test/billing';
const NOW = new Date('2030-01-15T00:00:00Z');
const FUTURE = new Date('2030-02-01T00:00:00Z');

const CATALOG: PlanCatalog = {
  currency: 'usd',
  tiers: {
    free: { maxElements: 2, maxStorageBytes: 500, maxSessions: 1, retentionDays: 7, supervisionCreditsMonthly: 0 },
    pro: { maxElements: 50, maxStorageBytes: 50_000, maxSessions: 10, retentionDays: 90, supervisionCreditsMonthly: 100 },
    team: { maxElements: 200, maxStorageBytes: 200_000, maxSessions: 50, retentionDays: 180, supervisionCreditsMonthly: 500 },
    business: { maxElements: 1000, maxStorageBytes: 1_000_000, maxSessions: 200, retentionDays: 365, supervisionCreditsMonthly: 2000 },
    enterprise: { maxElements: 10_000, maxStorageBytes: 10_000_000, maxSessions: 2000, retentionDays: 3650, supervisionCreditsMonthly: 10_000 },
  },
};

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: 'sub-pro',
    tier: 'pro',
    modules: ['dollhouse', 'gateway', 'adapters'],
    source: 'subscription',
    activeUntil: FUTURE,
    ...overrides,
  };
}

function readerFor(snapshot: Snapshot | null, options: { outage?: boolean } = {}): EntitlementReader {
  const digest = catalogDigest(CATALOG);
  const store: EntitlementStore = {
    policyDigest: digest,
    version: async () => {
      if (options.outage) throw new Error('db down');
      if (!snapshot) return null;
      return { version: 1, dirty: false, policyDigest: digest };
    },
    snapshot: async () => snapshot,
  };
  return new EntitlementReader(store, () => NOW);
}

interface HttpResponse {
  readonly status: number;
  readonly body: unknown;
  readonly etag?: string;
}

async function sendRequest(
  app: express.Express,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<HttpResponse> {
  const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null;
  const responseChunks: Buffer[] = [];
  const socket = new Duplex({
    read() { /* pushed below */ },
    write(chunk, _encoding, callback) {
      responseChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  Object.assign(socket, { remoteAddress: '127.0.0.1', encrypted: false });

  const req = new http.IncomingMessage(socket as never);
  req.method = options.method;
  req.url = options.path;
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }
  if (payload !== null) {
    normalizedHeaders['content-type'] = 'application/json';
    normalizedHeaders['content-length'] = String(payload.length);
  }
  req.headers = normalizedHeaders;
  (req as unknown as { body: unknown }).body = options.body;

  const res = new http.ServerResponse(req);
  res.assignSocket(socket as never);

  const completed = new Promise<void>(resolve => {
    res.on('finish', resolve);
  });

  app(req, res);
  await completed;

  const raw = Buffer.concat(responseChunks).toString('utf8');
  const headerSplit = raw.indexOf('\r\n\r\n');
  let bodyText = headerSplit >= 0 ? raw.slice(headerSplit + 4) : '';
  if (String(res.getHeader('transfer-encoding') ?? '').toLowerCase() === 'chunked') {
    bodyText = decodeChunked(bodyText);
  }
  let parsed: unknown = bodyText;
  try { parsed = bodyText ? JSON.parse(bodyText) : undefined; } catch { /* keep raw text */ }
  const rawEtag = res.getHeader('etag');
  return { status: res.statusCode, body: parsed, etag: typeof rawEtag === 'string' ? rawEtag : undefined };
}

function decodeChunked(raw: string): string {
  let out = '';
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const size = Number.parseInt(raw.slice(offset, lineEnd).trim(), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    out += raw.slice(start, start + size);
    offset = start + size + 2;
  }
  return out;
}

async function buildConsoleHarness(options: {
  enforcer: EntitlementEnforcer;
  usageProvider?: ConsoleUsageProvider | null;
  seedElementCount?: number;
  portfolioStore?: IPortfolioElementStore;
  runtimeStore?: IRuntimeSessionControlStore;
  quotaLock?: ConsoleQuotaAdmissionLock;
  additionalUsers?: readonly string[];
  collectionInstaller?: CollectionInstallPort;
}) {
  const opaqueValues = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 11));
  const sessionStore = new InMemoryConsoleSessionStore();
  const extraUsers = options.additionalUsers ?? [];
  const allUsers = [USER_ID, ...extraUsers];
  const identityResolver = new InMemoryConsoleIdentityResolver(
    allUsers.map((userId, idx) => ({
      userId,
      sub: `sub-user-${idx + 1}`,
      authzVersion: 1,
      disabledAt: null,
    })),
  );
  const portfolioStore = options.portfolioStore ?? new InMemoryPortfolioElementStore();
  const integrationStore = new InMemoryUserIntegrationStore();
  const syncJobStore = new InMemoryPortfolioSyncJobStore();
  const runtimeStore = options.runtimeStore ?? new InMemoryRuntimeSessionControlStore();

  await integrationStore.connect({
    userId: USER_ID,
    provider: GITHUB_USER_INTEGRATION_PROVIDER as UserIntegrationProvider,
    externalAccountLabel: 'testuser',
    externalInstallationId: 'inst-gh-1',
    authorizedPermissions: { repository_selection: 'selected', permissions: { contents: 'write' } },
    accessTokenCiphertext: Buffer.from('cipher-token'),
    refreshTokenCiphertext: null,
    credentialKeyVersion: 'v1',
    connectedAt: NOW,
  });

  const seedCount = options.seedElementCount ?? 0;
  for (let i = 0; i < seedCount; i++) {
    await portfolioStore.create({
      userId: USER_ID,
      type: 'personas',
      name: `seed-persona-${i}`,
      displayName: `Seed Persona ${i}`,
      metadata: { description: 'seed' },
      content: 'Seed content',
      tags: [],
      now: NOW,
    });
  }

  const hookStore: HookStore = {
    list: async () => [],
    decisions: async () => [],
    issue: async () => ({
      token: 'dhk_test_secret_token',
      credential: {
        id: '018f3d47-73ae-7f10-a0de-0742618d4fb9',
        userId: USER_ID,
        installationId: 'inst-1',
        hostPlatform: 'claude_code',
        scope: 'permission:evaluate',
        version: 1,
        pinnedSessionId: null,
        bindingMode: 'host-strictest-union',
        zeroSessionPolicy: 'unavailable',
        baselineElements: [],
        createdAt: NOW,
        expiresAt: FUTURE,
        revokedAt: null,
        lastUsedAt: null,
      },
    }),
    update: async () => null,
    revoke: async () => true,
    verify: async () => null,
    audit: async () => undefined,
    claimApprovals: async () => true,
  };
  const hookService = { presence: async () => [] } as unknown as HostedHookService;

  const registry = new ConsoleModuleRegistry();
  registry.register(createPortfolioModule({
    portfolioStore,
    integrationStore,
    syncJobStore,
    enablePortfolioWriteRoutes: true,
    now: () => NOW,
  }));
  if (options.collectionInstaller) {
    registry.register(createCollectionModule({
      index: { getIndex: async () => ({ version: '2.0.0', generated: NOW.toISOString(), total_elements: 0, index: {}, metadata: { build_time_ms: 0, file_count: 0, skipped_files: 0 } }) },
      search: { searchCollectionWithOptions: async query => ({ items: [], total: 0, page: 1, pageSize: 50, hasMore: false, query, searchTime: 0 }) },
      details: { getCollectionContent: async () => ({ metadata: {}, content: '' }) },
      install: {
        installer: options.collectionInstaller,
        portfolioStore,
        now: () => NOW,
      },
    }));
  }
  registry.register(createHookConsoleModule(hookStore, hookService, 'https://hooks.example.test/hooks/v1/evaluate'));
  registry.register({
    id: 'adapters-test',
    apiVersion: 'v1',
    capabilities: ['console:self'],
    routes: [
      {
        method: 'GET',
        path: '/api/v1/me/adapters/export',
        audience: 'self',
        requiredCapability: 'console:self',
        ownership: 'authenticated_user',
        elevation: 'none',
        privacyClass: 'self_private',
        idempotency: 'not_applicable',
        entitlement: { module: 'adapters', operation: 'export' },
        handler: () => ({ status: 200, body: { exported: true } }),
      },
      {
        method: 'POST',
        path: '/api/v1/me/adapters/descriptors',
        audience: 'self',
        requiredCapability: 'console:self',
        ownership: 'authenticated_user',
        elevation: 'none',
        privacyClass: 'self_private',
        idempotency: 'required',
        entitlement: { module: 'adapters', operation: 'write', resource: 'module_access', requirePaidModule: true },
        handler: () => ({ status: 201, body: { created: true } }),
      },
      {
        method: 'POST',
        path: '/api/v1/me/test-sessions/activate',
        audience: 'self',
        requiredCapability: 'console:self',
        ownership: 'authenticated_user',
        elevation: 'none',
        privacyClass: 'self_private',
        idempotency: 'required',
        entitlement: {
          module: 'dollhouse',
          operation: 'write',
          resource: 'sessions',
          resolveQuotaDeltas: () => [{ resource: 'sessions', delta: 0 }],
        },
        handler: () => ({ status: 200, body: { activated: true } }),
      },
    ],
  });

  const userTokens = new Map<string, { rawSession: string; rawCsrf: string }>();
  for (let i = 0; i < allUsers.length; i++) {
    const userId = allUsers[i];
    const rawSession = i === 0 ? 'session-raw-token-value' : `session-raw-token-${i}`;
    const rawCsrf = i === 0 ? 'csrf-raw-token-value' : `csrf-raw-token-${i}`;
    userTokens.set(userId, { rawSession, rawCsrf });
    await sessionStore.create({
      idHash: opaqueValues.hashOpaqueValue(rawSession),
      userId,
      authSub: `sub-user-${i + 1}`,
      csrfTokenHash: opaqueValues.hashOpaqueValue(rawCsrf),
      grantedCapabilities: ['console:self'],
      elevation: null,
      createdAt: NOW,
      lastUsedAt: NOW,
      idleExpiresAt: FUTURE,
      absoluteExpiresAt: FUTURE,
      revokedAt: null,
      lastIp: '127.0.0.1',
      userAgent: 'test-agent',
    });
  }

  const usageProvider = options.usageProvider === null
    ? undefined
    : (options.usageProvider ?? createStoreBackedUsageProvider({
        portfolioStore,
        runtimeStore,
        now: () => NOW,
      }));

  const app = express();
  app.use(assembleSecuredConsoleRouter(registry, {
    sessionStore,
    identityResolver,
    opaqueValues,
    consoleOrigin: CONSOLE_ORIGIN,
    adminAuditWriter: new InMemoryAdminAuditWriter(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    runtimeStore,
    ...(options.collectionInstaller
      ? {
          collectionFetchRateLimiter: {
            consume: async () => ({ allowed: true, scope: null, windowResetsAt: FUTURE, retryAfterSeconds: null }),
          } as unknown as ConsoleCollectionFetchRateLimiter,
        }
      : {}),
    entitlementEnforcement: {
      enforcer: options.enforcer,
      usageProvider,
      ...(options.quotaLock ? { quotaLock: options.quotaLock } : {}),
    },
    idleTimeoutMs: 30 * 60 * 1000,
    now: () => NOW,
  }));

  const authHeadersForUser = (userId: string, idempotency?: boolean | string): Record<string, string> => {
    const tokens = userTokens.get(userId);
    if (!tokens) throw new Error(`Unknown harness user: ${userId}`);
    return {
      Cookie: `${CONSOLE_SESSION_COOKIE}=${tokens.rawSession}; ${CONSOLE_CSRF_COOKIE}=${tokens.rawCsrf}`,
      Origin: CONSOLE_ORIGIN,
      'X-CSRF-Token': tokens.rawCsrf,
      'X-Console-Request': '1',
      ...(typeof idempotency === 'string'
        ? { 'Idempotency-Key': idempotency }
        : (idempotency ? { 'Idempotency-Key': randomUUID() } : {})),
    };
  };

  const authHeaders = (idempotency?: boolean | string): Record<string, string> =>
    authHeadersForUser(USER_ID, idempotency);

  return { app, authHeaders, authHeadersForUser, portfolioStore };
}

describe('web-console entitlementEnforcement middleware', () => {
  it('enforces hosted element quotas and returns structured HTTP 402 upgrade payload with portalUrl', async () => {
    const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
    const enforcer = new EntitlementEnforcer({
      reader: readerFor(freeSnapshot),
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const { app, authHeaders } = await buildConsoleHarness({ enforcer, seedElementCount: 2 });

    // Free limit is 2 elements; creating a 3rd returns HTTP 402 ENTITLEMENT_LIMIT_EXCEEDED.
    const blocked = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/personas',
      headers: authHeaders(true),
      body: { name: 'third-persona', metadata: { description: 'Third' }, content: 'Hello world' },
    });
    expect(blocked.status).toBe(402);
    expect(blocked.body).toMatchObject({
      error: {
        code: 'ENTITLEMENT_LIMIT_EXCEEDED',
        module: 'dollhouse',
        resource: 'elements',
        limit: 2,
        current: 2,
        portalUrl: PORTAL_URL,
      },
    });

    // Reads remain 100% accessible.
    const list = await sendRequest(app, {
      method: 'GET',
      path: '/api/v1/me/portfolio/elements',
      headers: authHeaders(),
    });
    expect(list.status).toBe(200);
  });

  it('enforces per-module 30-day GraceReadOnly on portfolio while keeping reads, push exports, and deletes working', async () => {
    const graceSnapshot = deriveSnapshot(
      CATALOG,
      [makeGrant({ modules: ['dollhouse'], endedAt: NOW })],
      [],
      NOW,
    );
    const enforcer = new EntitlementEnforcer({
      reader: readerFor(graceSnapshot),
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const { app, authHeaders } = await buildConsoleHarness({ enforcer, seedElementCount: 5 });

    // Creating a new element above Free limit (5 > 2) -> HTTP 402 MODULE_IN_GRACE_READ_ONLY
    const blockedCreate = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/personas',
      headers: authHeaders(true),
      body: { name: 'grace-blocked', metadata: { description: 'Blocked' }, content: 'content' },
    });
    expect(blockedCreate.status).toBe(402);
    expect(blockedCreate.body).toMatchObject({
      error: {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: 'dollhouse',
        resource: 'elements',
        limit: 2,
        current: 5,
        portalUrl: PORTAL_URL,
      },
    });

    // Pulling into portfolio while above Free limits -> HTTP 402 MODULE_IN_GRACE_READ_ONLY
    const blockedPull = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/sync',
      headers: authHeaders(true),
      body: { provider: 'github', direction: 'pull', conflict_policy: 'prefer_local' },
    });
    expect(blockedPull.status).toBe(402);
    expect(blockedPull.body).toMatchObject({
      error: {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: 'dollhouse',
        portalUrl: PORTAL_URL,
      },
    });

    // Push-only portfolio export succeeds during GraceReadOnly!
    const exportPush = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/sync',
      headers: authHeaders(true),
      body: { provider: 'github', direction: 'push', conflict_policy: 'prefer_local' },
    });
    expect(exportPush.status).toBe(202);

    // Reads remain 100% accessible!
    const summary = await sendRequest(app, {
      method: 'GET',
      path: '/api/v1/me/portfolio',
      headers: authHeaders(),
    });
    expect(summary.status).toBe(200);

    // Deleting an existing element in GraceReadOnly remains allowed so users can reduce usage.
    const detail = await sendRequest(app, {
      method: 'GET',
      path: '/api/v1/me/portfolio/elements/personas/seed-persona-0',
      headers: authHeaders(),
    });
    expect(detail.status).toBe(200);
    const del = await sendRequest(app, {
      method: 'DELETE',
      path: '/api/v1/me/portfolio/elements/personas/seed-persona-0',
      headers: {
        ...authHeaders(true),
        'If-Match': detail.etag ?? '',
      },
    });
    expect(del.status).toBe(200);
  });

  it('returns HTTP 403 MODULE_NOT_ENTITLED on FreeHosted paid module writes and HTTP 503 fail-closed on unavailable state', async () => {
    const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
    const freeEnforcer = new EntitlementEnforcer({
      reader: readerFor(freeSnapshot),
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const freeHarness = await buildConsoleHarness({ enforcer: freeEnforcer });

    const blockedAdapter = await sendRequest(freeHarness.app, {
      method: 'POST',
      path: '/api/v1/me/adapters/descriptors',
      headers: freeHarness.authHeaders(true),
      body: {},
    });
    expect(blockedAdapter.status).toBe(403);
    expect(blockedAdapter.body).toMatchObject({
      error: {
        code: 'MODULE_NOT_ENTITLED',
        module: 'adapters',
        resource: 'module_access',
        limit: 0,
        portalUrl: PORTAL_URL,
      },
    });

    const adapterExport = await sendRequest(freeHarness.app, {
      method: 'GET',
      path: '/api/v1/me/adapters/export',
      headers: freeHarness.authHeaders(),
    });
    expect(adapterExport.status).toBe(200);

    const outageEnforcer = new EntitlementEnforcer({
      reader: readerFor(null, { outage: true }),
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const outageHarness = await buildConsoleHarness({ enforcer: outageEnforcer });

    const failClosed = await sendRequest(outageHarness.app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/personas',
      headers: outageHarness.authHeaders(true),
      body: { name: 'outage-write', metadata: { description: 'Blocked' }, content: 'Blocked' },
    });
    expect(failClosed.status).toBe(503);
    expect(failClosed.body).toMatchObject({
      error: {
        code: 'ENTITLEMENT_UNAVAILABLE',
        module: 'dollhouse',
        portalUrl: PORTAL_URL,
      },
    });
  });

  it('isolates grace to only the dropped module (gateway) without interrupting dollhouse or adapters', async () => {
    const partialGrace = deriveSnapshot(
      CATALOG,
      [
        makeGrant({ id: 'active-sub', modules: ['dollhouse', 'adapters'] }),
        makeGrant({ id: 'ended-gw', modules: ['gateway'], endedAt: NOW }),
      ],
      [],
      NOW,
    );
    const enforcer = new EntitlementEnforcer({
      reader: readerFor(partialGrace),
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const { app, authHeaders } = await buildConsoleHarness({ enforcer, seedElementCount: 5 });

    // Gateway mutating write (mint hook) -> HTTP 402 MODULE_IN_GRACE_READ_ONLY
    const blockedHook = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/hooks',
      headers: authHeaders(),
      body: { hostPlatform: 'claude_code', scope: 'all_sessions', bindingMode: 'strict', zeroSessionPolicy: 'outage', baselineElements: [] },
    });
    expect(blockedHook.status).toBe(402);
    expect(blockedHook.body).toMatchObject({
      error: {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: 'gateway',
        resource: 'module_access',
        portalUrl: PORTAL_URL,
      },
    });

    // Gateway reads & decision exports remain 100% accessible!
    const hookList = await sendRequest(app, { method: 'GET', path: '/api/v1/me/hooks', headers: authHeaders() });
    expect(hookList.status).toBe(200);
    const hookDecisions = await sendRequest(app, { method: 'GET', path: '/api/v1/me/hooks/decisions', headers: authHeaders() });
    expect(hookDecisions.status).toBe(200);

    // Dollhouse writes (above Free limit 2, within Pro limit 50) succeed 100% unaffected!
    const createdElement = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/personas',
      headers: authHeaders(true),
      body: { name: 'active-pro-persona', metadata: { description: 'Active persona' }, content: 'Still active!' },
    });
    expect(createdElement.status).toBe(201);

    // Adapters writes also remain 100% unaffected!
    const createdAdapter = await sendRequest(app, {
      method: 'POST',
      path: '/api/v1/me/adapters/descriptors',
      headers: authHeaders(true),
      body: {},
    });
    expect(createdAdapter.status).toBe(201);
  });

  it('passes through completely in local AGPL mode and when DOLLHOUSE_BILLING_ENABLED=false', async () => {
    const localEnforcer = new EntitlementEnforcer({
      reader: new LocalEntitlements(),
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const localHarness = await buildConsoleHarness({ enforcer: localEnforcer, seedElementCount: 5 });
    const localCreate = await sendRequest(localHarness.app, {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/personas',
      headers: localHarness.authHeaders(true),
      body: { name: 'local-unlimited', metadata: { description: 'Local persona' }, content: 'Unlimited in AGPL local mode' },
    });
    expect(localCreate.status).toBe(201);

    const disabledEnforcer = new EntitlementEnforcer({
      reader: readerFor(null, { outage: true }),
      billingEnabled: false,
      portalUrl: PORTAL_URL,
    });
    const disabledHarness = await buildConsoleHarness({ enforcer: disabledEnforcer, seedElementCount: 5 });
    const disabledCreate = await sendRequest(disabledHarness.app, {
      method: 'POST',
      path: '/api/v1/me/adapters/descriptors',
      headers: disabledHarness.authHeaders(true),
      body: {},
    });
    expect(disabledCreate.status).toBe(201);
  });

  it('always passes deterministic_gatekeeper routes through standalone middleware without calling auth or reader', async () => {
    const readerSpy = { read: jest.fn<() => never>(() => { throw new Error('must not be called'); }) };
    const enforcer = new EntitlementEnforcer({
      reader: readerSpy,
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });
    const middleware = createRouteEntitlementMiddleware(
      { module: 'gateway', operation: 'deterministic_gatekeeper', resource: 'deterministic_gatekeeper' },
      { enforcer },
    );

    const next = jest.fn();
    middleware({} as ConsoleRequest, {} as Response, next);
    await new Promise(resolve => setImmediate(resolve));
    expect(next).toHaveBeenCalledWith();
    expect(readerSpy.read).not.toHaveBeenCalled();

    // Also verify route without entitlement policy returns a pass-through.
    const passthrough = createConsoleEntitlementMiddleware(
      {
        method: 'GET',
        path: '/api/v1/health',
        audience: 'public',
        requiredCapability: 'none',
        handler: () => ({ status: 200 }),
      } as ConsoleRouteDefinition,
      { enforcer },
    );
    const next2 = jest.fn();
    passthrough({} as ConsoleRequest, {} as Response, next2);
    expect(next2).toHaveBeenCalledTimes(1);
  });

  it('accurately estimates payload bytes from persisted rawContent representation and classifies export sync requests', () => {
    const sampleBody = {
      name: 'hello-persona',
      metadata: { a: 1 },
      content: 'hello',
      tags: ['alpha', 'beta'],
    };
    const expectedRaw = rawContentFromInput({
      name: 'hello-persona',
      displayName: null,
      metadata: { a: 1 },
      content: 'hello',
      tags: ['alpha', 'beta'],
    }, 'personas');
    expect(estimatePortfolioElementPayloadBytes(sampleBody, 'personas'))
      .toBe(Buffer.byteLength(expectedRaw, 'utf8'));
    expect(serializedPortfolioElementByteLength({
      name: 'hello-persona',
      displayName: null,
      metadata: { a: 1 },
      content: 'hello',
      tags: ['alpha', 'beta'],
    }, 'personas')).toBe(Buffer.byteLength(expectedRaw, 'utf8'));
    expect(estimatePortfolioElementPayloadBytes(null)).toBe(0);
    expect(isPortfolioExportSyncRequest({ direction: 'push' })).toBe(true);
    expect(isPortfolioExportSyncRequest({ direction: 'pull' })).toBe(false);
    expect(isPortfolioExportSyncRequest({ direction: 'bidirectional' })).toBe(false);
    expect(isPortfolioExportSyncRequest(null)).toBe(false);
  });

  describe('P1 regression: fail closed when required usage measurements are missing', () => {
    it('fails closed with HTTP 503 when usageProvider is omitted on a quota-enforced write', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const { app, authHeaders } = await buildConsoleHarness({
        enforcer,
        usageProvider: null,
      });

      const res = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'missing-provider', metadata: { description: 'desc' }, content: 'hello' },
      });
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_UNAVAILABLE',
          module: 'dollhouse',
          resource: 'elements',
          portalUrl: PORTAL_URL,
        },
      });
    });

    it('fails closed with HTTP 503 when a partial usageProvider omits getStorageBytes', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const partialProvider: ConsoleUsageProvider = {
        getElementCount: async () => 0,
        // getStorageBytes intentionally omitted
      };
      const { app, authHeaders } = await buildConsoleHarness({
        enforcer,
        usageProvider: partialProvider,
      });

      const res = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'partial-provider', metadata: { description: 'desc' }, content: 'hello' },
      });
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_UNAVAILABLE',
          module: 'dollhouse',
          portalUrl: PORTAL_URL,
        },
      });
    });

    it('measures storage bytes from the canonical elements table when database is supplied', async () => {
      const whereMock = jest.fn<() => Promise<Array<{ totalBytes: number }>>>()
        .mockResolvedValue([{ totalBytes: 420 }]);
      const fromMock = jest.fn(() => ({ where: whereMock }));
      const selectMock = jest.fn(() => ({ from: fromMock }));
      const executeMock = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
      const fakeDb = {
        transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
          callback({ execute: executeMock, select: selectMock })),
      } as unknown as DatabaseInstance;

      const provider = createStoreBackedUsageProvider({ database: fakeDb });
      expect(provider.getStorageBytes).toBeDefined();
      expect(await provider.getStorageBytes!(USER_ID)).toBe(420);
      expect(selectMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('P1 regression: PATCH element update enforces net storage growth', () => {
    it('blocks PATCH updates that expand an element past maxStorageBytes and allows in-limit or shrinking updates', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      // Free storage limit is 500 bytes. Create a small element first (~26 bytes).
      const { app, authHeaders, portfolioStore } = await buildConsoleHarness({ enforcer });

      const created = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'tiny-persona', metadata: { description: 'tiny' }, content: 'hi' },
      });
      expect(created.status).toBe(201);
      expect(created.etag).toBeDefined();

      // Expanding via PATCH beyond 500 bytes -> HTTP 402 ENTITLEMENT_LIMIT_EXCEEDED!
      const blockedExpand = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tiny-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': created.etag ?? '',
        },
        body: { content: 'A'.repeat(600) },
      });
      expect(blockedExpand.status).toBe(402);
      expect(blockedExpand.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          portalUrl: PORTAL_URL,
        },
      });
      // Confirm the store was NOT mutated by the rejected PATCH.
      const unchanged = await portfolioStore.findByName(USER_ID, 'personas', 'tiny-persona');
      expect(unchanged?.content).toBe('hi');

      // Updating within the 500-byte budget (400 bytes) succeeds.
      const allowedGrow = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tiny-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': created.etag ?? '',
        },
        body: { content: 'B'.repeat(400) },
      });
      expect(allowedGrow.status).toBe(200);

      // Same-size update (net delta 0 at 422 / 500 bytes) succeeds with no false positive!
      const sameSize = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tiny-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': allowedGrow.etag ?? '',
        },
        body: { content: 'C'.repeat(400) },
      });
      expect(sameSize.status).toBe(200);

      // Growing further by +100 bytes (projected ~522 > 500) -> blocked!
      const overAfterGrow = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tiny-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': sameSize.etag ?? '',
        },
        body: { content: 'D'.repeat(500) },
      });
      expect(overAfterGrow.status).toBe(402);
      expect(overAfterGrow.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          portalUrl: PORTAL_URL,
        },
      });

      // Shrinking back to 50 bytes succeeds.
      const shrink = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tiny-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': sameSize.etag ?? '',
        },
        body: { content: 'E'.repeat(50) },
      });
      expect(shrink.status).toBe(200);
    });

    it('blocks PATCH storage growth above Free limits during GraceReadOnly with MODULE_IN_GRACE_READ_ONLY', async () => {
      const graceSnapshot = deriveSnapshot(
        CATALOG,
        [makeGrant({ modules: ['dollhouse'], endedAt: NOW })],
        [],
        NOW,
      );
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(graceSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const { app, authHeaders } = await buildConsoleHarness({ enforcer, seedElementCount: 1 });
      const detail = await sendRequest(app, {
        method: 'GET',
        path: '/api/v1/me/portfolio/elements/personas/seed-persona-0',
        headers: authHeaders(),
      });
      expect(detail.status).toBe(200);

      const blockedGraceExpand = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/seed-persona-0',
        headers: {
          ...authHeaders(true),
          'If-Match': detail.etag ?? '',
        },
        body: { content: 'Z'.repeat(600) },
      });
      expect(blockedGraceExpand.status).toBe(402);
      expect(blockedGraceExpand.body).toMatchObject({
        error: {
          code: 'MODULE_IN_GRACE_READ_ONLY',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          portalUrl: PORTAL_URL,
        },
      });
    });
  });

  describe('P1 regression: hosted bootstrap constructs enforcer and usageProvider automatically', () => {
    function makeContainer(values: Record<string, unknown> = {}): DiContainerFacade {
      const map = new Map(Object.entries(values));
      return {
        register(name, factory) { map.set(name, factory()); },
        resolve<T>(name: string): T {
          if (!map.has(name)) throw new Error(`Missing service: ${name}`);
          return map.get(name) as T;
        },
        hasRegistration(name: string): boolean { return map.has(name); },
      };
    }

    it('returns null when billing is disabled, uses LocalEntitlements in local mode, and wires hosted enforcement when enabled', async () => {
      const portfolioStore = new InMemoryPortfolioElementStore();
      const runtimeStore = new InMemoryRuntimeSessionControlStore();

      // 1. DOLLHOUSE_BILLING_ENABLED=false -> clean pass-through (null)
      expect(resolveWebConsoleEntitlementEnforcement({
        options: { billingEnabled: false },
        container: makeContainer(),
        activationProfile: 'shared-hosted',
        storageBackend: 'postgres',
        database: undefined,
        portfolioStore,
        runtimeStore,
      })).toBeNull();

      // 2. Local mode -> LocalEntitlements (unlimited, zero DB dependency)
      const localResolved = resolveWebConsoleEntitlementEnforcement({
        options: { billingEnabled: true, billingPortalUrl: PORTAL_URL },
        container: makeContainer(),
        activationProfile: 'development',
        storageBackend: 'memory',
        database: undefined,
        portfolioStore,
        runtimeStore,
      });
      expect(localResolved).not.toBeNull();
      expect(await localResolved!.enforcer.check({
        principal: { userId: USER_ID },
        module: 'adapters',
        operation: 'write',
        resource: 'module_access',
        requirePaidModule: true,
      })).toMatchObject({ allowed: true, reason: 'local_mode' });

      // 3. Hosted Postgres mode with BillingEntitlementStore -> enforces quotas & measures storage
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const digest = catalogDigest(CATALOG);
      const store: EntitlementStore = {
        policyDigest: digest,
        version: async () => ({ version: 1, dirty: false, policyDigest: digest }),
        snapshot: async () => freeSnapshot,
      };
      const hostedResolved = resolveWebConsoleEntitlementEnforcement({
        options: { billingEnabled: true, billingPortalUrl: PORTAL_URL, now: () => NOW },
        container: makeContainer({ BillingEntitlementStore: store }),
        activationProfile: 'shared-hosted',
        storageBackend: 'postgres',
        database: undefined,
        portfolioStore,
        runtimeStore,
      });
      expect(hostedResolved).not.toBeNull();
      expect(hostedResolved!.enforcer.isEnabled()).toBe(true);
      expect(hostedResolved!.enforcer.getPortalUrl()).toBe(PORTAL_URL);
      expect(hostedResolved!.usageProvider?.getElementCount).toBeDefined();
      expect(hostedResolved!.usageProvider?.getStorageBytes).toBeDefined();
      expect(hostedResolved!.usageProvider?.getActiveSessionCount).toBeDefined();
      expect(hostedResolved!.usageProvider?.getPortfolioElementStorageDelta).toBeDefined();

      // End-to-end check: seed 2 elements in portfolioStore and verify hosted enforcement blocks the 3rd!
      for (let i = 0; i < 2; i++) {
        await portfolioStore.create({
          userId: USER_ID,
          type: 'personas',
          name: `bootstrap-seed-${i}`,
          displayName: `Bootstrap Seed ${i}`,
          metadata: { description: 'seed' },
          content: 'seed',
          tags: [],
          now: NOW,
        });
      }
      const { app, authHeaders } = await buildConsoleHarness({
        enforcer: hostedResolved!.enforcer,
        usageProvider: hostedResolved!.usageProvider,
      });
      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'bootstrap-over-limit', metadata: { description: 'd' }, content: 'x' },
      });
      expect(blocked.status).toBe(402);
      expect(blocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'elements',
          limit: 2,
          current: 2,
          portalUrl: PORTAL_URL,
        },
      });

      // 4. Hosted Postgres mode with billing enabled but NO store/database -> fails closed (503)
      const failClosedResolved = resolveWebConsoleEntitlementEnforcement({
        options: { billingEnabled: true, billingPortalUrl: PORTAL_URL, now: () => NOW },
        container: makeContainer(),
        activationProfile: 'shared-hosted',
        storageBackend: 'postgres',
        database: undefined,
        portfolioStore,
        runtimeStore,
      });
      expect(await failClosedResolved!.enforcer.check({
        principal: { userId: USER_ID },
        module: 'dollhouse',
        operation: 'write',
        resource: 'elements',
      })).toMatchObject({
        allowed: false,
        status: 503,
        payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE', portalUrl: PORTAL_URL } },
      });
    });
  });

  describe('Round 2 P2 regression: replay completed idempotent requests before checking quotas', () => {
    it('replays a completed 201 create request that consumed the final slot instead of returning 402, and releases denied claims', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      // Free limit is 2 elements; seed 1 so the next create consumes the last slot (2/2).
      const { app, authHeaders, portfolioStore } = await buildConsoleHarness({
        enforcer,
        seedElementCount: 1,
      });

      const finalSlotKey = randomUUID();
      const createPayload = {
        name: 'final-slot-persona',
        metadata: { description: 'Consumes last Free slot' },
        content: 'hello',
      };

      const firstAttempt = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(finalSlotKey),
        body: createPayload,
      });
      expect(firstAttempt.status).toBe(201);

      // Retrying the completed request with the SAME Idempotency-Key must replay 201, NOT 402!
      const replayAttempt = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(finalSlotKey),
        body: createPayload,
      });
      expect(replayAttempt.status).toBe(201);
      expect(replayAttempt.body).toEqual(firstAttempt.body);
      expect((await portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(2);

      // A fresh request with a NEW Idempotency-Key now hits the 2-element quota -> 402.
      const overLimitKey = randomUUID();
      const overLimitPayload = {
        name: 'third-persona',
        metadata: { description: 'Over Free limit' },
        content: 'blocked',
      };
      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(overLimitKey),
        body: overLimitPayload,
      });
      expect(blocked.status).toBe(402);
      expect(blocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'elements',
          limit: 2,
          current: 2,
          portalUrl: PORTAL_URL,
        },
      });

      // Because the 402 denial released its unused idempotency claim, freeing a
      // slot and retrying with the same key succeeds cleanly with 201.
      const existingDetail = await sendRequest(app, {
        method: 'GET',
        path: '/api/v1/me/portfolio/elements/personas/seed-persona-0',
        headers: authHeaders(),
      });
      expect(existingDetail.status).toBe(200);
      const deleted = await sendRequest(app, {
        method: 'DELETE',
        path: '/api/v1/me/portfolio/elements/personas/seed-persona-0',
        headers: { ...authHeaders(true), 'If-Match': existingDetail.etag ?? '' },
      });
      expect(deleted.status).toBe(200);

      const retriedAfterCleanup = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(overLimitKey),
        body: overLimitPayload,
      });
      expect(retriedAfterCleanup.status).toBe(201);
    });
  });

  describe('Round 2 P1 regression: enforce projected quotas during GitHub portfolio sync imports', () => {
    const encryption = new AeadSecretEncryptionService({
      keyId: 'sync-test-key',
      key: Buffer.alloc(32, 9),
    });

    async function makeSyncFixture(options: {
      enforcer: EntitlementEnforcer;
      remoteFiles: Readonly<Record<string, string>>;
      seedElements?: readonly { name: string; content: string }[];
    }) {
      const portfolioStore = new InMemoryPortfolioElementStore();
      const integrationStore = new InMemoryUserIntegrationStore();
      const runtimeStore = new InMemoryRuntimeSessionControlStore();

      const connected = await integrationStore.connect({
        userId: USER_ID,
        provider: GITHUB_USER_INTEGRATION_PROVIDER as UserIntegrationProvider,
        externalAccountLabel: 'syncuser',
        externalInstallationId: 'inst-sync-1',
        authorizedPermissions: { repository_selection: 'selected', permissions: { contents: 'write' } },
        accessTokenCiphertext: encryption.encrypt(
          Buffer.from('ghs_test_token', 'utf8'),
          integrationSecretContext('access_token', USER_ID, GITHUB_USER_INTEGRATION_PROVIDER as UserIntegrationProvider),
        ),
        refreshTokenCiphertext: null,
        credentialKeyVersion: 'sync-test-key',
        connectedAt: NOW,
      });

      for (const seed of options.seedElements ?? []) {
        await portfolioStore.create({
          userId: USER_ID,
          type: 'personas',
          name: seed.name,
          displayName: seed.name,
          metadata: { description: 'seed' },
          content: seed.content,
          tags: [],
          now: NOW,
        });
      }

      const remote = new Map<string, string>(Object.entries(options.remoteFiles));
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(url).pathname;
        const key = pathname.split('/contents/')[1] ?? '';
        if (init?.method === 'PUT') {
          const parsedBody = JSON.parse(String(init.body)) as { content: string };
          remote.set(key, Buffer.from(parsedBody.content, 'base64').toString('utf8'));
          return new Response(JSON.stringify({ content: { path: key } }), { status: 200 });
        }
        if (!key.includes('/')) {
          const entries = [...remote.keys()]
            .filter(file => file.startsWith(`${key}/`))
            .map(file => ({ type: 'file', name: file.split('/')[1], path: file }));
          return new Response(JSON.stringify(entries), { status: 200 });
        }
        const content = remote.get(key);
        if (content === undefined) {
          return new Response(JSON.stringify({}), { status: 404 });
        }
        return new Response(JSON.stringify({
          content: Buffer.from(content, 'utf8').toString('base64'),
          sha: 'remote-sha',
        }), { status: 200 });
      };

      const usageProvider = createStoreBackedUsageProvider({
        portfolioStore,
        runtimeStore,
        now: () => NOW,
      });

      const executor = new ConsolePortfolioSyncExecutor({
        integrationStore,
        portfolioStore,
        secretEncryption: encryption,
        entitlementEnforcement: {
          enforcer: options.enforcer,
          usageProvider,
        },
        fetch: fetchImpl,
        now: () => NOW,
      });

      return {
        executor,
        portfolioStore,
        remote,
        job: (direction: 'pull' | 'push' | 'bidirectional', conflictPolicy: 'fail' | 'prefer_local' | 'prefer_remote' = 'prefer_remote') => ({
          id: randomUUID(),
          userId: USER_ID,
          integrationId: connected.id,
          direction,
          conflictPolicy,
          status: 'running' as const,
          claimVersion: 1,
          claimedByWorkerId: 'test-worker',
          leaseUntil: FUTURE,
          attemptCount: 1,
          resultSummary: null,
          operationalErrorCode: null,
          createdAt: NOW,
          startedAt: NOW,
          completedAt: null,
        }),
      };
    }

    it('stops GitHub pull imports before exceeding maxElements and reports structured upgrade error', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      // Free maxElements = 2; remote repository has 3 personas.
      const fixture = await makeSyncFixture({
        enforcer,
        remoteFiles: {
          'personas/one.md': '---\nname: one\ndescription: first\n---\nBody one',
          'personas/two.md': '---\nname: two\ndescription: second\n---\nBody two',
          'personas/three.md': '---\nname: three\ndescription: third\n---\nBody three',
        },
      });

      const outcome = await fixture.executor.execute(fixture.job('pull'));
      expect(outcome).toMatchObject({
        status: 'failed',
        operationalErrorCode: 'portfolio_sync_entitlement_limit_exceeded',
        resultSummary: {
          pulled: 2,
          error: {
            code: 'ENTITLEMENT_LIMIT_EXCEEDED',
            module: 'dollhouse',
            resource: 'elements',
            limit: 2,
            current: 2,
            portalUrl: PORTAL_URL,
          },
        },
      });
      expect((await fixture.portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(2);
    });

    it('stops GitHub pull updates whose net storage growth exceeds maxStorageBytes without mutating the element', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      // Free maxStorageBytes = 500; existing element is small, remote update expands it to 650+ bytes.
      const fixture = await makeSyncFixture({
        enforcer,
        seedElements: [{ name: 'existing', content: 'tiny' }],
        remoteFiles: {
          'personas/existing.md': `---\nname: existing\ndescription: expanded\n---\n${'X'.repeat(650)}`,
        },
      });

      const outcome = await fixture.executor.execute(fixture.job('pull', 'prefer_remote'));
      expect(outcome).toMatchObject({
        status: 'failed',
        operationalErrorCode: 'portfolio_sync_entitlement_limit_exceeded',
        resultSummary: {
          updated: 0,
          error: {
            code: 'ENTITLEMENT_LIMIT_EXCEEDED',
            module: 'dollhouse',
            resource: 'storage_bytes',
            limit: 500,
            portalUrl: PORTAL_URL,
          },
        },
      });
      const persisted = await fixture.portfolioStore.findByName(USER_ID, 'personas', 'existing');
      expect(persisted?.content).toBe('tiny');
    });

    it('keeps push-only exports working in GraceReadOnly and allows unlimited pulls in local AGPL mode', async () => {
      const graceSnapshot = deriveSnapshot(
        CATALOG,
        [makeGrant({ modules: ['dollhouse'], endedAt: NOW })],
        [],
        NOW,
      );
      const graceEnforcer = new EntitlementEnforcer({
        reader: readerFor(graceSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      // User has 3 elements (over Free limit 2) in GraceReadOnly: push export MUST succeed!
      const graceFixture = await makeSyncFixture({
        enforcer: graceEnforcer,
        remoteFiles: {},
        seedElements: [
          { name: 'el-1', content: 'one' },
          { name: 'el-2', content: 'two' },
          { name: 'el-3', content: 'three' },
        ],
      });
      const pushOutcome = await graceFixture.executor.execute(graceFixture.job('push', 'prefer_local'));
      expect(pushOutcome).toMatchObject({
        status: 'succeeded',
        resultSummary: { pushed: 3 },
      });

      // Local AGPL mode pulls all 3 remote elements with zero quota restriction.
      const localEnforcer = new EntitlementEnforcer({
        reader: new LocalEntitlements(),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const localFixture = await makeSyncFixture({
        enforcer: localEnforcer,
        remoteFiles: {
          'personas/one.md': '---\nname: one\ndescription: first\n---\nBody one',
          'personas/two.md': '---\nname: two\ndescription: second\n---\nBody two',
          'personas/three.md': '---\nname: three\ndescription: third\n---\nBody three',
        },
      });
      const localPull = await localFixture.executor.execute(localFixture.job('pull'));
      expect(localPull).toMatchObject({
        status: 'succeeded',
        resultSummary: { pulled: 3 },
      });
      expect((await localFixture.portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(3);
    });
  });

  describe('Round 3 P2 regression: exact rawContent storage delta, atomic quota admission, and uncapped session counts', () => {
    it('accounts for tags-only PATCH growth and near-limit create serialization overhead using exact persisted rawContent bytes', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      // Free maxStorageBytes is 500 bytes.
      const { app, authHeaders, portfolioStore } = await buildConsoleHarness({ enforcer });

      // 1. Near-limit CREATE: content (460 B) + JSON metadata (24 B) = 484 B <= 500 B,
      //    but serialized rawContent with frontmatter delimiters, name, and tags exceeds 500 B!
      const nearLimitBody = {
        name: 'near-limit-persona',
        metadata: { description: 'tight' },
        content: 'X'.repeat(460),
        tags: ['tag-alpha', 'tag-beta'],
      };
      const naiveBytes = Buffer.byteLength(nearLimitBody.content, 'utf8')
        + Buffer.byteLength(JSON.stringify(nearLimitBody.metadata), 'utf8');
      const persistedBytes = Buffer.byteLength(rawContentFromInput({
        name: nearLimitBody.name,
        displayName: null,
        metadata: nearLimitBody.metadata,
        content: nearLimitBody.content,
        tags: nearLimitBody.tags,
      }, 'personas'), 'utf8');
      expect(naiveBytes).toBeLessThanOrEqual(500);
      expect(persistedBytes).toBeGreaterThan(500);

      const blockedNearLimitCreate = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: nearLimitBody,
      });
      expect(blockedNearLimitCreate.status).toBe(402);
      expect(blockedNearLimitCreate.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          current: 0,
          portalUrl: PORTAL_URL,
        },
      });
      expect((await portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(0);

      // 2. Create an element just under 500 bytes (400 B content + ~62 B YAML frontmatter = ~462 B).
      const created = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: {
          name: 'tag-growth-persona',
          metadata: { description: 'base' },
          content: 'Y'.repeat(400),
          tags: [],
        },
      });
      expect(created.status).toBe(201);
      expect(created.etag).toBeDefined();

      // 3. Tags-only PATCH adds >100 bytes of YAML tag entries without touching content/metadata.
      //    Must project positive growth and reject with HTTP 402 without mutating tags!
      const largeTags = ['production-release-v1', 'security-reviewed-tag', 'enterprise-governance-tag', 'audit-trail-required'];
      const blockedTagsPatch = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tag-growth-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': created.etag ?? '',
        },
        body: { tags: largeTags },
      });
      expect(blockedTagsPatch.status).toBe(402);
      expect(blockedTagsPatch.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          portalUrl: PORTAL_URL,
        },
      });
      const persistedAfterDeniedPatch = await portfolioStore.findByName(USER_ID, 'personas', 'tag-growth-persona');
      expect(persistedAfterDeniedPatch?.tags).toEqual([]);

      // 4. A small tags-only PATCH that stays within the 500-byte persisted limit succeeds.
      const allowedTagsPatch = await sendRequest(app, {
        method: 'PATCH',
        path: '/api/v1/me/portfolio/elements/personas/tag-growth-persona',
        headers: {
          ...authHeaders(true),
          'If-Match': created.etag ?? '',
        },
        body: { tags: ['ok'] },
      });
      expect(allowedTagsPatch.status).toBe(200);
      const persistedAfterAllowedPatch = await portfolioStore.findByName(USER_ID, 'personas', 'tag-growth-persona');
      expect(persistedAfterAllowedPatch?.tags).toEqual(['ok']);
    });

    it('serializes concurrent distinct-key creates racing for 1 remaining slot so strictly 1 succeeds and 1 returns 402', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      // Wrap InMemoryPortfolioElementStore with an async delay on create() so
      // two concurrent requests would both measure count=1 and both succeed if
      // quota admission + mutation were not serialized per billing principal.
      const innerStore = new InMemoryPortfolioElementStore();
      const delayedStore: IPortfolioElementStore = {
        summarizeByUser: userId => innerStore.summarizeByUser(userId),
        listByUser: (userId, filters) => innerStore.listByUser(userId, filters),
        findByName: (userId, type, canonicalName) => innerStore.findByName(userId, type, canonicalName),
        create: async input => {
          await new Promise(resolve => setTimeout(resolve, 25));
          return innerStore.create(input);
        },
        update: input => innerStore.update(input),
        delete: input => innerStore.delete(input),
      };

      // Free maxElements = 2; seed 1 element so strictly 1 slot remains.
      const { app, authHeaders, portfolioStore } = await buildConsoleHarness({
        enforcer,
        portfolioStore: delayedStore,
        seedElementCount: 1,
      });

      const keyA = randomUUID();
      const keyB = randomUUID();
      const payloadA = { name: 'racer-a', metadata: { description: 'A' }, content: 'Body A' };
      const payloadB = { name: 'racer-b', metadata: { description: 'B' }, content: 'Body B' };

      const [resA, resB] = await Promise.all([
        sendRequest(app, {
          method: 'POST',
          path: '/api/v1/me/portfolio/elements/personas',
          headers: authHeaders(keyA),
          body: payloadA,
        }),
        sendRequest(app, {
          method: 'POST',
          path: '/api/v1/me/portfolio/elements/personas',
          headers: authHeaders(keyB),
          body: payloadB,
        }),
      ]);

      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 402]);

      const loser = resA.status === 402 ? resA : resB;
      const winnerKey = resA.status === 201 ? keyA : keyB;
      const winnerPayload = resA.status === 201 ? payloadA : payloadB;
      const winnerBody = resA.status === 201 ? resA.body : resB.body;

      expect(loser.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'elements',
          limit: 2,
          current: 2,
          portalUrl: PORTAL_URL,
        },
      });
      expect((await portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(2);

      // Replaying the winning Idempotency-Key still returns 201 without re-checking quotas.
      const replayWinner = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(winnerKey),
        body: winnerPayload,
      });
      expect(replayWinner.status).toBe(201);
      expect(replayWinner.body).toEqual(winnerBody);
    });

    it('layers optional isolated distributed locks inside the local mutex and fails closed with 503 if lock acquisition fails', async () => {
      let distributedCalls = 0;
      const distributedLock: ConsoleQuotaAdmissionLock = {
        withPrincipalLock: async (_principal, work) => {
          distributedCalls += 1;
          return work();
        },
      };
      const lock = createPrincipalQuotaLock({ distributedLock });
      const result = await lock.withPrincipalLock({ userId: USER_ID }, async () => 'locked-result');
      expect(result).toBe('locked-result');
      expect(distributedCalls).toBe(1);

      // If lock acquisition fails before entering work, route fails closed with 503 ENTITLEMENT_UNAVAILABLE.
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const failingLock: ConsoleQuotaAdmissionLock = {
        withPrincipalLock: async () => {
          throw new Error('quota lock coordinator unavailable');
        },
      };
      const { app, authHeaders } = await buildConsoleHarness({ enforcer, quotaLock: failingLock });
      const res = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'lock-fail-persona', metadata: { description: 'd' }, content: 'body' },
      });
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_UNAVAILABLE',
          module: 'dollhouse',
          resource: 'elements',
          portalUrl: PORTAL_URL,
        },
      });
    });

    it('counts all active sessions beyond 500 and blocks Enterprise accounts exceeding 2,000 active sessions', async () => {
      const enterpriseSnapshot = deriveSnapshot(
        CATALOG,
        [makeGrant({ id: 'sub-ent', tier: 'enterprise', modules: ['dollhouse', 'gateway', 'adapters'] })],
        [],
        NOW,
      );
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(enterpriseSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      const runtimeStore = new InMemoryRuntimeSessionControlStore();
      const accountCorrelationId = '018f3d47-73ae-7f10-a0de-0742618d4fb2';
      // Register 2,001 active unexpired sessions (> 500 listing cap AND > 2,000 Enterprise limit),
      // plus 2 expired and 1 closing session that MUST NOT be counted.
      for (let i = 0; i < 2001; i++) {
        await runtimeStore.registerPresence({
          sessionId: `ent-session-${i}`,
          userId: USER_ID,
          accountCorrelationId,
          replicaId: 'replica-1',
          transport: 'streamable-http',
          startedAt: NOW,
          lastActiveAt: NOW,
          leaseUntil: FUTURE,
        });
      }
      await runtimeStore.registerPresence({
        sessionId: 'expired-session-1',
        userId: USER_ID,
        accountCorrelationId,
        replicaId: 'replica-1',
        transport: 'streamable-http',
        startedAt: new Date('2029-12-01T00:00:00Z'),
        lastActiveAt: new Date('2029-12-01T00:00:00Z'),
        leaseUntil: new Date('2030-01-01T00:00:00Z'),
      });
      await runtimeStore.registerPresence({
        sessionId: 'closing-session-1',
        userId: USER_ID,
        accountCorrelationId,
        replicaId: 'replica-1',
        transport: 'streamable-http',
        startedAt: NOW,
        lastActiveAt: NOW,
        leaseUntil: FUTURE,
      });
      await runtimeStore.markPresenceClosing('closing-session-1', NOW);

      const provider = createStoreBackedUsageProvider({ runtimeStore, now: () => NOW });
      expect(await provider.getActiveSessionCount!(USER_ID)).toBe(2001);

      const { app, authHeaders } = await buildConsoleHarness({ enforcer, runtimeStore });
      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/test-sessions/activate',
        headers: authHeaders(true),
        body: {},
      });
      expect(blocked.status).toBe(402);
      expect(blocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'sessions',
          limit: 2000,
          current: 2001,
          portalUrl: PORTAL_URL,
        },
      });
    });

    it('uses aggregate SQL COUNT(*) on PostgresRuntimeSessionControlStore and exhausts pages when custom stores omit countActivePresenceByUser', async () => {
      // 1. PostgresRuntimeSessionControlStore.countActivePresenceByUser runs an uncapped COUNT(*) query.
      const whereMock = jest.fn<() => Promise<Array<{ total: number }>>>().mockResolvedValue([{ total: 2001 }]);
      const fromMock = jest.fn(() => ({ where: whereMock }));
      const selectMock = jest.fn(() => ({ from: fromMock }));
      const executeMock = jest.fn<() => Promise<unknown[]>>()
        .mockResolvedValueOnce([{ currentUser: 'dollhouse_admin', canBypassRls: true }])
        .mockResolvedValue([]);
      const fakeDb = {
        transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
          callback({ execute: executeMock, select: selectMock })),
      } as unknown as DatabaseInstance;

      const pgStore = new PostgresRuntimeSessionControlStore(fakeDb);
      const pgProvider = createStoreBackedUsageProvider({ runtimeStore: pgStore, now: () => NOW });
      expect(await pgProvider.getActiveSessionCount!(USER_ID)).toBe(2001);
      expect(selectMock).toHaveBeenCalledTimes(1);

      // 2. Fallback pagination via listOperationalPresence when a custom test double omits countActivePresenceByUser.
      const makePresence = (id: string): RuntimeSessionPresence => ({
        sessionId: id,
        userId: USER_ID,
        accountCorrelationId: '018f3d47-73ae-7f10-a0de-0742618d4fb2',
        replicaId: 'replica-1',
        transport: 'streamable-http',
        clientInfo: null,
        startedAt: NOW,
        lastActiveAt: NOW,
        requestCount: 0,
        errorCount: 0,
        leaseUntil: FUTURE,
        status: 'active',
        closedAt: null,
      });
      const pages = [
        Array.from({ length: 500 }, (_, i) => makePresence(`p1-${i}`)),
        Array.from({ length: 500 }, (_, i) => makePresence(`p2-${i}`)),
        Array.from({ length: 500 }, (_, i) => makePresence(`p3-${i}`)),
        Array.from({ length: 500 }, (_, i) => makePresence(`p4-${i}`)),
        [makePresence('p5-0')],
      ];
      let pageIdx = 0;
      const paginatedDouble = {
        listPresenceByUser: jest.fn(async () => {
          throw new Error('should prefer paginated listOperationalPresence over capped listPresenceByUser');
        }),
        listOperationalPresence: jest.fn(async () => {
          const items = pages[pageIdx] ?? [];
          pageIdx += 1;
          const last = items.at(-1);
          const nextCursor = pageIdx < pages.length && last
            ? { lastActiveAt: last.lastActiveAt, sessionId: last.sessionId }
            : null;
          return { items, nextCursor };
        }),
      } as unknown as IRuntimeSessionControlStore;

      const paginatedProvider = createStoreBackedUsageProvider({ runtimeStore: paginatedDouble, now: () => NOW });
      expect(await paginatedProvider.getActiveSessionCount!(USER_ID)).toBe(2001);
      expect(paginatedDouble.listOperationalPresence).toHaveBeenCalledTimes(5);
    });
  });

  describe('Round 4 P1 & P2 regression: NOSUPERUSER app-role billing reader and 1-connection pool deadlock safety', () => {
    function inspectSqlChunks(query: unknown): { text: string; params: unknown[] } {
      const textParts: string[] = [];
      const params: unknown[] = [];
      const visit = (node: unknown): void => {
        if (node && typeof node === 'object') {
          const record = node as { queryChunks?: unknown[]; value?: unknown };
          if (Array.isArray(record.queryChunks)) {
            for (const chunk of record.queryChunks) visit(chunk);
            return;
          }
          if (Array.isArray(record.value) && record.value.every(part => typeof part === 'string')) {
            textParts.push(record.value.join(''));
            return;
          }
        }
        params.push(node);
      };
      visit(query);
      return { text: textParts.join(''), params };
    }

    function createAppRolePoolDb(options: {
      maxConnections: number;
      snapshotsByUser: ReadonlyMap<string, { version: number; snapshot: Snapshot; dirty?: boolean }>;
      getStorageBytesByUser?: (userId: string) => Promise<number> | number;
    }) {
      let activeConnections = 0;
      let maxConcurrentConnections = 0;
      let totalTransactions = 0;
      const waiters: Array<() => void> = [];

      const acquire = async (): Promise<void> => {
        if (activeConnections < options.maxConnections) {
          activeConnections += 1;
        } else {
          await new Promise<void>(resolve => {
            waiters.push(resolve);
          });
        }
        totalTransactions += 1;
        if (activeConnections > maxConcurrentConnections) {
          maxConcurrentConnections = activeConnections;
        }
      };

      const release = (): void => {
        const next = waiters.shift();
        if (next) {
          // Hand off the active connection slot directly to the next queued
          // waiter so concurrent arrivals can never exceed maxConnections.
          next();
          return;
        }
        activeConnections -= 1;
      };

      const db = {
        transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
          await acquire();
          let currentUserId: string | null = null;
          let readOnly = false;
          try {
            const tx = {
              execute: async (query: unknown): Promise<unknown[]> => {
                const { text, params } = inspectSqlChunks(query);
                if (text.includes('canBypassRls') || text.includes('pg_roles')) {
                  // Hosted application role: NOSUPERUSER NOBYPASSRLS!
                  return [{ currentUser: 'dollhouse_app', canBypassRls: false }];
                }
                if (text.includes("set_config('app.current_user_id'")) {
                  const candidate = params.find(p => typeof p === 'string') as string | undefined;
                  currentUserId = candidate && candidate.length > 0 ? candidate : null;
                  return [];
                }
                if (text.includes('SET TRANSACTION READ ONLY')) {
                  readOnly = true;
                  return [];
                }
                return [];
              },
              select: (selection?: Record<string, unknown>) => ({
                from: (table: unknown) => {
                  let joinedModuleTable = false;
                  const runSelect = async (): Promise<unknown[]> => {
                    // Enforce RLS: dollhouse_app sees zero rows unless app.current_user_id is set.
                    if (!currentUserId) return [];
                    if (table === entitlements) {
                      const entry = options.snapshotsByUser.get(currentUserId);
                      if (!entry) return [];
                      const entRow = {
                        id: `ent-${currentUserId}`,
                        userId: currentUserId,
                        orgId: null,
                        effectiveTier: entry.snapshot.effectiveTier,
                        maxElements: entry.snapshot.maxElements,
                        maxStorageBytes: entry.snapshot.maxStorageBytes,
                        maxSessions: entry.snapshot.maxSessions,
                        retentionDays: entry.snapshot.retentionDays,
                        supervisionCreditsMonthly: entry.snapshot.supervisionCreditsMonthly,
                        overLimitPolicy: entry.snapshot.overLimitPolicy,
                        monthlySpendCapCents: entry.snapshot.monthlySpendCapCents,
                        currency: entry.snapshot.currency,
                        authzVersion: entry.version,
                        reconciledAt: NOW,
                        dirty: entry.dirty ?? false,
                        policyDigest: entry.snapshot.policyDigest,
                      };
                      if (joinedModuleTable) {
                        return entry.snapshot.modules.map((mod, idx) => ({
                          entitlement: entRow,
                          module: {
                            id: `mod-${currentUserId}-${idx}`,
                            entitlementId: entRow.id,
                            ...mod,
                          },
                        }));
                      }
                      if (selection && 'version' in selection) {
                        return [{
                          version: entRow.authzVersion,
                          dirty: entRow.dirty,
                          policyDigest: entRow.policyDigest,
                        }];
                      }
                      return [entRow];
                    }
                    if (table === elements) {
                      const totalBytes = options.getStorageBytesByUser
                        ? await options.getStorageBytesByUser(currentUserId)
                        : 0;
                      return [{ totalBytes }];
                    }
                    return [];
                  };

                  const queryBuilder = {
                    leftJoin: (joinTable: unknown) => {
                      if (joinTable === moduleEntitlements) joinedModuleTable = true;
                      return queryBuilder;
                    },
                    where: () => ({
                      then: (
                        onFulfilled?: (value: unknown[]) => unknown,
                        onRejected?: (reason: unknown) => unknown,
                      ) => runSelect().then(onFulfilled, onRejected),
                      for: async (mode: string) => {
                        if (readOnly && mode === 'share') {
                          throw new Error('cannot execute SELECT FOR SHARE in a read-only transaction');
                        }
                        return runSelect();
                      },
                    }),
                  };
                  return queryBuilder;
                },
              }),
            };
            return await callback(tx);
          } finally {
            release();
          }
        },
      } as unknown as DatabaseInstance;

      return {
        db,
        stats: () => ({
          activeConnections,
          maxConcurrentConnections,
          totalTransactions,
        }),
      };
    }

    function makeContainer(values: Record<string, unknown> = {}): DiContainerFacade {
      const map = new Map(Object.entries(values));
      return {
        register(name, factory) { map.set(name, factory()); },
        resolve<T>(name: string): T {
          if (!map.has(name)) throw new Error(`Missing service: ${name}`);
          return map.get(name) as T;
        },
        hasRegistration(name: string): boolean { return map.has(name); },
      };
    }

    it('reads valid entitlements under NOSUPERUSER NOBYPASSRLS dollhouse_app role without calling withSystemContext (P1)', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const otherUserId = '018f3d47-73ae-7f10-a0de-0742618d4fb9';
      const pool = createAppRolePoolDb({
        maxConnections: 4,
        snapshotsByUser: new Map([
          [USER_ID, { version: 3, snapshot: freeSnapshot }],
        ]),
      });

      // 1. Contrast: PostgresBilling uses withSystemContext(), which rejects dollhouse_app
      //    and causes EntitlementReader to report unavailable (503).
      const privilegedReader = new EntitlementReader(new PostgresBilling(pool.db, CATALOG), () => NOW);
      expect((await privilegedReader.read({ userId: USER_ID })).status).toBe('unavailable');

      // 2. UserScopedPostgresBillingReader uses withUserRead() (RLS-compatible, READ ONLY)
      //    and reads the user's own snapshot cleanly on dollhouse_app!
      const appRoleStore = new UserScopedPostgresBillingReader(pool.db, CATALOG);
      expect(await appRoleStore.version({ userId: USER_ID })).toEqual({
        version: 3,
        dirty: false,
        policyDigest: freeSnapshot.policyDigest,
      });
      const loaded = await appRoleStore.snapshot({ userId: USER_ID }, 3);
      expect(loaded).not.toBeNull();
      expect(loaded!.effectiveTier).toBe('free');
      expect(loaded!.maxElements).toBe(2);
      expect(loaded!.modules).toHaveLength(3);

      // Tenant isolation & org fail-closed checks:
      expect(await appRoleStore.version({ userId: otherUserId })).toBeNull();
      expect(await appRoleStore.version({ orgId: otherUserId })).toBeNull();
      expect(await appRoleStore.snapshot({ orgId: otherUserId }, 1)).toBeNull();

      // 3. resolveWebConsoleEntitlementEnforcement wires UserScopedPostgresBillingReader on
      //    DatabaseInstance (dollhouse_app) even when SystemDatabaseInstance is passed as input.database!
      const systemDbSpy = {
        transaction: jest.fn(async () => {
          throw new Error('entitlement reads must not consume SystemDatabaseInstance when DatabaseInstance is present');
        }),
      } as unknown as DatabaseInstance;
      const portfolioStore = new InMemoryPortfolioElementStore();
      const runtimeStore = new InMemoryRuntimeSessionControlStore();

      const resolved = resolveWebConsoleEntitlementEnforcement({
        options: {
          billingEnabled: true,
          billingPortalUrl: PORTAL_URL,
          billingPlanCatalog: CATALOG,
          now: () => NOW,
        },
        container: makeContainer({ DatabaseInstance: pool.db }),
        activationProfile: 'shared-hosted',
        storageBackend: 'postgres',
        database: systemDbSpy,
        portfolioStore,
        runtimeStore,
      });
      expect(resolved).not.toBeNull();

      // Within Free limits -> allowed (NOT 503!).
      const { app, authHeaders } = await buildConsoleHarness({
        enforcer: resolved!.enforcer,
        usageProvider: resolved!.usageProvider,
        quotaLock: resolved!.quotaLock,
        portfolioStore,
        runtimeStore,
      });
      const allowedCreate = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'app-role-ok', metadata: { description: 'ok' }, content: 'body' },
      });
      expect(allowedCreate.status).toBe(201);
      expect(systemDbSpy.transaction).not.toHaveBeenCalled();

      // Exceeding Free maxElements (2) -> 402 ENTITLEMENT_LIMIT_EXCEEDED (NOT 503!).
      const secondCreate = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'app-role-second', metadata: { description: 'ok' }, content: 'body' },
      });
      expect(secondCreate.status).toBe(201);

      const thirdBlocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'app-role-third', metadata: { description: 'over' }, content: 'body' },
      });
      expect(thirdBlocked.status).toBe(402);
      expect(thirdBlocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'elements',
          limit: 2,
          current: 2,
          portalUrl: PORTAL_URL,
        },
      });
    });

    it('never deadlocks a 1-connection pool during concurrent same-principal and cross-principal quota-gated writes (P2)', async () => {
      const userB = '018f3d47-73ae-7f10-a0de-0742618d4fb3';
      const userC = '018f3d47-73ae-7f10-a0de-0742618d4fb4';
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const innerPortfolioStore = new InMemoryPortfolioElementStore();
      const runtimeStore = new InMemoryRuntimeSessionControlStore();

      const singleConnPool = createAppRolePoolDb({
        maxConnections: 1,
        snapshotsByUser: new Map([
          [USER_ID, { version: 1, snapshot: freeSnapshot }],
          [userB, { version: 1, snapshot: freeSnapshot }],
          [userC, { version: 1, snapshot: freeSnapshot }],
        ]),
        getStorageBytesByUser: async (userId: string) => {
          const summary = await innerPortfolioStore.summarizeByUser(userId);
          let bytes = 0;
          for (const item of summary.items) {
            const detail = await innerPortfolioStore.findByName(userId, item.type, item.canonicalName);
            if (detail) {
              bytes += serializedPortfolioElementByteLength({
                name: detail.name,
                displayName: detail.displayName,
                metadata: detail.metadata,
                content: detail.content,
                tags: detail.tags,
              }, detail.type);
            }
          }
          return bytes;
        },
      });

      // Every portfolio store operation ALSO borrows from the SAME 1-connection pool!
      const pooledPortfolioStore: IPortfolioElementStore = {
        summarizeByUser: userId =>
          singleConnPool.db.transaction(async () => innerPortfolioStore.summarizeByUser(userId)),
        listByUser: (userId, filters) =>
          singleConnPool.db.transaction(async () => innerPortfolioStore.listByUser(userId, filters)),
        findByName: (userId, type, canonicalName) =>
          singleConnPool.db.transaction(async () => innerPortfolioStore.findByName(userId, type, canonicalName)),
        create: input =>
          singleConnPool.db.transaction(async () => {
            await new Promise(resolve => setTimeout(resolve, 15));
            return innerPortfolioStore.create(input);
          }),
        update: input =>
          singleConnPool.db.transaction(async () => innerPortfolioStore.update(input)),
        delete: input =>
          singleConnPool.db.transaction(async () => innerPortfolioStore.delete(input)),
      };

      const resolved = resolveWebConsoleEntitlementEnforcement({
        options: {
          billingEnabled: true,
          billingPortalUrl: PORTAL_URL,
          billingPlanCatalog: CATALOG,
          now: () => NOW,
        },
        container: makeContainer({ DatabaseInstance: singleConnPool.db }),
        activationProfile: 'shared-hosted',
        storageBackend: 'postgres',
        database: singleConnPool.db,
        portfolioStore: pooledPortfolioStore,
        runtimeStore,
      });
      expect(resolved).not.toBeNull();

      const { app, authHeadersForUser } = await buildConsoleHarness({
        enforcer: resolved!.enforcer,
        usageProvider: resolved!.usageProvider,
        quotaLock: resolved!.quotaLock,
        portfolioStore: pooledPortfolioStore,
        runtimeStore,
        seedElementCount: 1, // USER_ID starts at 1/2 elements (1 slot remaining)
        additionalUsers: [userB, userC],
      });

      const withDeadlockTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error(`Pool deadlock detected during: ${label}`)), 3000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      // Fire 4 concurrent quota-gated writes simultaneously on the 1-connection pool:
      // - 2 racing writes for USER_ID competing for its 1 remaining Free slot (must serialize: 1x 201, 1x 402)
      // - 1 write for userB and 1 write for userC (distinct principals, both must succeed with 201)
      const [userARace1, userARace2, userBRes, userCRes] = await withDeadlockTimeout(
        Promise.all([
          sendRequest(app, {
            method: 'POST',
            path: '/api/v1/me/portfolio/elements/personas',
            headers: authHeadersForUser(USER_ID, randomUUID()),
            body: { name: 'pool-race-a1', metadata: { description: 'A1' }, content: 'Body A1' },
          }),
          sendRequest(app, {
            method: 'POST',
            path: '/api/v1/me/portfolio/elements/personas',
            headers: authHeadersForUser(USER_ID, randomUUID()),
            body: { name: 'pool-race-a2', metadata: { description: 'A2' }, content: 'Body A2' },
          }),
          sendRequest(app, {
            method: 'POST',
            path: '/api/v1/me/portfolio/elements/personas',
            headers: authHeadersForUser(userB, randomUUID()),
            body: { name: 'pool-user-b', metadata: { description: 'B' }, content: 'Body B' },
          }),
          sendRequest(app, {
            method: 'POST',
            path: '/api/v1/me/portfolio/elements/personas',
            headers: authHeadersForUser(userC, randomUUID()),
            body: { name: 'pool-user-c', metadata: { description: 'C' }, content: 'Body C' },
          }),
        ]),
        'concurrent same-principal and cross-principal quota-gated writes on 1-connection pool',
      );

      // Same principal serialized cleanly: strictly 1 created, 1 rejected with 402.
      expect([userARace1.status, userARace2.status].sort((a, b) => a - b)).toEqual([201, 402]);
      expect((await innerPortfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(2);

      // Distinct principals never starved each other on the 1-connection pool: both succeeded!
      expect(userBRes.status).toBe(201);
      expect(userCRes.status).toBe(201);
      expect((await innerPortfolioStore.summarizeByUser(userB)).items).toHaveLength(1);
      expect((await innerPortfolioStore.summarizeByUser(userC)).items).toHaveLength(1);

      // Confirm the 1-connection pool was genuinely exercised with zero leaked connections.
      const stats = singleConnPool.stats();
      expect(stats.activeConnections).toBe(0);
      expect(stats.maxConcurrentConnections).toBe(1);
      expect(stats.totalTransactions).toBeGreaterThanOrEqual(10);
    });
  });

  describe('P1 regression: collection installation enforces portfolio quotas and entitlements', () => {
    it('allows collection install within quota and rejects installs exceeding element limit before outbound fetch', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const fetchAndValidate = jest.fn<CollectionInstallPort['fetchAndValidate']>().mockImplementation(async path => ({
        elementType: 'skills',
        name: path.endsWith('first.md') ? 'catalog-first' : 'catalog-second',
        metadata: { name: path.endsWith('first.md') ? 'Catalog First' : 'Catalog Second', description: 'Small skill', tags: [] },
        content: 'Short body',
      }));
      const { app, authHeaders, portfolioStore } = await buildConsoleHarness({
        enforcer,
        seedElementCount: 1, // 1/2 Free elements used
        collectionInstaller: { fetchAndValidate },
      });

      const first = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/from-collection',
        headers: authHeaders(true),
        body: { path: 'library/skills/first.md' },
      });
      expect(first.status).toBe(201);
      expect(fetchAndValidate).toHaveBeenCalledTimes(1);
      expect((await portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(2);

      // Now at 2/2 Free elements: next catalog install must fail closed at preflight without fetching.
      const second = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/from-collection',
        headers: authHeaders(true),
        body: { path: 'library/skills/second.md' },
      });
      expect(second.status).toBe(402);
      expect(second.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'elements',
          limit: 2,
          current: 2,
          portalUrl: PORTAL_URL,
        },
      });
      expect(fetchAndValidate).toHaveBeenCalledTimes(1);
      expect((await portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(2);
    });

    it('rejects collection install exceeding storage quota based on fetched serialized content size before mutating portfolio', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const fetchAndValidate = jest.fn<CollectionInstallPort['fetchAndValidate']>().mockResolvedValue({
        elementType: 'skills',
        name: 'oversized-catalog-skill',
        metadata: { name: 'Oversized Catalog Skill', description: 'Exceeds 500-byte Free storage cap', tags: ['large'] },
        content: 'x'.repeat(600),
      });
      const { app, authHeaders, portfolioStore } = await buildConsoleHarness({
        enforcer,
        seedElementCount: 0, // 0/2 elements, 0/500 bytes
        collectionInstaller: { fetchAndValidate },
      });

      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/from-collection',
        headers: authHeaders(true),
        body: { path: 'library/skills/oversized.md' },
      });
      expect(blocked.status).toBe(402);
      expect(blocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          current: 0,
          portalUrl: PORTAL_URL,
        },
      });
      expect(fetchAndValidate).toHaveBeenCalledTimes(1);
      expect((await portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(0);
    });

    it('enforces GraceReadOnly and billing unavailability on collection installation', async () => {
      const graceSnapshot = deriveSnapshot(
        CATALOG,
        [makeGrant({ modules: ['dollhouse'], endedAt: NOW })],
        [],
        NOW,
      );
      const graceFetch = jest.fn<CollectionInstallPort['fetchAndValidate']>().mockResolvedValue({
        elementType: 'skills',
        name: 'grace-catalog-skill',
        metadata: { name: 'Grace Skill', description: 'Too large for Free storage', tags: [] },
        content: 'g'.repeat(550),
      });
      const graceHarness = await buildConsoleHarness({
        enforcer: new EntitlementEnforcer({
          reader: readerFor(graceSnapshot),
          billingEnabled: true,
          portalUrl: PORTAL_URL,
        }),
        seedElementCount: 3, // Above Free limit (2)
        collectionInstaller: { fetchAndValidate: graceFetch },
      });

      const graceBlockedAtPreflight = await sendRequest(graceHarness.app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/from-collection',
        headers: graceHarness.authHeaders(true),
        body: { path: 'library/skills/grace.md' },
      });
      expect(graceBlockedAtPreflight.status).toBe(402);
      expect(graceBlockedAtPreflight.body).toMatchObject({
        error: {
          code: 'MODULE_IN_GRACE_READ_ONLY',
          module: 'dollhouse',
          resource: 'elements',
          limit: 2,
          current: 3,
          portalUrl: PORTAL_URL,
        },
      });
      expect(graceFetch).not.toHaveBeenCalled();

      // GraceReadOnly with 0 elements still enforces Free storage cap on the fetched element size.
      const graceStorageHarness = await buildConsoleHarness({
        enforcer: new EntitlementEnforcer({
          reader: readerFor(graceSnapshot),
          billingEnabled: true,
          portalUrl: PORTAL_URL,
        }),
        seedElementCount: 0,
        collectionInstaller: { fetchAndValidate: graceFetch },
      });
      const graceBlockedOnStorage = await sendRequest(graceStorageHarness.app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/from-collection',
        headers: graceStorageHarness.authHeaders(true),
        body: { path: 'library/skills/grace.md' },
      });
      expect(graceBlockedOnStorage.status).toBe(402);
      expect(graceBlockedOnStorage.body).toMatchObject({
        error: {
          code: 'MODULE_IN_GRACE_READ_ONLY',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 500,
          current: 0,
          portalUrl: PORTAL_URL,
        },
      });
      expect((await graceStorageHarness.portfolioStore.summarizeByUser(USER_ID)).items).toHaveLength(0);

      // Billing unavailability fails closed with HTTP 503 before fetching.
      const outageFetch = jest.fn<CollectionInstallPort['fetchAndValidate']>();
      const outageHarness = await buildConsoleHarness({
        enforcer: new EntitlementEnforcer({
          reader: readerFor(null, { outage: true }),
          billingEnabled: true,
          portalUrl: PORTAL_URL,
        }),
        collectionInstaller: { fetchAndValidate: outageFetch },
      });
      const outageBlocked = await sendRequest(outageHarness.app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/from-collection',
        headers: outageHarness.authHeaders(true),
        body: { path: 'library/skills/outage.md' },
      });
      expect(outageBlocked.status).toBe(503);
      expect(outageBlocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_UNAVAILABLE',
          module: 'dollhouse',
          portalUrl: PORTAL_URL,
        },
      });
      expect(outageFetch).not.toHaveBeenCalled();
    });

    it('serializes concurrent collection install and portfolio create under the same principal quota lock', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const innerStore = new InMemoryPortfolioElementStore();
      const slowStore: IPortfolioElementStore = {
        summarizeByUser: userId => innerStore.summarizeByUser(userId),
        listByUser: (userId, filters) => innerStore.listByUser(userId, filters),
        findByName: (userId, type, canonicalName) => innerStore.findByName(userId, type, canonicalName),
        create: async input => {
          await new Promise(resolve => setTimeout(resolve, 20));
          return innerStore.create(input);
        },
        update: input => innerStore.update(input),
        delete: input => innerStore.delete(input),
      };
      const fetchAndValidate = jest.fn<CollectionInstallPort['fetchAndValidate']>().mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return {
          elementType: 'skills',
          name: 'race-catalog-skill',
          metadata: { name: 'Race Catalog Skill', description: 'Races create', tags: [] },
          content: 'Small content',
        };
      });
      const { app, authHeaders } = await buildConsoleHarness({
        enforcer,
        portfolioStore: slowStore,
        seedElementCount: 1, // 1 slot remaining out of 2
        collectionInstaller: { fetchAndValidate },
      });

      const [installRes, createRes] = await Promise.all([
        sendRequest(app, {
          method: 'POST',
          path: '/api/v1/me/portfolio/from-collection',
          headers: authHeaders(true),
          body: { path: 'library/skills/race.md' },
        }),
        sendRequest(app, {
          method: 'POST',
          path: '/api/v1/me/portfolio/elements/personas',
          headers: authHeaders(true),
          body: { name: 'race-direct-persona', metadata: { description: 'Direct' }, content: 'Small' },
        }),
      ]);

      expect([installRes.status, createRes.status].sort((a, b) => a - b)).toEqual([201, 402]);
      expect((await innerStore.summarizeByUser(USER_ID)).items).toHaveLength(2);
    });
  });

  describe('P2 regression: fail closed when portfolio summary report is incomplete', () => {
    it('fails closed with HTTP 503 when summarizeByUser returns complete=false instead of treating partial items as authoritative', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const enforcer = new EntitlementEnforcer({
        reader: readerFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const innerStore = new InMemoryPortfolioElementStore();
      const incompleteStore: IPortfolioElementStore = {
        summarizeByUser: async () => ({
          items: [],
          failures: [{ reference: 'personas/broken.md', error: new ElementReadError('scan failed') }],
          complete: false,
        }),
        listByUser: (userId, filters) => innerStore.listByUser(userId, filters),
        findByName: (userId, type, canonicalName) => innerStore.findByName(userId, type, canonicalName),
        create: input => innerStore.create(input),
        update: input => innerStore.update(input),
        delete: input => innerStore.delete(input),
      };

      const usageProvider = createStoreBackedUsageProvider({
        portfolioStore: incompleteStore,
        now: () => NOW,
      });
      await expect(usageProvider.getElementCount!(USER_ID)).rejects.toThrow(/could not be read completely/i);
      await expect(usageProvider.getStorageBytes!(USER_ID)).rejects.toThrow(/could not be read completely/i);

      const { app, authHeaders } = await buildConsoleHarness({
        enforcer,
        portfolioStore: incompleteStore,
        usageProvider,
      });
      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/portfolio/elements/personas',
        headers: authHeaders(true),
        body: { name: 'should-fail-closed', metadata: { description: 'desc' }, content: 'body' },
      });
      expect(blocked.status).toBe(503);
      expect(blocked.body).toMatchObject({
        error: {
          code: 'ENTITLEMENT_UNAVAILABLE',
          module: 'dollhouse',
          portalUrl: PORTAL_URL,
        },
      });
      expect((await innerStore.summarizeByUser(USER_ID)).items).toHaveLength(0);
    });

    it('fails closed when summarizeByUser reports authoritative=false', async () => {
      const innerStore = new InMemoryPortfolioElementStore();
      const nonAuthoritativeStore: IPortfolioElementStore = {
        summarizeByUser: async () => ({
          items: [],
          failures: [],
          complete: true,
          authoritative: false,
        }),
        listByUser: (userId, filters) => innerStore.listByUser(userId, filters),
        findByName: (userId, type, canonicalName) => innerStore.findByName(userId, type, canonicalName),
        create: input => innerStore.create(input),
        update: input => innerStore.update(input),
        delete: input => innerStore.delete(input),
      };

      const usageProvider = createStoreBackedUsageProvider({
        portfolioStore: nonAuthoritativeStore,
        now: () => NOW,
      });
      await expect(usageProvider.getElementCount!(USER_ID)).rejects.toThrow(/not authoritative/i);
      await expect(usageProvider.getStorageBytes!(USER_ID)).rejects.toThrow(/not authoritative/i);
    });
  });
});
