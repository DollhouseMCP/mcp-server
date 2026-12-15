/**
 * Canonical DI service identifiers for hosted billing services owned by `BillingServiceRegistrar`.
 *
 * Kept in a dependency-free leaf module so DI registrars, `src/billing`, `src/web-console`,
 * and `src/index.ts` can reference billing tokens without circular imports.
 */
export const BILLING_SERVICE_NAMES = {
  enabled: 'BillingEnabled',
  config: 'BillingConfig',
  planCatalog: 'BillingPlanCatalog',
  priceCatalog: 'BillingPriceCatalog',
  entitlementReader: 'BillingEntitlementReader',
  entitlementEnforcer: 'BillingEntitlementEnforcer',
  elementWriteAdmission: 'ElementWriteAdmission',
  stripeClient: 'StripeClient',
  store: 'BillingStore',
  service: 'BillingService',
  webhookService: 'StripeWebhookService',
  webhookRouter: 'StripeWebhookRouter',
  subscriptionCancellationHook: 'BillingSubscriptionCancellationHook',
  cleanupWorker: 'BillingCleanup',
  cleanupScheduler: 'BillingCleanupScheduler',
} as const;
