import {
  catalogDigest,
  MODULES,
  TIERS,
  type Module,
  type PlanCatalog,
  type Tier,
} from './model.js';
import { requireSubscriptionCurrency, type StripeSubscription } from './StripeClient.js';
import type { VerifiedSubscriptionSnapshot } from './SubscriptionSync.js';

export type CheckoutPlan = 'pro' | 'team' | 'business';
export type BillingInterval = 'month' | 'year';

export const CHECKOUT_PLANS: readonly CheckoutPlan[] = ['pro', 'team', 'business'] as const;
export const BILLING_INTERVALS: readonly BillingInterval[] = ['month', 'year'] as const;

const SUBSCRIPTION_STATUSES = new Set([
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
] as const);

type DbSubscriptionStatus = VerifiedSubscriptionSnapshot['subscription']['status'];

/**
 * Default commercial plan catalog. Free through Business use fixed storage
 * allowances. Enterprise limits and other plan settings may be configured.
 */
export const DEFAULT_BILLING_PLAN_CATALOG: PlanCatalog = Object.freeze({
  currency: 'usd',
  tiers: Object.freeze({
    free: Object.freeze({
      maxElements: null,
      maxStorageBytes: 50 * 1024 * 1024,
      maxSessions: 2,
      retentionDays: 7,
      supervisionCreditsMonthly: 0,
    }),
    pro: Object.freeze({
      maxElements: null,
      maxStorageBytes: 1024 * 1024 * 1024,
      maxSessions: 5,
      retentionDays: 30,
      supervisionCreditsMonthly: 0,
    }),
    team: Object.freeze({
      maxElements: null,
      maxStorageBytes: 10 * 1024 * 1024 * 1024,
      maxSessions: 10,
      retentionDays: 30,
      supervisionCreditsMonthly: 3_000,
    }),
    business: Object.freeze({
      maxElements: null,
      maxStorageBytes: 10 * 1024 * 1024 * 1024,
      maxSessions: 25,
      retentionDays: 90,
      supervisionCreditsMonthly: 5_000,
    }),
    enterprise: Object.freeze({
      maxElements: null,
      maxStorageBytes: 500 * 1024 * 1024 * 1024,
      maxSessions: 1_000,
      retentionDays: 90,
      supervisionCreditsMonthly: 5_000,
    }),
  }),
});

export interface BillingPriceEntry {
  readonly stripePriceId: string;
  readonly tier: Tier;
  readonly interval: BillingInterval;
  readonly modules: readonly Module[];
}

export interface BillingPriceCatalog {
  readonly entries: readonly BillingPriceEntry[];
}

export const EMPTY_BILLING_PRICE_CATALOG: BillingPriceCatalog = Object.freeze({ entries: [] });

export function parsePlanCatalogFromJson(rawJson: string | undefined): PlanCatalog {
  if (!rawJson || rawJson.trim() === '') return DEFAULT_BILLING_PLAN_CATALOG;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('DOLLHOUSE_BILLING_PLAN_CATALOG must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('DOLLHOUSE_BILLING_PLAN_CATALOG must be a JSON object');
  }
  const candidate = parsed as PlanCatalog;
  catalogDigest(candidate);
  for (const tier of TIERS) {
    if (tier === 'enterprise') continue;
    const { maxElements, maxStorageBytes } = DEFAULT_BILLING_PLAN_CATALOG.tiers[tier];
    candidate.tiers[tier] = { ...candidate.tiers[tier], maxElements, maxStorageBytes };
  }
  return candidate;
}

const STRIPE_PRICE_ID_PATTERN = /^price_\w{1,200}$/;

function parsePriceMapModules(rawModules: string | undefined, key: string): Module[] {
  const moduleNames = rawModules ? rawModules.split('+').filter(Boolean) : ['dollhouse'];
  if (moduleNames.length === 0) {
    throw new Error(`Missing modules in price map key "${key}"`);
  }
  const modules: Module[] = [];
  for (const mod of moduleNames) {
    if (!MODULES.includes(mod as Module)) {
      throw new Error(`Invalid module "${mod}" in price map key "${key}"`);
    }
    if (!modules.includes(mod as Module)) {
      modules.push(mod as Module);
    }
  }
  return modules;
}

