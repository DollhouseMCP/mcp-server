import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, bigint, boolean, timestamp, check, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users.js';

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`NOW()`),
}, _t => [

]);

export const billingCustomers = pgTable('billing_customers', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  stripeCustomerId: text('stripe_customer_id').notNull(),
  overLimitPolicy: text('over_limit_policy').notNull().default(sql`'human_confirm_fallback'`),
  monthlySpendCapCents: integer('monthly_spend_cap_cents').notNull().default(sql`0`),
  monthlySpendCapCurrency: text('monthly_spend_cap_currency').notNull().default(sql`'usd'`),
}, t => [
  check('billing_customers_principal_xor_chk', sql`(user_id IS NOT NULL) <> (org_id IS NOT NULL)`),
  check('billing_customers_stripe_id_len_chk', sql`char_length(stripe_customer_id) BETWEEN 1 AND 255`),
  check('billing_customers_over_limit_policy_chk', sql`over_limit_policy IN ('metered_cap','human_confirm_fallback')`),
  check('billing_customers_spend_cap_cents_chk', sql`monthly_spend_cap_cents >= 0`),
  check('billing_customers_spend_cap_currency_chk', sql`monthly_spend_cap_currency ~ '^[a-z]{3}$'`),
  uniqueIndex('billing_customers_stripe_customer_id_uidx').on(t.stripeCustomerId),
  uniqueIndex('billing_customers_user_id_uidx').on(t.userId).where(sql`user_id IS NOT NULL`),
  uniqueIndex('billing_customers_org_id_uidx').on(t.orgId).where(sql`org_id IS NOT NULL`),
]);

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  billingCustomerId: uuid('billing_customer_id').notNull().references(() => billingCustomers.id, { onDelete: 'cascade' }),
  stripeSubscriptionId: text('stripe_subscription_id').notNull(),
  tier: text('tier').notNull(),
  billingInterval: text('billing_interval').notNull(),
  status: text('status').notNull(),
  seatQuantity: integer('seat_quantity').notNull(),
  currency: text('currency').notNull(),
  currentPeriodStart: timestamp('current_period_start', { withTimezone: true }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(sql`FALSE`),
  stripeUpdatedAt: timestamp('stripe_updated_at', { withTimezone: true }),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
  inactiveSince: timestamp('inactive_since', { withTimezone: true }),
  sourceDigest: text('source_digest'),
}, t => [
  check('subscriptions_tier_chk', sql`tier IN ('free','pro','team','business','enterprise')`),
  check('subscriptions_billing_interval_chk', sql`billing_interval IN ('month','year')`),
  check('subscriptions_status_chk', sql`status IN ('incomplete','incomplete_expired','trialing','active','past_due','canceled','unpaid','paused')`),
  check('subscriptions_seat_quantity_chk', sql`seat_quantity >= 1`),
  check('subscriptions_currency_chk', sql`currency ~ '^[a-z]{3}$'`),
  check('subscriptions_period_order_chk', sql`current_period_end IS NULL OR current_period_start IS NULL OR current_period_end > current_period_start`),
  check('subscriptions_source_digest_chk', sql`source_digest IS NULL OR source_digest ~ '^[a-f0-9]{64}$'`),
  uniqueIndex('subscriptions_stripe_subscription_id_uidx').on(t.stripeSubscriptionId),
  index('subscriptions_billing_customer_id_idx').on(t.billingCustomerId),
]);

export const subscriptionItems = pgTable('subscription_items', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  subscriptionId: uuid('subscription_id').notNull().references(() => subscriptions.id, { onDelete: 'cascade' }),
  module: text('module').notNull(),
  stripeItemId: text('stripe_item_id').notNull(),
  stripePriceId: text('stripe_price_id').notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
}, t => [
  check('subscription_items_module_chk', sql`module IN ('dollhouse','gateway','adapters')`),
  uniqueIndex('subscription_items_subscription_module_uidx').on(t.subscriptionId, t.module),
]);

