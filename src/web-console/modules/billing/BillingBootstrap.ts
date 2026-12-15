import type { Router } from 'express';
import type { DatabaseInstance } from '../../../database/connection.js';
import type { BillingCleanupScheduler } from '../../../billing/BillingCleanup.js';
import type { IStripeClient } from '../../../billing/StripeClient.js';
import {
  bootstrapBillingRuntime,
  type BillingBootstrapConfig,
  type BillingSubscriptionCancellationHook,
} from '../../../billing/BillingBootstrap.js';
import type { PostgresBillingConsoleStore } from '../../../billing/BillingStore.js';
import type { StripeWebhookService } from '../../../billing/StripeWebhookService.js';
import type { ConsoleModuleDescriptor } from '../../platform/ConsolePlatformTypes.js';
import type { IPortfolioElementStore } from '../../stores/IPortfolioElementStore.js';
import type { IRuntimeSessionControlStore } from '../../services/runtime/IRuntimeSessionControlStore.js';
import { createBillingConsoleModule } from './BillingConsoleModule.js';

export type { BillingBootstrapConfig, BillingSubscriptionCancellationHook };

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
  readonly cancelActiveSubscriptionsForUser: BillingSubscriptionCancellationHook;
  readonly cleanupScheduler: BillingCleanupScheduler | null;
}

export function bootstrapBilling(options: BootstrapBillingOptions): BootstrappedBilling {
  const runtime = bootstrapBillingRuntime({
    db: options.db,
    publicBaseUrl: options.publicBaseUrl,
    config: options.config,
    portfolioStore: options.portfolioStore,
    runtimeStore: options.runtimeStore,
    stripeClient: options.stripeClient,
    now: options.now,
    reportCleanupError: options.reportCleanupError,
    onExpiredCleanupJob: options.onExpiredCleanupJob,
  });

  const module = createBillingConsoleModule({ service: runtime.billingService });

  return {
    store: runtime.store,
    module,
    webhookService: runtime.webhookService,
    webhookRouter: runtime.webhookRouter,
    cancelActiveSubscriptionsForUser: runtime.cancelActiveSubscriptionsForUser,
    cleanupScheduler: runtime.cleanupScheduler,
  };
}
