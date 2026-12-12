import { createHash, randomBytes } from 'node:crypto';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import type { DrizzleTx } from '../database/db-utils.js';
import { withSystemContext } from '../database/admin.js';
import { withUserRead } from '../database/rls.js';
import { users } from '../database/schema/users.js';
import { organizations, billingCustomers, subscriptions, subscriptionItems, entitlements,
  moduleEntitlements, promoRedemptions, adminComps, promoCodes } from '../database/schema/billing.js';
import type { EntitlementStore } from './EntitlementReader.js';
import { catalogDigest, deriveSnapshot, isLiveSubscriptionStatus, principalKey, REVERSE_TRIAL_CAMPAIGN_TAG, snapshotExpired, TIERS, MODULES,
  type Principal, type Grant, type PlanCatalog, type ModuleSnapshot, type Snapshot, type Tier, type Module } from './model.js';

export function principalWhere(table: { userId: AnyPgColumn; orgId: AnyPgColumn }, p: Principal) {
  return p.userId ? eq(table.userId, p.userId) : eq(table.orgId, p.orgId!);
}
export async function lockBillingParent(tx: DrizzleTx, p: Principal): Promise<void> {
  principalKey(p);
  // Users lock first, matching account deletion. Prevent a queued writer resurrecting
  // billing data while an account is being erased or retained as a tombstone.
  const parent = p.userId
    ? await tx.select({ id: users.id }).from(users).where(and(eq(users.id, p.userId), isNull(users.deletedAt))).for('key share')
    : await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, p.orgId!)).for('key share');
  if (!parent[0]) throw new Error('Billing principal unavailable');
}
/**
 * Transaction-scoped advisory lock for one billing principal, without the
 * `users` row lock. Element write admission runs under the application database
 * role, which holds no UPDATE policy on `users`, so it takes only this lock. It
 * is the same lock `lockBillingPrincipal` takes, so quota admission also
 * serializes with entitlement reconciliation and across every replica.
 */