function parseStripePriceEntry(key: string, value: unknown): BillingPriceEntry {
  if (typeof value !== 'string' || !STRIPE_PRICE_ID_PATTERN.test(value.trim())) {
    throw new Error(`Invalid Stripe price ID for "${key}"`);
  }
  const parts = key.split(':');
  if (parts.length < 2 || parts.length > 3) {
    throw new Error(`Invalid price map key "${key}"`);
  }
  const [rawTier, rawInterval, rawModules] = parts;
  if (!TIERS.includes(rawTier as Tier) || rawTier === 'free') {
    throw new Error(`Invalid billing tier in price map key "${key}"`);
  }
  if (!BILLING_INTERVALS.includes(rawInterval as BillingInterval)) {
    throw new Error(`Invalid billing interval in price map key "${key}"`);
  }
  return {
    stripePriceId: value.trim(),
    tier: rawTier as Tier,
    interval: rawInterval as BillingInterval,
    modules: parsePriceMapModules(rawModules, key),
  };
}

/**
 * Parse `DOLLHOUSE_STRIPE_PRICE_MAP` JSON into a validated `BillingPriceCatalog`.
 *
 * Accepted key formats:
 * - `"pro:month:dollhouse": "price_..."`
 * - `"pro:year:gateway": "price_..."`
 * - `"pro:month:dollhouse+gateway": "price_..."` (bundle covering multiple modules)
 * - `"pro:month": "price_..."` (shorthand for `dollhouse` module)
 */
export function parseStripePriceMapFromJson(rawJson: string | undefined): BillingPriceCatalog {
  if (!rawJson || rawJson.trim() === '') return EMPTY_BILLING_PRICE_CATALOG;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('DOLLHOUSE_STRIPE_PRICE_MAP must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('DOLLHOUSE_STRIPE_PRICE_MAP must be a JSON object');
  }

  const entries = Object.entries(parsed as Record<string, unknown>).map(([key, value]) =>
    parseStripePriceEntry(key, value),
  );

  return { entries };
}

/**
 * Resolve requested `(plan, interval, modules)` to Stripe Checkout `line_items`.
 * Prefers an exact bundle match if configured; otherwise composes individual module prices.
 */
export function resolveCheckoutLineItems(
  catalog: BillingPriceCatalog,
  plan: CheckoutPlan,
  interval: BillingInterval,
  requestedModules: readonly Module[],
): readonly { readonly price: string; readonly quantity: number }[] | null {
  const uniqueModules = [...new Set(requestedModules)].sort((a, b) => a.localeCompare(b));
  if (uniqueModules.length === 0) return null;

  const matching = catalog.entries.filter(e => e.tier === plan && e.interval === interval);
  if (matching.length === 0) return null;

  // 1. Check for exact bundle match covering the exact requested module set.
  const exactBundle = matching.find(entry => {
    const entryMods = [...entry.modules].sort((a, b) => a.localeCompare(b));
    return entryMods.length === uniqueModules.length && entryMods.every((m, i) => m === uniqueModules[i]);
  });
  if (exactBundle) {
    return [{ price: exactBundle.stripePriceId, quantity: 1 }];
  }

  // 2. Compose single-module prices (deduplicated by price ID).
  const lineItems: { price: string; quantity: number }[] = [];
  const seenPrices = new Set<string>();
  for (const mod of uniqueModules) {
    const entry = matching.find(e => e.modules.length === 1 && e.modules[0] === mod);
    if (!entry) return null;
    if (!seenPrices.has(entry.stripePriceId)) {
      seenPrices.add(entry.stripePriceId);
      lineItems.push({ price: entry.stripePriceId, quantity: 1 });
    }
  }
  return lineItems;
}

function normalizeStatus(status: string): DbSubscriptionStatus {
  if (SUBSCRIPTION_STATUSES.has(status as DbSubscriptionStatus)) {
    return status as DbSubscriptionStatus;
  }
  return 'incomplete';
}

export interface UnmappedStripeSubscriptionState {
  readonly currency: string;
  readonly stripeSubscriptionId: string;
  readonly status: DbSubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean;
}

