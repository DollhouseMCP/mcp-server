import type { DrizzleTx } from '../database/db-utils.js';
import { LocalEntitlements, DETERMINISTIC_GATEKEEPER, principalKey, snapshotExpired, unavailableAccess,
  type Principal, type RuntimeAccess, type Snapshot } from './model.js';

export interface EntitlementStore {
  readonly policyDigest: string;
  version(p: Principal): Promise<{ version: number; dirty: boolean; policyDigest: string } | null>;
  snapshot(p: Principal, expectedVersion: number): Promise<Snapshot | null>;
  /** Optional transaction-scoped reads reusing the caller's existing transaction (no second connection). */
  versionWithTx?(tx: DrizzleTx, p: Principal): Promise<{ version: number; dirty: boolean; policyDigest: string } | null>;
  snapshotWithTx?(tx: DrizzleTx, p: Principal, expectedVersion: number): Promise<Snapshot | null>;
}

export type EntitlementSnapshotInitializer = (principal: Principal, now: Date) => Promise<boolean | void>;

export interface EntitlementReaderOptions {
  /**
   * Optional lazy reconciliation hook invoked outside any caller transaction
   * when `read()` observes a missing, dirty, catalog-mismatched, or expired
   * entitlement snapshot. Returning `false` skips the retry read.
   *
   * Never invoked by `readWithTx()` (which stays strictly read-only on the
   * caller's transaction) or when a database query itself throws (real outage).
   */
  readonly ensureSnapshot?: EntitlementSnapshotInitializer;
}

/** Every read checks the database version. An outage never serves cached paid access. */
export class EntitlementReader {
  private readonly cache = new Map<string, { version: number; snapshot: Snapshot; loadedAt: number }>();
  private readonly pendingReconciles = new Map<string, Promise<boolean>>();
  private readonly ensureSnapshot?: EntitlementSnapshotInitializer;

  constructor(
    private readonly store: EntitlementStore,
    private readonly clock = () => new Date(),
    options?: EntitlementReaderOptions,
  ) {
    this.ensureSnapshot = options?.ensureSnapshot;
  }

  async read(principal: Principal): Promise<RuntimeAccess> {
    return this.readUsing(
      principal,
      () => this.store.version(principal),
      expectedVersion => this.store.snapshot(principal, expectedVersion),
      true,
    );
  }

  /**
   * Revalidate and read entitlements on an already-open transaction without
   * borrowing a second pooled connection (falls back to `read()` when the store
   * does not expose transaction-scoped queries).
   */
  async readWithTx(tx: DrizzleTx, principal: Principal): Promise<RuntimeAccess> {
    if (!this.store.versionWithTx || !this.store.snapshotWithTx) {
      return this.read(principal);
    }
    const readVersion = this.store.versionWithTx.bind(this.store);
    const readSnapshot = this.store.snapshotWithTx.bind(this.store);
    return this.readUsing(
      principal,
      () => readVersion(tx, principal),
      expectedVersion => readSnapshot(tx, principal, expectedVersion),
      false,
    );
  }

  private async readUsing(
    principal: Principal,
    getVersion: () => Promise<{ version: number; dirty: boolean; policyDigest: string } | null>,
    getSnapshot: (expectedVersion: number) => Promise<Snapshot | null>,
    allowReconcile: boolean,
  ): Promise<RuntimeAccess> {
    const key = principalKey(principal);
    try {
      const first = await this.loadFreshSnapshot(key, getVersion, getSnapshot);
      if (first) return this.toRuntimeAccess(first);
      if (!allowReconcile || !this.ensureSnapshot) return this.unavailable(key);

      this.cache.delete(key);
      const reconciled = await this.reconcileOnce(key, principal, this.clock());
      if (!reconciled) return this.unavailable(key);

      const retried = await this.loadFreshSnapshot(key, getVersion, getSnapshot);
      return retried ? this.toRuntimeAccess(retried) : this.unavailable(key);
    } catch {
      return this.unavailable(key);
    }
  }

  private async loadFreshSnapshot(
    key: string,
    getVersion: () => Promise<{ version: number; dirty: boolean; policyDigest: string } | null>,
    getSnapshot: (expectedVersion: number) => Promise<Snapshot | null>,
  ): Promise<Snapshot | null> {
    const current = await getVersion();
    if (!current || current.dirty || current.policyDigest !== this.store.policyDigest) return null;
    const now = this.clock();
    let cached = this.cache.get(key);
    if (cached?.version !== current.version || now.getTime() - cached.loadedAt >= 60_000) {
      const snapshot = await getSnapshot(current.version);
      if (!snapshot) return null;
      cached = { version: current.version, snapshot, loadedAt: now.getTime() };
      if (this.cache.size >= 1000) this.cache.clear();
      this.cache.set(key, cached);
    }
    // Time-based expiry requires reconciliation even if no webhook arrived.
    return snapshotExpired(cached.snapshot.modules, now) ? null : cached.snapshot;
  }

  private async reconcileOnce(key: string, principal: Principal, now: Date): Promise<boolean> {
    const existing = this.pendingReconciles.get(key);
    if (existing) return existing;
    const ensure = this.ensureSnapshot!;
    const work = Promise.resolve()
      .then(() => ensure(principal, now))
      .then(result => result !== false)
      .finally(() => {
        if (this.pendingReconciles.get(key) === work) {
          this.pendingReconciles.delete(key);
        }
      });
    this.pendingReconciles.set(key, work);
    return work;
  }

  private toRuntimeAccess(snapshot: Snapshot): RuntimeAccess {
    return {
      status: 'available',
      paidModules: snapshot.modules
        .filter(m => m.grantedTier !== 'free' && ['active', 'trialing'].includes(m.status))
        .map(m => m.module),
      readExportModules: snapshot.modules
        .filter(m => ['active', 'trialing', 'grace'].includes(m.status))
        .map(m => m.module),
      limits: {
        maxElements: snapshot.maxElements,
        maxStorageBytes: snapshot.maxStorageBytes,
        maxSessions: snapshot.maxSessions,
        retentionDays: snapshot.retentionDays,
        supervisionCreditsMonthly: snapshot.supervisionCreditsMonthly,
      },
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      effectiveTier: snapshot.effectiveTier,
      modules: snapshot.modules.map(m => ({ ...m })),
      overLimitPolicy: snapshot.overLimitPolicy,
      monthlySpendCapCents: snapshot.monthlySpendCapCents,
      currency: snapshot.currency,
    };
  }

  private unavailable(key: string): RuntimeAccess { this.cache.delete(key); return unavailableAccess(); }
}

/** Select before constructing any hosted store; local/file mode never opens a pool. */
export function createEntitlementReader(
  mode: 'file' | 'postgres',
  store: () => EntitlementStore,
  clock?: () => Date,
  options?: EntitlementReaderOptions,
): LocalEntitlements | EntitlementReader {
  return mode === 'file' ? new LocalEntitlements() : new EntitlementReader(store(), clock, options);
}
