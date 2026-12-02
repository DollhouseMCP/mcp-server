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
export function usagePeriod(start: Date, end: Date, interval: 'month' | 'year', now: Date): { start: Date; end: Date } {
  if (!(start <= now && now < end)) throw new Error('Current billing period required');
  if (interval === 'month') return { start, end };
  let offset = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + now.getUTCMonth() - start.getUTCMonth();
  if (anniversary(start, offset) > now) offset--;
  const next = anniversary(start, offset + 1);
  return { start: anniversary(start, offset), end: next < end ? next : end };
}
