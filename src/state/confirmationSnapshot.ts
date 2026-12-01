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
export function mergeConfirmationSnapshot(base: ConfirmationSnapshot, next: ConfirmationSnapshot, current: ConfirmationSnapshot): ConfirmationSnapshot {
  const promptChanged = base.permissionPromptActive !== next.permissionPromptActive;
  return {
    confirmations: mergeEntries(base.confirmations, next.confirmations, current.confirmations),
    cliApprovals: mergeEntries(base.cliApprovals, next.cliApprovals, current.cliApprovals),
    cliSessionApprovals: mergeEntries(base.cliSessionApprovals, next.cliSessionApprovals, current.cliSessionApprovals),
    permissionPromptActive: promptChanged ? next.permissionPromptActive : current.permissionPromptActive,
  };
}
function entries(value: unknown): Map<string, unknown> {
  if (!Array.isArray(value)) throw new Error('Invalid persisted confirmation state');
  const result = new Map<string, unknown>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[1] || typeof entry[1] !== 'object' || result.has(entry[0])) throw new Error('Invalid persisted confirmation entry');
    result.set(entry[0], entry[1]);
  }
  return result;
}
function mergeEntries(before: unknown, after: unknown, latest: unknown): Array<[string, unknown]> {
  const base = entries(before), next = entries(after), current = entries(latest);
  for (const key of new Set([...base.keys(), ...next.keys()])) {
    if (same(base.get(key), next.get(key))) continue;
    if (!same(current.get(key), base.get(key)) && !same(current.get(key), next.get(key))) throw new Error('Concurrent confirmation record changed');
    if (next.has(key)) current.set(key, next.get(key)); else current.delete(key);
  }
  return Array.from(current);
}

function same(a: unknown, b: unknown): boolean {
  // Records are JSON-compatible data. canonicalJSON already omits optional
  // undefined properties and normalizes undefined array entries for JSONB.
  return canonicalJSON(a ?? null) === canonicalJSON(b ?? null);
}
