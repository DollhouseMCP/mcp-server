import type { DrizzleTx } from '../database/db-utils.js';
import { measureElementStorageUsage, measureElementWriteDelta } from '../storage/ElementStorageUsageReporter.js';
import { createEntitlementUnavailableError, EntitlementDeniedError } from './EntitlementDeniedError.js';
import type { EntitlementEnforcer, QuotaUsageCheck } from './EntitlementEnforcer.js';
import type {
  ElementWriteAdmissionPort,
  ElementWriteDescriptor,
  PreparedElementWriteAdmission,
} from './ElementWriteAdmissionPort.js';
import { lockBillingPrincipalAdvisory } from './PostgresBilling.js';
import type { Principal } from './model.js';

/**
 * Billing-backed element write admission (hosted Postgres mode).
 *
 * Entitlements are read before the write transaction opens, so no database
 * connection is held while waiting on another. Inside the write transaction the
 * principal's advisory lock is taken first, then usage is measured with the
 * storage-layer reporter, so two writers on any replica observe each other's
 * committed usage and cannot both claim the last slot.
 */
export class EntitlementElementWriteAdmission implements ElementWriteAdmissionPort {
  constructor(private readonly enforcer: EntitlementEnforcer) {}

  async prepare(userId: string): Promise<PreparedElementWriteAdmission | null> {
    if (!this.enforcer.isEnabled()) return null;
    const principal: Principal = { userId };
    const initial = await this.enforcer.readAccess(principal);
    if (initial.status === 'local' || initial.limits === 'unlimited') return null;

    return {
      admit: async (tx, write) => {
        await this.lockPrincipal(tx, principal);
        // Revalidate entitlements inside the write transaction AFTER acquiring
        // the principal advisory lock so any downgrade/revocation committed
        // before the lock is observed without borrowing a second DB connection.
        const access = await this.enforcer.readAccessWithTx(tx, principal);
        if (access.status === 'local' || access.limits === 'unlimited') return;
        const decision = await this.enforcer.evaluateWithAccess({
          principal,
          module: 'dollhouse',
          operation: 'write',
          resource: 'elements',
          resolveQuotas: () => this.measure(tx, write),
        }, access);
        if (!decision.allowed) throw new EntitlementDeniedError(decision);
      },
    };
  }

  private async lockPrincipal(tx: DrizzleTx, principal: Principal): Promise<void> {
    try {
      await lockBillingPrincipalAdvisory(tx, principal);
    } catch {
      throw createEntitlementUnavailableError(
        this.enforcer.getPortalUrl(),
        'dollhouse',
        'elements',
        'Quota coordination is temporarily unavailable. Mutating writes are temporarily paused until billing state can be verified.',
      );
    }
  }

  private async measure(tx: DrizzleTx, write: ElementWriteDescriptor): Promise<readonly QuotaUsageCheck[]> {
    const usage = await measureElementStorageUsage(tx, write.userId);
    const delta = await measureElementWriteDelta(tx, write, write.byteSize);
    return [
      { resource: 'elements', current: usage.elementCount, delta: delta.elementDelta },
      { resource: 'storage_bytes', current: usage.storageBytes, delta: delta.storageDeltaBytes },
    ];
  }
}
