import { and, eq, sql } from 'drizzle-orm';
import { withSystemContext } from '../database/admin.js';
import type { DatabaseInstance } from '../database/connection.js';
import {
  entitlements, moduleEntitlements, promoCodes, promoRedemptions, supervisionUsageEvents, supervisionUsagePeriods,
} from '../database/schema/billing.js';
import { getErrorCode, type DrizzleTx } from '../database/db-utils.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import { lockBillingParent, principalWhere } from './PostgresBilling.js';
import {
  catalogDigest, principalKey, snapshotExpired, MODULES, REVERSE_TRIAL_CAMPAIGN_TAG,
  type PlanCatalog, type Principal,
} from './model.js';
import { currentUsagePeriod } from './creditWindow.js';
import type { WindowBounds } from './usagePeriod.js';
import {
  computeCreditBudget, computeCrossedThresholds, thresholdAlertId, validateCreditPrice, validateRequestedCredits,
  type Budget, type PeriodResolution, type PeriodUsage, type SpendInput, type SpendResult, type Threshold,
} from './creditSpend.js';

type ModuleRow = typeof moduleEntitlements.$inferSelect;
type Gateway = Pick<ModuleRow, 'sourceType'> & { sourceRef: string };
type ResolvedPeriod = Exclude<PeriodResolution, { kind: 'conflict' }>;
type Conflict = Extract<SpendResult, { status: 'conflict' }>;
type Refusal = Extract<SpendResult, { status: 'human_confirmation_required' }>;

function requirePaidGateway(modules: readonly ModuleRow[], now: Date): Gateway {
  if (modules.length !== MODULES.length || snapshotExpired(modules, now)) {
    throw new Error('Billing unavailable');
  }
  const gateway = modules.find(module => module.module === 'gateway');
  if (!gateway?.sourceRef || gateway.sourceType === 'free' || gateway.grantedTier === 'free'
    || !['active', 'trialing'].includes(gateway.status)) {
    throw new Error('Paid supervision unavailable');
  }
  return { sourceType: gateway.sourceType, sourceRef: gateway.sourceRef };
}

async function permitsCalendar(tx: DrizzleTx, p: Principal, gateway: Gateway): Promise<boolean> {
  if (gateway.sourceType !== 'trial') {
    return gateway.sourceType === 'promo' || gateway.sourceType === 'admin_comp';
  }
  const [trial] = await tx.select({ id: promoRedemptions.id }).from(promoRedemptions)
    .innerJoin(promoCodes, eq(promoCodes.id, promoRedemptions.promoCodeId))
    .where(and(
      principalWhere(promoRedemptions, p),
      eq(promoRedemptions.id, gateway.sourceRef),
      eq(promoCodes.campaignTag, REVERSE_TRIAL_CAMPAIGN_TAG),
    ));
  return Boolean(trial);
}

