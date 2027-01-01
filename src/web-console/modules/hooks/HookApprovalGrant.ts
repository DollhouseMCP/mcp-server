import { createHash } from 'node:crypto';
import type { CliApprovalRecord } from '../../../handlers/mcp-aql/GatekeeperTypes.js';
import type { ActiveElement } from '../../../handlers/mcp-aql/policies/ElementPolicies.js';
import { canonicalJSON } from '../../../security/toolRedaction.js';
import type { HookPolicyReadContext, HostedHookPolicyReader } from './HostedHookPolicy.js';

export interface HookApprovalGrant {
  readonly sessionId: string;
  readonly approvalId: string;
  readonly inputHash: string;
  readonly policyRevision: string;
}

/** Include peers which allowed without a grant in the strictest-union check. */
export interface HookPolicyCheck {
  readonly snapshots: ReadonlyMap<string, readonly ActiveElement[]>;
  readonly reader: HostedHookPolicyReader;
}

/** Only the enclosing exact-input HMAC is persisted. Collection order is immaterial. */
export function hookPolicyRevision(policy: readonly ActiveElement[]): string {
  const hashes = policy.map(element => createHash('sha256').update(canonicalJSON(element)).digest('hex'));
  hashes.sort((a, b) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(hashes)).digest('hex');
}

/** Called by the store under its consumption locks, before validating the grant TTL. */
export async function currentHookPolicies(
  userId: string, grants: readonly HookApprovalGrant[], check: HookPolicyCheck, context?: HookPolicyReadContext,
): Promise<boolean> {
  const { snapshots, reader } = check;
  if (grants.some(grant => !snapshots.has(grant.sessionId))) return false;
  const revisions = new Map(Array.from(snapshots, ([id, policy]) => [id, hookPolicyRevision(policy)]));
  if (grants.some(grant => revisions.get(grant.sessionId) !== grant.policyRevision)) return false;
  const checks = Array.from(revisions, async ([sessionId, revision]) => {
    try {
      const current = await reader.load(userId, sessionId, undefined, context);
      return hookPolicyRevision(current) === revision;
    } catch {
      return false;
    }
  });
  return (await Promise.all(checks)).every(Boolean);
}

export function usableHookApproval(record: CliApprovalRecord, inputHash: string, now = Date.now()): boolean {
  const ttl = record.ttlMs ?? 300000, requested = Date.parse(record.requestedAt);
  const approved = Date.parse(record.approvedAt ?? '');
  return record.policySource === 'hosted_hook' && record.scope === 'single' && !record.consumed &&
    !record.deniedAt && !record.expiredAt && !record.cancelledAt && record.toolInputHash === inputHash &&
    Number.isFinite(requested) && Number.isFinite(approved) && requested <= approved && approved <= now &&
    Number.isFinite(ttl) && ttl > 0 && ttl <= 300000 && requested + ttl > now;
}