export async function lockBillingPrincipalAdvisory(tx: DrizzleTx, p: Principal): Promise<void> {
  const key = principalKey(p);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`);
}
export async function lockBillingPrincipal(tx: DrizzleTx, p: Principal): Promise<void> {
  await lockBillingParent(tx, p);
  await lockBillingPrincipalAdvisory(tx, p);
}
function moduleRows(rows: typeof moduleEntitlements.$inferSelect[]): ModuleSnapshot[] {
  return rows.map(row => ({ module: row.module as Module, status: row.status as ModuleSnapshot['status'],
    sourceType: row.sourceType as ModuleSnapshot['sourceType'], sourceRef: row.sourceRef,
    grantedTier: row.grantedTier as Tier, activeUntil: row.activeUntil, graceUntil: row.graceUntil }));
}
function sortModuleRows(rows: readonly ModuleSnapshot[]): ModuleSnapshot[] {
  return [...rows].sort((a, b) => MODULES.indexOf(a.module) - MODULES.indexOf(b.module));
}
function snapshotValue(row: typeof entitlements.$inferSelect, modules: ModuleSnapshot[]): Snapshot {
  return { effectiveTier: row.effectiveTier as Tier, maxElements: row.maxElements, maxStorageBytes: row.maxStorageBytes,
    maxSessions: row.maxSessions, retentionDays: row.retentionDays, supervisionCreditsMonthly: row.supervisionCreditsMonthly,
    overLimitPolicy: row.overLimitPolicy as Snapshot['overLimitPolicy'], monthlySpendCapCents: row.monthlySpendCapCents,
    currency: row.currency, policyDigest: row.policyDigest, modules };
}

function subscriptionGrant(sub: typeof subscriptions.$inferSelect, item: typeof subscriptionItems.$inferSelect, currency: string, now: Date): Grant[] {
  if (sub.currency !== currency) throw new Error('Billing currency mismatch');
  const live = isLiveSubscriptionStatus(sub.status);
  if (!live && !sub.inactiveSince) return [];
  // Missing/future Stripe periods never become perpetual access or fabricated grace.
  if (!sub.currentPeriodStart || sub.currentPeriodStart > now || !sub.currentPeriodEnd || !TIERS.includes(sub.tier as Tier)) return [];
  return [{ id: item.id, tier: sub.tier as Tier, modules: [item.module as Module],
    source: sub.status === 'trialing' ? 'trial' : 'subscription', activeUntil: sub.currentPeriodEnd,
    endedAt: item.endedAt ?? (live ? null : sub.inactiveSince) }];
}

/** Privileged, standalone service. It is not registered with MCP-AQL or HTTP routes. */
export class PostgresBilling {
  readonly policyDigest: string;
  private readonly catalog: PlanCatalog;
  constructor(private readonly db: DatabaseInstance, catalog: PlanCatalog) {
    this.catalog = structuredClone(catalog);
    this.policyDigest = catalogDigest(this.catalog);
  }

  async reconcile(principal: Principal, now = new Date()): Promise<Snapshot & { authzVersion: number }> {
    return withSystemContext(this.db, tx => this.reconcileWithTx(tx, principal, now));
  }

  /** Transaction-scoped reconciliation for atomic composition inside webhook/policy transactions. */
  async reconcileWithTx(tx: DrizzleTx, principal: Principal, now = new Date()): Promise<Snapshot & { authzVersion: number }> {
    await lockBillingPrincipal(tx, principal);
    const [old] = await tx.select().from(entitlements).where(principalWhere(entitlements, principal));
    const previous = old ? moduleRows(await tx.select().from(moduleEntitlements).where(eq(moduleEntitlements.entitlementId, old.id))) : [];
    const [customer] = await tx.select().from(billingCustomers).where(principalWhere(billingCustomers, principal));
    const grants = await this.grants(tx, principal, customer?.id, now);
    const budget = customer ? {
      overLimitPolicy: customer.overLimitPolicy as Snapshot['overLimitPolicy'],
      monthlySpendCapCents: customer.monthlySpendCapCents,
      monthlySpendCapCurrency: customer.monthlySpendCapCurrency,
    } : undefined;
    const next = deriveSnapshot(this.catalog, grants, previous, now, budget);
    const { modules, ...fields } = next;
    // Stable module ordering and exact date serialization make repeated reconciliation a no-op.
    const orderedPrevious = sortModuleRows(previous);
    const unchanged = old && !old.dirty && isDeepStrictEqual(snapshotValue(old, orderedPrevious), next);
    if (unchanged) return { ...next, authzVersion: old.authzVersion };
    const version = old ? old.authzVersion + 1 : 1;
    const [saved] = old
      ? await tx.update(entitlements).set({ ...fields, dirty: false, reconciledAt: now, authzVersion: version }).where(eq(entitlements.id, old.id)).returning()
      : await tx.insert(entitlements).values({ ...principal, ...fields, dirty: false, reconciledAt: now }).returning();
    await modules.reduce<Promise<void>>(async (previousWrite, module) => {
      await previousWrite;
      await tx.insert(moduleEntitlements).values({ entitlementId: saved.id, ...module }).onConflictDoUpdate({
        target: [moduleEntitlements.entitlementId, moduleEntitlements.module], set: module,
      });
    }, Promise.resolve());
    return { ...next, authzVersion: version };
  }

  private async grants(tx: DrizzleTx, p: Principal, customerId: string | undefined, now: Date): Promise<Grant[]> {
    const grants: Grant[] = [];
    if (customerId) {
      const rows = await tx.select({ sub: subscriptions, item: subscriptionItems }).from(subscriptions)
        .innerJoin(subscriptionItems, eq(subscriptionItems.subscriptionId, subscriptions.id))
        .where(eq(subscriptions.billingCustomerId, customerId));
      grants.push(...rows.flatMap(({ sub, item }) => subscriptionGrant(sub, item, this.catalog.currency, now)));
    }
    const promos = await tx.select({ redemption: promoRedemptions, campaignTag: promoCodes.campaignTag }).from(promoRedemptions)
      .innerJoin(promoCodes, eq(promoCodes.id, promoRedemptions.promoCodeId))
      .where(principalWhere(promoRedemptions, p));
    for (const { redemption: promo, campaignTag } of promos) {
      const reverseTrial = campaignTag === REVERSE_TRIAL_CAMPAIGN_TAG;
      grants.push({
        id: promo.id, tier: promo.grantedTier as Tier, modules: promo.grantedModules as Module[],
        source: reverseTrial ? 'trial' : 'promo', reverseTrial,
        activeUntil: promo.grantExpiresAt, revokedAt: promo.revokedAt,
      });
    }
    const comps = await tx.select().from(adminComps).where(principalWhere(adminComps, p));
    for (const comp of comps) grants.push({ id: comp.id, tier: comp.tier as Tier, modules: comp.modules as Module[],
      source: 'admin_comp', activeUntil: comp.expiresAt, revokedAt: comp.revokedAt });
    return grants;
  }

  async version(p: Principal): Promise<{ version: number; dirty: boolean; policyDigest: string } | null> {
    principalKey(p);
    return withSystemContext(this.db, async tx => {
      const [row] = await tx.select({ version: entitlements.authzVersion, dirty: entitlements.dirty, policyDigest: entitlements.policyDigest })
        .from(entitlements).where(principalWhere(entitlements, p));
      return row ?? null;
    });
  }

  async snapshot(p: Principal, expectedVersion: number): Promise<Snapshot | null> {
    principalKey(p);
    return withSystemContext(this.db, async tx => {
      const [row] = await tx.select().from(entitlements).where(principalWhere(entitlements, p)).for('share');
      if (!row || row.dirty || row.authzVersion !== expectedVersion || row.policyDigest !== this.policyDigest) return null;
      const modules = sortModuleRows(
        moduleRows(await tx.select().from(moduleEntitlements).where(eq(moduleEntitlements.entitlementId, row.id))),
      );
      return modules.length === MODULES.length ? snapshotValue(row, modules) : null;
    });
  }

  /**
   * Read the persisted entitlement snapshot without acquiring `lockBillingPrincipal` or writing.
   * Returns `null` when the snapshot is missing, dirty, built from a different policy catalog,
   * incomplete, or has an expired grant/grace window requiring reconciliation.
   */
  async readFreshSnapshot(p: Principal, now = new Date()): Promise<Snapshot | null> {
    principalKey(p);
    return withSystemContext(this.db, async tx => {
      // One joined statement reads entitlement + module rows from a single MVCC snapshot,
      // so a concurrent `reconcile` commit can never produce a torn read. No lock taken.
      const joined = await tx.select({ entitlement: entitlements, module: moduleEntitlements })
        .from(entitlements)
        .innerJoin(moduleEntitlements, eq(moduleEntitlements.entitlementId, entitlements.id))
        .where(principalWhere(entitlements, p));
      const row = joined[0]?.entitlement;
      if (!row || row.dirty || row.policyDigest !== this.policyDigest) return null;
      const modules = sortModuleRows(moduleRows(joined.map(j => j.module)));
      if (modules.length !== MODULES.length || snapshotExpired(modules, now)) return null;
      return snapshotValue(row, modules);
    });
  }
}

/**
 * Narrowly scoped, RLS-compatible read-only `EntitlementStore` for the hosted
 * application database role (`dollhouse_app`, `NOSUPERUSER NOBYPASSRLS`).
 *
 * Reads only the authenticated user's own `entitlements` and
 * `module_entitlements` rows via `withUserRead` (`app.current_user_id` +
 * `SET TRANSACTION READ ONLY`), matching the `billing_entitlement_read` and
 * `billing_module_read` SELECT policies without requiring `withSystemContext`
 * or elevating the application database connection.
 */
export class UserScopedPostgresBillingReader implements EntitlementStore {
  readonly policyDigest: string;

  constructor(private readonly db: DatabaseInstance, catalog: PlanCatalog) {
    this.policyDigest = catalogDigest(structuredClone(catalog));
  }

  async version(p: Principal): Promise<{ version: number; dirty: boolean; policyDigest: string } | null> {
    principalKey(p);
    // Org-scoped RLS SELECT policies are intentionally absent until Phase 4;
    // fail closed (unavailable) rather than bypassing tenant isolation.
    if (!p.userId) return null;
    const userId = p.userId;
    return withUserRead(this.db, userId, tx => this.readVersionWithTx(tx, userId));
  }

  async versionWithTx(tx: DrizzleTx, p: Principal): Promise<{ version: number; dirty: boolean; policyDigest: string } | null> {
    principalKey(p);
    if (!p.userId) return null;
    return this.readVersionWithTx(tx, p.userId);
  }

  async snapshot(p: Principal, expectedVersion: number): Promise<Snapshot | null> {
    principalKey(p);
    if (!p.userId) return null;
    const userId = p.userId;
    return withUserRead(this.db, userId, tx => this.readSnapshotWithTx(tx, userId, expectedVersion));
  }

  async snapshotWithTx(tx: DrizzleTx, p: Principal, expectedVersion: number): Promise<Snapshot | null> {
    principalKey(p);
    if (!p.userId) return null;
    return this.readSnapshotWithTx(tx, p.userId, expectedVersion);
  }

  private async readVersionWithTx(
    tx: DrizzleTx,
    userId: string,
  ): Promise<{ version: number; dirty: boolean; policyDigest: string } | null> {
    const [row] = await tx
      .select({
        version: entitlements.authzVersion,
        dirty: entitlements.dirty,
        policyDigest: entitlements.policyDigest,
      })
      .from(entitlements)
      .where(eq(entitlements.userId, userId));
    return row ?? null;
  }

  private async readSnapshotWithTx(
    tx: DrizzleTx,
    userId: string,
    expectedVersion: number,
  ): Promise<Snapshot | null> {
    // Single-statement LEFT JOIN reads entitlements and module_entitlements
    // from one consistent MVCC snapshot without acquiring row locks or risking
    // torn reads across reconciliations.
    const rows = await tx
      .select({
        entitlement: entitlements,
        module: moduleEntitlements,
      })
      .from(entitlements)
      .leftJoin(moduleEntitlements, eq(moduleEntitlements.entitlementId, entitlements.id))
      .where(eq(entitlements.userId, userId));
    if (rows.length === 0) return null;
    const row = rows[0].entitlement;
    if (row.dirty || row.authzVersion !== expectedVersion || row.policyDigest !== this.policyDigest) {
      return null;
    }
    const modules = moduleRows(rows.flatMap(entry => (entry.module ? [entry.module] : [])));
    return modules.length === MODULES.length ? snapshotValue(row, modules) : null;
  }
}

export function normalizePromoCode(code: string): string {
  const normalized = code.trim().replaceAll('-', '').toUpperCase();
  if (!/^[A-Z0-9]{32,64}$/.test(normalized)) throw new Error('Invalid promo code');
  return normalized;
}
export const hashPromoCode = (code: string): string => createHash('sha256').update(normalizePromoCode(code)).digest('hex');

/** Generate only in an admin delivery flow. The DB retains a hash and six-character prefix. */
export function generatePromoCode(): { code: string; codeHash: string; codePrefix: string } {
  const code = randomBytes(20).toString('hex').toUpperCase();
  return { code, codeHash: hashPromoCode(code), codePrefix: code.slice(0, 6) };
}

export interface RedemptionLimiter { consume(key: string): Promise<boolean> }
export class PromoService {
  constructor(private readonly db: DatabaseInstance, private readonly limiter: RedemptionLimiter) {}
  async redeem(principal: Principal, code: string, verifiedCard = false): Promise<string> {
    const key = principalKey(principal);
    if (!await this.limiter.consume(key)) throw new Error('Promo redemption rate limited');
    const digest = hashPromoCode(code);
    return withSystemContext(this.db, async tx => {
      await lockBillingPrincipal(tx, principal);
      const [row] = await tx.execute(sql`SELECT public.billing_redeem_promo(${digest},${principal.userId ?? null}::uuid,${principal.orgId ?? null}::uuid,${verifiedCard}) AS id`);
      return String(row.id);
    });
  }
  async create(input: Omit<typeof promoCodes.$inferInsert, 'codeHash' | 'codePrefix' | 'redemptionsCount'>): Promise<{ id: string; code: string }> {
    const { code, codeHash, codePrefix } = generatePromoCode();
    const [row] = await withSystemContext(this.db, tx => tx.insert(promoCodes).values({ ...input, codeHash, codePrefix, redemptionsCount: 0 }).returning({ id: promoCodes.id }));
    // Deliver once through the authenticated admin flow; never log or persist code.
    return { id: row.id, code };
  }
}
