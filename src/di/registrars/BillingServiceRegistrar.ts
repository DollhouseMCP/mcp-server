/**
 * BillingServiceRegistrar
 *
 * Single-owner DI registrar for hosted billing (`src/billing/`).
 *
 * Owns resolution and singleton registration of:
 * - `DOLLHOUSE_BILLING_ENABLED` (`BILLING_SERVICE_NAMES.enabled`)
 * - Single resolved `PlanCatalog` honoring `DOLLHOUSE_BILLING_PLAN_CATALOG` (`BILLING_SERVICE_NAMES.planCatalog`)
 * - Stripe configuration, `BillingPriceCatalog`, and `StripeClient`
 * - `PostgresBillingConsoleStore` (`BILLING_SERVICE_NAMES.store`)
 * - `BillingService` (`BILLING_SERVICE_NAMES.service`)
 * - `StripeWebhookService` and `StripeWebhookRouter`
 * - `BillingSubscriptionCancellationHook` (reusable by admin delete, CLI, and self-delete)
 * - `BillingCleanup` worker and `BillingCleanupScheduler` (wired to `LifecycleService` even when the web console API is unmounted)
 *
 * Service implementations are dynamically imported when billing is enabled so local/file-mode
 * deployments never load Drizzle, Express, or Stripe code paths.
 *
 * @module di/registrars/BillingServiceRegistrar
 */

