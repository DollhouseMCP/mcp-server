import { eq, sql } from 'drizzle-orm';
import type { DrizzleTx } from '../database/db-utils.js';
import { registerUserScopedPurgeHook } from '../database/userDataPurge.js';
import { billingCustomers, billingPlanWaitlist, entitlements, promoRedemptions, adminComps, supervisionUsageEvents, supervisionUsagePeriods } from '../database/schema/billing.js';

export const BILLING_USER_PURGE_HOOK_NAME = 'billing';

/** Billing tables directly deleted by {@link purgeBillingUserDataWithTx} for a deleted user. */
export const BILLING_USER_PURGE_TABLES: readonly string[] = [
  'billing_customers',
  'billing_plan_waitlist',
  'entitlements',
  'promo_redemptions',
  'admin_comps',
  'supervision_usage_events',
  'supervision_usage_periods',
];

/** Billing tables removed transitively via ON DELETE CASCADE from {@link BILLING_USER_PURGE_TABLES}. */
export const BILLING_USER_PURGE_VIA_PARENT_TABLES: readonly string[] = [
  'subscriptions',
  'subscription_items',
  'module_entitlements',
];

/**
 * Billing tables intentionally retained across individual user deletion:
 * - `organizations`: org principals survive individual member deletion.
 * - `promo_codes`: global hashed promo inventory without user PII.
 * - `billing_webhook_events`: payload-free global Stripe event idempotency ledger.
 * - `billing_cleanup_jobs`: Stripe-ID-only post-deletion cancellation queue (no user FK/PII).
 */
export const BILLING_USER_DELETE_RETAINED_TABLES: readonly string[] = [
  'organizations',
  'promo_codes',
  'billing_webhook_events',
  'billing_cleanup_jobs',
];

/** Capture Stripe retry work BEFORE hard deletion or tombstoning. No external API call
 * runs in this transaction. There are no invoice/tax records in this foundation;
 * the payload-free global webhook idempotency ledger remains retained.
 */
export async function purgeBillingUserDataWithTx(tx: DrizzleTx, userId: string): Promise<void> {
  await tx.execute(sql`INSERT INTO billing_cleanup_jobs (stripe_customer_id,stripe_subscription_ids)
    SELECT c.stripe_customer_id,COALESCE(array_agg(s.stripe_subscription_id) FILTER (WHERE s.id IS NOT NULL),ARRAY[]::text[])
    FROM billing_customers c LEFT JOIN subscriptions s ON s.billing_customer_id=c.id
    WHERE c.user_id=${userId}::uuid GROUP BY c.id
    ON CONFLICT (stripe_customer_id) DO NOTHING`);
  const limiterKey = `billing:user:${userId}`;
  await tx.execute(sql`DELETE FROM rate_limit_state WHERE scope='billing:promo' AND key=${limiterKey}`);
  await tx.execute(sql`SELECT set_config('app.billing_user_purge',${userId},true)`);
  await tx.delete(supervisionUsageEvents).where(eq(supervisionUsageEvents.userId, userId));
  await tx.execute(sql`SELECT set_config('app.billing_user_purge','',true)`);
  await tx.delete(supervisionUsagePeriods).where(eq(supervisionUsagePeriods.userId, userId));
  await tx.delete(promoRedemptions).where(eq(promoRedemptions.userId, userId));
  await tx.delete(adminComps).where(eq(adminComps.userId, userId));
  await tx.delete(entitlements).where(eq(entitlements.userId, userId));
  await tx.delete(billingPlanWaitlist).where(eq(billingPlanWaitlist.userId, userId));
  await tx.delete(billingCustomers).where(eq(billingCustomers.userId, userId));
}

/** Register the billing purge hook with `src/database/userDataPurge.ts` (idempotent). */
export function registerBillingUserPurgeHook(): void {
  registerUserScopedPurgeHook(BILLING_USER_PURGE_HOOK_NAME, purgeBillingUserDataWithTx);
}

registerBillingUserPurgeHook();