export const entitlements = pgTable('entitlements', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  effectiveTier: text('effective_tier').notNull(),
  maxElements: integer('max_elements').notNull(),
  maxStorageBytes: bigint('max_storage_bytes', { mode: 'number' }).notNull(),
  maxSessions: integer('max_sessions').notNull(),
  retentionDays: integer('retention_days').notNull(),
  supervisionCreditsMonthly: integer('supervision_credits_monthly').notNull(),
  overLimitPolicy: text('over_limit_policy').notNull(),
  monthlySpendCapCents: integer('monthly_spend_cap_cents').notNull().default(sql`0`),
  currency: text('currency').notNull().default(sql`'usd'`),
  authzVersion: bigint('authz_version', { mode: 'number' }).notNull().default(sql`1`),
  reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
  dirty: boolean('dirty').notNull().default(sql`FALSE`),
  policyDigest: text('policy_digest').notNull(),
}, t => [
  check('entitlements_principal_xor_chk', sql`(user_id IS NOT NULL) <> (org_id IS NOT NULL)`),
  check('entitlements_effective_tier_chk', sql`effective_tier IN ('free','pro','team','business','enterprise')`),
  check('entitlements_over_limit_policy_chk', sql`over_limit_policy IN ('metered_cap','human_confirm_fallback')`),
  check('entitlements_currency_chk', sql`currency ~ '^[a-z]{3}$'`),
  check('entitlements_authz_version_chk', sql`authz_version >= 1`),
  check('entitlements_policy_digest_chk', sql`policy_digest ~ '^[a-f0-9]{64}$'`),
  check('entitlements_max_elements_chk', sql`max_elements >= 0`),
  check('entitlements_max_storage_bytes_chk', sql`max_storage_bytes >= 0`),
  check('entitlements_max_sessions_chk', sql`max_sessions >= 0`),
  check('entitlements_retention_days_chk', sql`retention_days >= 0`),
  check('entitlements_supervision_credits_chk', sql`supervision_credits_monthly >= 0`),
  check('entitlements_spend_cap_cents_chk', sql`monthly_spend_cap_cents >= 0`),
  uniqueIndex('entitlements_user_id_uidx').on(t.userId).where(sql`user_id IS NOT NULL`),
  uniqueIndex('entitlements_org_id_uidx').on(t.orgId).where(sql`org_id IS NOT NULL`),
]);

export const moduleEntitlements = pgTable('module_entitlements', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  entitlementId: uuid('entitlement_id').notNull().references(() => entitlements.id, { onDelete: 'cascade' }),
  module: text('module').notNull(),
  status: text('status').notNull(),
  sourceType: text('source_type').notNull(),
  sourceRef: text('source_ref'),
  grantedTier: text('granted_tier').notNull(),
  activeUntil: timestamp('active_until', { withTimezone: true }),
  graceUntil: timestamp('grace_until', { withTimezone: true }),
}, t => [
  check('module_entitlements_module_chk', sql`module IN ('dollhouse','gateway','adapters')`),
  check('module_entitlements_status_chk', sql`status IN ('inactive','trialing','active','grace','expired')`),
  check('module_entitlements_source_type_chk', sql`source_type IN ('free','trial','subscription','promo','admin_comp')`),
  check('module_entitlements_granted_tier_chk', sql`granted_tier IN ('free','pro','team','business','enterprise')`),
  uniqueIndex('module_entitlements_entitlement_module_uidx').on(t.entitlementId, t.module),
]);

