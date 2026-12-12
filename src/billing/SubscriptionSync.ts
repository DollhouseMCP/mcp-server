import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { withSystemContext } from '../database/admin.js';
import type { DatabaseInstance } from '../database/connection.js';
import type { DrizzleTx } from '../database/db-utils.js';
import { billingCustomers, subscriptions, subscriptionItems } from '../database/schema/billing.js';
import { requireSubscriptionCurrency } from './StripeClient.js';
import { lockBillingPrincipal, principalWhere } from './PostgresBilling.js';
import { isLiveSubscriptionStatus, type Principal, type Module, type Tier } from './model.js';

interface SubscriptionInput {
  stripeSubscriptionId: string;
  tier: Tier;
  billingInterval: 'month' | 'year';
  status: 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid' | 'paused';
  seatQuantity: number;
  currency: string;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  stripeUpdatedAt?: Date | null;
}
export interface VerifiedSubscriptionSnapshot {
  subscription: SubscriptionInput;
  items: { module: Module; stripeItemId: string; stripePriceId: string }[];
  fetchedAt: Date;
}

function inactiveBoundary(old: typeof subscriptions.$inferSelect | undefined, status: string, fetchedAt: Date): Date | null {
  if (!old || isLiveSubscriptionStatus(status)) return null;
  if (!isLiveSubscriptionStatus(old.status)) return old.inactiveSince;
  // Stripe can pause a card-based trial when it ends. Preserve its existing grace
  // contract separately from failed renewals, which require a terminal status.
  if (old.status === 'trialing' && status === 'paused') return fetchedAt;
  return ['canceled', 'unpaid', 'incomplete_expired'].includes(status) ? fetchedAt : null;
}

/** #3380 must re-fetch from Stripe BEFORE calling this trusted system-only writer.
 * Webhook event order is never used as authority; equal-time conflicting snapshots
 * require another fetch. No raw webhook payload is persisted here.
 */
export async function syncSubscription(db: DatabaseInstance, p: Principal, input: VerifiedSubscriptionSnapshot): Promise<'applied' | 'unchanged' | 'stale'> {
  return withSystemContext(db, tx => syncSubscriptionWithTx(tx, p, input));
}

/** Transaction-scoped variant for atomic composition inside `applyBillingEvent`. */
export async function syncSubscriptionWithTx(tx: DrizzleTx, p: Principal, input: VerifiedSubscriptionSnapshot): Promise<'applied' | 'unchanged' | 'stale'> {
  input = structuredClone(input);
  const projection = {
    stripeSubscriptionId: input.subscription.stripeSubscriptionId, tier: input.subscription.tier,
    billingInterval: input.subscription.billingInterval, status: input.subscription.status,
    seatQuantity: input.subscription.seatQuantity, currency: requireSubscriptionCurrency(input.subscription.currency),
    currentPeriodStart: input.subscription.currentPeriodStart ?? null, currentPeriodEnd: input.subscription.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: input.subscription.cancelAtPeriodEnd ?? false, stripeUpdatedAt: input.subscription.stripeUpdatedAt ?? null,
  };
  const ordered = [...input.items].sort((a,b) => a.module.localeCompare(b.module));
  if (new Set(ordered.map(i => i.module)).size !== ordered.length) throw new Error('Duplicate subscription module');
  const digest = createHash('sha256').update(JSON.stringify({ subscription: projection, items: ordered })).digest('hex');
  await lockBillingPrincipal(tx, p);
  const [customer] = await tx.select().from(billingCustomers).where(principalWhere(billingCustomers, p));
  if (!customer) throw new Error('Billing customer unavailable');
  const [old] = await tx.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId)).for('update');
  if (old && old.billingCustomerId !== customer.id) throw new Error('Subscription principal mismatch');
  if (old?.lastSyncedAt && input.fetchedAt < old.lastSyncedAt) return 'stale';
  if (old?.stripeUpdatedAt && input.subscription.stripeUpdatedAt && input.subscription.stripeUpdatedAt < old.stripeUpdatedAt) return 'stale';
  if (old?.lastSyncedAt?.getTime() === input.fetchedAt.getTime() && old.sourceDigest !== digest) throw new Error('Conflicting snapshot; refetch required');
  const inactiveSince = inactiveBoundary(old, projection.status, input.fetchedAt);
  // The Stripe digest excludes local timestamps. A replay can still repair an
  // inactiveSince stamped by an older build on the first failed renewal.
  if (old?.sourceDigest === digest) {
    await tx.update(subscriptions).set({ lastSyncedAt: input.fetchedAt, inactiveSince }).where(eq(subscriptions.id, old.id));
    return old.inactiveSince?.getTime() === inactiveSince?.getTime() ? 'unchanged' : 'applied';
  }
  const fields = { ...projection, lastSyncedAt: input.fetchedAt, sourceDigest: digest, inactiveSince };
  const [saved] = old ? await tx.update(subscriptions).set(fields).where(eq(subscriptions.id, old.id)).returning()
    : await tx.insert(subscriptions).values({ ...fields, billingCustomerId: customer.id }).returning();
  // Keep ended module rows: these stable boundaries anchor independent 30-day grace.
  const includedModules = ordered.map(item => sql`${item.module}`);
  const includedSql = sql.join(includedModules, sql`, `);
  const notIncluded = ordered.length ? sql`${subscriptionItems.module} NOT IN (${includedSql})` : undefined;
  await tx.update(subscriptionItems).set({ endedAt: sql`COALESCE(ended_at, ${input.fetchedAt.toISOString()}::timestamptz)` })
    .where(and(eq(subscriptionItems.subscriptionId, saved.id), notIncluded));
  await ordered.reduce<Promise<void>>(async (previous, item) => {
    await previous;
    await tx.insert(subscriptionItems).values({ subscriptionId: saved.id, ...item }).onConflictDoUpdate({
      target: [subscriptionItems.subscriptionId, subscriptionItems.module], set: { ...item, endedAt: null },
    });
  }, Promise.resolve());
  return 'applied';
}
