import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { InMemoryAdminAuditWriter } from '../../../../src/web-console/audit/InMemoryAdminAuditWriter.js';
import { InMemoryConsoleIdentityResolver } from '../../../../src/web-console/identity/InMemoryConsoleIdentityResolver.js';
import { CONSOLE_CSRF_COOKIE, CONSOLE_SESSION_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import { createConsoleMetaModule } from '../../../../src/web-console/modules/console-meta/ConsoleMetaModule.js';
import { createPortfolioModule } from '../../../../src/web-console/modules/portfolio/PortfolioModule.js';
import type { ReadPortfolioImportQuota } from '../../../../src/web-console/modules/portfolio/PortfolioImportQuota.js';
import {
  PORTFOLIO_IMPORT_MAX_BYTES, PORTFOLIO_IMPORT_MAX_ITEMS, PORTFOLIO_IMPORT_PATH,
} from '../../../../src/web-console/modules/portfolio/PortfolioImportRequest.js';
import { ConsoleModuleRegistry } from '../../../../src/web-console/platform/ConsoleModuleRegistry.js';
import { assembleSecuredConsoleRouter } from '../../../../src/web-console/platform/ConsoleSecuredRouterAssembler.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';
import {
  ConsolePortfolioExportRateLimiter, PORTFOLIO_IMPORT_RATE_LIMIT_MAX,
} from '../../../../src/web-console/services/rate-limit/ConsolePortfolioExportRateLimiter.js';
import { InMemoryRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import { InMemoryIdempotencyStore } from '../../../../src/web-console/stores/InMemoryIdempotencyStore.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { InMemoryPortfolioSyncJobStore } from '../../../../src/web-console/stores/InMemoryPortfolioSyncJobStore.js';
import { InMemoryUserIntegrationStore } from '../../../../src/web-console/stores/InMemoryUserIntegrationStore.js';
import { CONSOLE_PORTFOLIO_ELEMENT_TYPES, type IPortfolioElementStore } from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import { sendExpressRequest } from '../../../helpers/sendExpressRequest.js';

const USER = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const OTHER_USER = '118f3d47-73ae-7f10-a0de-0742618d4fb2';
const NOW = new Date('2030-01-01T00:00:00Z');
const FUTURE = new Date('2030-02-01T00:00:00Z');
const ORIGIN = 'https://console.example.test';
const EXPORT = '/api/v1/me/portfolio/export';
const PRIVATE = 'private fixture body, do not return in the import result';

function item(name: string, content = PRIVATE) {
  return { type: 'skills', name, metadata: { description: 'A skill' }, content };
}

async function fixture(options: {
  readonly store?: IPortfolioElementStore;
  readonly enabled?: boolean;
  readonly quota?: ReadPortfolioImportQuota;
} = {}) {
  const store = options.store ?? new InMemoryPortfolioElementStore();
  const sessionStore = new InMemoryConsoleSessionStore();
  const identityResolver = new InMemoryConsoleIdentityResolver([USER, OTHER_USER].map(userId => ({
    userId, sub: userId, authzVersion: 1, disabledAt: null,
  })));
  const opaqueValues = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 11));
  for (const userId of [USER, OTHER_USER]) {
    await sessionStore.create({
      idHash: opaqueValues.hashOpaqueValue(`session-${userId}`),
      userId, authSub: userId, csrfTokenHash: opaqueValues.hashOpaqueValue(`csrf-${userId}`),
      grantedCapabilities: ['console:self'], elevation: null, createdAt: NOW, lastUsedAt: NOW,
      idleExpiresAt: FUTURE, absoluteExpiresAt: FUTURE, revokedAt: null, lastIp: '127.0.0.1', userAgent: 'test',
    });
  }
  const idempotencyStore = new InMemoryIdempotencyStore();
  const rateStore = new InMemoryRateLimitStore();
  const registry = new ConsoleModuleRegistry();
  registry.register(createPortfolioModule({
    portfolioStore: store, integrationStore: new InMemoryUserIntegrationStore(),
    syncJobStore: new InMemoryPortfolioSyncJobStore(), enablePortfolioWriteRoutes: options.enabled ?? true,
    now: () => NOW, readImportQuota: options.quota,
  }));
  registry.register(createConsoleMetaModule({ getRouteManifest: () => registry.createRouteManifest() }));
  const app = createStreamableHttpApp({ host: '127.0.0.1', consoleOwnsImportBody: true });
  app.use(assembleSecuredConsoleRouter(registry, {
    sessionStore, identityResolver, opaqueValues, consoleOrigin: ORIGIN,
    adminAuditWriter: new InMemoryAdminAuditWriter(), idempotencyStore,
    runtimeStore: new InMemoryRuntimeSessionControlStore(),
    portfolioExportRateLimiter: new ConsolePortfolioExportRateLimiter({
      store: rateStore, selectorHmacKey: Buffer.alloc(32, 12), now: () => NOW,
    }),
    idleTimeoutMs: 30 * 60 * 1000, now: () => NOW,
  }));
  return {
    store, idempotencyStore, sessionStore, rateStore,
    async post(body: unknown, key: string | null = randomUUID(), userId = USER) {
      const headers = auth(userId);
      if (key) headers.set('Idempotency-Key', key);
      return sendExpressRequest(app, PORTFOLIO_IMPORT_PATH, {
        method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    },
    get: (path: string, userId = USER) => sendExpressRequest(app, path, { headers: auth(userId) }),
    anonymous: () => sendExpressRequest(app, PORTFOLIO_IMPORT_PATH, { method: 'POST' }),
  };
}

function auth(userId: string): Headers {
  return new Headers({
    cookie: `${CONSOLE_SESSION_COOKIE}=session-${userId}; ${CONSOLE_CSRF_COOKIE}=csrf-${userId}`,
    origin: ORIGIN, 'x-csrf-token': `csrf-${userId}`, 'x-console-request': '1',
    'content-type': 'application/json',
  });
}

afterEach(() => { jest.restoreAllMocks(); });

describe('portfolio import HTTP route', () => {
  it('gates the endpoint and discovery, and requires an authenticated user', async () => {
    const disabled = await fixture({ enabled: false });
    expect((await disabled.post({ items: [item('example')] })).status).toBe(404);
    const hidden = await (await disabled.get('/console/meta')).json();
    expect(hidden.routes).not.toEqual(expect.arrayContaining([expect.objectContaining({ path: PORTFOLIO_IMPORT_PATH })]));
    const enabled = await fixture();
    const manifest = await (await enabled.get('/console/meta')).json();
    expect(manifest.routes).toContainEqual(expect.objectContaining({
      method: 'POST', path: PORTFOLIO_IMPORT_PATH, idempotency: 'required', ownership: 'authenticated_user',
    }));
    expect((await enabled.anonymous()).status).toBe(401);
    expect((await enabled.post({ items: [item('example')] }, null)).status).toBe(422);
  });

  it('makes preview read-only and allows the same key to commit exactly once', async () => {
    const http = await fixture();
    const claim = jest.spyOn(http.idempotencyStore, 'claim');
    const touch = jest.spyOn(http.sessionStore, 'touch');
    const durableBudget = jest.spyOn(http.rateStore, 'update');
    const key = randomUUID();
    const body = { items: [item('alpha')] };
    const preview = await (await http.post(body, key)).json();
    expect(preview).toMatchObject({ mode: 'dry_run', onConflict: 'skip', totals: { created: 1 }, quota: { basis: 'estimated' } });
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
    expect(claim).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
    expect(durableBudget).not.toHaveBeenCalled();
    const commit = { ...body, mode: 'commit' };
    const committed = await (await http.post(commit, key)).json();
    expect(committed).toMatchObject({ totals: { created: 1 }, quota: { basis: 'actual', delta: { elementCount: 1 } } });
    const replay = await http.post(commit, key);
    expect(replay.headers.get('cache-control')).toBe('no-store');
    expect(await replay.json()).toEqual(committed);
    expect((await http.post({ ...commit, items: [item('beta')] }, key)).status).toBe(422);
    expect((await http.store.listByUser(USER)).items).toHaveLength(1);
  });

  it('round-trips an export across all element types and keeps each account isolated', async () => {
    const http = await fixture();
    const items = CONSOLE_PORTFOLIO_ELEMENT_TYPES.map(type => ({ ...item(`example-${type}`), type }));
    expect(await (await http.post({ mode: 'commit', items })).json()).toMatchObject({ totals: { created: 6 } });
    const exported = await (await http.get(EXPORT)).json();
    expect(exported.total_elements).toBe(6);
    const imported = await (await http.post({ ...exported, mode: 'commit' }, randomUUID(), OTHER_USER)).json();
    expect(imported.totals).toMatchObject({ created: 6 });
    expect(await (await http.get(EXPORT, OTHER_USER)).json()).toEqual(exported);
    await http.post({ mode: 'commit', onConflict: 'overwrite', items: [item('example-skills', 'other account')] }, randomUUID(), OTHER_USER);
    expect(await (await http.get(EXPORT)).json()).toEqual(exported);
  });

  it('applies skip, overwrite and deterministic rename policies', async () => {
    const http = await fixture();
    const payload = { mode: 'commit', items: [item('test-skill')] };
    await http.post(payload);
    expect(await (await http.post(payload)).json()).toMatchObject({ totals: { skipped: 1 } });
    const updated = { ...payload, items: [item('test-skill', 'Replacement')], onConflict: 'overwrite' };
    expect(await (await http.post(updated)).json()).toMatchObject({ totals: { updated: 1 } });
    expect(await http.store.findByName(USER, 'skills', 'test-skill')).toMatchObject({ content: 'Replacement' });
    const renamed = await (await http.post({ ...updated, onConflict: 'rename' })).json();
    expect(renamed).toMatchObject({ totals: { renamed: 1 }, items: [{ outcome: 'renamed', renamed_to: 'test-skill-import-2' }] });
  });

  it.each(['maxElements', 'maxStorageBytes'] as const)('reports exhausted %s without persisting a refused item', async limit => {
    const http = await fixture({ quota: async () => ({
      usage: { elementCount: 0, storageBytes: 0 }, maxElements: 10, maxStorageBytes: 1024,
      [limit]: 0,
    }) });
    const result = await (await http.post({ mode: 'commit', items: [item('alpha')] })).json();
    expect(result).toMatchObject({ totals: { invalid: 1 }, items: [{ code: 'quota_exceeded', limit }] });
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
  });

  it('continues after malformed YAML and unsafe identity errors and emits a metadata-only event', async () => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const http = await fixture();
    const result = await http.post({ mode: 'commit', items: [
      { ...item('bad-yaml', 'entries: [broken'), type: 'memories' },
      item('../bad-path'), { ...item('unsafe'), display_name: 'nested/unsafe' }, item('good'),
    ] });
    const summary = await result.text();
    expect(summary).not.toContain(PRIVATE);
    expect(JSON.parse(summary)).toMatchObject({ totals: { created: 1, invalid: 3 } });
    const event = audit.mock.calls.find(([value]) => value.source === 'web-console.portfolio-import')?.[0];
    expect(event?.additionalData).toEqual({
      mode: 'commit', outcome: 'partial', total: 4, types: { memories: 1, skills: 1 },
      totals: { created: 1, updated: 0, skipped: 0, renamed: 0, invalid: 3 },
    });
    expect(JSON.stringify(event)).not.toContain(PRIVATE);
    const previousCount = SecurityMonitor.getEventsByType('PORTFOLIO_IMPORT_PROCESSED').length;
    await http.post({ items: [item('preview-only')] });
    await http.post({ items: [item('preview-only')] });
    expect(SecurityMonitor.getEventsByType('PORTFOLIO_IMPORT_PROCESSED')).toHaveLength(previousCount + 2);
  });

  it('caps item counts and raw request bytes and reports malformed JSON safely', async () => {
    const http = await fixture();
    expect((await http.post({ items: Array.from({ length: PORTFOLIO_IMPORT_MAX_ITEMS + 1 }, () => item('alpha')) })).status).toBe(413);
    const rejected = await http.post({ items: [item('alpha', PRIVATE.repeat(PORTFOLIO_IMPORT_MAX_BYTES / 40))] });
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).not.toContain(PRIVATE);
    expect((await http.post('{"items": [')).status).toBe(400);
    const validLargeBody = await http.post({ items: [item('large-but-allowed', 'a'.repeat(180 * 1024))] });
    expect(validLargeBody.status).toBe(200);
    expect(validLargeBody.headers.get('cache-control')).toBe('no-store');
  });

  it('allows ten 200-item chunks and rate-limits loops per user with Retry-After', async () => {
    const http = await fixture();
    for (let chunk = 0; chunk < 10; chunk++) {
      const items = Array.from({ length: PORTFOLIO_IMPORT_MAX_ITEMS }, (_, index) => item(`skill-${chunk}-${index}`));
      const result = await http.post({ mode: 'commit', items });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ totals: { created: 200 } });
    }
    for (let hit = 10; hit < PORTFOLIO_IMPORT_RATE_LIMIT_MAX; hit++) {
      expect((await http.post({ mode: 'commit', items: [item('skill-0-0')] })).status).toBe(200);
    }
    const limited = await http.post({ mode: 'commit', items: [item('blocked')] });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await http.post({ mode: 'commit', items: [item('still-allowed')] }, randomUUID(), OTHER_USER)).status).toBe(200);
  });
});