import { env, type Env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import type { DiContainerFacade } from '../DiContainerFacade.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { BILLING_SERVICE_NAMES } from '../../billing/BillingServiceNames.js';
import { WEB_CONSOLE_SERVICE_NAMES } from '../../web-console/WebConsoleServiceNames.js';
import { NOOP_ELEMENT_WRITE_ADMISSION } from '../../billing/ElementWriteAdmissionPort.js';
import type { BillingBootstrapConfig } from '../../billing/BillingBootstrap.js';
import type { BillingCleanupLifecycle, BillingCleanupScheduler } from '../../billing/BillingCleanup.js';
import type { IStripeClient } from '../../billing/StripeClient.js';
import type { PlanCatalog } from '../../billing/model.js';
import type { EntitlementSnapshotInitializer } from '../../billing/EntitlementReader.js';
import type {
  BillingPortfolioElementReader,
  BillingRuntimeSessionReader,
  BillingStoreProvider,
} from '../../billing/BillingService.js';

export { BILLING_SERVICE_NAMES };

export type BillingEnv = Pick<
  Env,
  | 'DOLLHOUSE_BILLING_ENABLED'
  | 'DOLLHOUSE_STRIPE_SECRET_KEY'
  | 'DOLLHOUSE_STRIPE_WEBHOOK_SECRET'
  | 'DOLLHOUSE_STRIPE_PORTAL_CONFIGURATION_ID'
  | 'DOLLHOUSE_STRIPE_PRICE_MAP'
  | 'DOLLHOUSE_BILLING_PLAN_CATALOG'
  | 'DOLLHOUSE_BILLING_CLEANUP_INTERVAL_MS'
  | 'DOLLHOUSE_BILLING_PORTAL_URL'
  | 'DOLLHOUSE_PUBLIC_BASE_URL'
>;

export interface BillingRegistrarOptions {
  readonly enabled?: boolean;
  readonly sourceEnv?: Partial<BillingEnv>;
  readonly config?: BillingBootstrapConfig;
  readonly publicBaseUrl?: string;
  readonly stripeClient?: IStripeClient | null;
  readonly portfolioStore?: BillingStoreProvider<BillingPortfolioElementReader>;
  readonly runtimeStore?: BillingStoreProvider<BillingRuntimeSessionReader>;
  readonly registerCleanup?: boolean;
  readonly now?: () => Date;
  readonly reportCleanupError?: (error: unknown) => void;
  readonly onExpiredCleanupJob?: (count: number) => void;
}

export function defaultReportBillingCleanupError(error: unknown): void {
  logger.error('[BillingCleanup] Scheduled cleanup worker tick failed', {
    error: error instanceof Error ? error.message : String(error),
  });
}

export function resolveBillingConfigFromEnv(
  sourceEnv: Partial<BillingEnv> = env,
): {
  readonly enabled: boolean;
  readonly config?: BillingBootstrapConfig;
  readonly publicBaseUrl?: string;
} {
  const enabled = sourceEnv.DOLLHOUSE_BILLING_ENABLED === true;
  return {
    enabled,
    publicBaseUrl: sourceEnv.DOLLHOUSE_PUBLIC_BASE_URL,
    config: enabled
      ? {
          stripeSecretKey: sourceEnv.DOLLHOUSE_STRIPE_SECRET_KEY,
          stripeWebhookSecret: sourceEnv.DOLLHOUSE_STRIPE_WEBHOOK_SECRET,
          stripePortalConfigurationId: sourceEnv.DOLLHOUSE_STRIPE_PORTAL_CONFIGURATION_ID,
          stripePriceMapJson: sourceEnv.DOLLHOUSE_STRIPE_PRICE_MAP,
          planCatalogJson: sourceEnv.DOLLHOUSE_BILLING_PLAN_CATALOG,
          cleanupIntervalMs: sourceEnv.DOLLHOUSE_BILLING_CLEANUP_INTERVAL_MS,
        }
      : undefined,
  };
}

function resolveBillingDatabase(container: DiContainerFacade): DatabaseInstance | undefined {
  if (container.hasRegistration('SystemDatabaseInstance')) {
    return container.resolve<DatabaseInstance>('SystemDatabaseInstance');
  }
  if (container.hasRegistration('DatabaseInstance')) {
    return container.resolve<DatabaseInstance>('DatabaseInstance');
  }
  return undefined;
}

function registerIfMissing<T>(container: DiContainerFacade, name: string, factory: () => T): void {
  if (!container.hasRegistration(name)) {
    container.register(name, factory);
  }
}

/**
 * With billing disabled the feature must be truly inert: a malformed
 * `DOLLHOUSE_BILLING_PLAN_CATALOG` warns and falls back to the default catalog
 * instead of aborting startup. Enabled billing keeps strict validation.
 */
function parseDisabledPlanCatalog(
  rawJson: string | undefined,
  parse: (raw: string | undefined) => PlanCatalog,
  fallback: PlanCatalog,
): PlanCatalog {
  try {
    return parse(rawJson);
  } catch {
    logger.warn(
      '[BillingServiceRegistrar] Ignoring invalid DOLLHOUSE_BILLING_PLAN_CATALOG while billing is disabled — ' +
      'using the default plan catalog',
    );
    return fallback;
  }
}

export class BillingServiceRegistrar {
  /**
   * Resolve billing configuration and register hosted billing services into DI.
   *
   * Always registers `BILLING_SERVICE_NAMES.enabled` and the single resolved
   * `BILLING_SERVICE_NAMES.planCatalog` (respecting `DOLLHOUSE_BILLING_PLAN_CATALOG`).
   *
   * @returns `true` when hosted billing is enabled and runtime DB services are registered.
   */
  public async bootstrapAndRegister(
    container: DiContainerFacade,
    options: BillingRegistrarOptions = {},
  ): Promise<boolean> {
    const sourceEnv = options.sourceEnv ?? env;
    const resolvedEnv = resolveBillingConfigFromEnv(sourceEnv);
    const enabled = options.enabled ?? resolvedEnv.enabled;
    const config = options.config ?? (enabled ? resolvedEnv.config : undefined);

    const { DEFAULT_BILLING_PLAN_CATALOG, parsePlanCatalogFromJson, parseStripePriceMapFromJson } = await import(
      '../../billing/BillingConfig.js'
    );
    const planCatalogJson = config?.planCatalogJson ?? sourceEnv.DOLLHOUSE_BILLING_PLAN_CATALOG;
    const planCatalog = enabled
      ? parsePlanCatalogFromJson(planCatalogJson) // strict fail-fast when billing is enabled
      : parseDisabledPlanCatalog(planCatalogJson, parsePlanCatalogFromJson, DEFAULT_BILLING_PLAN_CATALOG);

    registerIfMissing(container, BILLING_SERVICE_NAMES.enabled, () => enabled);
    registerIfMissing(container, BILLING_SERVICE_NAMES.planCatalog, () => planCatalog);

    if (!enabled) {
      // Unmetered admission: zero database or billing dependency.
      registerIfMissing(container, BILLING_SERVICE_NAMES.elementWriteAdmission, () => NOOP_ELEMENT_WRITE_ADMISSION);
      logger.debug('[BillingServiceRegistrar] Billing disabled — skipping runtime wiring');
      return false;
    }

    const { bootstrapBillingRuntime, resolveStripeClient } = await import(
      '../../billing/BillingBootstrap.js'
    );
    const effectiveConfig = config ?? {};
    const priceCatalog = parseStripePriceMapFromJson(effectiveConfig.stripePriceMapJson);
    const stripeClient = resolveStripeClient(options.stripeClient, effectiveConfig.stripeSecretKey);

    registerIfMissing(container, BILLING_SERVICE_NAMES.config, () => effectiveConfig);
    registerIfMissing(container, BILLING_SERVICE_NAMES.priceCatalog, () => priceCatalog);
    registerIfMissing(container, BILLING_SERVICE_NAMES.stripeClient, () => stripeClient);

    const database = resolveBillingDatabase(container);
    if (!database) {
      // Local/file mode: nothing is metered and no billing database is opened.
      registerIfMissing(container, BILLING_SERVICE_NAMES.elementWriteAdmission, () => NOOP_ELEMENT_WRITE_ADMISSION);
      logger.warn(
        '[BillingServiceRegistrar] DOLLHOUSE_BILLING_ENABLED=true without a DatabaseInstance — ' +
        'skipping DB-backed billing services',
      );
      return false;
    }

    const runtime = bootstrapBillingRuntime({
      db: database,
      publicBaseUrl: options.publicBaseUrl ?? resolvedEnv.publicBaseUrl,
      config: effectiveConfig,
      planCatalog,
      priceCatalog,
      stripeClient,
      portfolioStore: this.createPortfolioStoreProvider(container, options.portfolioStore),
      runtimeStore: this.createRuntimeStoreProvider(container, options.runtimeStore),
      now: options.now,
      reportCleanupError: options.reportCleanupError ?? defaultReportBillingCleanupError,
      onExpiredCleanupJob: options.onExpiredCleanupJob,
    });

    this.registerRuntimeServices(container, runtime, options.registerCleanup);
    await this.registerEntitlementEnforcement(container, {
      database,
      planCatalog,
      portalUrl: sourceEnv.DOLLHOUSE_BILLING_PORTAL_URL,
      now: options.now,
      ensureSnapshot: async (principal, now) => {
        if (!principal.userId) return false;
        await runtime.store.reconcileUser(principal.userId, now);
        return true;
      },
    });
    logger.info('[BillingServiceRegistrar] Hosted billing services registered', {
      stripeConfigured: runtime.stripe !== null,
      cleanupScheduled: container.hasRegistration(BILLING_SERVICE_NAMES.cleanupScheduler),
    });
    return true;
  }

  /**
   * Single owner of hosted entitlement enforcement: the entitlement reader, the
   * enforcer, and the element write admission port that every storage-layer
   * write consults. Hot-path reads run under the least-privilege application
   * database role (`withUserRead`), while missing/stale snapshots reconcile
   * lazily through the trusted billing store before retrying the user-scoped read.
   */
  private async registerEntitlementEnforcement(
    container: DiContainerFacade,
    options: {
      readonly database: DatabaseInstance;
      readonly planCatalog: PlanCatalog;
      readonly portalUrl?: string;
      readonly now?: () => Date;
      readonly ensureSnapshot?: EntitlementSnapshotInitializer;
    },
  ): Promise<void> {
    const [
      { createEntitlementReader },
      { EntitlementEnforcer },
      { UserScopedPostgresBillingReader },
      { EntitlementElementWriteAdmission },
    ] = await Promise.all([
      import('../../billing/EntitlementReader.js'),
      import('../../billing/EntitlementEnforcer.js'),
      import('../../billing/PostgresBilling.js'),
      import('../../billing/EntitlementElementWriteAdmission.js'),
    ]);
    const entitlementDatabase = container.hasRegistration('DatabaseInstance')
      ? container.resolve<DatabaseInstance>('DatabaseInstance')
      : options.database;
    const store = new UserScopedPostgresBillingReader(entitlementDatabase, options.planCatalog);
    const reader = createEntitlementReader(
      'postgres',
      () => store,
      options.now,
      options.ensureSnapshot ? { ensureSnapshot: options.ensureSnapshot } : undefined,
    );
    const enforcer = new EntitlementEnforcer({
      reader,
      billingEnabled: true,
      ...(options.portalUrl ? { portalUrl: options.portalUrl } : {}),
    });
    registerIfMissing(container, BILLING_SERVICE_NAMES.entitlementReader, () => reader);
    registerIfMissing(container, BILLING_SERVICE_NAMES.entitlementEnforcer, () => enforcer);
    registerIfMissing(
      container,
      BILLING_SERVICE_NAMES.elementWriteAdmission,
      () => new EntitlementElementWriteAdmission(enforcer),
    );
  }

  private createPortfolioStoreProvider(
    container: DiContainerFacade,
    explicit?: BillingStoreProvider<BillingPortfolioElementReader>,
  ): BillingStoreProvider<BillingPortfolioElementReader> {
    if (explicit !== undefined) return explicit;
    return () =>
      container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.portfolioStore)
        ? container.resolve<BillingPortfolioElementReader>(WEB_CONSOLE_SERVICE_NAMES.portfolioStore)
        : null;
  }

  private createRuntimeStoreProvider(
    container: DiContainerFacade,
    explicit?: BillingStoreProvider<BillingRuntimeSessionReader>,
  ): BillingStoreProvider<BillingRuntimeSessionReader> {
    if (explicit !== undefined) return explicit;
    return () =>
      container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.runtimeSessionControlStore)
        ? container.resolve<BillingRuntimeSessionReader>(WEB_CONSOLE_SERVICE_NAMES.runtimeSessionControlStore)
        : null;
  }

  private registerRuntimeServices(
    container: DiContainerFacade,
    runtime: Awaited<ReturnType<typeof import('../../billing/BillingBootstrap.js')['bootstrapBillingRuntime']>>,
    registerCleanup: boolean | undefined,
  ): void {
    registerIfMissing(container, BILLING_SERVICE_NAMES.store, () => runtime.store);
    registerIfMissing(container, BILLING_SERVICE_NAMES.service, () => runtime.billingService);
    registerIfMissing(container, BILLING_SERVICE_NAMES.webhookService, () => runtime.webhookService);
    registerIfMissing(container, BILLING_SERVICE_NAMES.webhookRouter, () => runtime.webhookRouter);
    registerIfMissing(
      container,
      BILLING_SERVICE_NAMES.subscriptionCancellationHook,
      () => runtime.cancelActiveSubscriptionsForUser,
    );
    if (runtime.cleanupWorker) {
      registerIfMissing(container, BILLING_SERVICE_NAMES.cleanupWorker, () => runtime.cleanupWorker);
    }
    this.registerCleanupScheduler(container, runtime.cleanupScheduler, registerCleanup);
  }

  private registerCleanupScheduler(
    container: DiContainerFacade,
    scheduler: BillingCleanupScheduler | null,
    registerCleanup: boolean | undefined,
  ): void {
    if (!scheduler || registerCleanup === false || scheduler.intervalMs === 0) {
      return;
    }
    if (container.hasRegistration('LifecycleService')) {
      scheduler.register(container.resolve<BillingCleanupLifecycle>('LifecycleService'));
    } else {
      scheduler.start();
    }
    registerIfMissing(container, BILLING_SERVICE_NAMES.cleanupScheduler, () => scheduler);
    // Materialize singleton so Container.dispose() stops the scheduler on teardown.
    container.resolve(BILLING_SERVICE_NAMES.cleanupScheduler);
  }
}
