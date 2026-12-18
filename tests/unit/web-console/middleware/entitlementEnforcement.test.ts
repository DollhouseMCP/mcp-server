import { randomUUID } from 'node:crypto';
import { Duplex } from 'node:stream';
import http from 'node:http';
import { describe, expect, it, jest } from '@jest/globals';
import express from 'express';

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
import { EntitlementEnforcer } from '../../../../src/billing/EntitlementEnforcer.js';
import {
  createStoreBackedUsageProvider,
  resolveWebConsoleEntitlementEnforcement,
  type ConsoleUsageProvider,
} from '../../../../src/web-console/middleware/entitlementEnforcement.js';
import { EntitlementDeniedError } from '../../../../src/billing/EntitlementDeniedError.js';
import { BILLING_SERVICE_NAMES } from '../../../../src/billing/BillingServiceNames.js';
import { DETERMINISTIC_GATEKEEPER } from '../../../../src/billing/model.js';
import type { DiContainerFacade } from '../../../../src/di/DiContainerFacade.js';
import { CONSOLE_CSRF_COOKIE, CONSOLE_SESSION_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import { ConsoleModuleRegistry } from '../../../../src/web-console/platform/ConsoleModuleRegistry.js';
import { assembleSecuredConsoleRouter } from '../../../../src/web-console/platform/ConsoleSecuredRouterAssembler.js';
import { InMemoryAdminAuditWriter } from '../../../../src/web-console/audit/InMemoryAdminAuditWriter.js';
import { InMemoryConsoleIdentityResolver } from '../../../../src/web-console/identity/InMemoryConsoleIdentityResolver.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import { InMemoryIdempotencyStore } from '../../../../src/web-console/stores/InMemoryIdempotencyStore.js';
import type { IPortfolioElementStore } from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { InMemoryPortfolioSyncJobStore } from '../../../../src/web-console/stores/InMemoryPortfolioSyncJobStore.js';
import { InMemoryUserIntegrationStore } from '../../../../src/web-console/stores/InMemoryUserIntegrationStore.js';
import {
  GITHUB_USER_INTEGRATION_PROVIDER,
  type UserIntegrationProvider,
} from '../../../../src/web-console/stores/IUserIntegrationStore.js';
import type { IRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/IRuntimeSessionControlStore.js';
import { InMemoryRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import { createPortfolioModule } from '../../../../src/web-console/modules/portfolio/PortfolioModule.js';
import {
  createCollectionModule,
  type CollectionInstallPort,
} from '../../../../src/web-console/modules/collection/index.js';
import type { ConsolePortfolioExportRateLimiter } from '../../../../src/web-console/services/rate-limit/ConsolePortfolioExportRateLimiter.js';
import type { ConsoleCollectionFetchRateLimiter } from '../../../../src/web-console/services/rate-limit/ConsoleCollectionFetchRateLimiter.js';
import { createHookConsoleModule } from '../../../../src/web-console/modules/hooks/HookConsoleModule.js';
import type { HostedHookService } from '../../../../src/web-console/modules/hooks/HostedHookService.js';
import { FixtureHookStore } from '../../../helpers/hostedHookFixture.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const CONSOLE_ORIGIN = 'https://console.example.test';
const PORTAL_URL = '/ui?tab=billing';
const ACCOUNT_CORRELATION_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb5';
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

  const hookStore = new FixtureHookStore();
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
      index: { getIndex: async () => ({ version: '2.0.0', generated: NOW.toISOString(), total_elements: 0, index: {}, metadata: { build_time_ms: 0, file_count: 0, skipped_files: 0 } }) as never },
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
  const gatewayTestRoute = {
    audience: 'self', requiredCapability: 'console:self', ownership: 'authenticated_user',
    elevation: 'none', privacyClass: 'self_private', idempotency: 'not_applicable',
  } as const;
  registry.register({
    id: 'gateway-test',
    apiVersion: 'v1',
    capabilities: ['console:self'],
    routes: [
      {
        ...gatewayTestRoute,
        method: 'GET',
        path: '/api/v1/me/gateway/export',
        entitlement: { module: 'gateway', operation: 'export' },
        handler: () => ({ status: 200, body: { exported: true } }),
      },
      {
        ...gatewayTestRoute,
        method: 'POST',
        path: '/api/v1/me/gateway/settings',
        entitlement: { module: 'gateway', operation: 'write', resource: 'module_access', requirePaidModule: true },
        handler: () => ({ status: 201, body: { created: true } }),
      },
    ],
  });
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
    portfolioExportRateLimiter: {
      consume: async () => ({ allowed: true, scope: null, windowResetsAt: FUTURE, retryAfterSeconds: null }),
    } as unknown as ConsolePortfolioExportRateLimiter,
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
/**
 * Stands in for the storage-layer admission that guards every real element
 * write: refuses `create` with the typed billing denial once the free limit is hit.
 */
class AdmissionGuardedPortfolioStore extends InMemoryPortfolioElementStore {
  constructor(private readonly maxElements: number) {
    super();
  }

  override async create(input: Parameters<InMemoryPortfolioElementStore['create']>[0]) {
    const current = (await this.summarizeByUser(input.userId)).items.length;
    if (current >= this.maxElements) {
      throw new EntitlementDeniedError({
        allowed: false,
        status: 402,
        gatekeeper: DETERMINISTIC_GATEKEEPER,
        payload: {
          error: {
            code: 'ENTITLEMENT_LIMIT_EXCEEDED',
            module: 'dollhouse',
            resource: 'elements',
            limit: this.maxElements,
            current,
            portalUrl: PORTAL_URL,
            message: 'Plan limit exceeded for elements',
          },
        },
      });
    }
    return super.create(input);
  }
}

function enforcerFor(snapshot: Snapshot | null, options: { outage?: boolean } = {}) {
  return new EntitlementEnforcer({ reader: readerFor(snapshot, options), billingEnabled: true, portalUrl: PORTAL_URL });
}

const ROUTE_PERSONAS = '/api/v1/me/portfolio/elements/personas';

describe('web-console entitlementEnforcement middleware', () => {
  describe('element writes are admitted at the storage layer, not by route policies', () => {
    it('declares no route-level quota policy on any element-writing route', () => {
      const portfolio = createPortfolioModule({
        portfolioStore: new InMemoryPortfolioElementStore(),
        integrationStore: new InMemoryUserIntegrationStore(),
        syncJobStore: new InMemoryPortfolioSyncJobStore(),
        enablePortfolioWriteRoutes: true,
        now: () => NOW,
      });
      const writes = portfolio.routes.filter(route => route.method !== 'GET' && route.method !== 'DELETE'
        && !route.path.endsWith('/validate') && !route.path.endsWith('/render'));
      expect(writes.length).toBeGreaterThanOrEqual(3);
      for (const route of writes) {
        if (route.path.endsWith('/import')) {
          expect(route.entitlement).toMatchObject({ module: 'dollhouse', operation: 'write', resource: 'elements' });
        } else {
          expect(route.entitlement).toBeUndefined();
        }
        expect(route.entitlement?.resolveQuotaDeltas).toBeUndefined();
      }

      const collection = createCollectionModule({
        index: { getIndex: async () => ({ version: '2.0.0', generated: NOW.toISOString(), total_elements: 0, index: {}, metadata: { build_time_ms: 0, file_count: 0, skipped_files: 0 } }) as never },
        search: { searchCollectionWithOptions: async query => ({ items: [], total: 0, page: 1, pageSize: 50, hasMore: false, query, searchTime: 0 }) },
        details: { getCollectionContent: async () => ({ metadata: {}, content: '' }) },
        install: { installer: { installContent: async () => ({ success: true }) } as unknown as CollectionInstallPort, portfolioStore: new InMemoryPortfolioElementStore(), now: () => NOW },
      });
      const install = collection.routes.find(route => route.method === 'POST' && route.path.endsWith('/from-collection'));
      expect(install).toBeDefined();
      expect(install!.entitlement).toBeUndefined();
    });

    it('maps the typed storage denial to the structured 402 payload, keeps reads open, and releases the idempotency claim', async () => {
      const enforcer = enforcerFor(deriveSnapshot(CATALOG, [], [], NOW));
      const portfolioStore = new AdmissionGuardedPortfolioStore(2);
      const { app, authHeaders } = await buildConsoleHarness({ enforcer, portfolioStore });
      const create = (key: string, name: string) => sendRequest(app, {
        method: 'POST',
        path: ROUTE_PERSONAS,
        headers: authHeaders(key),
        body: { name, metadata: { description: name }, content: 'Hello world' },
      });

      const firstKey = randomUUID();
      expect((await create(firstKey, 'first-persona')).status).toBe(201);
      expect((await create(randomUUID(), 'second-persona')).status).toBe(201);

      const deniedKey = randomUUID();
      const blocked = await create(deniedKey, 'third-persona');
      expect(blocked.status).toBe(402);
      expect(blocked.body).toMatchObject({
        error: { code: 'ENTITLEMENT_LIMIT_EXCEEDED', module: 'dollhouse', resource: 'elements', limit: 2, current: 2, portalUrl: PORTAL_URL },
      });

      // Reads stay open while over the limit.
      expect((await sendRequest(app, { method: 'GET', path: '/api/v1/me/portfolio/elements', headers: authHeaders() })).status).toBe(200);

      // A completed create replays instead of being re-admitted.
      const replay = await create(firstKey, 'first-persona');
      expect(replay.status).toBe(201);

      // The denied attempt released its claim: free a slot, retry the same key, and it succeeds.
      const existing = await sendRequest(app, { method: 'GET', path: `${ROUTE_PERSONAS}/first-persona`, headers: authHeaders() });
      const deleted = await sendRequest(app, {
        method: 'DELETE',
        path: `${ROUTE_PERSONAS}/first-persona`,
        headers: { ...authHeaders(true), 'If-Match': existing.etag ?? '' },
      });
      expect(deleted.status).toBe(200);
      expect((await create(deniedKey, 'third-persona')).status).toBe(201);
    });
  });

  describe('per-module route policies', () => {
    it('allows paid-module reads and exports for a free account and blocks paid-module writes with 403', async () => {
      const { app, authHeaders } = await buildConsoleHarness({ enforcer: enforcerFor(deriveSnapshot(CATALOG, [], [], NOW)) });

      const exported = await sendRequest(app, { method: 'GET', path: '/api/v1/me/adapters/export', headers: authHeaders() });
      expect(exported.status).toBe(200);

      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/adapters/descriptors',
        headers: authHeaders(true),
        body: {},
      });
      expect(blocked.status).toBe(403);
      expect(blocked.body).toMatchObject({
        error: { code: 'MODULE_NOT_ENTITLED', module: 'adapters', portalUrl: PORTAL_URL },
      });
    });

    it('allows paid-module writes for an entitled account', async () => {
      const { app, authHeaders } = await buildConsoleHarness({ enforcer: enforcerFor(deriveSnapshot(CATALOG, [makeGrant()], [], NOW)) });
      const created = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/adapters/descriptors',
        headers: authHeaders(true),
        body: {},
      });
      expect(created.status).toBe(201);
    });

    it('puts only the lapsed module into read-only grace', async () => {
      const grace = deriveSnapshot(CATALOG, [
        makeGrant({ id: 'sub-dh', modules: ['dollhouse', 'adapters'] }),
        makeGrant({ id: 'sub-gw', modules: ['gateway'], endedAt: NOW }),
      ], [], NOW);
      const { app, authHeaders } = await buildConsoleHarness({ enforcer: enforcerFor(grace) });

      const gatewayWrite = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/gateway/settings',
        headers: authHeaders(),
        body: {},
      });
      expect(gatewayWrite.status).toBe(402);
      expect(gatewayWrite.body).toMatchObject({ error: { code: 'MODULE_IN_GRACE_READ_ONLY', module: 'gateway' } });

      const adapterWrite = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/adapters/descriptors',
        headers: authHeaders(true),
        body: {},
      });
      expect(adapterWrite.status).toBe(201);

      const gatewayExport = await sendRequest(app, { method: 'GET', path: '/api/v1/me/gateway/export', headers: authHeaders() });
      expect(gatewayExport.status).toBe(200);
    });

    const paidHookGrant = { modules: ['dollhouse'] } as const;
    it.each<{ plan: string; grants: Grant[]; state: string }>([
      { plan: 'Free Hosted', grants: [], state: 'active' },
      { plan: 'Pro trial', grants: [makeGrant({ ...paidHookGrant, source: 'trial', reverseTrial: true })], state: 'trialing' },
      { plan: 'paid Pro', grants: [makeGrant(paidHookGrant)], state: 'active' },
      { plan: 'Team', grants: [makeGrant({ ...paidHookGrant, tier: 'team' })], state: 'active' },
      { plan: 'Business', grants: [makeGrant({ ...paidHookGrant, tier: 'business' })], state: 'active' },
      { plan: 'Enterprise', grants: [makeGrant({ ...paidHookGrant, tier: 'enterprise' })], state: 'active' },
      { plan: 'Dollhouse grace-read-only', grants: [makeGrant({ ...paidHookGrant, endedAt: NOW })], state: 'grace' },
    ])('allows all Local Hook operations without a billing lookup for $plan', async ({ grants, state }) => {
      const snapshot = deriveSnapshot(CATALOG, grants, [], NOW);
      expect(snapshot.modules).toEqual(expect.arrayContaining([
        expect.objectContaining({ module: 'dollhouse', status: state }),
        expect.objectContaining({ module: 'gateway', status: 'inactive' }),
      ]));
      const reader = readerFor(snapshot);
      const read = jest.spyOn(reader, 'read');
      const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true, portalUrl: PORTAL_URL });
      const { app, authHeaders } = await buildConsoleHarness({ enforcer });
      const path = '/api/v1/me/hooks';
      const configuration = { hostPlatform: 'claude_code' };

      const minted = await sendRequest(app, { method: 'POST', path, headers: authHeaders(), body: configuration });
      expect(minted.status).toBe(201);
      expect(minted.body).toMatchObject({ token: expect.stringMatching(/^dhk_/), credential: { id: expect.any(String) } });
      const first = minted.body as { credential: { id: string }; token: string };
      const installation = `${path}/${first.credential.id}`;
      const rotated = await sendRequest(app, { method: 'POST', path: `${installation}/rotate`, headers: authHeaders(), body: configuration });
      expect(rotated.status).toBe(200);
      expect(rotated.body).toMatchObject({ token: expect.stringMatching(/^dhk_/) });
      expect(rotated.body).not.toHaveProperty('token', first.token);
      const updated = await sendRequest(app, {
        method: 'PATCH', path: installation, headers: authHeaders(true), body: { ...configuration, bindingMode: 'strict-single' },
      });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({ credential: { bindingMode: 'strict-single' } });
      expect(updated.body).not.toHaveProperty('token');
      expect((await sendRequest(app, { method: 'GET', path, headers: authHeaders() })).status).toBe(200);
      expect((await sendRequest(app, { method: 'GET', path: `${path}/decisions`, headers: authHeaders() })).status).toBe(200);
      expect((await sendRequest(app, { method: 'DELETE', path: installation, headers: authHeaders(true) })).status).toBe(204);
      expect(read).not.toHaveBeenCalled();
    });

    it('fails paid-module writes closed with 503 during a billing outage, while reads are unaffected', async () => {
      const { app, authHeaders } = await buildConsoleHarness({ enforcer: enforcerFor(null, { outage: true }) });

      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/adapters/descriptors',
        headers: authHeaders(true),
        body: {},
      });
      expect(blocked.status).toBe(503);
      expect(blocked.body).toMatchObject({ error: { code: 'ENTITLEMENT_UNAVAILABLE' } });

      expect((await sendRequest(app, { method: 'GET', path: '/api/v1/me/adapters/export', headers: authHeaders() })).status).toBe(200);
    });

    it('never reads billing state for reads, exports, or deletes', async () => {
      const read = jest.fn(async () => { throw new Error('billing must not be consulted'); });
      const enforcer = new EntitlementEnforcer({ reader: { read: read as never }, billingEnabled: true, portalUrl: PORTAL_URL });
      const { app, authHeaders } = await buildConsoleHarness({ enforcer, seedElementCount: 1 });

      expect((await sendRequest(app, { method: 'GET', path: '/api/v1/me/portfolio/elements', headers: authHeaders() })).status).toBe(200);
      expect((await sendRequest(app, { method: 'GET', path: '/api/v1/me/adapters/export', headers: authHeaders() })).status).toBe(200);
      const detail = await sendRequest(app, { method: 'GET', path: `${ROUTE_PERSONAS}/seed-persona-0`, headers: authHeaders() });
      const deleted = await sendRequest(app, {
        method: 'DELETE',
        path: `${ROUTE_PERSONAS}/seed-persona-0`,
        headers: { ...authHeaders(true), 'If-Match': detail.etag ?? '' },
      });
      expect(deleted.status).toBe(200);
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe('session quota route policy', () => {
    it('passes an in-limit activation and never refuses a flat session count while over the limit', async () => {
      const enforcer = enforcerFor(deriveSnapshot(CATALOG, [], [], NOW));
      const runtimeStore = new InMemoryRuntimeSessionControlStore();
      // Free allows 1 session; the account already holds 3 (e.g. after a downgrade).
      for (let index = 0; index < 3; index += 1) {
        await runtimeStore.registerPresence({
          sessionId: `session-${index}`,
          userId: USER_ID,
          accountCorrelationId: ACCOUNT_CORRELATION_ID,
          replicaId: 'replica-1',
          transport: 'streamable-http',
          clientInfo: null,
          startedAt: NOW,
          lastActiveAt: NOW,
          requestCount: 0,
          errorCount: 0,
          leaseUntil: FUTURE,
        });
      }
      const { app, authHeaders } = await buildConsoleHarness({ enforcer, runtimeStore });

      const activated = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/test-sessions/activate',
        headers: authHeaders(true),
        body: {},
      });
      expect(activated.status).toBe(200);
    });

    it('fails closed with 503 when the session count cannot be measured', async () => {
      const enforcer = enforcerFor(deriveSnapshot(CATALOG, [], [], NOW));
      const { app, authHeaders } = await buildConsoleHarness({ enforcer, usageProvider: {} });

      const blocked = await sendRequest(app, {
        method: 'POST',
        path: '/api/v1/me/test-sessions/activate',
        headers: authHeaders(true),
        body: {},
      });
      expect(blocked.status).toBe(503);
      expect(blocked.body).toMatchObject({ error: { code: 'ENTITLEMENT_UNAVAILABLE', resource: 'sessions' } });
    });
  });

  describe('resolveWebConsoleEntitlementEnforcement', () => {
    const container = (registrations: Record<string, unknown>): DiContainerFacade => ({
      scopeOf: () => undefined,
      hasRegistration: (name: string) => name in registrations,
      resolve: (name: string) => registrations[name],
    }) as unknown as DiContainerFacade;

    it('returns null (pass-through) when billing registered no enforcer, e.g. local/file mode', () => {
      expect(resolveWebConsoleEntitlementEnforcement({
        container: container({}),
        runtimeStore: new InMemoryRuntimeSessionControlStore(),
      })).toBeNull();
    });

    it('returns null when the registered enforcer is disabled', () => {
      const disabled = new EntitlementEnforcer({ reader: new LocalEntitlements(), billingEnabled: false });
      expect(resolveWebConsoleEntitlementEnforcement({
        container: container({ [BILLING_SERVICE_NAMES.entitlementEnforcer]: disabled }),
        runtimeStore: new InMemoryRuntimeSessionControlStore(),
      })).toBeNull();
    });

    it('reuses the single DI-registered enforcer and measures sessions from the runtime store', async () => {
      const enforcer = enforcerFor(deriveSnapshot(CATALOG, [], [], NOW));
      const runtimeStore = new InMemoryRuntimeSessionControlStore();
      await runtimeStore.registerPresence({
        sessionId: 'session-a',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
        replicaId: 'replica-1',
        transport: 'streamable-http',
        clientInfo: null,
        startedAt: NOW,
        lastActiveAt: NOW,
        requestCount: 0,
        errorCount: 0,
        leaseUntil: FUTURE,
      });

      const resolved = resolveWebConsoleEntitlementEnforcement({
        container: container({ [BILLING_SERVICE_NAMES.entitlementEnforcer]: enforcer }),
        runtimeStore,
        now: () => NOW,
      });

      expect(resolved?.enforcer).toBe(enforcer);
      expect(await resolved?.usageProvider?.getActiveSessionCount?.(USER_ID)).toBe(1);
      // Element and storage usage are measured by the storage-layer reporter, never the console.
      expect(Object.keys(resolved?.usageProvider ?? {})).toEqual(['getActiveSessionCount']);
    });
  });

  it('builds a session-only usage provider that is empty without a runtime store', () => {
    expect(createStoreBackedUsageProvider({})).toEqual({});
  });
});
