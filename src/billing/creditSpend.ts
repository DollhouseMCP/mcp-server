import { createHash } from 'node:crypto';
import { principalKey, type Principal, type Snapshot } from './model.js';
import type { WindowBounds } from './usagePeriod.js';

export interface SpendInput {
  readonly idempotencyKey: string;
  readonly credits: number;
  readonly kind: string;
}

export interface PeriodUsage {
  readonly periodStart: Date;
  readonly periodEnd: Date;
  readonly creditsUsed: number;
}

export type Threshold = 80 | 100;
export interface Budget {
  readonly includedCreditsMonthly: number;
  readonly totalCapCredits: number;
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
}

type ConflictReason = 'request_mismatch' | 'missing_period' | 'period_mismatch';

export type PeriodResolution =
  | (WindowBounds & { kind: 'fresh' })
  | (WindowBounds & { kind: 'existing'; originalCredits: number })
  | { kind: 'conflict'; reason: ConflictReason };

export type SpendResult =
  | (PeriodUsage & Budget & { status: 'spent'; replayed: false; creditsCharged: number; thresholds: readonly Threshold[] })
  | (PeriodUsage & { status: 'receipt'; replayed: true; creditsCharged: 0; originalCredits: number })
  | { status: 'conflict'; reason: ConflictReason; replayed: false; creditsCharged: 0 }
  | (PeriodUsage & Budget & { status: 'human_confirmation_required'; replayed: false; creditsCharged: 0 });

const MAX_CREDITS = 2_147_483_647;

export function validateRequestedCredits(credits: number): number {
  if (!Number.isSafeInteger(credits) || credits < 1 || credits > MAX_CREDITS) {
    throw new Error('Invalid credit amount');
  }
  return credits;
}

export function validateCreditPrice(priceCents: number): void {
  if (!Number.isSafeInteger(priceCents) || priceCents < 1) {
    throw new Error('Positive integer credit price required');
  }
}

export function computeCreditBudget(
  limits: Pick<Snapshot, 'supervisionCreditsMonthly' | 'overLimitPolicy' | 'monthlySpendCapCents'>,
  priceCents: number,
): Budget {
  validateCreditPrice(priceCents);
  const { supervisionCreditsMonthly: includedCreditsMonthly, overLimitPolicy, monthlySpendCapCents } = limits;
  const overage = overLimitPolicy === 'metered_cap' ? Math.floor(monthlySpendCapCents / priceCents) : 0;
  return {
    includedCreditsMonthly, overLimitPolicy, monthlySpendCapCents,
    totalCapCredits: Math.min(MAX_CREDITS, includedCreditsMonthly + overage),
  };
}

const THRESHOLDS: readonly Threshold[] = [80, 100];

export function computeCrossedThresholds(before: number, after: number, included: number): readonly Threshold[] {
  if (included <= 0) {
    return [];
  }
  return THRESHOLDS.filter(t => before * 100 < included * t && included * t <= after * 100);
}

export function thresholdAlertId(p: Principal, periodStart: Date, threshold: Threshold): string {
  const identity = ['billing.supervision.threshold.v1', principalKey(p), periodStart.toISOString(), threshold];
  const hex = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}
