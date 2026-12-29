import { decideGatewayApproval, GATEWAY_PREFIX, mergedApprovals } from '../supervision/GatewayApprovals.js';
import { gatewaySessionDecision } from '../supervision/GatewayContract.js';
import type { GatewayLinks } from '../supervision/SupervisionGatewayClient.js';
import { env } from '../../../config/env.js';
import { projectContext } from '../../../security/contextEnvelope.js';
import { effectiveCliApprovalScopes } from '../../../handlers/mcp-aql/CliApprovalScopes.js';
import type { ConsoleHandlerResult, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import { requireConsoleRequestContext } from '../../platform/ConsoleRequestContext.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { IRuntimeSessionControlStore } from '../../services/runtime/IRuntimeSessionControlStore.js';
import type { ConsoleApprovalScope, ConsoleApprovalStatus, SessionApprovalDto, SessionApprovalListDto } from './ApprovalDtos.js';
import type { ISessionApprovalEventSink } from './ApprovalEvents.js';
import type { ConsoleApprovalRecord, SessionApprovalStore } from './ApprovalStore.js';
import { toCliApprovalScope, toConsoleApprovalScope } from './ApprovalStore.js';
import type {
  ApprovalDialog, ConsoleTokenStore, DialogApprovalRequest, DialogApprovalResult,
} from '../../../web/console/consoleToken.js';

export class ApprovalService {
  constructor(private readonly options: {
    readonly gatewayLinks?: GatewayLinks;
    readonly runtimeStore: IRuntimeSessionControlStore;
    readonly approvalStore: SessionApprovalStore;
    readonly eventSink?: ISessionApprovalEventSink | null;
    readonly now?: () => Date;
  }) {}

  /**
   * Server-only entry point for dialog-backed operations. The token store calls
   * the dialog directly and hands back a decision, so the proof cannot reach
   * route middleware, the action's persistent record, or its audit event.
   * The action checks the pending request and operation digest again at commit.
   */
  static async approveFromDialog(options: {
    readonly request: DialogApprovalRequest;
    readonly tokenStore: ConsoleTokenStore;
    readonly dialog: ApprovalDialog;
    readonly commit: (request: DialogApprovalRequest) => Promise<boolean>;
  }): Promise<DialogApprovalResult> {
    const { requestId, sessionId, operationDigest, expiresAt } = options.request;
    const request = Object.freeze({ requestId, sessionId, operationDigest, expiresAt });
    const result = await options.tokenStore.confirmApprovalFromDialog(request, options.dialog);
    if (result !== 'approved') return result;
    if (expiresAt <= Date.now()) return 'expired';
    return await options.commit(request) ? 'approved' : 'refused';
  }

  async list(req: ConsoleRequest, sessionId: string): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    if (!await this.isOwnedActiveSession(actor.userId, sessionId)) return notFound();
    const records = await this.options.approvalStore.list(actor.userId, sessionId);
    const body: SessionApprovalListDto = await mergedApprovals(
      records.map(record => ApprovalService.toDto(sessionId, record, this.now())),
      this.options.gatewayLinks?.get(actor.userId), sessionId,
    );
    return { status: 200, body };
  }

  async decide(
    req: ConsoleRequest,
    sessionId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
  ): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    if (!await this.isOwnedActiveSession(actor.userId, sessionId)) return notFound();
    if (approvalId.startsWith(GATEWAY_PREFIX)) {
      const body = gatewaySessionDecision.safeParse(req.body ?? {});
      if (!body.success) return validationProblem('Gateway approvals accept only scope "once" and an optional reason.');
      return decideGatewayApproval(this.options.gatewayLinks?.get(actor.userId), {
        userId: actor.userId, sessionId, approvalId, source: 'dollhouse_console',
        action: gatewayActions[decision], reason: body.data.reason,
      });
    }
    const parsed = parseDecisionBody(req.body);
    if (parsed.kind === 'invalid') return validationProblem(parsed.detail);
    if (!isApprovalId(approvalId)) return validationProblem('approval_id path parameter is invalid.');

    const record = await this.options.approvalStore.find(actor.userId, sessionId, approvalId);
    if (!record) return notFound('Approval was not found.');
    const currentStatus = ApprovalService.statusOf(record, this.now());
    if (currentStatus !== 'pending') {
      return { status: 200, body: ApprovalService.toDto(sessionId, record, this.now()) };
    }
    const allowedScopes = effectiveCliApprovalScopes(record);
    const requestedScope = parsed.scope === 'session' && allowedScopes?.includes('input_session')
      ? 'input_session' : toCliApprovalScope(parsed.scope);
    if (decision === 'approved' && (
      (requestedScope === 'input_session' && !allowedScopes?.includes('input_session')) ||
      (allowedScopes && !allowedScopes.includes(requestedScope))
    )) {
      return validationProblem(
        `scope "${parsed.scope}" is not allowed for this approval; use ` +
        (allowedScopes ?? ['single', 'tool_session']).map(scope => `"${toConsoleApprovalScope(scope)}"`).join(' or ') + '.',
      );
    }

    const decidedAt = this.now().toISOString();
    const updated: ConsoleApprovalRecord = decision === 'approved'
      ? {
        ...record,
        allowedScopes,
        approvedAt: decidedAt,
        scope: requestedScope,
      }
      : {
        ...record,
        deniedAt: decidedAt,
      };
    await this.options.approvalStore.save(actor.userId, sessionId, approvalId, updated);
    await this.recordEvent(actor.userId, sessionId, record, decision, toConsoleApprovalScope(requestedScope), requireConsoleRequestContext(req).correlationId);
    return { status: 200, body: ApprovalService.toDto(sessionId, updated, this.now()) };
  }

  private async isOwnedActiveSession(userId: string, sessionId: string): Promise<boolean> {
    const session = await this.options.runtimeStore.findPresence(sessionId, this.now());
    return session?.userId === userId;
  }

  private static statusOf(record: ConsoleApprovalRecord, now: Date): ConsoleApprovalStatus {
    if (record.cancelledAt) return 'cancelled_session_terminated';
    if (record.deniedAt) return 'denied';
    if (record.approvedAt) return 'approved';
    if (record.expiredAt) return 'expired';
    if (this.expiresAt(record).getTime() <= now.getTime()) return 'expired';
    return 'pending';
  }

  static toDto(sessionId: string, record: ConsoleApprovalRecord, now = new Date()): SessionApprovalDto {
    const status = this.statusOf(record, now);
    const allowedScopes = effectiveCliApprovalScopes(record);
    return {
      source: 'mcp_aql',
      ...projectContext(record.context),
      approval_id: record.requestId,
      session_id: sessionId,
      status,
      tool_name: record.toolName,
      ...(record.entry_point ? { entry_point: record.entry_point } : {}),
      tool_input_digest: record.toolInputDigest,
      tool_input_detail: record.toolInputDetail ?? null,
      risk_level: record.riskLevel,
      risk_score: record.riskScore,
      irreversible: record.irreversible,
      reason: record.denyReason,
      policy_source: record.policySource ?? null,
      scope: toConsoleApprovalScope(record.scope),
      allowed_scopes: allowedScopes?.map(toConsoleApprovalScope) ?? ['once', 'session'],
      requested_at: record.requestedAt,
      expires_at: this.expiresAt(record).toISOString(),
      decided_at: record.approvedAt ?? record.deniedAt ?? record.expiredAt ?? record.cancelledAt ?? null,
    };
  }

  private static expiresAt(record: ConsoleApprovalRecord): Date {
    return new Date(Date.parse(record.requestedAt) + (record.ttlMs ?? env.DOLLHOUSE_CLI_APPROVAL_TTL_MS));
  }

  private async recordEvent(
    userId: string,
    sessionId: string,
    record: ConsoleApprovalRecord,
    decision: 'approved' | 'denied',
    scope: ConsoleApprovalScope,
    correlationId: string,
  ): Promise<void> {
    await this.options.eventSink?.recordApprovalDecision({
      type: 'console.session.approval.decided.v1',
      userId,
      sessionId,
      approvalId: record.requestId,
      decision,
      scope,
      toolName: record.toolName,
      operation: null,
      decisionSource: 'user_prompt',
      correlationId,
      occurredAt: this.now(),
    });
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

const gatewayActions = { approved: 'approve', denied: 'deny' } as const;

type ParsedDecisionBody =
  | { readonly kind: 'valid'; readonly scope: ConsoleApprovalScope }
  | { readonly kind: 'invalid'; readonly detail: string };

function parseDecisionBody(body: unknown): ParsedDecisionBody {
  if (body === undefined || body === null) return { kind: 'valid', scope: 'once' };
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { kind: 'invalid', detail: 'Request body must be a JSON object when provided.' };
  }
  const scope = (body as Record<string, unknown>).scope;
  if (scope === undefined) return { kind: 'valid', scope: 'once' };
  if (scope !== 'once' && scope !== 'session' && scope !== 'input_session') {
    return { kind: 'invalid', detail: 'scope must be "once", "session", or "input_session".' };
  }
  return { kind: 'valid', scope };
}

function isApprovalId(value: string): boolean {
  return /^cli-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function notFound(detail = 'Runtime session was not found.'): ConsoleHandlerResult {
  return {
    status: 404,
    body: {
      type: 'about:blank',
      title: 'Not found',
      status: 404,
      code: 'not_found',
      detail,
    },
  };
}

function validationProblem(detail: string): ConsoleHandlerResult {
  return {
    status: 422,
    body: {
      type: 'about:blank',
      title: 'Validation failed',
      status: 422,
      code: 'validation_failed',
      detail,
    },
  };
}
