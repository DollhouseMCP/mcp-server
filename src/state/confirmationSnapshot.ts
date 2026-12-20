import type { CliApprovalRecord, ConfirmationRecord } from '../handlers/mcp-aql/GatekeeperTypes.js';
import type { CliDecision } from './IConfirmationStore.js';
import { canonicalJSON } from '../security/toolRedaction.js';

export interface ConfirmationSnapshot {
  confirmations: unknown;
  cliApprovals: unknown;
  cliSessionApprovals: unknown;
  permissionPromptActive: boolean;
}
export const emptyConfirmationSnapshot = (): ConfirmationSnapshot => ({ confirmations: [], cliApprovals: [], cliSessionApprovals: [], permissionPromptActive: false });

/** Apply only this writer's changes while holding the session row lock. An
 * overlapping stale change refuses instead of erasing a concurrent decision. */
export function mergeConfirmationSnapshot(base: ConfirmationSnapshot, next: ConfirmationSnapshot, current: ConfirmationSnapshot, decision?: CliDecision): ConfirmationSnapshot {
  const promptChanged = base.permissionPromptActive !== next.permissionPromptActive;
  return {
    confirmations: mergeEntries(base.confirmations, next.confirmations, current.confirmations),
    cliApprovals: mergeEntries(base.cliApprovals, next.cliApprovals, current.cliApprovals, decision),
    cliSessionApprovals: mergeEntries(base.cliSessionApprovals, next.cliSessionApprovals, current.cliSessionApprovals),
    permissionPromptActive: promptChanged ? next.permissionPromptActive : current.permissionPromptActive,
  };
}
export function confirmationEntries(value: unknown): Map<string, unknown> {
  if (!Array.isArray(value)) throw new Error('Invalid persisted confirmation state');
  const result = new Map<string, unknown>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[1] || typeof entry[1] !== 'object' || result.has(entry[0])) throw new Error('Invalid persisted confirmation entry');
    result.set(entry[0], entry[1]);
  }
  return result;
}
function mergeEntries(before: unknown, after: unknown, latest: unknown, decision?: CliDecision): Array<[string, unknown]> {
  const base = confirmationEntries(before), next = confirmationEntries(after), current = confirmationEntries(latest);
  if (decision) {
    const id = decision.previous.requestId;
    const stored = current.get(id) as CliApprovalRecord | undefined;
    // An identical concurrent write is harmless for housekeeping, but can
    // never acknowledge two claims. A claim also needs a durable grant.
    if (!same(stored, base.get(id)) || (decision.next.consumed && !isUnspentGrant(stored, decision.previous))) {
      throw new Error('Concurrent confirmation record changed');
    }
  }
  for (const key of new Set([...base.keys(), ...next.keys()])) {
    if (same(base.get(key), next.get(key))) {
      continue;
    }
    if (!same(current.get(key), base.get(key)) && !same(current.get(key), next.get(key))) {
      throw new Error('Concurrent confirmation record changed');
    }
    if (next.has(key)) {
      current.set(key, next.get(key));
    } else {
      current.delete(key);
    }
  }
  return Array.from(current);
}

function isUnspentGrant(stored: CliApprovalRecord | undefined, previous: CliApprovalRecord): boolean {
  return stored?.scope === 'single' && Boolean(stored.approvedAt) && stored.approvedAt === previous.approvedAt &&
    !stored.consumed && !stored.deniedAt && !stored.cancelledAt && !stored.expiredAt;
}

function same(a: unknown, b: unknown): boolean {
  // Records are JSON-compatible data. canonicalJSON already omits optional
  // undefined properties and normalizes undefined array entries for JSONB.
  return canonicalJSON(a ?? null) === canonicalJSON(b ?? null);
}

/** Serialize each decision separately. Coalescing two identical claims would
 * acknowledge both callers even though only one write took place. */
export class ConfirmationWriter {
  private tail: Promise<void> = Promise.resolve();
  baseline = emptyConfirmationSnapshot();

  serialize(work: () => Promise<void>): Promise<void> {
    const pending = this.tail.then(work);
    this.tail = pending.catch(() => undefined);
    return pending;
  }

  persist(
    cache: ConfirmationCache,
    write: (next: ConfirmationSnapshot) => Promise<void>,
    decision?: CliDecision,
  ): Promise<void> {
    return this.serialize(async () => {
      const requests = new Map(cache.cliApprovals);
      const sessions = new Map(cache.cliSessionApprovals);
      if (decision) {
        const { previous, next } = decision;
        if (!same(requests.get(next.requestId), previous)) {
          throw new Error('Concurrent confirmation record changed');
        }
        requests.set(next.requestId, next);
        if (next.scope === 'tool_session' && next.approvedAt) {
          sessions.set(next.toolName, next);
        }
      }
      const snapshot = structuredClone({
        confirmations: Array.from(cache.confirmations),
        cliApprovals: Array.from(requests),
        cliSessionApprovals: Array.from(sessions),
        permissionPromptActive: cache.permissionPromptActive,
      });
      await write(snapshot);
      // Keep our own baseline. Unseen changes from other writers are not deletions.
      this.baseline = snapshot;
      if (decision) {
        const { next } = decision;
        cache.cliApprovals.set(next.requestId, next);
        if (next.scope === 'tool_session' && next.approvedAt) {
          cache.cliSessionApprovals.set(next.toolName, next);
        }
      }
    });
  }
}

interface ConfirmationCache {
  confirmations: Map<string, ConfirmationRecord>;
  cliApprovals: Map<string, CliApprovalRecord>;
  cliSessionApprovals: Map<string, CliApprovalRecord>;
  permissionPromptActive: boolean;
}
