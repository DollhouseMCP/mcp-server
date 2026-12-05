import { resolveNonOverlappingPeriod, usagePeriod } from './usagePeriod.js';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { withSystemContext } from '../database/admin.js';
import type { DatabaseInstance } from '../database/connection.js';
import {
  billingCustomers,
  entitlements,
  subscriptions,
  moduleEntitlements,
  supervisionUsageEvents,
  supervisionUsagePeriods,
} from '../database/schema/billing.js';
import { getErrorCode } from '../database/db-utils.js';
import { lockBillingParent, principalWhere } from './PostgresBilling.js';
import { catalogDigest, snapshotExpired, MODULES, type PlanCatalog, type Principal } from './model.js';

function requirePaidGateway(modules: typeof moduleEntitlements.$inferSelect[], now: Date): void {
  if (modules.length !== MODULES.length || snapshotExpired(modules, now)) throw new Error('Billing unavailable');
  const gateway = modules.find(module => module.module === 'gateway');
  if (!gateway || gateway.grantedTier === 'free' || !['active', 'trialing'].includes(gateway.status)) throw new Error('Paid supervision unavailable');
}

/** No entitlement UPDATE occurs here. Pricing is supplied by the trusted catalog owner. */
export class UsageLedger {
  private readonly policyDigest: string;
  constructor(private readonly db: DatabaseInstance, catalog: PlanCatalog, private readonly creditPriceCents: number) {
    this.policyDigest = catalogDigest(catalog);
    if (!Number.isSafeInteger(creditPriceCents) || creditPriceCents < 1) throw new Error('Positive integer credit price required');
  }
  async spend(
    p: Principal,
    input: { idempotencyKey: string; credits: number; kind: string },
    now = new Date(),
  ): Promise<{ status: 'spent'; creditsUsed: number; replayed?: boolean } | { status: 'human_confirmation_required' }> {
    if (!Number.isSafeInteger(input.credits) || input.credits < 1 || input.credits > 2_147_483_647) throw new Error('Invalid credit amount');
    try {
      return await withSystemContext(this.db, async tx => {
        // Do not acquire the billing advisory lock on the usage hot path. Parent key
        // share prevents deletion; entitlement share prevents a concurrent policy change.
        await lockBillingParent(tx, p);
        const [snapshot] = await tx.select().from(entitlements).where(principalWhere(entitlements, p)).for('share');
        if (!snapshot || snapshot.dirty || snapshot.policyDigest !== this.policyDigest) throw new Error('Billing unavailable');
        const modules = await tx.select().from(moduleEntitlements).where(eq(moduleEntitlements.entitlementId, snapshot.id));
        requirePaidGateway(modules, now);
        const [customer] = await tx.select().from(billingCustomers).where(principalWhere(billingCustomers, p));
        const periods = customer ? await tx.select().from(subscriptions).where(eq(subscriptions.billingCustomerId, customer.id)) : [];
        const active = periods.filter(s => ['active', 'trialing'].includes(s.status) && s.currentPeriodStart && s.currentPeriodEnd && s.currentPeriodStart <= now && s.currentPeriodEnd > now);
        if (active.length > 1) throw new Error('Ambiguous billing period');
        const desired = active[0] ? usagePeriod(active[0].currentPeriodStart!, active[0].currentPeriodEnd!, active[0].billingInterval as 'month' | 'year', now)
          : { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
        const overlapping = await tx
          .select({ periodStart: supervisionUsagePeriods.periodStart, periodEnd: supervisionUsagePeriods.periodEnd })
          .from(supervisionUsagePeriods)
          .where(and(
            principalWhere(supervisionUsagePeriods, p),
            lt(supervisionUsagePeriods.periodStart, desired.end),
            gt(supervisionUsagePeriods.periodEnd, desired.start),
          ));
        const { start, end } = resolveNonOverlappingPeriod(desired, overlapping, now);
        const overage = snapshot.overLimitPolicy === 'metered_cap' ? Math.floor(snapshot.monthlySpendCapCents / this.creditPriceCents) : 0;
        const cap = Math.min(2_147_483_647, snapshot.supervisionCreditsMonthly + overage);
        const principalScope = p.userId ? `user:${p.userId}` : `org:${p.orgId!}`;
        const periodLockKey = `billing:usage-period:${principalScope}`;
        const idempotencyLockKey = `billing:usage:${principalScope}:${input.idempotencyKey}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${periodLockKey},0))`);
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${idempotencyLockKey},0))`);
        const existingEvent = await tx
          .select({ id: supervisionUsageEvents.id })
          .from(supervisionUsageEvents)
          .where(and(principalWhere(supervisionUsageEvents, p), eq(supervisionUsageEvents.idempotencyKey, input.idempotencyKey)))
          .limit(1);
        const [row] = await tx.execute(sql`SELECT public.billing_spend_credits(${p.userId ?? null}::uuid,${p.orgId ?? null}::uuid,${input.idempotencyKey},${start.toISOString()}::timestamptz,${end.toISOString()}::timestamptz,${input.credits},${input.kind},${cap}) AS used`);
        const creditsUsed = Number(row.used);
        return existingEvent.length > 0
          ? { status: 'spent' as const, creditsUsed, replayed: true }
          : { status: 'spent' as const, creditsUsed };
      });
    } catch (error) {
      if (getErrorCode(error) === 'PB008') return { status: 'human_confirmation_required' };
      throw error;
    }
  }
}
