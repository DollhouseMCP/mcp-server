import { LocalEntitlements, DETERMINISTIC_GATEKEEPER, principalKey, snapshotExpired, unavailableAccess,
  type Principal, type RuntimeAccess, type Snapshot } from './model.js';

export interface EntitlementStore {
  readonly policyDigest: string;
  version(p: Principal): Promise<{ version: number; dirty: boolean; policyDigest: string } | null>;
  snapshot(p: Principal, expectedVersion: number): Promise<Snapshot | null>;
}

/** Every read checks the database version. An outage never serves cached paid access. */
export class EntitlementReader {
  private readonly cache = new Map<string, { version: number; snapshot: Snapshot; loadedAt: number }>();
  constructor(private readonly store: EntitlementStore, private readonly clock = () => new Date()) {}
  async read(principal: Principal): Promise<RuntimeAccess> {
    const key = principalKey(principal);
    try {
      const current = await this.store.version(principal);
      if (!current || current.dirty || current.policyDigest !== this.store.policyDigest) return this.unavailable(key);
      const now = this.clock();
      let cached = this.cache.get(key);
      if (cached?.version !== current.version || now.getTime() - cached.loadedAt >= 60_000) {
        const snapshot = await this.store.snapshot(principal, current.version);
        if (!snapshot) return this.unavailable(key);
        cached = { version: current.version, snapshot, loadedAt: now.getTime() };
        if (this.cache.size >= 1000) this.cache.clear();
        this.cache.set(key, cached);
      }
      const { snapshot } = cached;
      // Time-based expiry requires reconciliation even if no webhook arrived.
      if (snapshotExpired(snapshot.modules, now)) return this.unavailable(key);
      return { status: 'available', paidModules: snapshot.modules.filter(m => m.grantedTier !== 'free'
        && ['active', 'trialing'].includes(m.status)).map(m => m.module),
      readExportModules: snapshot.modules.filter(m => ['active', 'trialing', 'grace'].includes(m.status)).map(m => m.module),
      limits: { maxElements: snapshot.maxElements, maxStorageBytes: snapshot.maxStorageBytes, maxSessions: snapshot.maxSessions,
        retentionDays: snapshot.retentionDays, supervisionCreditsMonthly: snapshot.supervisionCreditsMonthly },
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      effectiveTier: snapshot.effectiveTier,
      modules: snapshot.modules.map(m => ({ ...m })),
      overLimitPolicy: snapshot.overLimitPolicy,
      monthlySpendCapCents: snapshot.monthlySpendCapCents,
      currency: snapshot.currency };
    } catch {
      return this.unavailable(key);
    }
  }
  private unavailable(key: string): RuntimeAccess { this.cache.delete(key); return unavailableAccess(); }
}

/** Select before constructing any hosted store; local/file mode never opens a pool. */
export function createEntitlementReader(
  mode: 'file' | 'postgres',
  store: () => EntitlementStore,
  clock?: () => Date,
): LocalEntitlements | EntitlementReader {
  return mode === 'file' ? new LocalEntitlements() : new EntitlementReader(store(), clock);
}
