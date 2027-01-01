import { describe, expect, it, jest } from '@jest/globals';
import {
  BILLING_SERVICE_NAMES,
  BillingServiceRegistrar,
  resolveBillingConfigFromEnv,
} from '../../../../src/di/registrars/BillingServiceRegistrar.js';
import type { DiContainerFacade } from '../../../../src/di/DiContainerFacade.js';
import type { BillingPortfolioElementReader, BillingService } from '../../../../src/billing/BillingService.js';
import type { IBillingConsoleStore } from '../../../../src/billing/BillingStore.js';
import type { BillingCleanupScheduler } from '../../../../src/billing/BillingCleanup.js';
import { DEFAULT_BILLING_PLAN_CATALOG } from '../../../../src/billing/BillingConfig.js';
import type { PlanCatalog } from '../../../../src/billing/model.js';
import { EntitlementEnforcer } from '../../../../src/billing/EntitlementEnforcer.js';
import { EntitlementElementWriteAdmission } from '../../../../src/billing/EntitlementElementWriteAdmission.js';
import { NOOP_ELEMENT_WRITE_ADMISSION, type ElementWriteAdmissionPort } from '../../../../src/billing/ElementWriteAdmissionPort.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { LifecycleService } from '../../../../src/lifecycle/LifecycleService.js';
import { logger } from '../../../../src/utils/logger.js';
import { WEB_CONSOLE_SERVICE_NAMES } from '../../../../src/web-console/WebConsoleServiceNames.js';

function createStrictTestContainer(): DiContainerFacade {
  const factories = new Map<string, () => unknown>();
  const instances = new Map<string, unknown>();
  return {
    scopeOf: () => undefined,
    register(name, factory, options) {
      if (factories.has(name) && !options?.override) {
        throw new Error(`Service already registered: ${name}`);
      }
      factories.set(name, factory);
      instances.delete(name);
    },
    resolve<T>(name: string): T {
      if (!factories.has(name)) {
        throw new Error(`Service not registered: ${name}`);
      }
      if (!instances.has(name)) {
        instances.set(name, factories.get(name)!());
      }
      return instances.get(name) as T;
    },
    hasRegistration(name) {
      return factories.has(name);
    },
  };
}

function createMockDatabase(): DatabaseInstance {
  const tx = {
    execute: jest.fn(async () => [{ canBypassRls: true }]),
  };
  return {
    transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx),
  } as unknown as DatabaseInstance;
}

function customCatalogJson(): string {
  return JSON.stringify({
    currency: 'usd',
    tiers: {
      free: {
        maxElements: 10,
        maxStorageBytes: 1_000,
        maxSessions: 1,
        retentionDays: 3,
        supervisionCreditsMonthly: 0,
      },
      pro: {
        maxElements: 100,
        maxStorageBytes: 10_000,
        maxSessions: 4,
        retentionDays: 14,
        supervisionCreditsMonthly: 50,
      },
      team: {
        maxElements: 500,
        maxStorageBytes: 50_000,
        maxSessions: 8,
        retentionDays: 30,
        supervisionCreditsMonthly: 500,
      },
      business: {
        maxElements: 2_000,
        maxStorageBytes: 200_000,
        maxSessions: 16,
        retentionDays: 60,
        supervisionCreditsMonthly: 2_000,
      },
      enterprise: {
        maxElements: 20_000,
        maxStorageBytes: 2_000_000,
        maxSessions: 100,
        retentionDays: 90,
        supervisionCreditsMonthly: 5_000,
      },
    },
  });
}

