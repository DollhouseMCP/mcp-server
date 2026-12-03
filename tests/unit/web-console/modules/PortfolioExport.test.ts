import { describe, expect, it } from '@jest/globals';

import { ElementReadError } from '../../../../src/elements/base/ElementReadError.js';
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
              error: new ElementReadError('Corrupt YAML frontmatter'),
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
          reason: 'Corrupt YAML frontmatter',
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
          reason: 'Invalid element payload',
        },
      ],
    });
  });
});