async function lockUsage(tx: DrizzleTx, p: Principal, key: string): Promise<void> {
  // Match billing_spend_credits' order and canonical UUIDs. Read only after both locks.
  const scope = principalKey(p).slice('billing:'.length);
  const periodKey = `billing:usage-period:${scope}`;
  const requestKey = `billing:usage:${scope}:${key}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${periodKey},0))`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey},0))`);
}

async function resolveSpendPeriod(
  tx: DrizzleTx, p: Principal, input: SpendInput, now: Date, calendarEligible: boolean,
): Promise<PeriodResolution> {
  // Search across all periods. A missing bucket must never turn a retry into new work.
  const [event] = await tx.select({
    periodStart: supervisionUsageEvents.periodStart,
    creditsDelta: supervisionUsageEvents.creditsDelta,
    eventKind: supervisionUsageEvents.eventKind,
    periodEnd: supervisionUsagePeriods.periodEnd,
    creditsUsed: supervisionUsagePeriods.creditsUsed,
  }).from(supervisionUsageEvents)
    .leftJoin(supervisionUsagePeriods, and(
      principalWhere(supervisionUsagePeriods, p),
      eq(supervisionUsagePeriods.periodStart, supervisionUsageEvents.periodStart),
    ))
    .where(and(principalWhere(supervisionUsageEvents, p), eq(supervisionUsageEvents.idempotencyKey, input.idempotencyKey)));
  if (!event) {
    return { kind: 'fresh', ...await currentUsagePeriod(tx, p, now, calendarEligible) };
  }
  if (!event.periodEnd || event.creditsUsed === null) {
    return { kind: 'conflict', reason: 'missing_period' };
  }
  if (event.creditsDelta !== input.credits || event.eventKind !== input.kind) {
    return { kind: 'conflict', reason: 'request_mismatch' };
  }
  return { kind: 'existing', start: event.periodStart, end: event.periodEnd, originalCredits: event.creditsDelta };
}

function conflict(reason: Conflict['reason']): Conflict {
  return { status: 'conflict', reason, replayed: false, creditsCharged: 0 };
}

async function measureCapacity(
  tx: DrizzleTx, p: Principal, period: WindowBounds, budget: Budget, credits: number,
): Promise<number | Refusal | Conflict> {
  const [row] = await tx.select({
    end: supervisionUsagePeriods.periodEnd,
    used: supervisionUsagePeriods.creditsUsed,
  }).from(supervisionUsagePeriods).where(and(
    principalWhere(supervisionUsagePeriods, p), eq(supervisionUsagePeriods.periodStart, period.start),
  ));
  if (row && row.end.getTime() !== period.end.getTime()) {
    return conflict('period_mismatch');
  }
  const creditsUsed = row?.used ?? 0;
  if (creditsUsed + credits > budget.totalCapCredits) {
    return {
      status: 'human_confirmation_required', replayed: false, creditsCharged: 0, ...budget,
      periodStart: period.start, periodEnd: period.end, creditsUsed,
    };
  }
  return creditsUsed;
}

async function debit(
  tx: DrizzleTx, p: Principal, input: SpendInput, period: ResolvedPeriod, budget: Budget,
): Promise<number | Refusal | Conflict> {
  try {
    // A failed statement rolls back to this savepoint before any diagnostic read.
    const [row] = await tx.transaction(sp => sp.execute(sql`SELECT public.billing_spend_credits(
      ${p.userId ?? null}::uuid, ${p.orgId ?? null}::uuid, ${input.idempotencyKey}::text,
      ${period.start.toISOString()}::timestamptz, ${period.end.toISOString()}::timestamptz,
      ${input.credits}::integer, ${input.kind}::text, ${budget.totalCapCredits}::integer
    ) AS used`));
    const used = row?.used;
    if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < input.credits) {
      throw new Error('Invalid credit ledger total');
    }
    return used;
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'PB009') {
      return conflict('period_mismatch');
    }
    if (code === 'PB008' && period.kind === 'fresh') {
      const measured = await measureCapacity(tx, p, period, budget, input.credits);
      if (typeof measured !== 'number') {
        return measured;
      }
      throw new Error('Unexplained credit refusal', { cause: error });
    }
    throw error;
  }
}

async function claimThresholds(
  tx: DrizzleTx, p: Principal, usage: PeriodUsage, crossed: readonly Threshold[], now: Date,
): Promise<readonly Threshold[]> {
  const claimed: Threshold[] = [];
  await visitSequentially(crossed.values(), async threshold => {
    const id = thresholdAlertId(p, usage.periodStart, threshold);
    const [marker] = await tx.execute(sql`
      INSERT INTO public.security_audit_events (id, event_type, metadata, occurred_at)
      VALUES (${id}::uuid, 'billing.supervision.threshold_crossed',
        jsonb_build_object('thresholdPercent', ${threshold}::integer), ${now.toISOString()}::timestamptz)
      ON CONFLICT (id) DO NOTHING RETURNING id`);
    if (marker) {
      claimed.push(threshold);
    }
  });
  return claimed;
}

async function spendInPeriod(
  tx: DrizzleTx, p: Principal, input: SpendInput, period: ResolvedPeriod, budget: Budget, now: Date,
): Promise<SpendResult> {
  const before = period.kind === 'fresh' ? await measureCapacity(tx, p, period, budget, input.credits) : undefined;
  if (typeof before === 'object') {
    return before;
  }
  const creditsUsed = await debit(tx, p, input, period, budget);
  if (typeof creditsUsed !== 'number') {
    return creditsUsed;
  }
  const usage = { periodStart: period.start, periodEnd: period.end, creditsUsed };
  if (period.kind === 'existing') {
    return { status: 'receipt', replayed: true, creditsCharged: 0, originalCredits: period.originalCredits, ...usage };
  }
  if (before === undefined || creditsUsed !== before + input.credits) {
    throw new Error('Unexpected credit ledger total');
  }
  const crossed = computeCrossedThresholds(before, creditsUsed, budget.includedCreditsMonthly);
  const thresholds = await claimThresholds(tx, p, usage, crossed, now);
  return { status: 'spent', replayed: false, creditsCharged: input.credits, ...budget, ...usage, thresholds };
}

function validateText(value: string, limit: number): void {
  // PostgreSQL char_length counts code points. Reject lossy UTF-8 conversions.
  if (typeof value !== 'string' || value.length === 0 || value.length > 2 * limit
    || value.includes('\0') || [...value].length > limit || Buffer.from(value).toString() !== value) {
    throw new Error('Invalid credit request');
  }
}

/** Only a fresh spend authorizes work. No entitlement UPDATE or general billing advisory lock here. */
export class UsageLedger {
  private readonly policyDigest: string;
  constructor(private readonly db: DatabaseInstance, catalog: PlanCatalog, private readonly creditPriceCents: number) {
    this.policyDigest = catalogDigest(catalog);
    validateCreditPrice(creditPriceCents);
  }

  async spend(principal: Principal, request: SpendInput, at = new Date()): Promise<SpendResult> {
    const p = { ...principal };
    const input = { ...request };
    const now = new Date(at);
    if ((p.userId !== undefined) === (p.orgId !== undefined)) {
      throw new Error('Exactly one billing principal is required');
    }
    principalKey(p);
    validateRequestedCredits(input.credits);
    validateText(input.idempotencyKey, 200);
    validateText(input.kind, 100);
    if (!Number.isFinite(now.getTime())) {
      throw new TypeError('Invalid billing time');
    }
    return withSystemContext(this.db, async tx => {
      await lockBillingParent(tx, p);
      const [snapshot] = await tx.select().from(entitlements).where(principalWhere(entitlements, p)).for('share');
      if (!snapshot || snapshot.dirty || snapshot.policyDigest !== this.policyDigest) {
        throw new Error('Billing unavailable');
      }
      const modules = await tx.select().from(moduleEntitlements).where(eq(moduleEntitlements.entitlementId, snapshot.id));
      const gateway = requirePaidGateway(modules, now);
      await lockUsage(tx, p, input.idempotencyKey);
      const calendarEligible = await permitsCalendar(tx, p, gateway);
      const period = await resolveSpendPeriod(tx, p, input, now, calendarEligible);
      if (period.kind === 'conflict') {
        return conflict(period.reason);
      }
      const { overLimitPolicy } = snapshot;
      if (overLimitPolicy !== 'metered_cap' && overLimitPolicy !== 'human_confirm_fallback') {
        throw new Error('Invalid credit policy');
      }
      const budget = computeCreditBudget({ ...snapshot, overLimitPolicy }, this.creditPriceCents);
      return spendInPeriod(tx, p, input, period, budget, now);
    });
  }
}