describe('BillingServiceRegistrar (#3396 Fix 3)', () => {
  it('resolveBillingConfigFromEnv resolves flag and Stripe configuration accurately', () => {
    expect(resolveBillingConfigFromEnv({ DOLLHOUSE_BILLING_ENABLED: false })).toEqual({
      enabled: false,
      publicBaseUrl: undefined,
      config: undefined,
    });

    const resolved = resolveBillingConfigFromEnv({
      DOLLHOUSE_BILLING_ENABLED: true,
      DOLLHOUSE_PUBLIC_BASE_URL: 'https://console.example.test',
      DOLLHOUSE_STRIPE_SECRET_KEY: 'sk_test_123',
      DOLLHOUSE_STRIPE_WEBHOOK_SECRET: 'whsec_123',
      DOLLHOUSE_STRIPE_PORTAL_CONFIGURATION_ID: 'bpc_123',
      DOLLHOUSE_STRIPE_PRICE_MAP: '{"pro:month:dollhouse":"price_1"}',
      DOLLHOUSE_BILLING_PLAN_CATALOG: customCatalogJson(),
      DOLLHOUSE_BILLING_CLEANUP_INTERVAL_MS: 45_000,
    });

    expect(resolved).toEqual({
      enabled: true,
      publicBaseUrl: 'https://console.example.test',
      config: {
        stripeSecretKey: 'sk_test_123',
        stripeWebhookSecret: 'whsec_123',
        stripePortalConfigurationId: 'bpc_123',
        stripePriceMapJson: '{"pro:month:dollhouse":"price_1"}',
        planCatalogJson: customCatalogJson(),
        cleanupIntervalMs: 45_000,
      },
    });
  });

  it('registers BillingEnabled=false and a single PlanCatalog without runtime DB/Stripe wiring when disabled', async () => {
    const container = createStrictTestContainer();
    const lifecycle = new LifecycleService();
    container.register('LifecycleService', () => lifecycle);
    container.register('SystemDatabaseInstance', () => createMockDatabase());

    const active = await new BillingServiceRegistrar().bootstrapAndRegister(container, {
      sourceEnv: {
        DOLLHOUSE_BILLING_ENABLED: false,
        DOLLHOUSE_BILLING_PLAN_CATALOG: undefined,
      },
    });

    expect(active).toBe(false);
    expect(container.resolve<boolean>(BILLING_SERVICE_NAMES.enabled)).toBe(false);
    expect(container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog)).toBe(DEFAULT_BILLING_PLAN_CATALOG);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.service)).toBe(false);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.store)).toBe(false);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.webhookService)).toBe(false);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.subscriptionCancellationHook)).toBe(false);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.cleanupScheduler)).toBe(false);
    // Disabled billing is inert: unmetered admission, no reader or enforcer.
    expect(container.resolve<ElementWriteAdmissionPort>(BILLING_SERVICE_NAMES.elementWriteAdmission)).toBe(NOOP_ELEMENT_WRITE_ADMISSION);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.entitlementReader)).toBe(false);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.entitlementEnforcer)).toBe(false);
  });

  it('warns and boots cleanly with the default catalog when disabled billing has a malformed DOLLHOUSE_BILLING_PLAN_CATALOG', async () => {
    const container = createStrictTestContainer();
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const active = await new BillingServiceRegistrar().bootstrapAndRegister(container, {
        sourceEnv: {
          DOLLHOUSE_BILLING_ENABLED: false,
          DOLLHOUSE_BILLING_PLAN_CATALOG: '{not valid json',
        },
      });

      expect(active).toBe(false);
      expect(container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog)).toBe(DEFAULT_BILLING_PLAN_CATALOG);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_BILLING_PLAN_CATALOG'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('still fails fast on a malformed DOLLHOUSE_BILLING_PLAN_CATALOG when billing is enabled', async () => {
    const container = createStrictTestContainer();
    await expect(
      new BillingServiceRegistrar().bootstrapAndRegister(container, {
        sourceEnv: {
          DOLLHOUSE_BILLING_ENABLED: true,
          DOLLHOUSE_BILLING_PLAN_CATALOG: '{not valid json',
        },
      }),
    ).rejects.toThrow('DOLLHOUSE_BILLING_PLAN_CATALOG must be valid JSON');
  });

  it('registers single-owner billing services, parsed PlanCatalog, and cleanup scheduler even without WebConsoleRegistrar', async () => {
    const container = createStrictTestContainer();
    const lifecycle = new LifecycleService();
    const registerPeriodicSpy = jest.spyOn(lifecycle, 'registerPeriodicTask');
    container.register('LifecycleService', () => lifecycle);
    container.register('SystemDatabaseInstance', () => createMockDatabase());

    const catalogJson = customCatalogJson();
    const registrar = new BillingServiceRegistrar();
    const active = await registrar.bootstrapAndRegister(container, {
      sourceEnv: {
        DOLLHOUSE_BILLING_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'https://console.example.test',
        DOLLHOUSE_STRIPE_SECRET_KEY: 'sk_test_fixture',
        DOLLHOUSE_STRIPE_WEBHOOK_SECRET: 'whsec_test_fixture',
        DOLLHOUSE_STRIPE_PRICE_MAP: '{"pro:month:dollhouse":"price_pro_dh_m"}',
        DOLLHOUSE_BILLING_PLAN_CATALOG: catalogJson,
        DOLLHOUSE_BILLING_CLEANUP_INTERVAL_MS: 30_000,
        DOLLHOUSE_BILLING_PORTAL_URL: 'https://console.example.test/ui?tab=billing',
      },
      reportCleanupError: jest.fn(),
    });

    expect(active).toBe(true);
    expect(container.resolve<boolean>(BILLING_SERVICE_NAMES.enabled)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.stripeClient)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.store)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.service)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.webhookService)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.webhookRouter)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.subscriptionCancellationHook)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.cleanupWorker)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.cleanupScheduler)).toBe(true);

    // The single entitlement reader, enforcer, and element write admission port.
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.entitlementReader)).toBe(true);
    const enforcer = container.resolve<EntitlementEnforcer>(BILLING_SERVICE_NAMES.entitlementEnforcer);
    expect(enforcer.isEnabled()).toBe(true);
    expect(enforcer.getPortalUrl()).toBe('https://console.example.test/ui?tab=billing');
    expect(container.resolve<ElementWriteAdmissionPort>(BILLING_SERVICE_NAMES.elementWriteAdmission))
      .toBeInstanceOf(EntitlementElementWriteAdmission);

    // Web console API need not be registered at all for billing core + cleanup to run.
    expect(container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.composition)).toBe(false);

    // Single resolved PlanCatalog honoring DOLLHOUSE_BILLING_PLAN_CATALOG.
    const resolvedCatalog = container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog);
    expect(resolvedCatalog.tiers.pro).toMatchObject({ maxElements: null, maxStorageBytes: 1024 ** 3 });
    expect(resolvedCatalog.tiers.enterprise.maxElements).toBe(20_000);
    expect(container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog)).toBe(resolvedCatalog);

    // Cleanup scheduler is scheduled on LifecycleService and stops cleanly on dispose().
    const scheduler = container.resolve<BillingCleanupScheduler>(BILLING_SERVICE_NAMES.cleanupScheduler);
    expect(scheduler.isStarted()).toBe(true);
    expect(registerPeriodicSpy).toHaveBeenCalledWith(30_000, expect.any(Function), 'billing.cleanupWorker');

    lifecycle.dispose();
    expect(scheduler.isStarted()).toBe(false);

    // Re-running bootstrapAndRegister does not overwrite or crash on strict container registrations.
    await expect(registrar.bootstrapAndRegister(container, {
      sourceEnv: { DOLLHOUSE_BILLING_ENABLED: true },
    })).resolves.toBe(true);
  });

  it('lazily resolves WebConsolePortfolioStore and WebConsoleRuntimeSessionControlStore registered after BillingServiceRegistrar', async () => {
    const container = createStrictTestContainer();
    container.register('DatabaseInstance', () => createMockDatabase());
    await new BillingServiceRegistrar().bootstrapAndRegister(container, {
      sourceEnv: {
        DOLLHOUSE_BILLING_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'https://console.example.test',
        DOLLHOUSE_BILLING_CLEANUP_INTERVAL_MS: 0,
      },
    });

    const billingService = container.resolve<BillingService>(BILLING_SERVICE_NAMES.service);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.cleanupScheduler)).toBe(false);

    const summarizeByUser = jest.fn<BillingPortfolioElementReader['summarizeByUser']>()
      .mockResolvedValue({ items: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }] });
    const countActivePresenceByUser = jest.fn(async () => 4);
    container.register(WEB_CONSOLE_SERVICE_NAMES.portfolioStore, () => ({ summarizeByUser }));
    container.register(WEB_CONSOLE_SERVICE_NAMES.runtimeSessionControlStore, () => ({ countActivePresenceByUser }));

    const store = container.resolve<{
      readFreshSnapshot: jest.Mock;
      getPlanDisplay: IBillingConsoleStore['getPlanDisplay'];
      getUserPortfolioUsage: IBillingConsoleStore['getUserPortfolioUsage'];
      getUserPortfolioStorageBytes: jest.Mock;
      getCurrentCreditUsage: jest.Mock;
    }>(BILLING_SERVICE_NAMES.store);
    const now = new Date('2026-12-03T12:00:00.000Z');
    const catalog = container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog);
    const { deriveSnapshot } = await import('../../../../src/billing/model.js');
    store.readFreshSnapshot = jest.fn(async () => deriveSnapshot(catalog, [], [], now));
    store.getPlanDisplay = jest.fn(async () => ({ hasCustomer: false, subscriptionStatus: null, waitlistPlans: [] }));
    // Simulate a byte-only adapter to exercise late resolution of the fallback reader.
    expect(store.getUserPortfolioUsage).toEqual(expect.any(Function));
    store.getUserPortfolioUsage = undefined;
    store.getUserPortfolioStorageBytes = jest.fn(async () => 123);
    store.getCurrentCreditUsage = jest.fn(async () => ({
      creditsUsed: 0,
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2027-01-01T00:00:00.000Z'),
    }));

    const res = await billingService.getBilling({
      consoleAuthentication: { userId: '00000000-0000-4000-8000-000000000001' },
    });
    expect(res.status).toBe(200);
    expect(summarizeByUser).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(countActivePresenceByUser).toHaveBeenCalledTimes(1);
    expect((res.body as { usage: { elements: number; sessions: number } }).usage).toMatchObject({
      elements: 3,
      storageBytes: 123,
      sessions: 4,
    });

    store.getUserPortfolioUsage = jest.fn(async () => ({ elementCount: 7, storageBytes: 456 }));
    const hosted = await billingService.getBilling({
      consoleAuthentication: { userId: '00000000-0000-4000-8000-000000000001' },
    });
    expect(hosted).toMatchObject({ status: 200, body: { usage: { elements: 7, storageBytes: 456, sessions: 4 } } });
    expect(summarizeByUser).toHaveBeenCalledTimes(1);
    expect(store.getUserPortfolioStorageBytes).toHaveBeenCalledTimes(1);
    expect(countActivePresenceByUser).toHaveBeenCalledTimes(2);
  });

  it('skips DB-backed services gracefully when enabled without a DatabaseInstance', async () => {
    const container = createStrictTestContainer();
    const active = await new BillingServiceRegistrar().bootstrapAndRegister(container, {
      sourceEnv: {
        DOLLHOUSE_BILLING_ENABLED: true,
        DOLLHOUSE_STRIPE_SECRET_KEY: 'sk_test_only',
      },
    });

    expect(active).toBe(false);
    expect(container.resolve<boolean>(BILLING_SERVICE_NAMES.enabled)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.planCatalog)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.stripeClient)).toBe(true);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.service)).toBe(false);
    // Local/file mode: nothing is metered and no billing database is opened.
    expect(container.resolve<ElementWriteAdmissionPort>(BILLING_SERVICE_NAMES.elementWriteAdmission)).toBe(NOOP_ELEMENT_WRITE_ADMISSION);
    expect(container.hasRegistration(BILLING_SERVICE_NAMES.entitlementEnforcer)).toBe(false);
  });

  it('lazily reconciles a newly created user before first MCP/storage admission and fails closed on outages', async () => {
    const userId = '00000000-0000-4000-8000-000000000077';
    const fixedNow = new Date('2030-01-15T00:00:00Z');
    let snapshotRow: {
      id: string;
      userId: string;
      authzVersion: number;
      dirty: boolean;
      policyDigest: string;
      effectiveTier: string;
      maxElements: number;
      maxStorageBytes: number;
      maxSessions: number;
      retentionDays: number;
      supervisionCreditsMonthly: number;
      overLimitPolicy: string;
      monthlySpendCapCents: number;
      currency: string;
    } | null = null;
    let moduleRows: Array<{
      entitlementId: string;
      module: string;
      status: string;
      sourceType: string;
      sourceRef: string | null;
      grantedTier: string;
      activeUntil: Date | null;
      graceUntil: Date | null;
    }> = [];
    let failReads = false;

    const makeReadDb = (): DatabaseInstance => {
      const tx = {
        execute: jest.fn(async () => []),
        select: jest.fn((projection: Record<string, unknown>) => {
          const isJoinedSnapshot = 'entitlement' in projection && 'module' in projection;
          const chain: Record<string, unknown> = {};
          chain.from = () => chain;
          chain.leftJoin = () => chain;
          chain.where = async () => {
            if (failReads) throw new Error('database unavailable');
            if (!snapshotRow) return [];
            if (isJoinedSnapshot) {
              return moduleRows.map(module => ({ entitlement: snapshotRow, module }));
            }
            return [{
              version: snapshotRow.authzVersion,
              dirty: snapshotRow.dirty,
              policyDigest: snapshotRow.policyDigest,
            }];
          };
          return chain;
        }),
      };
      return {
        transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx),
      } as unknown as DatabaseInstance;
    };

    const container = createStrictTestContainer();
    container.register('DatabaseInstance', () => makeReadDb());
    container.register('SystemDatabaseInstance', () => createMockDatabase());
    await new BillingServiceRegistrar().bootstrapAndRegister(container, {
      sourceEnv: {
        DOLLHOUSE_BILLING_ENABLED: true,
        DOLLHOUSE_BILLING_CLEANUP_INTERVAL_MS: 0,
      },
      now: () => fixedNow,
    });

    const catalog = container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog);
    const { deriveSnapshot } = await import('../../../../src/billing/model.js');
    const freeSnapshot = deriveSnapshot(catalog, [], [], fixedNow);
    const billingStore = container.resolve<{ reconcileUser: jest.Mock }>(BILLING_SERVICE_NAMES.store);
    const reconcileSpy = jest.fn(async (targetUserId: string) => {
      snapshotRow = {
        id: 'ent-1',
        userId: targetUserId,
        authzVersion: 1,
        dirty: false,
        policyDigest: freeSnapshot.policyDigest,
        effectiveTier: freeSnapshot.effectiveTier,
        maxElements: freeSnapshot.maxElements,
        maxStorageBytes: freeSnapshot.maxStorageBytes,
        maxSessions: freeSnapshot.maxSessions,
        retentionDays: freeSnapshot.retentionDays,
        supervisionCreditsMonthly: freeSnapshot.supervisionCreditsMonthly,
        overLimitPolicy: freeSnapshot.overLimitPolicy,
        monthlySpendCapCents: freeSnapshot.monthlySpendCapCents,
        currency: freeSnapshot.currency,
      };
      moduleRows = freeSnapshot.modules.map(m => ({ entitlementId: 'ent-1', ...m }));
      return freeSnapshot;
    });
    billingStore.reconcileUser = reconcileSpy;

    const enforcer = container.resolve<EntitlementEnforcer>(BILLING_SERVICE_NAMES.entitlementEnforcer);

    // 1. First-ever MCP session admission for a brand-new user reconciles FreeHosted instead of returning 503.
    const admitted = await enforcer.check({
      principal: { userId },
      module: 'dollhouse',
      operation: 'write',
      resource: 'sessions',
      quotas: [{ resource: 'sessions', current: 0, delta: 1 }],
    });
    expect(admitted).toMatchObject({ allowed: true, reason: 'entitled' });
    expect(admitted.access).toMatchObject({ status: 'available', effectiveTier: 'free' });
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledWith(userId, fixedNow);

    // 2. Subsequent check with a fresh snapshot stays strictly on the read-only path (no extra reconcile).
    const hotPath = await enforcer.check({
      principal: { userId },
      module: 'dollhouse',
      operation: 'write',
      resource: 'elements',
      quotas: [{ resource: 'elements', current: 0, delta: 1 }],
    });
    expect(hotPath).toMatchObject({ allowed: true, reason: 'entitled' });
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    // 3. Real database outage still fails closed with 503 without calling reconcileUser.
    failReads = true;
    const duringOutage = await enforcer.check({
      principal: { userId },
      module: 'dollhouse',
      operation: 'write',
      resource: 'sessions',
      quotas: [{ resource: 'sessions', current: 0, delta: 1 }],
    });
    expect(duringOutage).toMatchObject({
      allowed: false,
      status: 503,
      payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE' } },
    });
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    // 4. Failed reconciliation for a missing/deleted user still fails closed with 503.
    failReads = false;
    snapshotRow = null;
    moduleRows = [];
    billingStore.reconcileUser = jest.fn(async () => {
      throw new Error('Billing principal unavailable');
    });
    const deletedUser = await enforcer.check({
      principal: { userId: '00000000-0000-4000-8000-000000000099' },
      module: 'dollhouse',
      operation: 'write',
      resource: 'elements',
      quotas: [{ resource: 'elements', current: 0, delta: 1 }],
    });
    expect(deletedUser).toMatchObject({
      allowed: false,
      status: 503,
      payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE' } },
    });
  });
});
