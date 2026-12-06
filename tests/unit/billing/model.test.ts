import { describe, it, expect, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { deriveSnapshot, catalogDigest, ENTITLEMENT_POLICY_VERSION, isLiveSubscriptionStatus, LIVE_SUBSCRIPTION_STATUSES, DETERMINISTIC_GATEKEEPER, LocalEntitlements, principalKey,
  type PlanCatalog, type Grant, type Snapshot } from '../../../src/billing/model.js';
import { createEntitlementReader, EntitlementReader, type EntitlementStore } from '../../../src/billing/EntitlementReader.js';
import { generatePromoCode, hashPromoCode, normalizePromoCode } from '../../../src/billing/PostgresBilling.js';
import { PromoRateLimiter } from '../../../src/billing/PromoRateLimiter.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';

const limits = (n: number) => ({ maxElements: n, maxStorageBytes: n * 100, maxSessions: n, retentionDays: n, supervisionCreditsMonthly: n });
export const catalog: PlanCatalog = { currency: 'usd', tiers: {
  free: { ...limits(1), supervisionCreditsMonthly: 0 }, pro: limits(10), team: limits(20), business: limits(30), enterprise: limits(40),
} };
const now = new Date('2030-01-15T00:00:00Z');
const future = new Date('2030-02-01T00:00:00Z');
const p = { userId: '00000000-0000-4000-8000-000000000001' };
const grant = (overrides: Partial<Grant> = {}): Grant => ({ id: 'g', tier: 'pro', modules: ['dollhouse','gateway'], source: 'subscription', activeUntil: future, ...overrides });

describe('standalone entitlement derivation', () => {
  it('gives Free basic Dollhouse only, without paid supervision', () => {
    const result = deriveSnapshot(catalog, [], [], now);
    expect(result.effectiveTier).toBe('free');
    expect(result.modules.map(m => m.status)).toEqual(['active','inactive','inactive']);
    expect(result.supervisionCreditsMonthly).toBe(0);
  });
  it('supports trial, bundles, and maximum-coverage promo stacking without adding credits', () => {
    const result = deriveSnapshot(catalog, [grant({ source: 'trial' }), grant({ id: 'promo', source: 'promo', modules: ['adapters'] })], [], now);
    expect(result.modules.map(m => m.status)).toEqual(['trialing','trialing','active']);
    expect(result.supervisionCreditsMonthly).toBe(10);
    expect(deriveSnapshot(catalog, [grant(),grant({ source:'promo', tier:'enterprise' })],[],now).effectiveTier).toBe('pro');
  });
  it('an admin comp overrides only its modules; revocation immediately falls through', () => {
    const comp = grant({ id:'comp',source:'admin_comp', tier:'free', modules:['gateway'] });
    const active = deriveSnapshot(catalog,[grant(),comp],[],now);
    expect(active.modules[1].grantedTier).toBe('free');
    expect(active.modules[0].grantedTier).toBe('pro');
    expect(deriveSnapshot(catalog,[grant(),{...comp,revokedAt:now}],active.modules,now).modules[1].sourceType).toBe('subscription');
  });
  it('keeps the other module active and anchors independent read/export grace exactly once', () => {
    const ended = grant({ id:'ended', modules:['gateway'], endedAt: now });
    const result = deriveSnapshot(catalog,[ended,grant({ modules:['dollhouse'] })],[],now);
    expect(result.modules[1]).toMatchObject({status:'grace',graceUntil:new Date('2030-02-14T00:00:00Z')});
    expect(result.modules[0].status).toBe('active');
    const later = deriveSnapshot(catalog,[ended],result.modules,new Date('2030-02-13T00:00:00Z'));
    expect(later.modules[1].graceUntil).toEqual(result.modules[1].graceUntil);
    expect(deriveSnapshot(catalog,[ended],later.modules,new Date('2030-02-14T00:00:00Z')).modules[1].status).toBe('expired');
  });
  it('does not create subscription grace for expired/revoked promos or comps', () => {
    for (const source of ['promo','admin_comp'] as const) {
      expect(deriveSnapshot(catalog,[grant({source,activeUntil:now})],[],now).modules[1].status).toBe('inactive');
    }
  });
  it('validates explicit catalog prices/limits, spend-cap currency, and principal XOR', () => {
    expect(() => catalogDigest({...catalog,currency:'USD'})).toThrow();
    expect(() => catalogDigest({...catalog,tiers:{...catalog.tiers,free:limits(1)}})).toThrow();
    expect(() => deriveSnapshot(catalog, [], [], now, {
      overLimitPolicy: 'metered_cap',
      monthlySpendCapCents: 500,
      monthlySpendCapCurrency: 'eur',
    })).toThrow('Billing currency mismatch');
    expect(deriveSnapshot(catalog, [], [], now, {
      overLimitPolicy: 'metered_cap',
      monthlySpendCapCents: 500,
      monthlySpendCapCurrency: 'usd',
    }).monthlySpendCapCents).toBe(500);
    expect(() => principalKey({userId:p.userId,orgId:p.userId} as never)).toThrow();
    expect(() => principalKey({userId:'x'})).toThrow();
    expect(principalKey({userId:p.userId.toUpperCase()})).toBe(principalKey(p));
    expect(principalKey({orgId:'ABCDEF01-2345-4678-9ABC-DEF012345678'})).toBe('billing:org:abcdef01-2345-4678-9abc-def012345678');
  });
  it('projects the earliest item endedAt boundary onto active snapshots so runtime expiry trips on time', () => {
    const earlyEnd = new Date('2030-01-20T00:00:00Z');
    const result = deriveSnapshot(catalog, [grant({ modules: ['gateway'], activeUntil: future, endedAt: earlyEnd })], [], now);
    expect(result.modules[1]).toMatchObject({ status: 'active', activeUntil: earlyEnd });
    const unlimitedWithEarlyEnd = deriveSnapshot(catalog, [grant({ modules: ['gateway'], activeUntil: null, endedAt: earlyEnd })], [], now);
    expect(unlimitedWithEarlyEnd.modules[1]).toMatchObject({ status: 'active', activeUntil: earlyEnd });
  });
  it('local/file adapter is entirely independent of a database and Gatekeeper remains non-billable', () => {
    expect(new LocalEntitlements().read()).toMatchObject({status:'local',limits:'unlimited',gatekeeper:{required:true,unlimited:true,credits:0}});
    expect(Object.isFrozen(DETERMINISTIC_GATEKEEPER)).toBe(true);
    const forbidden=jest.fn<()=>EntitlementStore>(()=>{throw new Error('No DB in local mode');});
    expect(createEntitlementReader('file',forbidden).read(p)).toMatchObject({status:'local',limits:'unlimited'});
    expect(forbidden).not.toHaveBeenCalled();
  });
});

describe('entitlement policy version', () => {
  // Digest as computed before the policy version existed (policy version 1).
  const legacyDigest = (c: PlanCatalog) => createHash('sha256').update(JSON.stringify([c.currency,
    (['free', 'pro', 'team', 'business', 'enterprise'] as const).map(tier => [tier, c.tiers[tier].maxElements, c.tiers[tier].maxStorageBytes,
      c.tiers[tier].maxSessions, c.tiers[tier].retentionDays, c.tiers[tier].supervisionCreditsMonthly])])).digest('hex');

  it('folds the policy version into the digest so snapshots from older rules are never fresh', () => {
    expect(ENTITLEMENT_POLICY_VERSION).toBeGreaterThanOrEqual(2);
    expect(catalogDigest(catalog)).not.toBe(legacyDigest(catalog));
    expect(catalogDigest(catalog)).toBe(catalogDigest(structuredClone(catalog)));
    expect(deriveSnapshot(catalog, [], [], now).policyDigest).toBe(catalogDigest(catalog));
  });

  it('treats a snapshot persisted under the previous policy as stale and reconciles it on read', async () => {
    const stale = deriveSnapshot(catalog, [], [], now); // what the old rules persisted for a past_due subscriber (free)
    const fresh = deriveSnapshot(catalog, [grant()], [], now); // what the new rules derive
    let reconciled = false;
    const version = jest.fn<EntitlementStore['version']>().mockImplementation(async () => ({
      version: reconciled ? 2 : 1, dirty: false, policyDigest: reconciled ? catalogDigest(catalog) : legacyDigest(catalog),
    }));
    const store: EntitlementStore = {
      policyDigest: catalogDigest(catalog), version,
      snapshot: jest.fn<EntitlementStore['snapshot']>().mockImplementation(async () => (reconciled ? fresh : stale)),
    };
    const ensureSnapshot = jest.fn(async () => { reconciled = true; });

    // Without a reconcile hook, the legacy-digest row fails closed instead of serving the stale snapshot.
    const noHook = new EntitlementReader(store, () => now);
    expect(await noHook.read(p)).toMatchObject({ status: 'unavailable', paidModules: [] });
    expect(store.snapshot).not.toHaveBeenCalled();

    // With the hook, the stale row is reconciled once and paid access is restored.
    const reader = new EntitlementReader(store, () => now, { ensureSnapshot });
    const access = await reader.read(p);
    expect(ensureSnapshot).toHaveBeenCalledTimes(1);
    expect(access.status).toBe('available');
    expect(access.paidModules).toContain('gateway');
  });
});

describe('live subscription statuses (dunning)', () => {
  it('treats active, trialing and past_due as live and everything else as not live', () => {
    expect([...LIVE_SUBSCRIPTION_STATUSES]).toEqual(['active', 'trialing', 'past_due']);
    for (const status of ['active', 'trialing', 'past_due']) expect(isLiveSubscriptionStatus(status)).toBe(true);
    for (const status of ['canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused']) expect(isLiveSubscriptionStatus(status)).toBe(false);
  });
});

describe('runtime reader fail-safe', () => {
  function fixture(snapshot: Snapshot = deriveSnapshot(catalog,[grant()],[],now)) {
    const version = jest.fn<EntitlementStore['version']>().mockResolvedValue({version:1,dirty:false,policyDigest:catalogDigest(catalog)});
    const load = jest.fn<EntitlementStore['snapshot']>().mockResolvedValue(snapshot);
    let clock = now;
    const store = {policyDigest:catalogDigest(catalog),version,snapshot:load};
    return {version,load,reader:new EntitlementReader(store,()=>clock),advance:(date:Date)=>{clock=date;}};
  }
  it('checks the version every time and reuses only the matching snapshot', async () => {
    const f=fixture();
    expect((await f.reader.read(p)).paidModules).toContain('gateway');
    await f.reader.read(p);
    expect(f.version).toHaveBeenCalledTimes(2);expect(f.load).toHaveBeenCalledTimes(1);
    f.version.mockResolvedValue({version:2,dirty:false,policyDigest:catalogDigest(catalog)});
    await f.reader.read(p);expect(f.load).toHaveBeenCalledTimes(2);
  });
  it.each(['absent','dirty','catalog','outage','missing-snapshot'] as const)('fails paid access closed on %s without weakening Gatekeeper', async failure => {
    const f=fixture();await f.reader.read(p);
    if(failure==='absent')f.version.mockResolvedValue(null);
    if(failure==='dirty')f.version.mockResolvedValue({version:2,dirty:true,policyDigest:catalogDigest(catalog)});
    if(failure==='catalog')f.version.mockResolvedValue({version:2,dirty:false,policyDigest:'other'});
    if(failure==='outage')f.version.mockRejectedValue(new Error('database down'));
    if(failure==='missing-snapshot'){ f.version.mockResolvedValue({version:2,dirty:false,policyDigest:catalogDigest(catalog)});f.load.mockResolvedValue(null); }
    expect(await f.reader.read(p)).toMatchObject({status:'unavailable',paidModules:[],gatekeeper:DETERMINISTIC_GATEKEEPER});
  });
  it('expires paid access on the clock without needing a webhook or version bump', async () => {
    const f=fixture();await f.reader.read(p);f.advance(future);
    expect((await f.reader.read(p)).status).toBe('unavailable');
  });
});

describe('promo privacy and bounded guessing', () => {
  it('generates high entropy codes, retains only hash/prefix, and canonicalizes presentation', () => {
    const a=generatePromoCode(), b=generatePromoCode();
    expect(a.code).toHaveLength(40);expect(a.codeHash).toHaveLength(64);expect(a.code).not.toBe(b.code);
    expect(a.codePrefix).toHaveLength(6);
    expect(hashPromoCode('  '+a.code.toLowerCase().match(/.{1,8}/g)!.join('-')+'  ')).toBe(a.codeHash);
    expect(normalizePromoCode('a'.repeat(32))).toBe('A'.repeat(32));
    expect(normalizePromoCode('  abcd-efgh-ijkl-mnop-qrst-uvwx-yz23-4567  ')).toBe('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567');
    expect(()=>normalizePromoCode('A'.repeat(31))).toThrow('Invalid promo code');
    expect(()=>normalizePromoCode('EVENT-DEMO-2026')).toThrow('Invalid promo code');
    expect(()=>normalizePromoCode('../no')).toThrow();
  });
  it('limits attempts per principal, including failed guesses, and expires the bucket', async () => {
    let clock=Date.now();
    const limiter=new PromoRateLimiter(new InMemoryRateLimitStore(),()=>clock);
    for(let i=0;i<5;i++)expect(await limiter.consume(principalKey(p))).toBe(true);
    expect(await limiter.consume(principalKey(p))).toBe(false);
    expect(await limiter.consume(principalKey({orgId:p.userId}))).toBe(true);
    clock+=60_000;expect(await limiter.consume(principalKey(p))).toBe(true);
  });
});
