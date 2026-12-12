import { isLiveSubscriptionStatus } from './model.js';

export interface WindowBounds {
  readonly start: Date;
  readonly end: Date;
}

export interface PeriodSource {
  readonly status: string;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly billingInterval: string;
}

function subscriptionWindow(row: PeriodSource, now: Date): WindowBounds | undefined {
  const { currentPeriodStart: start, currentPeriodEnd: end, billingInterval } = row;
  if (!isLiveSubscriptionStatus(row.status) || !start || !end) {
    return undefined;
  }
  if (!(start <= now && now < end)) {
    return undefined;
  }
  if (billingInterval !== 'month' && billingInterval !== 'year') {
    throw new Error('Invalid billing interval');
  }
  return usagePeriod(start, end, billingInterval, now);
}

/** Calendar months are reserved for independent grants and empty console previews. */
export function selectUsageWindow(rows: readonly PeriodSource[], now: Date, calendarEligible: boolean): WindowBounds {
  let selected: WindowBounds | undefined;
  for (const row of rows) {
    const current = subscriptionWindow(row, now);
    if (!current) {
      continue;
    }
    if (selected) {
      throw new Error('Ambiguous billing period');
    }
    selected = current;
  }
  if (selected) {
    return selected;
  }
  if (!calendarEligible || !Number.isFinite(now.getTime())) {
    throw new Error('Current billing period required');
  }
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

/** Keep the original UTC anniversary, clamping only the destination month. Thus
 * January 31 -> February 28/29 -> March 31, without cumulative calendar drift.
 */
function anniversary(anchor: Date, months: number): Date {
  const date = new Date(anchor);
  date.setUTCDate(1);
  date.setUTCMonth(anchor.getUTCMonth() + months);
  const endOfMonth = new Date(date);
  endOfMonth.setUTCMonth(date.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(anchor.getUTCDate(), endOfMonth.getUTCDate()));
  return date;
}

/** Monthly credits and spend caps reset monthly even when Stripe invoices yearly. */
export function usagePeriod(start: Date, end: Date, interval: 'month' | 'year', now: Date): WindowBounds {
  if (!(start <= now && now < end)) {
    throw new Error('Current billing period required');
  }
  if (interval === 'month') {
    return { start, end };
  }
  let offset = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + now.getUTCMonth() - start.getUTCMonth();
  if (anniversary(start, offset) > now) {
    offset--;
  }
  const next = anniversary(start, offset + 1);
  return { start: anniversary(start, offset), end: next < end ? next : end };
}

/**
 * Reconcile a desired half-open usage bucket `[start, end)` against existing buckets for
 * the same principal so transitions (such as a mid-month grant upgrading to a paid
 * subscription) never leave two overlapping buckets:
 * - If an existing bucket already covers `now`, continue charging into that active bucket.
 * - Otherwise clamp the new bucket's edges away from any adjacent/overlapping past or
 *   future buckets while keeping `now` strictly inside `[start, end)`.
 */
export function resolveNonOverlappingPeriod(
  desired: WindowBounds,
  existing: readonly { periodStart: Date; periodEnd: Date }[],
  now: Date,
): WindowBounds {
  if (!(desired.start <= now && now < desired.end)) {
    throw new Error('Current billing period required');
  }
  const active = existing.find(bucket => bucket.periodStart <= now && now < bucket.periodEnd);
  if (active) {
    return { start: active.periodStart, end: active.periodEnd };
  }
  let start = desired.start;
  let end = desired.end;
  for (const bucket of existing) {
    if (bucket.periodEnd <= now && bucket.periodEnd > start) {
      start = bucket.periodEnd;
    }
    if (bucket.periodStart > now && bucket.periodStart < end) {
      end = bucket.periodStart;
    }
  }
  if (!(start <= now && now < end)) {
    throw new Error('Overlapping usage period cannot be resolved');
  }
  return { start, end };
}
