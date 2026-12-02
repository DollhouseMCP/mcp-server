import { eq, sql } from 'drizzle-orm';
import { withSystemContext } from '../database/admin.js';
import type { DatabaseInstance } from '../database/connection.js';
import { billingCustomers, entitlements, subscriptions } from '../database/schema/billing.js';
import { getErrorCode } from '../database/db-utils.js';
import { lockBillingParent, principalWhere } from './PostgresBilling.js';
import { catalogDigest, type PlanCatalog, type Principal } from './model.js';

/** No entitlement UPDATE occurs here. Pricing is supplied by the trusted catalog owner. */
export class UsageLedger {
  private readonly policyDigest: string;
  constructor(private readonly db: DatabaseInstance, catalog: PlanCatalog, private readonly creditPriceCents: number) {
    this.policyDigest = catalogDigest(catalog);
    if (!Number.isSafeInteger(creditPriceCents) || creditPriceCents < 1) throw new Error('Positive integer credit price required');
  }
  async spend(p: Principal, input: { idempotencyKey: string; credits: number; kind: string }, now = new Date()): Promise<{ status: 'spent'; creditsUsed: number } | { status: 'human_confirmation_required' }> {
    if (!Number.isSafeInteger(input.credits) || input.credits < 1 || input.credits > 2_147_483_647) throw new Error('Invalid credit amount');
    try {
      return await withSystemContext(this.db, async tx => {
        // Do not acquire the billing advisory lock on the usage hot path. Parent key
        // share prevents deletion; entitlement share prevents a concurrent policy change.
        await lockBillingParent(tx, p);
        const [snapshot] = await tx.select().from(entitlements).where(principalWhere(entitlements, p)).for('share');
        if (!snapshot || snapshot.dirty || snapshot.policyDigest !== this.policyDigest) throw new Error('Billing unavailable');
        const modules = await tx.execute(sql`SELECT 1 FROM module_entitlements WHERE entitlement_id=${snapshot.id} AND module='gateway' AND status IN ('active','trialing') AND granted_tier<>'free' AND (active_until IS NULL OR active_until>${now.toISOString()}::timestamptz)`);
        if (modules.length !== 1) throw new Error('Paid supervision unavailable');
        const [customer] = await tx.select().from(billingCustomers).where(principalWhere(billingCustomers, p));
        const periods = customer ? await tx.select().from(subscriptions).where(eq(subscriptions.billingCustomerId, customer.id)) : [];
        const active = periods.filter(s => ['active','trialing'].includes(s.status) && s.currentPeriodStart && s.currentPeriodEnd && s.currentPeriodStart <= now && s.currentPeriodEnd > now);
        if (active.length > 1) throw new Error('Ambiguous billing period');
        const start = active[0]?.currentPeriodStart ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const end = active[0]?.currentPeriodEnd ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        const overage = snapshot.overLimitPolicy === 'metered_cap' ? Math.floor(snapshot.monthlySpendCapCents / this.creditPriceCents) : 0;
        const cap = Math.min(2_147_483_647, snapshot.supervisionCreditsMonthly + overage);
        const [row] = await tx.execute(sql`SELECT public.billing_spend_credits(${p.userId ?? null}::uuid,${p.orgId ?? null}::uuid,${input.idempotencyKey},${start.toISOString()}::timestamptz,${end.toISOString()}::timestamptz,${input.credits},${input.kind},${cap}) AS used`);
        return { status: 'spent' as const, creditsUsed: Number(row.used) };
      });
    } catch (error) {
      if (getErrorCode(error) === 'PB008') return { status: 'human_confirmation_required' };
      throw error;
    }
  }
}
