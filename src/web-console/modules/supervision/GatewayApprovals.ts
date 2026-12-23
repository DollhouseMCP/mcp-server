import type { SessionApprovalDto, SessionApprovalListDto } from '../approvals/ApprovalDtos.js';
import type { GatewayConfirmation } from './GatewayContract.js';
import { GatewayError } from './GatewayTransport.js';
import type { SupervisionGatewayClient } from './SupervisionGatewayClient.js';

// A disjoint namespace lets existing Companion action URLs dispatch safely
// even when the two services issue identical confirmation IDs.
export const GATEWAY_PREFIX = 'gateway-';

export function gatewayApproval(item: GatewayConfirmation): SessionApprovalDto {
  const { confirmation_id, effect_id, correlation_id, session_id, created_at, expires_at, candidate_sha256 } = item;
  const tools = item.actions?.map(action => action.tool).filter(Boolean).join(', ');
  const actions = item.actions?.map(({ ordinal, input_sha256 }) => ({ ordinal, input_sha256 }));
  return {
    source: 'supervision_gateway', approval_id: GATEWAY_PREFIX + confirmation_id, session_id,
    tool_name: tools || item.tool_name || item.tool || item.action || 'Supervised action',
    tool_input_digest: { effect_id, correlation_id, candidate_sha256, actions }, tool_input_detail: null,
    risk_level: 'unknown', risk_score: 0, irreversible: false, status: 'pending',
    reason: item.action_summary || item.tool_summary || item.summary || item.action || 'Confirmation required',
    policy_source: 'supervision_gateway', scope: 'once', allowed_scopes: ['once'],
    requested_at: created_at, expires_at, decided_at: null,
  };
}

export async function mergedApprovals(local: SessionApprovalDto[], client?: SupervisionGatewayClient,
  sessionId?: string, limit?: number): Promise<SessionApprovalListDto> {
  if (!client) return { approvals: local };
  try {
    const pending = await client.approvals();
    const gateway = pending.filter(item => !sessionId || item.session_id === sessionId).map(gatewayApproval);
    const approvals = [...local, ...gateway].sort((a, b) => Date.parse(b.requested_at) - Date.parse(a.requested_at));
    return { approvals: approvals.slice(0, limit) };
  } catch {
    // Local approvals must remain usable during a gateway outage.
    return { approvals: local, gateway_unavailable: true };
  }
}

export async function findGatewayApproval(client: SupervisionGatewayClient | undefined, sessionId: string, id: string) {
  const pending = await client?.approvals();
  const item = pending?.find(row => row.session_id === sessionId && GATEWAY_PREFIX + row.confirmation_id === id);
  return item && gatewayApproval(item);
}

export async function decideGatewayApproval(client: SupervisionGatewayClient | undefined, target: {
  userId: string; sessionId: string; approvalId: string; action: 'approve' | 'deny';
  source: 'companion' | 'dollhouse_console'; reason?: string;
}) {
  if (!client) return { status: 404, body: { code: 'approval_not_found' } };
  try {
    const item = await findGatewayApproval(client, target.sessionId, target.approvalId);
    if (!item) return { status: 409, body: { code: 'confirmation_not_pending' } };
    const result = await client.decide(target.approvalId.slice(GATEWAY_PREFIX.length), target.action,
      target.userId, target.source, target.reason);
    return { status: 200, body: {
      ...item, status: target.action === 'approve' ? 'approved' : 'denied', decided_at: result.decided_at ?? new Date().toISOString(),
    } };
  } catch (error) {
    if (error instanceof GatewayError && error.status === 409) {
      return { status: 409, body: { code: 'confirmation_not_pending' } };
    }
    return { status: 502, body: { code: 'gateway_unavailable' } };
  }
}
