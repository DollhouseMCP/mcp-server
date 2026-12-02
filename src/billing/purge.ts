import { eq, sql } from 'drizzle-orm';
import type { DrizzleTx } from '../database/db-utils.js';
import { billingCustomers, entitlements, promoRedemptions, adminComps, supervisionUsageEvents, supervisionUsagePeriods } from '../database/schema/billing.js';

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
  await tx.delete(billingCustomers).where(eq(billingCustomers.userId, userId));
}
