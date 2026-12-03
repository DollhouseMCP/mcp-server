import {
  catalogDigest,
  MODULES,
  TIERS,
  type Module,
  type PlanCatalog,
  type Tier,
} from './model.js';
import type { StripeSubscription } from './StripeClient.js';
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
 * Default commercial plan catalog used when `DOLLHOUSE_BILLING_PLAN_CATALOG` is not supplied.
 * Free tier strictly grants 0 paid supervision credits (enforced by `catalogDigest`).
 */
export const DEFAULT_BILLING_PLAN_CATALOG: PlanCatalog = Object.freeze({
  currency: 'usd',
  tiers: Object.freeze({
    free: Object.freeze({
      maxElements: 25,
      maxStorageBytes: 10_485_760,
      maxSessions: 3,
      retentionDays: 7,
      supervisionCreditsMonthly: 0,
    }),
    pro: Object.freeze({
      maxElements: 250,
      maxStorageBytes: 104_857_600,
      maxSessions: 10,
      retentionDays: 30,
      supervisionCreditsMonthly: 500,
    }),
    team: Object.freeze({
      maxElements: 1_000,
      maxStorageBytes: 524_288_000,
      maxSessions: 25,
      retentionDays: 90,
      supervisionCreditsMonthly: 2_500,
    }),
    business: Object.freeze({
      maxElements: 5_000,
      maxStorageBytes: 2_147_483_648,
      maxSessions: 100,
      retentionDays: 180,
      supervisionCreditsMonthly: 10_000,
    }),
    enterprise: Object.freeze({
      maxElements: 50_000,
      maxStorageBytes: 10_737_418_240,
      maxSessions: 500,
      retentionDays: 365,
      supervisionCreditsMonthly: 50_000,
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
  // Validate via canonical catalogDigest invariant.
  catalogDigest(candidate);
  return candidate;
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

  const entries: BillingPriceEntry[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string' || !/^price_[A-Za-z0-9_]{1,200}$/.test(value.trim())) {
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
    const moduleNames = rawModules ? rawModules.split('+').filter(Boolean) : ['dollhouse'];
    if (moduleNames.length === 0) {
      throw new Error(`Missing modules in price map key "${key}"`);
    }
    const modules: Module[] = [];
    for (const mod of moduleNames) {
      if (!MODULES.includes(mod as Module)) {
        throw new Error(`Invalid module "${mod}" in price map key "${key}"`);
      }
      if (!modules.includes(mod as Module)) modules.push(mod as Module);
    }
    entries.push({
      stripePriceId: value.trim(),
      tier: rawTier as Tier,
      interval: rawInterval as BillingInterval,
      modules,
    });
  }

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

function parseMetadataModules(raw: string | undefined): Module[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(m => m.trim())
    .filter((m): m is Module => MODULES.includes(m as Module));
}

function normalizeStatus(status: string): DbSubscriptionStatus {
  if (SUBSCRIPTION_STATUSES.has(status as DbSubscriptionStatus)) {
    return status as DbSubscriptionStatus;
  }
  return 'incomplete';
}

/**
 * Project a freshly fetched authoritative Stripe subscription into `VerifiedSubscriptionSnapshot`
 * for `syncSubscriptionWithTx`. Resolves tier and modules primarily from the configured
 * `BillingPriceCatalog`, with verified fallback to subscription metadata when price IDs match.
 */
export function mapStripeSubscriptionToSnapshot(
  subscription: StripeSubscription,
  priceCatalog: BillingPriceCatalog,
  fetchedAt: Date,
): VerifiedSubscriptionSnapshot {
  const priceById = new Map<string, BillingPriceEntry>();
  for (const entry of priceCatalog.entries) {
    priceById.set(entry.stripePriceId, entry);
  }

  const mappedItems: { module: Module; stripeItemId: string; stripePriceId: string }[] = [];
  const seenModules = new Set<Module>();
  let resolvedTier: Tier | null = null;
  let resolvedInterval: BillingInterval | null = null;
  let maxSeatQuantity = 1;

  for (const item of subscription.items) {
    maxSeatQuantity = Math.max(maxSeatQuantity, item.quantity || 1);
    const catalogEntry = priceById.get(item.priceId);
    if (catalogEntry) {
      if (!resolvedTier || TIERS.indexOf(catalogEntry.tier) > TIERS.indexOf(resolvedTier)) {
        resolvedTier = catalogEntry.tier;
      }
      if (!resolvedInterval) {
        resolvedInterval = catalogEntry.interval;
      }
      for (const mod of catalogEntry.modules) {
        if (!seenModules.has(mod)) {
          seenModules.add(mod);
          mappedItems.push({
            module: mod,
            stripeItemId: item.id,
            stripePriceId: item.priceId,
          });
        }
      }
    } else if (!resolvedInterval && (item.interval === 'month' || item.interval === 'year')) {
      resolvedInterval = item.interval;
    }
  }

  // Fallback to subscription metadata if price catalog did not cover an item
  if (!resolvedTier) {
    const metaTier = subscription.metadata.plan ?? subscription.metadata.tier;
    resolvedTier = TIERS.includes(metaTier as Tier) ? (metaTier as Tier) : 'pro';
  }
  if (!resolvedInterval) {
    const metaInterval = subscription.metadata.interval;
    resolvedInterval = metaInterval === 'year' ? 'year' : 'month';
  }
  if (mappedItems.length === 0 && subscription.items.length > 0) {
    const firstItem = subscription.items[0];
    const metaModules = parseMetadataModules(subscription.metadata.modules);
    const fallbackModules: Module[] = metaModules.length > 0 ? metaModules : ['dollhouse'];
    for (const mod of fallbackModules) {
      if (!seenModules.has(mod)) {
        seenModules.add(mod);
        mappedItems.push({
          module: mod,
          stripeItemId: firstItem.id,
          stripePriceId: firstItem.priceId,
        });
      }
    }
  }

  const currentPeriodStart = subscription.currentPeriodStart
    ? new Date(subscription.currentPeriodStart * 1000)
    : null;
  const currentPeriodEnd = subscription.currentPeriodEnd
    ? new Date(subscription.currentPeriodEnd * 1000)
    : null;
  const validPeriod = currentPeriodStart && currentPeriodEnd && currentPeriodEnd > currentPeriodStart;

  return {
    subscription: {
      stripeSubscriptionId: subscription.id,
      tier: resolvedTier,
      billingInterval: resolvedInterval,
      status: normalizeStatus(subscription.status),
      seatQuantity: maxSeatQuantity,
      currency: /^[a-z]{3}$/.test(subscription.currency) ? subscription.currency : 'usd',
      currentPeriodStart: validPeriod ? currentPeriodStart : null,
      currentPeriodEnd: validPeriod ? currentPeriodEnd : null,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      stripeUpdatedAt: fetchedAt,
    },
    items: mappedItems,
    fetchedAt,
  };
}
