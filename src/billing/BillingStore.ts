import { and, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import { withSystemContext } from '../database/admin.js';
import { getErrorCode, type DrizzleTx } from '../database/db-utils.js';
import { users } from '../database/schema/users.js';
import { measureElementStorageUsage, type ElementStorageUsage } from '../storage/ElementStorageUsageReporter.js';
import {
  billingCustomers,
  billingPlanWaitlist,
  billingWebhookEvents,
  promoRedemptions,
  subscriptions,
  supervisionUsagePeriods,
} from '../database/schema/billing.js';
import { normalizeWaitlistPlans, type WaitlistPlan } from './BillingDtos.js';
import type { UnmappedStripeSubscriptionState } from './BillingConfig.js';
import {
  PostgresBilling,
  PromoService,
  lockBillingPrincipal,
  principalWhere,
  type RedemptionLimiter,
} from './PostgresBilling.js';
import { syncSubscriptionWithTx, type VerifiedSubscriptionSnapshot } from './SubscriptionSync.js';
import { requireSubscriptionCurrency, StripeApiError } from './StripeClient.js';
import { currentUsagePeriod } from './creditWindow.js';
import { applyBillingEvent } from './WebhookLedger.js';
import { LIVE_SUBSCRIPTION_STATUSES, type Module, type PlanCatalog, type Principal, type Snapshot, type Tier } from './model.js';
import { appendSecurityAuditEventWithTx } from '../security/auditSink.js';

export const LIVE_CHECKOUT_BLOCKING_STATUSES = LIVE_SUBSCRIPTION_STATUSES;

export interface BillingSubscriptionSummary {
  readonly stripeSubscriptionId: string;
  readonly status: VerifiedSubscriptionSnapshot['subscription']['status'];
}

export interface BillingPlanDisplay {
  readonly hasCustomer: boolean;
  readonly subscriptionStatus: string | null;
  readonly waitlistPlans: readonly WaitlistPlan[];
}

export interface BillingWebhookIgnoredAudit {
  readonly reason: 'stripe_permanent_4xx';
  readonly httpStatus: number;
  readonly stripeCode?: string;
}

export interface BillingCustomerRecord {
  readonly id: string;
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly stripeCustomerId: string;
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
  readonly monthlySpendCapCurrency: string;
}

export interface BillingUserIdentity {
  readonly id: string;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly username: string;
}

export interface BillingCreditPeriodUsage {
  readonly creditsUsed: number;
  readonly periodStart: Date;
  readonly periodEnd: Date;
}

export interface BillingPromoRedemptionResult {
  readonly redemptionId: string;
  readonly tier: Tier;
  readonly modules: readonly Module[];
  readonly expiresAt: Date | null;
}

export interface BillingWebhookApplyInput {
  readonly eventId: string;
  readonly eventType: string;
  readonly stripeCustomerId: string | null;
  readonly fallbackUserId?: string | null;
  readonly verifiedSnapshot?: VerifiedSubscriptionSnapshot | null;
  readonly unmappedSubscription?: UnmappedStripeSubscriptionState | null;
  readonly ignoredAudit?: BillingWebhookIgnoredAudit;
  readonly now: Date;
}

export interface IBillingConsoleStore {
  readFreshSnapshot(userId: string, now?: Date): Promise<Snapshot | null>;
  reconcileUser(userId: string, now?: Date): Promise<Snapshot>;
  getPlanDisplay?(userId: string): Promise<BillingPlanDisplay>;
  findLiveSubscriptionByUserId(userId: string): Promise<BillingSubscriptionSummary | null>;
  getCustomerByUserId(userId: string): Promise<BillingCustomerRecord | null>;
  getCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomerRecord | null>;
  getUserIdentity(userId: string): Promise<BillingUserIdentity | null>;
  ensureBillingCustomerRecord(userId: string, stripeCustomerId: string): Promise<BillingCustomerRecord>;
  updateBillingPolicy(
    userId: string,
    policy: { readonly overLimitPolicy: Snapshot['overLimitPolicy']; readonly monthlySpendCapCents: number },
    now?: Date,
  ): Promise<{ readonly overLimitPolicy: Snapshot['overLimitPolicy']; readonly monthlySpendCapCents: number }>;
  redeemPromoCode(userId: string, code: string, now?: Date): Promise<BillingPromoRedemptionResult>;
  getCurrentCreditUsage(userId: string, now?: Date): Promise<BillingCreditPeriodUsage>;
  /** When supported, read both quota totals from the same owner-scoped query. */
  getUserPortfolioUsage?(userId: string): Promise<ElementStorageUsage>;
  getUserPortfolioStorageBytes(userId: string): Promise<number>;
  recordSecurityAuditEvent(event: {
    readonly eventType: string;
    readonly actorId?: string;
    readonly targetId?: string;
    readonly metadata: Record<string, unknown>;
    readonly occurredAt?: number;
  }): Promise<void>;
  hasWebhookEvent(stripeEventId: string): Promise<boolean>;
  applyStripeWebhookEvent(input: BillingWebhookApplyInput): Promise<'duplicate' | 'processed' | 'ignored'>;
  listWaitlistPlansByUser(userId: string): Promise<readonly WaitlistPlan[]>;
  joinPlanWaitlist(userId: string, plan: WaitlistPlan): Promise<readonly WaitlistPlan[]>;
}

const FALLBACK_USER_UUID_PATTERN = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function assertCatalogCurrency(value: unknown, expected: string): void {
  if (requireSubscriptionCurrency(value) !== expected) {
    throw new StripeApiError('Billing currency mismatch', 502, 'subscription_currency_mismatch');
  }
}

function toCustomerRecord(row: typeof billingCustomers.$inferSelect): BillingCustomerRecord {
  return {
    id: row.id,
    userId: row.userId,
    orgId: row.orgId,
    stripeCustomerId: row.stripeCustomerId,
    overLimitPolicy: row.overLimitPolicy as Snapshot['overLimitPolicy'],
    monthlySpendCapCents: row.monthlySpendCapCents,
    monthlySpendCapCurrency: row.monthlySpendCapCurrency,
  };
}

/**
 * Production PostgreSQL billing console store backed by Phase 1's `PostgresBilling`,
 * `PromoService`, `SubscriptionSync`, `WebhookLedger`, and `security_audit_events`.
 */
export class PostgresBillingConsoleStore implements IBillingConsoleStore {
  private readonly billing: PostgresBilling;
  private readonly promos: PromoService;
  private readonly currency: string;

  constructor(
    private readonly db: DatabaseInstance,
    catalog: PlanCatalog,
    promoLimiter: RedemptionLimiter,
  ) {
    this.billing = new PostgresBilling(db, catalog);
    this.promos = new PromoService(db, promoLimiter);
    this.currency = catalog.currency;
  }

  async readFreshSnapshot(userId: string, now = new Date()): Promise<Snapshot | null> {
    return this.billing.readFreshSnapshot({ userId }, now);
  }

  async reconcileUser(userId: string, now = new Date()): Promise<Snapshot> {
    const result = await this.billing.reconcile({ userId }, now);
    const { authzVersion: _version, ...snapshot } = result;
    return snapshot;
  }

  /** Read the console's display fields together. Never use this for checkout or admission. */
  async getPlanDisplay(userId: string): Promise<BillingPlanDisplay> {
    return withSystemContext(this.db, async tx => {
      // Anchor both optional relationships to the authenticated user. A user
      // without a billing customer can still have waitlist entries.
      const rows = await tx
        .select({
          customerId: billingCustomers.id,
          status: subscriptions.status,
          plan: billingPlanWaitlist.plan,
        })
        .from(users)
        .leftJoin(billingCustomers, eq(billingCustomers.userId, users.id))
        .leftJoin(subscriptions, and(
          eq(subscriptions.billingCustomerId, billingCustomers.id),
          inArray(subscriptions.status, [...LIVE_CHECKOUT_BLOCKING_STATUSES]),
        ))
        .leftJoin(billingPlanWaitlist, eq(billingPlanWaitlist.userId, users.id))
        .where(and(eq(users.id, userId), isNull(users.deletedAt)));
      return {
        hasCustomer: Boolean(rows[0]?.customerId),
        subscriptionStatus: rows.find(row => row.status === 'past_due')?.status ?? rows[0]?.status ?? null,
        waitlistPlans: normalizeWaitlistPlans(rows.map(row => row.plan)),
      };
    });
  }

  async findLiveSubscriptionByUserId(userId: string): Promise<BillingSubscriptionSummary | null> {
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select({
          stripeSubscriptionId: subscriptions.stripeSubscriptionId,
          status: subscriptions.status,
        })
        .from(subscriptions)
        .innerJoin(billingCustomers, eq(subscriptions.billingCustomerId, billingCustomers.id))
        .where(and(
          eq(billingCustomers.userId, userId),
          inArray(subscriptions.status, [...LIVE_CHECKOUT_BLOCKING_STATUSES]),
        ))
        .limit(1);
      if (!row) return null;
      return {
        stripeSubscriptionId: row.stripeSubscriptionId,
        status: row.status as VerifiedSubscriptionSnapshot['subscription']['status'],
      };
    });
  }

  async getCustomerByUserId(userId: string): Promise<BillingCustomerRecord | null> {
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.userId, userId));
      return row ? toCustomerRecord(row) : null;
    });
  }

  async getCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomerRecord | null> {
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.stripeCustomerId, stripeCustomerId));
      return row ? toCustomerRecord(row) : null;
    });
  }

  async getUserIdentity(userId: string): Promise<BillingUserIdentity | null> {
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select({
          id: users.id,
          email: users.email,
          displayName: users.displayName,
          username: users.username,
        })
        .from(users)
        .where(and(eq(users.id, userId), isNull(users.deletedAt)));
      return row ?? null;
    });
  }

  async ensureBillingCustomerRecord(userId: string, stripeCustomerId: string): Promise<BillingCustomerRecord> {
    return withSystemContext(this.db, async tx => {
      await lockBillingPrincipal(tx, { userId });
      const [existing] = await tx
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.userId, userId));
      if (existing) return toCustomerRecord(existing);

      await tx
        .insert(billingCustomers)
        .values({
          userId,
          stripeCustomerId,
          monthlySpendCapCurrency: this.currency,
        })
        .onConflictDoNothing();

      const [saved] = await tx
        .select()
        .from(billingCustomers)
        .where(eq(billingCustomers.userId, userId));
      if (!saved) throw new Error('Failed to create billing customer record');
      return toCustomerRecord(saved);
    });
  }

  async updateBillingPolicy(
    userId: string,
    policy: { readonly overLimitPolicy: Snapshot['overLimitPolicy']; readonly monthlySpendCapCents: number },
    now = new Date(),
  ): Promise<{ readonly overLimitPolicy: Snapshot['overLimitPolicy']; readonly monthlySpendCapCents: number }> {
    return withSystemContext(this.db, async tx => {
      await lockBillingPrincipal(tx, { userId });
      const [updated] = await tx
        .update(billingCustomers)
        .set({
          overLimitPolicy: policy.overLimitPolicy,
          monthlySpendCapCents: policy.monthlySpendCapCents,
          monthlySpendCapCurrency: this.currency,
        })
        .where(eq(billingCustomers.userId, userId))
        .returning();
      if (!updated) {
        throw new Error('Billing customer unavailable');
      }
      await this.billing.reconcileWithTx(tx, { userId }, now);
      await appendSecurityAuditEventWithTx(tx, {
        eventType: 'billing.policy.updated',
        actorId: userId,
        targetId: userId,
        metadata: {
          overLimitPolicy: policy.overLimitPolicy,
          monthlySpendCapCents: policy.monthlySpendCapCents,
        },
        occurredAt: now.getTime(),
      });
      return {
        overLimitPolicy: updated.overLimitPolicy as Snapshot['overLimitPolicy'],
        monthlySpendCapCents: updated.monthlySpendCapCents,
      };
    });
  }

  async redeemPromoCode(userId: string, code: string, now = new Date()): Promise<BillingPromoRedemptionResult> {
    const redemptionId = await this.promos.redeem({ userId }, code, false);
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select()
        .from(promoRedemptions)
        .where(and(eq(promoRedemptions.id, redemptionId), eq(promoRedemptions.userId, userId)));
      if (!row) throw new Error('Promo redemption record unavailable');
      await this.billing.reconcileWithTx(tx, { userId }, now);
      await appendSecurityAuditEventWithTx(tx, {
        eventType: 'billing.promo.redeemed',
        actorId: userId,
        targetId: userId,
        metadata: {
          redemptionId: row.id,
          grantedTier: row.grantedTier,
          grantedModules: row.grantedModules,
          grantExpiresAt: row.grantExpiresAt ? row.grantExpiresAt.toISOString() : null,
        },
        occurredAt: now.getTime(),
      });
      return {
        redemptionId: row.id,
        tier: row.grantedTier as Tier,
        modules: row.grantedModules as Module[],
        expiresAt: row.grantExpiresAt,
      };
    });
  }

  async getCurrentCreditUsage(userId: string, now = new Date()): Promise<BillingCreditPeriodUsage> {
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select({
          creditsUsed: supervisionUsagePeriods.creditsUsed,
          periodStart: supervisionUsagePeriods.periodStart,
          periodEnd: supervisionUsagePeriods.periodEnd,
        })
        .from(supervisionUsagePeriods)
        .where(and(
          principalWhere(supervisionUsagePeriods, { userId }),
          lte(supervisionUsagePeriods.periodStart, now),
          gt(supervisionUsagePeriods.periodEnd, now),
        ));
      if (row) {
        return row;
      }
      // A Free display can show a calendar placeholder. Admission verifies the grant independently.
      const { start, end } = await currentUsagePeriod(tx, { userId }, now, true);
      return { creditsUsed: 0, periodStart: start, periodEnd: end };
    });
  }

  getUserPortfolioUsage(userId: string): Promise<ElementStorageUsage> {
    // The storage-layer reporter is the single measurement shared with write admission.
    return withSystemContext(this.db, tx => measureElementStorageUsage(tx, userId));
  }

  async getUserPortfolioStorageBytes(userId: string): Promise<number> {
    return (await this.getUserPortfolioUsage(userId)).storageBytes;
  }

  async recordSecurityAuditEvent(event: {
    readonly eventType: string;
    readonly actorId?: string;
    readonly targetId?: string;
    readonly metadata: Record<string, unknown>;
    readonly occurredAt?: number;
  }): Promise<void> {
    await withSystemContext(this.db, tx => appendSecurityAuditEventWithTx(tx, event));
  }

  async hasWebhookEvent(stripeEventId: string): Promise<boolean> {
    return withSystemContext(this.db, async tx => {
      const [row] = await tx
        .select({ stripeEventId: billingWebhookEvents.stripeEventId })
        .from(billingWebhookEvents)
        .where(eq(billingWebhookEvents.stripeEventId, stripeEventId));
      return Boolean(row);
    });
  }

  async applyStripeWebhookEvent(
    input: BillingWebhookApplyInput,
  ): Promise<'duplicate' | 'processed' | 'ignored'> {
    return applyBillingEvent(
      this.db,
      { id: input.eventId, type: input.eventType },
      tx => this.applyWebhookEventWithTx(tx, input),
    );
  }

  private async applyWebhookEventWithTx(
    tx: DrizzleTx,
    input: BillingWebhookApplyInput,
  ): Promise<'processed' | 'ignored'> {
    const projection = input.verifiedSnapshot?.subscription ?? input.unmappedSubscription;
    if (projection) {
      assertCatalogCurrency(projection.currency, this.currency);
    }
    if (input.ignoredAudit) {
      await appendSecurityAuditEventWithTx(tx, {
        eventType: 'billing.webhook.ignored',
        actorId: 'stripe:webhook',
        metadata: {
          stripeEventId: input.eventId,
          stripeEventType: input.eventType,
          reason: input.ignoredAudit.reason,
          httpStatus: input.ignoredAudit.httpStatus,
          ...(input.ignoredAudit.stripeCode ? { stripeCode: input.ignoredAudit.stripeCode } : {}),
        },
        occurredAt: input.now.getTime(),
      });
      return 'ignored';
    }
    if (!input.stripeCustomerId) {
      return 'ignored';
    }
    if (!input.verifiedSnapshot) {
      return this.applyUnmappedSubscriptionEventWithTx(tx, input, input.stripeCustomerId);
    }
    const customer = await this.resolveOrBindWebhookCustomerWithTx(
      tx,
      input.stripeCustomerId,
      input.fallbackUserId,
    );
    if (!customer) {
      return 'ignored';
    }
    await this.syncAndAuditWebhookSnapshotWithTx(tx, customer, input, input.verifiedSnapshot, false);
    return 'processed';
  }

  private async applyUnmappedSubscriptionEventWithTx(
    tx: DrizzleTx,
    input: BillingWebhookApplyInput,
    stripeCustomerId: string,
  ): Promise<'processed' | 'ignored'> {
    if (!input.unmappedSubscription) {
      return 'ignored';
    }
    const [customer] = await tx
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.stripeCustomerId, stripeCustomerId));
    if (!customer) {
      return 'ignored';
    }
    // Only clear module coverage when this subscription was previously tracked for this customer.
    // Never-tracked Stripe products remain ignored and cannot invent paid grants.
    const [existingSub] = await tx
      .select()
      .from(subscriptions)
      .where(and(
        eq(subscriptions.stripeSubscriptionId, input.unmappedSubscription.stripeSubscriptionId),
        eq(subscriptions.billingCustomerId, customer.id),
      ));
    if (!existingSub) {
      return 'ignored';
    }
    const clearedSnapshot: VerifiedSubscriptionSnapshot = {
      subscription: {
        stripeSubscriptionId: existingSub.stripeSubscriptionId,
        tier: existingSub.tier as Tier,
        billingInterval: existingSub.billingInterval as 'month' | 'year',
        status: input.unmappedSubscription.status,
        seatQuantity: existingSub.seatQuantity,
        currency: input.unmappedSubscription.currency,
        currentPeriodStart: input.unmappedSubscription.currentPeriodStart,
        currentPeriodEnd: input.unmappedSubscription.currentPeriodEnd,
        cancelAtPeriodEnd: input.unmappedSubscription.cancelAtPeriodEnd,
        stripeUpdatedAt: null,
      },
      items: [],
      fetchedAt: input.now,
    };
    await this.syncAndAuditWebhookSnapshotWithTx(tx, customer, input, clearedSnapshot, true);
    return 'processed';
  }

  private async resolveOrBindWebhookCustomerWithTx(
    tx: DrizzleTx,
    stripeCustomerId: string,
    fallbackUserId?: string | null,
  ): Promise<typeof billingCustomers.$inferSelect | undefined> {
    const [existing] = await tx
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.stripeCustomerId, stripeCustomerId));
    if (existing) {
      return existing;
    }

    // On checkout.session.completed, if a customer row was not yet inserted locally,
    // safely bind it only when fallbackUserId references a live user with no customer row.
    if (!fallbackUserId || !FALLBACK_USER_UUID_PATTERN.test(fallbackUserId)) {
      return undefined;
    }
    const [liveUser] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, fallbackUserId), isNull(users.deletedAt)));
    if (!liveUser) {
      return undefined;
    }

    await lockBillingPrincipal(tx, { userId: liveUser.id });
    await tx
      .insert(billingCustomers)
      .values({
        userId: liveUser.id,
        stripeCustomerId,
        monthlySpendCapCurrency: this.currency,
      })
      .onConflictDoNothing();
    const [bound] = await tx
      .select()
      .from(billingCustomers)
      .where(eq(billingCustomers.stripeCustomerId, stripeCustomerId));
    return bound;
  }

  private async syncAndAuditWebhookSnapshotWithTx(
    tx: DrizzleTx,
    customer: typeof billingCustomers.$inferSelect,
    input: BillingWebhookApplyInput,
    snapshot: VerifiedSubscriptionSnapshot,
    unmappedPricesCleared: boolean,
  ): Promise<void> {
    const principal: Principal = customer.userId
      ? { userId: customer.userId }
      : { orgId: customer.orgId! };
    const syncOutcome = await syncSubscriptionWithTx(tx, principal, snapshot);
    await this.billing.reconcileWithTx(tx, principal, input.now);

    const metadata: Record<string, unknown> = {
      stripeEventId: input.eventId,
      stripeEventType: input.eventType,
      stripeSubscriptionId: snapshot.subscription.stripeSubscriptionId,
      subscriptionStatus: snapshot.subscription.status,
      tier: snapshot.subscription.tier,
      syncOutcome,
    };
    if (unmappedPricesCleared) {
      metadata.unmappedPricesCleared = true;
    }

    await appendSecurityAuditEventWithTx(tx, {
      eventType: 'billing.webhook.processed',
      actorId: 'stripe:webhook',
      targetId: customer.userId ?? customer.orgId ?? undefined,
      metadata,
      occurredAt: input.now.getTime(),
    });
  }

  async listWaitlistPlansByUser(userId: string): Promise<readonly WaitlistPlan[]> {
    return withSystemContext(this.db, async tx => {
      const rows = await tx
        .select({ plan: billingPlanWaitlist.plan })
        .from(billingPlanWaitlist)
        .where(eq(billingPlanWaitlist.userId, userId));
      return normalizeWaitlistPlans(rows.map(row => row.plan));
    });
  }

  async joinPlanWaitlist(userId: string, plan: WaitlistPlan): Promise<readonly WaitlistPlan[]> {
    return withSystemContext(this.db, async tx => {
      await lockBillingPrincipal(tx, { userId });
      await tx
        .insert(billingPlanWaitlist)
        .values({ userId, plan })
        .onConflictDoNothing({
          target: [billingPlanWaitlist.userId, billingPlanWaitlist.plan],
        });
      const rows = await tx
        .select({ plan: billingPlanWaitlist.plan })
        .from(billingPlanWaitlist)
        .where(eq(billingPlanWaitlist.userId, userId));
      return normalizeWaitlistPlans(rows.map(row => row.plan));
    });
  }
}

