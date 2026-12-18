import { describe, expect, it } from '@jest/globals';
import { deriveSnapshot, REVERSE_TRIAL_CAMPAIGN_TAG, type Grant, type PlanCatalog } from '../../../src/billing/model.js';
import { buildBillingSnapshotDto } from '../../../src/billing/BillingDtos.js';

const limits = (n: number) => ({ maxElements: n, maxStorageBytes: n * 100, maxSessions: n, retentionDays: n, supervisionCreditsMonthly: n });
const catalog: PlanCatalog = { currency: 'usd', tiers: {
  free: { ...limits(1), supervisionCreditsMonthly: 0 }, pro: limits(10), team: limits(20), business: limits(30), enterprise: limits(40),
} };
const now = new Date('2030-01-15T00:00:00Z');
const trialEnd = new Date('2030-01-29T00:00:00Z');
const DAY = 86_400_000;

const reverseTrial = (overrides: Partial<Grant> = {}): Grant => ({
  id: 'trial-redemption', tier: 'pro', modules: ['dollhouse', 'gateway'], source: 'trial', reverseTrial: true, activeUntil: trialEnd, ...overrides,
});
const subscription = (overrides: Partial<Grant> = {}): Grant => ({
  id: 'sub-item', tier: 'pro', modules: ['dollhouse', 'gateway'], source: 'subscription', activeUntil: new Date('2030-02-15T00:00:00Z'), ...overrides,
});
const usage = {
  elements: 0, storageBytes: 0, sessions: 0, supervisionCreditsUsed: 0,
  supervisionCreditsPeriodStart: new Date('2030-01-01T00:00:00Z'), supervisionCreditsPeriodEnd: new Date('2030-02-01T00:00:00Z'),
};
const dto = (snapshot: ReturnType<typeof deriveSnapshot>) =>
  buildBillingSnapshotDto({ snapshot, usage, portalAvailable: false, checkoutAvailable: true });

describe('self-signup reverse trial (#3406)', () => {
  it('shares the campaign tag the signup provisioner stamps on its promo code', () => {
    expect(REVERSE_TRIAL_CAMPAIGN_TAG).toBe('self_signup_reverse_trial');
  });

  it('is presented as a trial and drives the portal countdown DTO', () => {
    const snapshot = deriveSnapshot(catalog, [reverseTrial()], [], now);
    expect(snapshot.effectiveTier).toBe('pro');
    expect(snapshot.modules.map(m => [m.status, m.sourceType])).toEqual([['trialing', 'trial'], ['trialing', 'trial'], ['inactive', 'free']]);
    expect(dto(snapshot).trial).toEqual({ active: true, endsAt: trialEnd.toISOString() });
  });

  it('leaves an ordinary promo grant (no reverse-trial marker) as a promo, with no trial banner', () => {
    const snapshot = deriveSnapshot(catalog, [reverseTrial({ source: 'promo', reverseTrial: undefined })], [], now);
    expect(snapshot.modules[0]).toMatchObject({ status: 'active', sourceType: 'promo' });
    expect(dto(snapshot).trial).toEqual({ active: false, endsAt: null });
  });

  it('lets a paid subscription override the trial mid-trial regardless of grant id ordering', () => {
    for (const [trialId, subId] of [['a-trial', 'z-sub'], ['z-trial', 'a-sub']]) {
      const snapshot = deriveSnapshot(catalog, [reverseTrial({ id: trialId }), subscription({ id: subId })], [], now);
      expect(snapshot.modules[0]).toMatchObject({ status: 'active', sourceType: 'subscription', sourceRef: subId });
      expect(snapshot.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription', sourceRef: subId });
      expect(dto(snapshot).trial.active).toBe(false);
    }
  });

  it.each([true, false])('prefers paid coverage over a higher-tier trial (reverse trial = %s)', noCard => {
    const trial = reverseTrial({ id: 'a-trial', tier: 'enterprise', reverseTrial: noCard });
    const paid = subscription({ id: 'z-sub' });
    const snapshot = deriveSnapshot(catalog, [trial, paid], [], now);
    expect(snapshot.effectiveTier).toBe('pro');
    expect(snapshot.modules[0]).toMatchObject({ status: 'active', sourceType: 'subscription', sourceRef: paid.id });
    expect(dto(snapshot).trial).toEqual({ active: false, endsAt: null });
  });

  it('does not change how the trial stacks with an ordinary higher-tier promo', () => {
    const promo: Grant = { id: 'promo', tier: 'team', modules: ['dollhouse'], source: 'promo', activeUntil: trialEnd };
    const snapshot = deriveSnapshot(catalog, [reverseTrial(), promo], [], now);
    expect(snapshot.modules[0]).toMatchObject({ grantedTier: 'team', sourceType: 'promo', status: 'active' });
    expect(snapshot.modules[1]).toMatchObject({ grantedTier: 'pro', sourceType: 'trial', status: 'trialing' });
  });

  it('returns to Free on expiry with no read-only grace and no leftover trial state (no card, no charge)', () => {
    const during = deriveSnapshot(catalog, [reverseTrial()], [], new Date(trialEnd.getTime() - DAY));
    expect(during.modules[1].status).toBe('trialing');
    for (const at of [trialEnd, new Date(trialEnd.getTime() + DAY), new Date(trialEnd.getTime() + 45 * DAY)]) {
      const expired = deriveSnapshot(catalog, [reverseTrial()], during.modules, at);
      expect(expired.effectiveTier).toBe('free');
      expect(expired.supervisionCreditsMonthly).toBe(0);
      expect(expired.modules.map(m => [m.status, m.sourceType, m.graceUntil])).toEqual([
        ['active', 'free', null], ['inactive', 'free', null], ['inactive', 'free', null],
      ]);
      expect(dto(expired).trial).toEqual({ active: false, endsAt: null });
    }
  });

  it('a revoked reverse trial falls straight back to Free', () => {
    const snapshot = deriveSnapshot(catalog, [reverseTrial({ revokedAt: now })], [], now);
    expect(snapshot.effectiveTier).toBe('free');
    expect(dto(snapshot).trial.active).toBe(false);
  });

  it('an expired trial does not strip an active paid subscription', () => {
    const snapshot = deriveSnapshot(catalog, [reverseTrial({ activeUntil: now }), subscription()], [], now);
    expect(snapshot.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription' });
    expect(dto(snapshot).trial.active).toBe(false);
  });
});
