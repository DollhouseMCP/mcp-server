import { createHash } from 'node:crypto';

export const MODULES = ['dollhouse', 'gateway', 'adapters'] as const;
export const TIERS = ['free', 'pro', 'team', 'business', 'enterprise'] as const;
export type Module = typeof MODULES[number];
export type Tier = typeof TIERS[number];
export type Principal = { userId: string; orgId?: never } | { orgId: string; userId?: never };
export interface Limits {
  /** Null means portfolio writes are limited by storage bytes alone. */
  maxElements: number | null;
  maxStorageBytes: number; maxSessions: number;
  retentionDays: number; supervisionCreditsMonthly: number;
}
export interface PlanCatalog { currency: string; tiers: Record<Tier, Limits> }
/** `promo_codes.campaign_tag` of the no-card reverse trial that self-serve signup grants. */
export const REVERSE_TRIAL_CAMPAIGN_TAG = 'self_signup_reverse_trial';
export interface Grant {
  id: string; tier: Tier; modules: readonly Module[];
  source: 'trial' | 'subscription' | 'promo' | 'admin_comp';
  activeUntil: Date | null; endedAt?: Date | null; revokedAt?: Date | null;
  /**
   * No-card reverse trial (a time-boxed promo grant, `REVERSE_TRIAL_CAMPAIGN_TAG`). It is
   * presented as a trial (status `trialing`, source `trial`) but keeps `source: 'promo'` for
   * ranking and expiry: a paid subscription still outranks it, stacking with other promos is
   * unchanged, and its expiry returns to Free with no read-only grace (no charge was ever made).
   */
  reverseTrial?: boolean;
}
export interface ModuleSnapshot {
  module: Module; status: 'inactive' | 'trialing' | 'active' | 'grace' | 'expired';
  sourceType: 'free' | Grant['source']; sourceRef: string | null; grantedTier: Tier;
  activeUntil: Date | null; graceUntil: Date | null;
}
export interface Snapshot extends Limits {
  effectiveTier: Tier; currency: string; policyDigest: string;
  overLimitPolicy: 'metered_cap' | 'human_confirm_fallback'; monthlySpendCapCents: number;
  modules: ModuleSnapshot[];
}
export const DETERMINISTIC_GATEKEEPER = Object.freeze({ required: true, unlimited: true, credits: 0 });
const DAY = 86_400_000;

/**
 * Stripe subscription statuses that keep paid entitlements live. `past_due` is
 * included on purpose: a failed renewal enters Stripe Smart Retries (dunning)
 * and the subscriber must keep access while it runs. Read-only grace starts
 * only when Stripe moves the subscription to canceled / unpaid /
 * incomplete_expired. Access stays bounded by the Stripe `currentPeriodEnd`.
 */
export const LIVE_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'past_due'] as const;
export function isLiveSubscriptionStatus(status: string): boolean {
  return (LIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);
}

export function principalKey(principal: Principal): string {
  const { userId, orgId } = principal;
  if (Boolean(userId) === Boolean(orgId)) throw new Error('Exactly one billing principal is required');
  const id = userId ?? orgId;
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id!)) throw new Error('Invalid billing principal');
  return `billing:${userId ? 'user' : 'org'}:${id!.toLowerCase()}`;
}

/**
 * Version of the rules that turn grants/subscriptions into an entitlement snapshot. It is folded
 * into `catalogDigest`, so bumping it makes every persisted snapshot derived under older rules
 * stale: readers reject it and reconcile it lazily, with no manual database step.
 * Bump it whenever `deriveSnapshot`/grant-mapping semantics change for already-persisted state.
 *   1 - original rules (a past_due subscription dropped to read-only grace immediately)
 *   2 - past_due is a live status during Stripe dunning (#3405)
 */
export const ENTITLEMENT_POLICY_VERSION = 2;

export function catalogDigest(catalog: PlanCatalog): string {
  if (!/^[a-z]{3}$/.test(catalog.currency)) throw new Error('Invalid billing currency');
  const canonical = TIERS.map(tier => {
    const limits = catalog.tiers[tier];
    const values = ['maxElements', 'maxStorageBytes', 'maxSessions', 'retentionDays', 'supervisionCreditsMonthly'] as const;
    return [tier, ...values.map(key => {
      const value = limits?.[key];
      if (value === null && key === 'maxElements') return null;
      const max = key === 'maxStorageBytes' ? Number.MAX_SAFE_INTEGER : 2_147_483_647;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
        throw new Error('Invalid billing limits');
      }
      return value;
    })];
  });
  if (catalog.tiers.free.supervisionCreditsMonthly !== 0) throw new Error('Free plan cannot grant paid supervision');
  return createHash('sha256').update(JSON.stringify([ENTITLEMENT_POLICY_VERSION, catalog.currency, canonical])).digest('hex');
}

function rank(grant: Grant): number {
  const source = { admin_comp: 4, subscription: 3, trial: 3, promo: 2 }[grant.source];
  return source * 10 + TIERS.indexOf(grant.tier);
}

function activeGrant(grant: Grant, now: Date): boolean {
  return !grant.revokedAt && (!grant.endedAt || grant.endedAt > now)
    && (!grant.activeUntil || grant.activeUntil > now);
}

