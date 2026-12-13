import { and, eq, gt, lt } from 'drizzle-orm';
import type { DrizzleTx } from '../database/db-utils.js';
import { billingCustomers, subscriptions, supervisionUsagePeriods } from '../database/schema/billing.js';
import { principalWhere } from './PostgresBilling.js';
import type { Principal } from './model.js';
import { resolveNonOverlappingPeriod, selectUsageWindow, type WindowBounds } from './usagePeriod.js';

export async function currentUsagePeriod(
  tx: DrizzleTx, p: Principal, now: Date, calendarEligible: boolean,
): Promise<WindowBounds> {
  const rows = await tx.select({
    status: subscriptions.status,
    billingInterval: subscriptions.billingInterval,
    currentPeriodStart: subscriptions.currentPeriodStart,
    currentPeriodEnd: subscriptions.currentPeriodEnd,
  }).from(billingCustomers)
    .innerJoin(subscriptions, eq(subscriptions.billingCustomerId, billingCustomers.id))
    .where(principalWhere(billingCustomers, p));
  const desired = selectUsageWindow(rows, now, calendarEligible);
  const overlapping = await tx
    .select({ periodStart: supervisionUsagePeriods.periodStart, periodEnd: supervisionUsagePeriods.periodEnd })
    .from(supervisionUsagePeriods)
    .where(and(
      principalWhere(supervisionUsagePeriods, p),
      lt(supervisionUsagePeriods.periodStart, desired.end),
      gt(supervisionUsagePeriods.periodEnd, desired.start),
    ));
  return resolveNonOverlappingPeriod(desired, overlapping, now);
}