export const adminComps = pgTable('admin_comps', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  tier: text('tier').notNull(),
  modules: text('modules').array().notNull(),
  grantedBy: uuid('granted_by').notNull(),
  reason: text('reason').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: uuid('revoked_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`NOW()`),
}, t => [
  check('admin_comps_principal_xor_chk', sql`(user_id IS NOT NULL) <> (org_id IS NOT NULL)`),
  check('admin_comps_tier_chk', sql`tier IN ('free','pro','team','business','enterprise')`),
  check('admin_comps_modules_chk', sql`cardinality(modules) BETWEEN 1 AND 3 AND modules <@ ARRAY['dollhouse','gateway','adapters']::text[] AND array_position(modules,NULL) IS NULL`),
  check('admin_comps_reason_len_chk', sql`char_length(reason) BETWEEN 1 AND 2000`),
  check('admin_comps_revocation_pair_chk', sql`(revoked_at IS NULL) = (revoked_by IS NULL)`),
  index('admin_comps_user_id_idx').on(t.userId).where(sql`user_id IS NOT NULL`),
  index('admin_comps_org_id_idx').on(t.orgId).where(sql`org_id IS NOT NULL`),
]);

export const promoCodes = pgTable('promo_codes', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  codeHash: text('code_hash').notNull(),
  codePrefix: text('code_prefix').notNull(),
  tier: text('tier').notNull(),
  modules: text('modules').array().notNull(),
  durationDays: integer('duration_days'),
  requiresCard: boolean('requires_card').notNull().default(sql`FALSE`),
  maxRedemptions: integer('max_redemptions'),
  redemptionsCount: integer('redemptions_count').notNull().default(sql`0`),
  campaignTag: text('campaign_tag'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  active: boolean('active').notNull().default(sql`TRUE`),
}, t => [
  check('promo_codes_code_hash_chk', sql`code_hash ~ '^[a-f0-9]{64}$'`),
  check('promo_codes_code_prefix_chk', sql`code_prefix ~ '^[A-Z0-9]{6}$'`),
  check('promo_codes_tier_chk', sql`tier IN ('free','pro','team','business','enterprise')`),
  check('promo_codes_modules_chk', sql`cardinality(modules) BETWEEN 1 AND 3 AND modules <@ ARRAY['dollhouse','gateway','adapters']::text[] AND array_position(modules,NULL) IS NULL`),
  check('promo_codes_duration_days_chk', sql`duration_days IS NULL OR duration_days > 0`),
  check('promo_codes_max_redemptions_chk', sql`max_redemptions IS NULL OR max_redemptions > 0`),
  check('promo_codes_redemptions_count_chk', sql`redemptions_count >= 0`),
  uniqueIndex('promo_codes_code_hash_uidx').on(t.codeHash),
]);

export const promoRedemptions = pgTable('promo_redemptions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  promoCodeId: uuid('promo_code_id').notNull().references(() => promoCodes.id),
  redeemedAt: timestamp('redeemed_at', { withTimezone: true }).notNull().default(sql`NOW()`),
  grantExpiresAt: timestamp('grant_expires_at', { withTimezone: true }),
  grantedTier: text('granted_tier').notNull(),
  grantedModules: text('granted_modules').array().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, t => [
  check('promo_redemptions_principal_xor_chk', sql`(user_id IS NOT NULL) <> (org_id IS NOT NULL)`),
  check('promo_redemptions_granted_tier_chk', sql`granted_tier IN ('free','pro','team','business','enterprise')`),
  check('promo_redemptions_granted_modules_chk', sql`cardinality(granted_modules) BETWEEN 1 AND 3 AND granted_modules <@ ARRAY['dollhouse','gateway','adapters']::text[] AND array_position(granted_modules,NULL) IS NULL`),
  uniqueIndex('promo_redemptions_code_user_uidx').on(t.promoCodeId, t.userId).where(sql`user_id IS NOT NULL`),
  uniqueIndex('promo_redemptions_code_org_uidx').on(t.promoCodeId, t.orgId).where(sql`org_id IS NOT NULL`),
  index('promo_redemptions_user_id_idx').on(t.userId).where(sql`user_id IS NOT NULL`),
  index('promo_redemptions_org_id_idx').on(t.orgId).where(sql`org_id IS NOT NULL`),
]);