function extractValidPeriod(subscription: StripeSubscription): {
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
} {
  const start = subscription.currentPeriodStart
    ? new Date(subscription.currentPeriodStart * 1000)
    : null;
  const end = subscription.currentPeriodEnd
    ? new Date(subscription.currentPeriodEnd * 1000)
    : null;
  if (start && end && end > start) {
    return { currentPeriodStart: start, currentPeriodEnd: end };
  }
  return { currentPeriodStart: null, currentPeriodEnd: null };
}

function selectHigherTier(current: Tier | null, candidate: Tier): Tier {
  if (!current) return candidate;
  return TIERS.indexOf(candidate) > TIERS.indexOf(current) ? candidate : current;
}

function appendUniqueModules(
  mappedItems: { module: Module; stripeItemId: string; stripePriceId: string }[],
  seenModules: Set<Module>,
  catalogEntry: BillingPriceEntry,
  item: StripeSubscription['items'][number],
): void {
  for (const mod of catalogEntry.modules) {
    if (seenModules.has(mod)) continue;
    seenModules.add(mod);
    mappedItems.push({
      module: mod,
      stripeItemId: item.id,
      stripePriceId: item.priceId,
    });
  }
}

/**
 * Extract non-granting status/period metadata for a Stripe subscription that currently has
 * no recognized catalog prices. Used exclusively to end module coverage on a previously
 * tracked subscription without ever creating or granting entitlements for an untracked one.
 */
export function extractUnmappedSubscriptionState(
  subscription: StripeSubscription,
): UnmappedStripeSubscriptionState {
  const period = extractValidPeriod(subscription);
  return {
    currency: requireSubscriptionCurrency(subscription.currency),
    stripeSubscriptionId: subscription.id,
    status: normalizeStatus(subscription.status),
    currentPeriodStart: period.currentPeriodStart,
    currentPeriodEnd: period.currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  };
}

/**
 * Project a freshly fetched authoritative Stripe subscription into `VerifiedSubscriptionSnapshot`
 * for `syncSubscriptionWithTx`. Resolves tier and modules strictly from recognized prices in
 * `BillingPriceCatalog` — never falls back to unverified subscription metadata or a default
 * paid tier when no item matches a configured price. Returns `null` when no item price is
 * recognized so unrelated Stripe products cannot grant paid entitlements.
 */
export function mapStripeSubscriptionToSnapshot(
  subscription: StripeSubscription,
  priceCatalog: BillingPriceCatalog,
  fetchedAt: Date,
): VerifiedSubscriptionSnapshot | null {
  const currency = requireSubscriptionCurrency(subscription.currency);
  const priceById = new Map(priceCatalog.entries.map(entry => [entry.stripePriceId, entry]));
  const mappedItems: { module: Module; stripeItemId: string; stripePriceId: string }[] = [];
  const seenModules = new Set<Module>();
  let resolvedTier: Tier | null = null;
  let resolvedInterval: BillingInterval | null = null;
  let maxSeatQuantity = 1;

  for (const item of subscription.items) {
    const catalogEntry = priceById.get(item.priceId);
    if (!catalogEntry) continue;
    maxSeatQuantity = Math.max(maxSeatQuantity, item.quantity || 1);
    resolvedTier = selectHigherTier(resolvedTier, catalogEntry.tier);
    resolvedInterval ??= catalogEntry.interval;
    appendUniqueModules(mappedItems, seenModules, catalogEntry, item);
  }

  // Fail closed: require at least one recognized catalog price before granting entitlements.
  if (mappedItems.length === 0 || !resolvedTier || !resolvedInterval) {
    return null;
  }

  const period = extractValidPeriod(subscription);

  return {
    subscription: {
      stripeSubscriptionId: subscription.id,
      tier: resolvedTier,
      billingInterval: resolvedInterval,
      status: normalizeStatus(subscription.status),
      seatQuantity: maxSeatQuantity,
      currency,
      currentPeriodStart: period.currentPeriodStart,
      currentPeriodEnd: period.currentPeriodEnd,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      // Stripe Subscription objects do not expose a mutable server-side updated timestamp;
      // pre-fetch `fetchedAt` enforces monotonic ordering via `subscriptions.last_synced_at`
      // while keeping `sourceDigest` stable across unchanged re-fetches.
      stripeUpdatedAt: null,
    },
    items: mappedItems,
    fetchedAt,
  };
}
