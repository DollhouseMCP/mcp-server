import { describe, expect, it } from '@jest/globals';
import { resolveNonOverlappingPeriod, selectUsageWindow, usagePeriod } from '../../../src/billing/usagePeriod.js';

const start = new Date('2032-01-31T12:34:56.789Z');
const end = new Date('2033-01-31T12:34:56.789Z');

describe('monthly allowances within yearly Stripe periods', () => {
  it.each([
    ['2032-02-29T12:34:56.788Z', '2032-01-31T12:34:56.789Z', '2032-02-29T12:34:56.789Z'],
    ['2032-02-29T12:34:56.789Z', '2032-02-29T12:34:56.789Z', '2032-03-31T12:34:56.789Z'],
    ['2032-03-31T12:34:56.789Z', '2032-03-31T12:34:56.789Z', '2032-04-30T12:34:56.789Z'],
    ['2033-01-30T12:34:56.789Z', '2032-12-31T12:34:56.789Z', '2033-01-31T12:34:56.789Z'],
  ])('anchors %s without month-end or leap-day drift', (now, first, last) => {
    expect(usagePeriod(start, end, 'year', new Date(now))).toEqual({ start: new Date(first), end: new Date(last) });
  });
  it('retains exact monthly Stripe boundaries and clamps the final partial yearly month', () => {
    expect(usagePeriod(start, end, 'month', start)).toEqual({ start, end });
    const partialEnd = new Date('2032-03-15T12:34:56.789Z');
    expect(usagePeriod(start, partialEnd, 'year', new Date('2032-03-01'))).toEqual({ start: new Date('2032-02-29T12:34:56.789Z'), end: partialEnd });
  });
  it('refuses dates outside the verified period', () => {
    expect(() => usagePeriod(start, end, 'year', new Date(start.getTime() - 1))).toThrow();
    expect(() => usagePeriod(start, end, 'year', end)).toThrow();
  });
});

describe('non-overlapping period transitions', () => {
  const jan1 = new Date('2030-01-01T00:00:00Z');
  const jan15 = new Date('2030-01-15T12:00:00Z');
  const jan16 = new Date('2030-01-16T00:00:00Z');
  const feb1 = new Date('2030-02-01T00:00:00Z');
  const feb15 = new Date('2030-02-15T12:00:00Z');
  const mar15 = new Date('2030-03-15T12:00:00Z');

  it('reuses an active calendar-month grant bucket when upgrading to a paid subscription mid-month', () => {
    const resolved = resolveNonOverlappingPeriod(
      { start: jan15, end: feb15 },
      [{ periodStart: jan1, periodEnd: feb1 }],
      jan16,
    );
    expect(resolved).toEqual({ start: jan1, end: feb1 });
  });

  it('clamps the subsequent Stripe bucket start after the prior grant bucket ends so buckets stay adjacent', () => {
    const resolved = resolveNonOverlappingPeriod(
      { start: jan15, end: feb15 },
      [{ periodStart: jan1, periodEnd: feb1 }],
      feb1,
    );
    expect(resolved).toEqual({ start: feb1, end: feb15 });
  });

  it('preserves clean adjacent cycles once past the transition boundary', () => {
    const resolved = resolveNonOverlappingPeriod(
      { start: feb15, end: mar15 },
      [{ periodStart: jan1, periodEnd: feb1 }, { periodStart: feb1, periodEnd: feb15 }],
      feb15,
    );
    expect(resolved).toEqual({ start: feb15, end: mar15 });
  });

  it('clamps the right edge if a future bucket already exists', () => {
    const resolved = resolveNonOverlappingPeriod(
      { start: jan1, end: feb1 },
      [{ periodStart: jan15, periodEnd: feb15 }],
      new Date('2030-01-10T00:00:00Z'),
    );
    expect(resolved).toEqual({ start: jan1, end: jan15 });
  });
});

describe('verified usage window selection', () => {
  const row = { status: 'active', billingInterval: 'year', currentPeriodStart: start, currentPeriodEnd: end };
  it.each(['active', 'trialing', 'past_due'])('uses the original anniversary for %s', status => {
    const rows = [{ ...row, status }];
    expect(selectUsageWindow(rows, start, false)).toEqual(usagePeriod(start, end, 'year', start));
    expect(() => selectUsageWindow(rows, end, false)).toThrow('Current billing period required');
    expect(() => selectUsageWindow(rows, new Date(start.getTime() - 1), false)).toThrow('Current billing period required');
  });

  it.each(['paused', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired'])('excludes %s', status => {
    const rows = [{ ...row, status }];
    expect(() => selectUsageWindow(rows, start, false)).toThrow('Current billing period required');
    expect(selectUsageWindow(rows, start, true)).toEqual({ start: new Date('2032-01-01Z'), end: new Date('2032-02-01Z') });
  });

  it.each([
    { currentPeriodStart: null }, { currentPeriodEnd: null }, { currentPeriodStart: new Date(Number.NaN) },
    { currentPeriodEnd: start }, { billingInterval: 'week' },
  ])('refuses an unverified subscription window %j', overrides => {
    expect(() => selectUsageWindow([{ ...row, ...overrides }], start, false)).toThrow();
  });

  it('never guesses between current subscriptions, even for a preview', () => {
    expect(() => selectUsageWindow([row, { ...row, status: 'past_due' }], start, true)).toThrow('Ambiguous');
    expect(() => selectUsageWindow([], start, false)).toThrow('Current billing period required');
  });
});
