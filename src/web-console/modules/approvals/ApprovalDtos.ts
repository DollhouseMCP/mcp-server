import type { IntegrationEntryPoint } from '../../../security/IntegrationEntryPoint.js';
import type { ApprovalContextEnvelope } from '../../../security/contextEnvelope.js';
export type ConsoleApprovalStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'cancelled_session_terminated';

export type ConsoleApprovalScope = 'once' | 'session' | 'input_session';

export interface SessionApprovalDto {
  readonly context?: ApprovalContextEnvelope;
  readonly source: 'mcp_aql' | 'supervision_gateway';
  readonly entry_point?: IntegrationEntryPoint;
  readonly approval_id: string;
  readonly session_id: string;
  readonly status: ConsoleApprovalStatus;
  readonly tool_name: string;
  readonly tool_input_digest: Record<string, unknown>;
  readonly tool_input_detail: Record<string, unknown> | null;
  readonly risk_level: string;
  readonly risk_score: number;
  readonly irreversible: boolean;
  readonly reason: string;
  readonly policy_source: string | null;
  readonly scope: ConsoleApprovalScope;
  readonly allowed_scopes: readonly ConsoleApprovalScope[];
  readonly requested_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
}

export interface SessionApprovalListDto {
  readonly gateway_unavailable?: boolean;
  readonly approvals: readonly SessionApprovalDto[];
}
