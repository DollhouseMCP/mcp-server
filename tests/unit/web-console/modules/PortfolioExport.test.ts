import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { ElementUnreadableError } from '../../../../src/elements/base/ElementReadError.js';
import { logger } from '../../../../src/utils/logger.js';
import { createPortfolioModule } from '../../../../src/web-console/modules/portfolio/PortfolioModule.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { InMemoryPortfolioSyncJobStore } from '../../../../src/web-console/stores/InMemoryPortfolioSyncJobStore.js';
import { InMemoryUserIntegrationStore } from '../../../../src/web-console/stores/InMemoryUserIntegrationStore.js';
import {
  PortfolioElementUnreadableError,
  type ConsolePortfolioElementDetailRecord,
  type IPortfolioElementStore,
} from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import type { ConsoleRequest, ConsoleRouteDefinition } from '../../../../src/web-console/platform/ConsolePlatformTypes.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const OTHER_USER_ID = '118f3d47-73ae-7f10-a0de-0742618d4fb2';
const SELF_CAPABILITY = 'console:self';
const NOW = new Date('2026-12-03T12:00:00.000Z');
const EXPORT_PATH = '/api/v1/me/portfolio/export';

function authenticatedRequest(userId = USER_ID): ConsoleRequest {
  return {
    params: {},
    query: {},
    body: {},
    headers: {},
    consoleAuthentication: {
      sessionIdHash: Buffer.alloc(32, 7),
      userId,
      authSub: 'github_user-7',
      authzVersion: 1,
      grantedCapabilities: [SELF_CAPABILITY],
      elevation: null,
    },
  } as unknown as ConsoleRequest;
}

function elementRecord(
  overrides: Partial<ConsolePortfolioElementDetailRecord> = {},
): ConsolePortfolioElementDetailRecord {
  return {
    userId: USER_ID,
    type: 'personas',
    name: 'architect-helper',
    canonicalName: 'architect-helper',
    displayName: 'Architect Helper',
    version: 2,
    updatedAt: NOW,
    validationStatus: 'valid',
    tags: ['architecture', 'design'],
    metadata: { description: 'Assists with system architecture' },
    content: '# Architect Helper\nDesign clean, modular systems.',
    ...overrides,
  };
}