export const billingWebhookEvents = pgTable('billing_webhook_events', {
  stripeEventId: text('stripe_event_id').primaryKey(),
  eventType: text('event_type').notNull(),
  status: text('status').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().default(sql`NOW()`),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  errorMessage: text('error_message'),
}, _t => [
  check('billing_webhook_events_status_chk', sql`status IN ('received','processed','ignored','failed')`),
]);

export const supervisionUsageEvents = pgTable('supervision_usage_events', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  idempotencyKey: text('idempotency_key').notNull(),
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
  creditsDelta: integer('credits_delta').notNull(),
  eventKind: text('event_kind').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`NOW()`),
}, t => [
  check('supervision_usage_events_principal_xor_chk', sql`(user_id IS NOT NULL) <> (org_id IS NOT NULL)`),
  check('supervision_usage_events_credits_delta_chk', sql`credits_delta > 0`),
  check('supervision_usage_events_idempotency_key_len_chk', sql`char_length(idempotency_key) BETWEEN 1 AND 200`),
  check('supervision_usage_events_event_kind_len_chk', sql`char_length(event_kind) BETWEEN 1 AND 100`),
  uniqueIndex('supervision_usage_events_user_idempotency_key_uidx').on(t.userId, t.idempotencyKey).where(sql`user_id IS NOT NULL`),
  uniqueIndex('supervision_usage_events_org_idempotency_key_uidx').on(t.orgId, t.idempotencyKey).where(sql`org_id IS NOT NULL`),
]);

export const supervisionUsagePeriods = pgTable('supervision_usage_periods', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
  periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
  creditsUsed: integer('credits_used').notNull().default(sql`0`),
  overageCreditsReported: integer('overage_credits_reported').notNull().default(sql`0`),
  stripeMeterIdempotencyKey: text('stripe_meter_idempotency_key'),
}, t => [
  check('supervision_usage_periods_principal_xor_chk', sql`(user_id IS NOT NULL) <> (org_id IS NOT NULL)`),
  check('supervision_usage_periods_period_order_chk', sql`period_end > period_start`),
  check('supervision_usage_periods_credits_used_chk', sql`credits_used >= 0`),
  check('supervision_usage_periods_overage_reported_chk', sql`overage_credits_reported >= 0`),
  check('supervision_usage_periods_overage_le_used_chk', sql`overage_credits_reported <= credits_used`),
  uniqueIndex('supervision_usage_periods_user_period_start_uidx').on(t.userId, t.periodStart).where(sql`user_id IS NOT NULL`),
  uniqueIndex('supervision_usage_periods_org_period_start_uidx').on(t.orgId, t.periodStart).where(sql`org_id IS NOT NULL`),
]);

export const billingCleanupJobs = pgTable('billing_cleanup_jobs', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  stripeCustomerId: text('stripe_customer_id').notNull(),
  stripeSubscriptionIds: text('stripe_subscription_ids').array().notNull(),
  attempts: integer('attempts').notNull().default(sql`0`),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().default(sql`NOW()`),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  leaseId: uuid('lease_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull().default(sql`NOW() + INTERVAL '30 days'`),
}, t => [
  check('billing_cleanup_jobs_attempts_chk', sql`attempts >= 0`),
  uniqueIndex('billing_cleanup_jobs_stripe_customer_id_uidx').on(t.stripeCustomerId),
]);

export const billingPlanWaitlist = pgTable('billing_plan_waitlist', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  plan: text('plan').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`NOW()`),
}, t => [
  check('billing_plan_waitlist_plan_chk', sql`plan IN ('team','business','enterprise')`),
  uniqueIndex('billing_plan_waitlist_user_plan_uidx').on(t.userId, t.plan),
  index('billing_plan_waitlist_plan_created_at_idx').on(t.plan, t.createdAt),
]);
