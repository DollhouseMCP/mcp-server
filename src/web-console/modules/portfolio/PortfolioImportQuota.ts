import { EntitlementDeniedError } from '../../../billing/EntitlementDeniedError.js';
import type { EntitlementEnforcer } from '../../../billing/EntitlementEnforcer.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withUserRead } from '../../../database/rls.js';
import { measureElementStorageUsage, type ElementStorageUsage } from '../../../storage/ElementStorageUsageReporter.js';

export interface PortfolioImportQuota {
  readonly usage: ElementStorageUsage;
  readonly maxElements: number | null;
  readonly maxStorageBytes: number;
}

export type ReadPortfolioImportQuota = (userId: string) => Promise<PortfolioImportQuota | null>;

export function createPortfolioImportQuotaReader(
  db: DatabaseInstance,
  enforcer: EntitlementEnforcer,
): ReadPortfolioImportQuota {
  return async userId => {
    if (!enforcer.isEnabled()) return null;
    return withUserRead(db, userId, async tx => {
      const principal = { userId };
      const access = await enforcer.readAccessWithTx(tx, principal);
      if (access.status === 'local' || access.limits === 'unlimited') return null;
      // Apply the same module gate as the commit route. Batch imports are read-only in grace.
      const entitlement = await enforcer.evaluateWithAccess({
        principal, module: 'dollhouse', operation: 'write', resource: 'elements',
      }, access);
      if (!entitlement.allowed) throw new EntitlementDeniedError(entitlement);
      return {
        usage: await measureElementStorageUsage(tx, userId),
        maxElements: access.limits.maxElements,
        maxStorageBytes: access.limits.maxStorageBytes,
      };
    });
  };
}
