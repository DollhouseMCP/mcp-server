import type { CliApprovalRecord } from '../../../handlers/mcp-aql/GatekeeperTypes.js';
export interface HookApprovalGrant { sessionId: string; approvalId: string; inputHash: string }
export function usableHookApproval(record: CliApprovalRecord, inputHash: string, now = Date.now()): boolean {
  const ttl = record.ttlMs ?? 300000, requested = Date.parse(record.requestedAt);
  return record.policySource === 'hosted_hook' && record.scope === 'single' && Boolean(record.approvedAt) && !record.consumed &&
    !record.deniedAt && !record.expiredAt && !record.cancelledAt && record.toolInputHash === inputHash &&
    Number.isFinite(requested) && requested <= now && Number.isFinite(ttl) && ttl > 0 && ttl <= 300000 && requested + ttl > now;
}
