import type { Router } from 'express';
import type { DatabaseInstance } from '../database/connection.js';
import { PostgresRateLimitStore } from '../auth/embedded-as/storage/PostgresRateLimitStore.js';
import { PromoRateLimiter } from './PromoRateLimiter.js';
import {
  BillingCleanup,
  BillingCleanupScheduler,
} from './BillingCleanup.js';
import {
  StripeClient,
  createCancelActiveSubscriptionsForUser,
  type IStripeClient,
} from './StripeClient.js';
import {
  parsePlanCatalogFromJson,
  parseStripePriceMapFromJson,
  type BillingPriceCatalog,
} from './BillingConfig.js';
import type { PlanCatalog } from './model.js';
import { PostgresBillingConsoleStore } from './BillingStore.js';
import {
  BillingService,
  type BillingPortfolioElementReader,
  type BillingRuntimeSessionReader,
  type BillingStoreProvider,
} from './BillingService.js';
import { StripeWebhookService } from './StripeWebhookService.js';
import { createStripeWebhookRouter } from './StripeWebhookRouter.js';

export type BillingSubscriptionCancellationHook = (
  userId: string,
) => Promise<{ readonly canceledSubscriptionIds: readonly string[] }>;

export interface BillingBootstrapConfig {
  readonly stripeSecretKey?: string;
  readonly stripeWebhookSecret?: string;
  readonly stripePortalConfigurationId?: string;
  readonly stripePriceMapJson?: string;
  readonly planCatalogJson?: string;
  readonly cleanupIntervalMs?: number;
  readonly cleanupBatchSize?: number;
}

export interface BootstrapBillingRuntimeOptions {
  readonly db: DatabaseInstance;
  readonly publicBaseUrl?: string;
  readonly config?: BillingBootstrapConfig;
  readonly planCatalog?: PlanCatalog;
  readonly priceCatalog?: BillingPriceCatalog;
  readonly portfolioStore?: BillingStoreProvider<BillingPortfolioElementReader>;
  readonly runtimeStore?: BillingStoreProvider<BillingRuntimeSessionReader>;
  readonly stripeClient?: IStripeClient | null;
  readonly now?: () => Date;
  readonly reportCleanupError?: (error: unknown) => void;
  readonly onExpiredCleanupJob?: (count: number) => void;
}

export interface BootstrappedBillingRuntime {
  readonly planCatalog: PlanCatalog;
  readonly priceCatalog: BillingPriceCatalog;
  readonly stripe: IStripeClient | null;
  readonly store: PostgresBillingConsoleStore;
  readonly billingService: BillingService;
  readonly webhookService: StripeWebhookService;
  readonly webhookRouter: Router;
  readonly cancelActiveSubscriptionsForUser: BillingSubscriptionCancellationHook;
  readonly cleanupWorker: BillingCleanup | null;
  readonly cleanupScheduler: BillingCleanupScheduler | null;
}

export function resolveStripeClient(
  explicitClient: IStripeClient | null | undefined,
  stripeSecretKey: string | undefined,
): IStripeClient | null {
  if (explicitClient !== undefined) {
    return explicitClient;
  }
  return stripeSecretKey ? new StripeClient({ secretKey: stripeSecretKey }) : null;
}

/**
 * Pure hosted billing composition under `src/billing` (store, checkout/portal/promo service,
 * Stripe webhook ingestion, subscription cancellation hook, and post-delete cleanup worker).
 * Does not start background timers directly; `BillingServiceRegistrar` owns scheduling.
 */
export function bootstrapBillingRuntime(
  options: BootstrapBillingRuntimeOptions,
): BootstrappedBillingRuntime {
  const config = options.config ?? {};
  const planCatalog = options.planCatalog ?? parsePlanCatalogFromJson(config.planCatalogJson);
  const priceCatalog = options.priceCatalog ?? parseStripePriceMapFromJson(config.stripePriceMapJson);
  const stripe = resolveStripeClient(options.stripeClient, config.stripeSecretKey);

  const promoLimiter = new PromoRateLimiter(new PostgresRateLimitStore(options.db));
  const store = new PostgresBillingConsoleStore(options.db, planCatalog, promoLimiter);

  const billingService = new BillingService({
    store,
    stripe,
    priceCatalog,
    publicBaseUrl: options.publicBaseUrl,
    portalConfigurationId: config.stripePortalConfigurationId,
    portfolioStore: options.portfolioStore,
    runtimeStore: options.runtimeStore,
    now: options.now,
  });

  const webhookService = new StripeWebhookService({
    store,
    stripe,
    webhookSecret: config.stripeWebhookSecret,
    priceCatalog,
    now: options.now,
  });

  const webhookRouter = createStripeWebhookRouter(webhookService);
  const cancelActiveSubscriptionsForUser = createCancelActiveSubscriptionsForUser({
    db: options.db,
    stripe,
  });
  const cleanupWorker = stripe ? new BillingCleanup(options.db, stripe) : null;
  const cleanupScheduler = cleanupWorker
    ? new BillingCleanupScheduler({
        worker: cleanupWorker,
        intervalMs: config.cleanupIntervalMs,
        batchSize: config.cleanupBatchSize,
        now: options.now,
        reportError: options.reportCleanupError,
        onExpired: options.onExpiredCleanupJob,
      })
    : null;

  return {
    planCatalog,
    priceCatalog,
    stripe,
    store,
    billingService,
    webhookService,
    webhookRouter,
    cancelActiveSubscriptionsForUser,
    cleanupWorker,
    cleanupScheduler,
  };
}