function graceSnapshot(module: Module, relevant: readonly Grant[], old: ModuleSnapshot | undefined, now: Date): ModuleSnapshot | null {
  // Only paid/trial subscription loss grants read/export grace. Revoked comps and
  // promos do not create grace, and repeated reconciliation never moves its anchor.
  const ended = relevant.filter(g => ['subscription', 'trial'].includes(g.source))
    .map(g => ({ g, end: g.endedAt ?? g.activeUntil }))
    .filter((x): x is { g: Grant; end: Date } => x.end !== null && x.end <= now)
    .sort((a, b) => b.end.getTime() - a.end.getTime())[0];
  const graceUntil = ended ? new Date(ended.end.getTime() + 30 * DAY) : old?.graceUntil;
  if (!graceUntil || graceUntil <= now) return null;
  return {
    module, status: 'grace', sourceType: ended?.g.source ?? old!.sourceType,
    sourceRef: ended?.g.id ?? old!.sourceRef, grantedTier: ended?.g.tier ?? old!.grantedTier,
    activeUntil: ended?.end ?? old!.activeUntil, graceUntil,
  };
}

function earliestEnd(activeUntil: Date | null, endedAt?: Date | null): Date | null {
  if (!activeUntil) return endedAt ?? null;
  if (!endedAt) return activeUntil;
  return endedAt < activeUntil ? endedAt : activeUntil;
}

function deriveModule(module: Module, grants: readonly Grant[], previous: readonly ModuleSnapshot[], now: Date): ModuleSnapshot {
  const relevant = grants.filter(g => g.modules.includes(module));
  const active = relevant.filter(g => activeGrant(g, now))
    .sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id))[0];
  if (active) return {
    module, status: active.source === 'trial' || active.reverseTrial ? 'trialing' : 'active',
    sourceType: active.reverseTrial ? 'trial' : active.source,
    sourceRef: active.id, grantedTier: active.tier, activeUntil: earliestEnd(active.activeUntil, active.endedAt), graceUntil: null,
  };
  const old = previous.find(m => m.module === module);
  const grace = graceSnapshot(module, relevant, old, now);
  if (grace) return grace;
  const hasEnded = relevant.some(g => ['subscription', 'trial'].includes(g.source)
    && (g.endedAt ?? g.activeUntil) !== null && (g.endedAt ?? g.activeUntil)! <= now) || Boolean(old?.graceUntil);
  const inactiveStatus = hasEnded ? 'expired' : 'inactive';
  return { module, status: module === 'dollhouse' ? 'active' : inactiveStatus,
    sourceType: 'free', sourceRef: null, grantedTier: 'free', activeUntil: null, graceUntil: null };
}

export interface SpendBudget {
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
  readonly monthlySpendCapCurrency?: string;
}

const DEFAULT_BUDGET: SpendBudget = Object.freeze({
  overLimitPolicy: 'human_confirm_fallback', monthlySpendCapCents: 0,
});

/** Pure derivation. Stacking is maximum coverage/limits, never additive credits or time. */
export function deriveSnapshot(
  catalog: PlanCatalog, grants: readonly Grant[], previous: readonly ModuleSnapshot[], now: Date,
  budget: SpendBudget = DEFAULT_BUDGET,
): Snapshot {
  const policyDigest = catalogDigest(catalog);
  if (!Number.isSafeInteger(budget.monthlySpendCapCents) || budget.monthlySpendCapCents < 0) throw new Error('Invalid spend cap');
  if (budget.monthlySpendCapCurrency !== undefined && budget.monthlySpendCapCurrency !== catalog.currency) {
    throw new Error('Billing currency mismatch');
  }
  const modules = MODULES.map(module => deriveModule(module, grants, previous, now));
  const tiers = modules.filter(m => ['active', 'trialing'].includes(m.status)).map(m => m.grantedTier);
  const effectiveTier = TIERS[Math.max(0, ...tiers.map(t => TIERS.indexOf(t)))];
  return {
    ...catalog.tiers[effectiveTier],
    overLimitPolicy: budget.overLimitPolicy,
    monthlySpendCapCents: budget.monthlySpendCapCents,
    effectiveTier,
    currency: catalog.currency,
    policyDigest,
    modules,
  };
}

/** Limits can depend on any module's grant, not only the module executing a call. */
export function snapshotExpired(modules: readonly { status: string; activeUntil: Date | null; graceUntil: Date | null }[], now: Date): boolean {
  return modules.some(module => Boolean(module.activeUntil && module.status !== 'grace' && module.activeUntil <= now)
    || Boolean(module.graceUntil && module.graceUntil <= now));
}

export interface RuntimeAccess {
  status: 'available' | 'unavailable' | 'local';
  paidModules: readonly Module[]; readExportModules: readonly Module[];
  limits: Limits | 'unlimited'; gatekeeper: typeof DETERMINISTIC_GATEKEEPER;
  effectiveTier?: Tier;
  modules?: readonly ModuleSnapshot[];
  overLimitPolicy?: Snapshot['overLimitPolicy'];
  monthlySpendCapCents?: number;
  currency?: string;
}
export const unavailableAccess = (): RuntimeAccess => ({ status: 'unavailable', paidModules: [], readExportModules: [],
  limits: { maxElements: 0, maxStorageBytes: 0, maxSessions: 0, retentionDays: 0, supervisionCreditsMonthly: 0 },
  gatekeeper: DETERMINISTIC_GATEKEEPER });

/** Local/file mode has no database handle, network lookup or billing dependency. */
export class LocalEntitlements {
  read(_principal?: Principal): RuntimeAccess { return { status: 'local', paidModules: [...MODULES], readExportModules: [...MODULES],
    limits: 'unlimited', gatekeeper: DETERMINISTIC_GATEKEEPER }; }
}
