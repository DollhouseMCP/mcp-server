import type { Router } from 'express';
import type { DatabaseInstance } from '../../../database/connection.js';
import { PostgresRateLimitStore } from '../../../auth/embedded-as/storage/PostgresRateLimitStore.js';
import { PromoRateLimiter } from '../../../billing/PromoRateLimiter.js';
import {
  BillingCleanup,
  BillingCleanupScheduler,
} from '../../../billing/BillingCleanup.js';
import {
  StripeClient,
  createCancelActiveSubscriptionsForUser,
  type IStripeClient,
} from '../../../billing/StripeClient.js';
import {
  parsePlanCatalogFromJson,
  parseStripePriceMapFromJson,
} from '../../../billing/BillingConfig.js';
import type { ConsoleModuleDescriptor } from '../../platform/ConsolePlatformTypes.js';
import type { IPortfolioElementStore } from '../../stores/IPortfolioElementStore.js';
import type { IRuntimeSessionControlStore } from '../../services/runtime/IRuntimeSessionControlStore.js';
import { PostgresBillingConsoleStore } from './BillingStore.js';
import { createBillingConsoleModule } from './BillingConsoleModule.js';
import { StripeWebhookService } from './StripeWebhookService.js';
import { createStripeWebhookRouter } from './StripeWebhookRouter.js';

export interface BillingBootstrapConfig {
  readonly stripeSecretKey?: string;
  readonly stripeWebhookSecret?: string;
  readonly stripePortalConfigurationId?: string;
  readonly stripePriceMapJson?: string;
  readonly planCatalogJson?: string;
  readonly cleanupIntervalMs?: number;
  readonly cleanupBatchSize?: number;
}

export interface BootstrapBillingOptions {
  readonly db: DatabaseInstance;
  readonly publicBaseUrl: string;
  readonly config?: BillingBootstrapConfig;
  readonly portfolioStore?: IPortfolioElementStore | null;
  readonly runtimeStore?: IRuntimeSessionControlStore | null;
  readonly stripeClient?: IStripeClient | null;
  readonly now?: () => Date;
  readonly reportCleanupError?: (error: unknown) => void;
  readonly onExpiredCleanupJob?: (count: number) => void;
}

export interface BootstrappedBilling {
  readonly store: PostgresBillingConsoleStore;
  readonly module: ConsoleModuleDescriptor;
  readonly webhookService: StripeWebhookService;
  readonly webhookRouter: Router;
  readonly cancelActiveSubscriptionsForUser: (
    userId: string,
  ) => Promise<{ readonly canceledSubscriptionIds: readonly string[] }>;
  readonly cleanupScheduler: BillingCleanupScheduler | null;
}

function resolveStripeClient(
  explicitClient: IStripeClient | null | undefined,
  stripeSecretKey: string | undefined,
): IStripeClient | null {
  if (explicitClient !== undefined) {
    return explicitClient;
  }
  return stripeSecretKey ? new StripeClient({ secretKey: stripeSecretKey }) : null;
}

export function bootstrapBilling(options: BootstrapBillingOptions): BootstrappedBilling {
  const config = options.config ?? {};
  const planCatalog = parsePlanCatalogFromJson(config.planCatalogJson);
  const priceCatalog = parseStripePriceMapFromJson(config.stripePriceMapJson);

  const stripe = resolveStripeClient(options.stripeClient, config.stripeSecretKey);

  const promoLimiter = new PromoRateLimiter(new PostgresRateLimitStore(options.db));
  const store = new PostgresBillingConsoleStore(options.db, planCatalog, promoLimiter);

  const module = createBillingConsoleModule({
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
  const cleanupScheduler = stripe
    ? new BillingCleanupScheduler({
        worker: new BillingCleanup(options.db, stripe),
        intervalMs: config.cleanupIntervalMs,
        batchSize: config.cleanupBatchSize,
        now: options.now,
        reportError: options.reportCleanupError,
        onExpired: options.onExpiredCleanupJob,
      })
    : null;

  return {
    store,
    module,
    webhookService,
    webhookRouter,
    cancelActiveSubscriptionsForUser,
    cleanupScheduler,
  };
}