export function classifyPromoError(error: unknown): {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
} {
  if (error instanceof Error && error.message === 'Promo redemption rate limited') {
    return {
      status: 429,
      code: 'rate_limited',
      detail: 'Too many promo redemption attempts. Please wait a minute and try again.',
    };
  }
  if (error instanceof Error && error.message === 'Invalid promo code') {
    return {
      status: 400,
      code: 'invalid_promo_code',
      detail: 'Promo code is invalid.',
    };
  }
  const pgCode = getErrorCode(error);
  switch (pgCode) {
    case 'PB001':
      return { status: 400, code: 'promo_invalid', detail: 'Promo code is invalid or unavailable.' };
    case 'PB002':
      return { status: 400, code: 'promo_already_redeemed', detail: 'Promo code has already been redeemed for this account.' };
    case 'PB003':
      return { status: 400, code: 'promo_inactive', detail: 'Promo code is no longer active.' };
    case 'PB004':
      return { status: 400, code: 'promo_expired', detail: 'Promo code has expired.' };
    case 'PB005':
      return { status: 400, code: 'promo_exhausted', detail: 'Promo code has reached its redemption limit.' };
    case 'PB006':
      return { status: 400, code: 'promo_card_required', detail: 'A verified payment method is required for this promo code.' };
    default:
      return { status: 503, code: 'billing_unavailable', detail: 'Billing promo service is temporarily unavailable.' };
  }
}
