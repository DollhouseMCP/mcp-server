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
    const principal = { userId };
    // Lazy snapshot reconciliation may need to write before we open the read-only usage transaction.
    const access = await enforcer.readAccess(principal);
    if (access.status === 'local' || access.limits === 'unlimited') return null;
    const entitlement = await enforcer.evaluateWithAccess({
      principal, module: 'dollhouse', operation: 'write', resource: 'elements',
    }, access);
    if (!entitlement.allowed) throw new EntitlementDeniedError(entitlement);

    return {
      usage: await withUserRead(db, userId, tx => measureElementStorageUsage(tx, userId)),
      maxElements: access.limits.maxElements,
      maxStorageBytes: access.limits.maxStorageBytes,
    };
  };
}