function findExportRoute(routes: readonly ConsoleRouteDefinition[]): ConsoleRouteDefinition {
  const route = routes.find(candidate => candidate.method === 'GET' && candidate.path === EXPORT_PATH);
  if (!route) throw new Error(`Missing route GET ${EXPORT_PATH}`);
  return route;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Portfolio export (GET /api/v1/me/portfolio/export)', () => {
  it('registers GET /api/v1/me/portfolio/export even when portfolio write routes are disabled', () => {
    const module = createPortfolioModule({
      portfolioStore: new InMemoryPortfolioElementStore(),
      integrationStore: new InMemoryUserIntegrationStore(),
      syncJobStore: new InMemoryPortfolioSyncJobStore(),
      enablePortfolioWriteRoutes: false,
      now: () => NOW,
    });

    const exportRoute = findExportRoute(module.routes);
    expect(exportRoute).toMatchObject({
      method: 'GET',
      path: EXPORT_PATH,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      rateLimit: 'portfolio_export',
    });
  });

  it('exports full element details scoped strictly to the authenticated user with Cache-Control: no-store', async () => {
    const store = new InMemoryPortfolioElementStore([
      elementRecord(),
      elementRecord({
        type: 'skills',
        name: 'code-review',
        canonicalName: 'code-review',
        displayName: 'Code Review',
        tags: ['review'],
        metadata: { description: 'Reviews diffs carefully' },
        content: '# Code Review\nCheck edge cases.',
      }),
      elementRecord({
        userId: OTHER_USER_ID,
        type: 'memories',
        name: 'other-user-secret',
        canonicalName: 'other-user-secret',
        content: 'Must never leak to another user',
      }),
    ]);

    const module = createPortfolioModule({
      portfolioStore: store,
      integrationStore: new InMemoryUserIntegrationStore(),
      syncJobStore: new InMemoryPortfolioSyncJobStore(),
      enablePortfolioWriteRoutes: false,
      now: () => NOW,
    });

    const route = findExportRoute(module.routes);
    const result = await route.handler(authenticatedRequest());

    expect(result.status).toBe(200);
    expect(result.headers).toEqual({ 'Cache-Control': 'no-store' });
    expect(result.body).toEqual({
      format: 'dollhouse.portfolio.export.v1',
      exported_at: NOW.toISOString(),
      total_elements: 2,
      counts_by_type: {
        personas: 1,
        skills: 1,
        templates: 0,
        agents: 0,
        memories: 0,
        ensembles: 0,
      },
      elements: expect.arrayContaining([
        expect.objectContaining({
          type: 'personas',
          name: 'architect-helper',
          display_name: 'Architect Helper',
          content: '# Architect Helper\nDesign clean, modular systems.',
          metadata: { description: 'Assists with system architecture' },
        }),
        expect.objectContaining({
          type: 'skills',
          name: 'code-review',
          display_name: 'Code Review',
          content: '# Code Review\nCheck edge cases.',
        }),
      ]),
    });

    // Verify privacy projector strips internal or extra fields.
    const projected = route.privacyProjector?.({
      ...(result.body as Record<string, unknown>),
      internal_user_id: USER_ID,
      billing_internal_note: 'should-be-stripped',
    });
    expect(projected).not.toHaveProperty('internal_user_id');
    expect(projected).not.toHaveProperty('billing_internal_note');
    expect(projected).toEqual(result.body);
  });

  it.each([
    'Active',
    'Trialing',
    'PastDue',
    'GraceReadOnly',
    'FreeHosted',
  ])('remains 100%% accessible during billing state %s (including read-only grace and past-due)', async (billingState) => {
    const store = new InMemoryPortfolioElementStore([
      elementRecord({
        name: `portable-${billingState.toLowerCase()}`,
        canonicalName: `portable-${billingState.toLowerCase()}`,
      }),
    ]);

    const module = createPortfolioModule({
      portfolioStore: store,
      integrationStore: new InMemoryUserIntegrationStore(),
      syncJobStore: new InMemoryPortfolioSyncJobStore(),
      enablePortfolioWriteRoutes: false,
      now: () => NOW,
    });

    const route = findExportRoute(module.routes);
    const req = authenticatedRequest();
    // Simulate a billing state header/context present on the request — export must never gate on it.
    (req.headers as Record<string, string>)['x-test-billing-state'] = billingState;
    const result = await route.handler(req);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      format: 'dollhouse.portfolio.export.v1',
      total_elements: 1,
      elements: [
        expect.objectContaining({
          name: `portable-${billingState.toLowerCase()}`,
        }),
      ],
    });
  });

  it('fails closed (503 portfolio_export_incomplete) when listByUser returns an incomplete report with failures', async () => {
    const baseStore = new InMemoryPortfolioElementStore([elementRecord()]);
    const partialStore: IPortfolioElementStore = {
      summarizeByUser: userId => baseStore.summarizeByUser(userId),
      listByUser: async userId => {
        const listed = await baseStore.listByUser(userId);
        return {
          items: listed.items,
          complete: false,
          failures: [
            {
              reference: 'skills/corrupt-skill.md',
              elementName: 'corrupt-skill',
              error: new ElementUnreadableError('Corrupt YAML frontmatter at /var/lib/dollhouse/portfolio/skills/corrupt-skill.md'),
            },
          ],
        };
      },
      findByName: (userId, type, name) => baseStore.findByName(userId, type, name),
      create: input => baseStore.create(input),
      update: input => baseStore.update(input),
      delete: input => baseStore.delete(input),
    };

    const module = createPortfolioModule({
      portfolioStore: partialStore,
      integrationStore: new InMemoryUserIntegrationStore(),
      syncJobStore: new InMemoryPortfolioSyncJobStore(),
      enablePortfolioWriteRoutes: false,
      now: () => NOW,
    });

    const result = await findExportRoute(module.routes).handler(authenticatedRequest());
    expect(result.status).toBe(503);
    expect(result.headers).toEqual({ 'Cache-Control': 'no-store' });
    expect(result.body).toMatchObject({
      code: 'portfolio_export_incomplete',
      failures: [
        {
          reference: 'skills/corrupt-skill.md',
          name: 'corrupt-skill',
          reason: 'invalid_content',
        },
      ],
    });
  });

  it('fails closed (503 portfolio_export_incomplete) when an element becomes unreadable or disappears during detail fetch', async () => {
    const baseStore = new InMemoryPortfolioElementStore([
      elementRecord(),
      elementRecord({
        type: 'skills',
        name: 'broken-skill',
        canonicalName: 'broken-skill',
      }),
    ]);
    const failingDetailStore: IPortfolioElementStore = {
      summarizeByUser: userId => baseStore.summarizeByUser(userId),
      listByUser: (userId, filters) => baseStore.listByUser(userId, filters),
      findByName: async (userId, type, name) => {
        if (name === 'broken-skill') {
          throw new PortfolioElementUnreadableError(new Error('Invalid element payload'));
        }
        return baseStore.findByName(userId, type, name);
      },
      create: input => baseStore.create(input),
      update: input => baseStore.update(input),
      delete: input => baseStore.delete(input),
    };

    const module = createPortfolioModule({
      portfolioStore: failingDetailStore,
      integrationStore: new InMemoryUserIntegrationStore(),
      syncJobStore: new InMemoryPortfolioSyncJobStore(),
      enablePortfolioWriteRoutes: false,
      now: () => NOW,
    });

    const result = await findExportRoute(module.routes).handler(authenticatedRequest());
    expect(result.status).toBe(503);
    expect(result.headers).toEqual({ 'Cache-Control': 'no-store' });
    expect(result.body).toMatchObject({
      code: 'portfolio_export_incomplete',
      failures: [
        {
          reference: 'skills/broken-skill',
          name: 'broken-skill',
          reason: 'invalid_content',
        },
      ],
    });
  });

  describe('failure reason codes (no raw storage error leakage)', () => {
    const RAW_SECRET = 'ENOENT: no such file /srv/dollhouse/portfolio/u1/skills/x.md; SELECT * FROM portfolio_elements';

    function storeFailingWith(error: unknown): IPortfolioElementStore {
      const baseStore = new InMemoryPortfolioElementStore([
        elementRecord({ type: 'skills', name: 'broken-skill', canonicalName: 'broken-skill' }),
      ]);
      return {
        summarizeByUser: userId => baseStore.summarizeByUser(userId),
        listByUser: (userId, filters) => baseStore.listByUser(userId, filters),
        findByName: async () => { throw error; },
        create: input => baseStore.create(input),
        update: input => baseStore.update(input),
        delete: input => baseStore.delete(input),
      };
    }

    async function exportWith(error: unknown) {
      const module = createPortfolioModule({
        portfolioStore: storeFailingWith(error),
        integrationStore: new InMemoryUserIntegrationStore(),
        syncJobStore: new InMemoryPortfolioSyncJobStore(),
        now: () => NOW,
      });
      return findExportRoute(module.routes).handler(authenticatedRequest());
    }

    it.each([
      ['generic storage error', new Error(RAW_SECRET), 'read_failed'],
      ['decode failure', new PortfolioElementUnreadableError(new Error(RAW_SECRET)), 'invalid_content'],
      ['connection refused', Object.assign(new Error(RAW_SECRET), { code: 'ECONNREFUSED' }), 'storage_unavailable'],
      ['postgres connection class', Object.assign(new Error(RAW_SECRET), { code: '08006' }), 'storage_unavailable'],
      ['non-Error throw', RAW_SECRET, 'read_failed'],
    ])('maps %s to reason "%s" and never returns the raw message', async (_label, error, reason) => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const result = await exportWith(error);

      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({
        code: 'portfolio_export_incomplete',
        failures: [{ reference: 'skills/broken-skill', name: 'broken-skill', reason }],
      });
      const serialized = JSON.stringify(result.body);
      expect(serialized).not.toContain('/srv/dollhouse');
      expect(serialized).not.toContain('SELECT');
      expect(serialized).not.toContain('ENOENT');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(RAW_SECRET);
      expect(warn).toHaveBeenCalledWith(
        '[PortfolioExport] element could not be exported',
        expect.objectContaining({ reason }),
      );
    });

    it('reports not_found when an element disappears between listing and read', async () => {
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const baseStore = new InMemoryPortfolioElementStore([elementRecord()]);
      const vanishing: IPortfolioElementStore = {
        summarizeByUser: userId => baseStore.summarizeByUser(userId),
        listByUser: (userId, filters) => baseStore.listByUser(userId, filters),
        findByName: async () => null,
        create: input => baseStore.create(input),
        update: input => baseStore.update(input),
        delete: input => baseStore.delete(input),
      };
      const module = createPortfolioModule({
        portfolioStore: vanishing,
        integrationStore: new InMemoryUserIntegrationStore(),
        syncJobStore: new InMemoryPortfolioSyncJobStore(),
        now: () => NOW,
      });
      const result = await findExportRoute(module.routes).handler(authenticatedRequest());
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({
        failures: [{ reference: 'personas/architect-helper', reason: 'not_found' }],
      });
    });
  });

  describe('bounded concurrency and size cap', () => {
    function manyElements(count: number, content = 'x'): ConsolePortfolioElementDetailRecord[] {
      return Array.from({ length: count }, (_unused, index) => elementRecord({
        name: `element-${index}`,
        canonicalName: `element-${index}`,
        content,
      }));
    }

    function instrumentedStore(records: ConsolePortfolioElementDetailRecord[]) {
      const baseStore = new InMemoryPortfolioElementStore(records);
      const state = { inFlight: 0, maxInFlight: 0, reads: 0 };
      const store: IPortfolioElementStore = {
        summarizeByUser: userId => baseStore.summarizeByUser(userId),
        listByUser: (userId, filters) => baseStore.listByUser(userId, filters),
        findByName: async (userId, type, name) => {
          state.inFlight += 1;
          state.reads += 1;
          state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
          await new Promise(resolve => setImmediate(resolve));
          try {
            return await baseStore.findByName(userId, type, name);
          } finally {
            state.inFlight -= 1;
          }
        },
        create: input => baseStore.create(input),
        update: input => baseStore.update(input),
        delete: input => baseStore.delete(input),
      };
      return { store, state };
    }

    it('never has more than 4 element reads in flight and preserves all elements', async () => {
      const { store, state } = instrumentedStore(manyElements(25));
      const module = createPortfolioModule({
        portfolioStore: store,
        integrationStore: new InMemoryUserIntegrationStore(),
        syncJobStore: new InMemoryPortfolioSyncJobStore(),
        now: () => NOW,
      });
      const result = await findExportRoute(module.routes).handler(authenticatedRequest());

      expect(result.status).toBe(200);
      expect((result.body as { total_elements: number }).total_elements).toBe(25);
      expect(state.reads).toBe(25);
      expect(state.maxInFlight).toBeGreaterThan(1);
      expect(state.maxInFlight).toBeLessThanOrEqual(4);
    });

    it('fails closed with 413 portfolio_export_too_large once the size cap is crossed and stops reading', async () => {
      const { store, state } = instrumentedStore(manyElements(40, 'y'.repeat(1000)));
      const module = createPortfolioModule({
        portfolioStore: store,
        integrationStore: new InMemoryUserIntegrationStore(),
        syncJobStore: new InMemoryPortfolioSyncJobStore(),
        now: () => NOW,
        exportLimits: { maxBytes: 5_000 },
      });
      const result = await findExportRoute(module.routes).handler(authenticatedRequest());

      expect(result.status).toBe(413);
      expect(result.headers).toEqual({ 'Cache-Control': 'no-store' });
      expect(result.body).toMatchObject({ status: 413, code: 'portfolio_export_too_large' });
      expect(JSON.stringify(result.body)).not.toContain('yyyy');
      // Aborted early: it did not read the whole portfolio into memory.
      expect(state.reads).toBeLessThan(40);
    });

    it('allows an export that is exactly within the cap', async () => {
      const { store } = instrumentedStore(manyElements(3, 'z'));
      const module = createPortfolioModule({
        portfolioStore: store,
        integrationStore: new InMemoryUserIntegrationStore(),
        syncJobStore: new InMemoryPortfolioSyncJobStore(),
        now: () => NOW,
        exportLimits: { maxBytes: 10_000 },
      });
      const result = await findExportRoute(module.routes).handler(authenticatedRequest());
      expect(result.status).toBe(200);
    });
  });
});
