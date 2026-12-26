import { logger } from '../../../../src/utils/logger.js';
import { refuseFault } from '../../../../src/elements/base/definitionAdmission.js';
import { displayRefusal } from '../../../../src/services/validation/definitionDisplay.js';
import { Agent } from '../../../../src/elements/agents/Agent.js';
import { Template } from '../../../../src/elements/templates/Template.js';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';
import { refusedField } from '../../../../src/elements/base/refusedField.js';
import { ElementRequestValidationError, validationUnavailable, withIssuePaths } from '../../../../src/services/validation/ElementRequestValidationError.js';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { EntitlementEnforcer } from '../../../../src/billing/EntitlementEnforcer.js';
import { DETERMINISTIC_GATEKEEPER, unavailableAccess, type RuntimeAccess } from '../../../../src/billing/model.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { InMemoryAdminAuditWriter } from '../../../../src/web-console/audit/InMemoryAdminAuditWriter.js';
import { InMemoryConsoleIdentityResolver } from '../../../../src/web-console/identity/InMemoryConsoleIdentityResolver.js';
import { CONSOLE_CSRF_COOKIE, CONSOLE_SESSION_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import { createConsoleMetaModule } from '../../../../src/web-console/modules/console-meta/ConsoleMetaModule.js';
import { createPortfolioModule } from '../../../../src/web-console/modules/portfolio/PortfolioModule.js';
import {
  createPortfolioImportQuotaReader, type ReadPortfolioImportQuota,
} from '../../../../src/web-console/modules/portfolio/PortfolioImportQuota.js';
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
import { markContentRejection } from '../../../../src/security/contentRejection.js';
import { importPortfolio } from '../../../../src/web-console/modules/portfolio/PortfolioImporter.js';
import {
  PortfolioElementRequestValidationError, PortfolioElementUnreadableError, PortfolioElementVersionConflictError,
} from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import { sendExpressRequest } from '../../../helpers/sendExpressRequest.js';

const USER = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const OTHER_USER = '118f3d47-73ae-7f10-a0de-0742618d4fb2';
const NOW = new Date('2030-01-01T00:00:00Z');
const FUTURE = new Date('2030-02-01T00:00:00Z');
const ORIGIN = 'https://console.example.test';
const EXPORT = '/api/v1/me/portfolio/export';
const PRIVATE = 'private fixture body, do not return in the import result';
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const AVAILABLE_ACCESS: RuntimeAccess = {
  status: 'available', effectiveTier: 'free', paidModules: [], readExportModules: ['dollhouse'],
  limits: { maxElements: 10, maxStorageBytes: 10_000, maxSessions: 1, retentionDays: 7, supervisionCreditsMonthly: 0 },
  gatekeeper: DETERMINISTIC_GATEKEEPER,
};

function quotaDatabase() {
  const tx = {
    execute: () => Promise.resolve([]),
    select: () => ({ from: () => ({ where: () => Promise.resolve([{ elementCount: 0, storageBytes: 0 }]) }) }),
  };
  const transaction = jest.fn((read: (transaction: typeof tx) => Promise<unknown>) => read(tx));
  return { db: { transaction } as unknown as DatabaseInstance, transaction };
}

function item(name: string, content = PRIVATE) {
  return { type: 'skills', name, metadata: { description: 'A skill' }, content };
}

async function fixture(options: {
  readonly store?: IPortfolioElementStore;
  readonly enabled?: boolean;
  readonly quota?: ReadPortfolioImportQuota;
  readonly enforcer?: EntitlementEnforcer;
  readonly now?: () => Date;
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
      idleExpiresAt: new Date(NOW.getTime() + IDLE_TIMEOUT_MS), absoluteExpiresAt: FUTURE,
      revokedAt: null, lastIp: '127.0.0.1', userAgent: 'test',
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
    entitlementEnforcement: options.enforcer ? { enforcer: options.enforcer } : null,
    portfolioExportRateLimiter: new ConsolePortfolioExportRateLimiter({
      store: rateStore, selectorHmacKey: Buffer.alloc(32, 12), now: () => NOW,
    }),
    idleTimeoutMs: IDLE_TIMEOUT_MS, now: options.now ?? (() => NOW),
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

function countJsonNodes(value: unknown): number {
  if (!value || typeof value !== 'object') return 1;
  return Object.values(value).reduce<number>((count, child) => count + countJsonNodes(child), 1);
}

function richAgent(index: number) {
  const name = `Release review agent ${index}`;
  const tags = ['release', 'quality', 'engineering', 'review', 'testing', 'documentation'];
  return {
    userId: USER, now: NOW, type: 'agents' as const, name, displayName: name, tags,
    content: 'Review the release changes against the published acceptance criteria.',
    metadata: {
      name, tags, description: 'Reviews release readiness', author: 'Engineering',
      version: '1.2.0', unique_id: randomUUID(), category: 'productivity',
      created: NOW.toISOString(), modified: NOW.toISOString(), instructions: 'Summarize open release risks.',
      triggers: ['release review', 'review changelog', 'release readiness'],
      goal: {
        template: 'Review the {version} release for {project} on {platform}.',
        successCriteria: ['Check release notes', 'Review test results', 'Report unresolved items'],
        parameters: ['version', 'project', 'platform', 'channel', 'owner'].map(parameter => ({
          name: parameter, type: 'string', required: true, description: `Release ${parameter}`, default: 'stable',
        })),
      },
    },
  };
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
    const requestTime = new Date(NOW.getTime() + 5 * 60 * 1000);
    const http = await fixture({ now: () => requestTime });
    const claim = jest.spyOn(http.idempotencyStore, 'claim');
    const touch = jest.spyOn(http.sessionStore, 'touch');
    const durableBudget = jest.spyOn(http.rateStore, 'update');
    const key = randomUUID();
    const body = { mode: 'dry_run', items: [item('alpha')] };
    const preview = await (await http.post(body, key)).json();
    expect(preview).toMatchObject({ mode: 'dry_run', onConflict: 'skip', totals: { created: 1 }, quota: { basis: 'estimated' } });
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
    expect(claim).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
    expect(durableBudget).not.toHaveBeenCalled();
    const commit = { ...body, mode: 'commit' };
    const committed = await (await http.post(commit, key)).json();
    expect(committed).toMatchObject({ totals: { created: 1 }, quota: { basis: 'actual', delta: { elementCount: 1 } } });
    expect(touch).toHaveBeenCalledTimes(1);
    expect(touch).toHaveBeenCalledWith(expect.any(Buffer), {
      lastUsedAt: requestTime,
      idleExpiresAt: new Date(requestTime.getTime() + IDLE_TIMEOUT_MS),
    }, requestTime);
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

  it('commits a full 200-element export after normalizing more than 10,000 JSON nodes', async () => {
    const http = await fixture();
    await Promise.all(Array.from({ length: 200 }, (_, index) => http.store.create(richAgent(index))));
    const exported = await http.get(EXPORT);
    expect(exported.status).toBe(200);
    const bundle = await exported.json();
    expect(bundle).toMatchObject({ format: 'dollhouse.portfolio.export.v1', total_elements: 200 });
    const body = JSON.stringify({ ...bundle, mode: 'commit' });
    expect(countJsonNodes(JSON.parse(body))).toBeGreaterThan(10_000);
    expect(Buffer.byteLength(body)).toBeLessThan(PORTFOLIO_IMPORT_MAX_BYTES);

    const imported = await http.post(body, randomUUID(), OTHER_USER);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ totals: { created: 200, invalid: 0 } });
    expect((await http.store.listByUser(OTHER_USER)).items).toHaveLength(200);
  });

  it('rejects JSON beyond the import node budget even when it fits the byte limit', async () => {
    const http = await fixture();
    const body = JSON.stringify({ mode: 'commit', items: [item('alpha'), Array(60_000).fill(0)] });
    expect(Buffer.byteLength(body)).toBeLessThan(PORTFOLIO_IMPORT_MAX_BYTES);
    const rejected = await http.post(body);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      code: 'invalid_request', detail: 'Request body exceeds the Unicode normalization size limit',
    });
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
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

  it.each([
    ['maxElements', 'max_elements_reached'],
    ['maxStorageBytes', 'max_storage_reached'],
  ] as const)('reports exhausted %s without persisting a refused item', async (limit, reason) => {
    const http = await fixture({ quota: async () => ({
      usage: { elementCount: 0, storageBytes: 0 }, maxElements: 10, maxStorageBytes: 1024,
      [limit]: 0,
    }) });
    const result = await (await http.post({ mode: 'commit', items: [item('alpha')] })).json();
    expect(result).toMatchObject({ totals: { invalid: 1 }, items: [{ code: 'quota_exceeded', limit, reason }] });
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
  });

  it.each(['dry_run', 'commit'])('reconciles entitlement access before opening the %s quota transaction', async mode => {
    const { db, transaction } = quotaDatabase();
    const reader = {
      read: jest.fn(() => AVAILABLE_ACCESS),
      readWithTx: jest.fn(unavailableAccess),
    };
    const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true });
    const http = await fixture({ enforcer, quota: createPortfolioImportQuotaReader(db, enforcer) });

    const response = await http.post({ mode, items: [item('within-free-quota')] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ totals: { created: 1 } });
    expect(reader.read).toHaveBeenCalledTimes(mode === 'commit' ? 2 : 1);
    expect(reader.readWithTx).not.toHaveBeenCalled();
    expect(reader.read.mock.invocationCallOrder.at(-1)).toBeLessThan(transaction.mock.invocationCallOrder[0]);
  });

  it.each(['dry_run', 'commit'])('fails closed on a billing lookup outage during %s', async mode => {
    const { db, transaction } = quotaDatabase();
    const reader = { read: jest.fn<() => Promise<RuntimeAccess>>().mockRejectedValue(new Error('database offline')) };
    const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true });
    const http = await fixture({ enforcer, quota: createPortfolioImportQuotaReader(db, enforcer) });

    const response = await http.post({ mode, items: [item('within-free-quota')] });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'ENTITLEMENT_UNAVAILABLE' } });
    expect(transaction).not.toHaveBeenCalled();
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
  });

  it('denies both preview and commit for a Dollhouse account in grace', async () => {
    const access: RuntimeAccess = {
      ...AVAILABLE_ACCESS,
      modules: [{
        module: 'dollhouse', status: 'grace', sourceType: 'subscription', sourceRef: null,
        grantedTier: 'pro', activeUntil: NOW, graceUntil: FUTURE,
      }],
    };
    const reader = { read: jest.fn(() => access), readWithTx: jest.fn(() => access) };
    const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true });
    const { db, transaction } = quotaDatabase();
    const http = await fixture({
      enforcer, quota: createPortfolioImportQuotaReader(db, enforcer),
    });
    const items = [item('within-free-quota')];
    const preview = await http.post({ mode: 'dry_run', items });
    expect(preview.status).toBe(402);
    const denial = await preview.json();
    expect(denial).toMatchObject({ error: { code: 'MODULE_IN_GRACE_READ_ONLY' } });
    expect(reader.readWithTx).not.toHaveBeenCalled();
    expect(reader.read).toHaveBeenCalledTimes(1);
    const commit = await http.post({ mode: 'commit', items });
    expect(commit.status).toBe(402);
    expect(await commit.json()).toEqual(denial);
    expect(transaction).not.toHaveBeenCalled();
    expect((await http.store.listByUser(USER)).items).toHaveLength(0);
  });

  it.each(['Note: remember to review deployment', 'TODO: rotate keys', '[2026-12-09] Standup notes'])(
    'imports the plain-text memory %s',
    async content => {
      const http = await fixture();
      const response = await http.post({ mode: 'commit', items: [{ ...item('standup', content), type: 'memories' }] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ totals: { created: 1, invalid: 0 } });
      expect(await http.store.findByName(USER, 'memories', 'standup')).toMatchObject({ content });
    },
  );

  it.each(['entries: [broken', 'metadata: [broken', '---\n[broken', '{"entries": [broken', 'entries: {}', 'metadata: []'])(
    'rejects a malformed structured memory %s',
    async content => {
      const http = await fixture();
      const response = await http.post({ mode: 'commit', items: [{ ...item('broken', content), type: 'memories' }] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ totals: { created: 0, invalid: 1 }, items: [{ code: 'invalid_definition' }] });
    },
  );

  it.each(['entries: []', 'metadata:\n  description: Standup notes'])(
    'accepts a structured memory with %s',
    async content => {
      const http = await fixture();
      const response = await http.post({ items: [{ ...item('standup', content), type: 'memories' }] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ totals: { created: 1, invalid: 0 } });
    },
  );

  it('reports static reasons for invalid envelopes and definitions in one response', async () => {
    const http = await fixture();
    const named = item('private-fixture-name');
    const invalid = [
      [null, 'invalid_item', 'invalid_item_shape'],
      [{ ...named, name: '../private-fixture-name' }, 'invalid_item', 'invalid_name'],
      [{ ...named, display_name: 'x'.repeat(201) }, 'invalid_definition', 'invalid_name'],
      [{ ...named, content: '' }, 'invalid_definition', 'missing_content'],
      [{ ...named, content: 'x'.repeat(1_048_577) }, 'invalid_definition', 'content_too_large'],
      [{ ...named, metadata: { description: 'x'.repeat(65_536) } }, 'invalid_definition', 'metadata_too_large'],
      [{ ...named, metadata: [] }, 'invalid_item', 'invalid_metadata'],
      [{ ...named, tags: [{}] }, 'invalid_item', 'invalid_tags'],
      [{ ...named, tags: [''] }, 'invalid_definition', 'invalid_tags'],
      [{ ...named, tags: Array(51).fill('tag') }, 'invalid_definition', 'too_many_tags'],
      [{ ...named, content: '---\nname: another\n---\nbody' }, 'invalid_definition', 'invalid_frontmatter'],
      [{ ...named, type: 'memories', content: 'entries: [broken' }, 'invalid_definition', 'invalid_memory_structure'],
    ];
    const response = await http.post({ items: invalid.map(([value]) => value) });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({
      totals: { invalid: invalid.length },
      items: invalid.map(([, code, reason], index) => ({ index, outcome: 'invalid', code, reason })),
    });
    expect(body).not.toContain(PRIVATE);
    expect(body).not.toContain(named.name);
  });

  it.each([
    [new PortfolioElementRequestValidationError([PRIVATE], [{ path: 'name', message: PRIVATE,
      reason: 'name_changes_on_load' }]), 'invalid_definition', 'name_changes_on_load'],
    [new PortfolioElementRequestValidationError([PRIVATE], [{ path: 'metadata', message: PRIVATE,
      reason: PRIVATE as never }]), 'invalid_definition', 'invalid_definition'],
    [markContentRejection(new Error(PRIVATE)), 'invalid_definition', 'security_content_rejected'],
    [new PortfolioElementVersionConflictError(), 'conflict', 'invalid_definition'],
    [new PortfolioElementUnreadableError(new Error(PRIVATE)), 'existing_definition_unreadable', 'invalid_definition'],
  ])('maps store refusals to allowlisted reasons and keeps existing codes (%#)', async (error, code, reason) => {
    const store = new InMemoryPortfolioElementStore();
    jest.spyOn(store, 'create').mockRejectedValueOnce(error);
    const response = await importPortfolio(store, USER, {
      mode: 'commit', onConflict: 'skip', portable: false, items: [item('private-fixture-name')],
    }, NOW, async () => null);
    expect(response.body).toMatchObject({ items: [{ outcome: 'invalid', code, reason }] });
    expect(JSON.stringify(response.body)).not.toContain(PRIVATE);
  });

  it.each([
    {field: 'maxConcurrentGoals', run: () => new Agent({name: 'Example', maxConcurrentGoals: -1}, createTestMetadataService())},
    {field: 'includes', run: () => new Template({name: 'Example', includes: ['../private']}, 'Body', createTestMetadataService())},
  ])('rethrows raw and wrapped $field constructor failures', async ({field, run}) => {
    const cause: unknown = await Promise.resolve().then(() => run()).catch((error: unknown) => error);
    expect(refusedField(cause)?.path).toBe('metadata.' + field);
    await Promise.all([cause, new Error('wrapped', {cause})].map(async error => {
      const store = new InMemoryPortfolioElementStore();
      jest.spyOn(store, 'create').mockRejectedValueOnce(error);
      await expect(importPortfolio(store, USER, {
        mode: 'commit', onConflict: 'skip', portable: false, items: [item('example')],
      }, NOW, async () => null)).rejects.toThrow('Portfolio import could not be completed.');
    }));
  });

  it.each(['dry_run', 'commit'] as const)('keeps an indexed diagnostic and the remaining slot for a valid %s item', async mode => {
    const store: IPortfolioElementStore = new InMemoryPortfolioElementStore();
    let first = true;
    store.prepareImport = async input => {
      if (first) {
        first = false;
        throw new PortfolioElementRequestValidationError([PRIVATE], [{
          path: 'metadata.variables[0].validation', message: PRIVATE, reason: 'definition_invalid',
        }]);
      }
      return {storageBytes: 45, publish: () => store.create(input)};
    };
    const response = await importPortfolio(store, USER, {
      mode, onConflict: 'skip', portable: false, items: [item('repeat'), item('repeat')],
    }, NOW, async () => ({usage: {elementCount: 0, storageBytes: 0}, maxElements: 1, maxStorageBytes: 99999}));
    expect(response.body).toMatchObject({totals: {invalid: 1, created: 1}, items: [
      {outcome: 'invalid', diagnostics: [{fieldPath: 'metadata.variables[0].validation', detail: expect.stringContaining('pattern')}]},
      {outcome: 'created'},
    ]});
    expect(JSON.stringify(response.body)).not.toContain(PRIVATE);
  });

  it.each(['preview', 'publish'])('gives neutral advice for an internal %s fault', async phase => {
    const store: IPortfolioElementStore = new InMemoryPortfolioElementStore();
    const log = jest.spyOn(logger, 'error');
    const cause = new Error('private reader detail customer_notes.ts:12:34');
    const failure: unknown = await Promise.resolve().then(() => refuseFault({}, cause, 'test')).catch(error => error);
    if (!(failure instanceof ElementRequestValidationError)) throw failure;
    const error = withIssuePaths(failure, [{path: 'entries[2].timestamp', message: PRIVATE}]);
    const reference = displayRefusal(error)?.reference;
    expect(reference).toMatch(/^[a-f0-9-]{36}$/u);
    expect(log).toHaveBeenCalledWith('Definition validation unavailable', {stage: 'test', correlationId: reference, kind: 'Error'});
    expect(JSON.stringify(log.mock.calls)).not.toContain('customer_notes.ts');
    expect(displayRefusal(error)).toMatchObject({message: validationUnavailable, field: 'entries[2].timestamp'});
    store.prepareImport = async () => {
      if (phase === 'preview') throw error;
      return {storageBytes: 45, publish: async () => { throw error; }};
    };
    const result = await importPortfolio(store, USER, {
      mode: 'commit', onConflict: 'skip', portable: false, items: [item('neutral')],
    }, NOW, async () => null);
    expect(result.body).toMatchObject({items: [{outcome: 'invalid', diagnostics: [
      {fieldPath: 'entries[2].timestamp', detail: validationUnavailable, reference},
    ]}]});
    expect(JSON.stringify(result.body)).not.toContain(PRIVATE);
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
      totals: { created: 1, updated: 0, skipped: 0, renamed: 0, quarantined: 0, invalid: 3 },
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
