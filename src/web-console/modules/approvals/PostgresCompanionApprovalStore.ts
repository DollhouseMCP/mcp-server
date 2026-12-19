import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { env } from '../../../config/env.js';
import { withSystemContext } from '../../../database/admin.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import type { DrizzleTx } from '../../../database/db-utils.js';
import { withUserContext } from '../../../database/rls.js';
import { approvalAuditEvents as audit, runtimeSessionPresence as presence, sessions } from '../../../database/schema/index.js';
import type { CliApprovalRecord } from '../../../handlers/mcp-aql/GatekeeperTypes.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { normalizeCliApprovalRecord, type AuditHmacResolver } from '../../../security/toolRedaction.js';
import { confirmationEntries } from '../../../state/confirmationSnapshot.js';
import type { ConsoleApprovalScope, SessionApprovalDto } from './ApprovalDtos.js';
import { PostgresSessionApprovalEventSink } from './ApprovalEvents.js';
import { ApprovalService } from './ApprovalService.js';
import { toCliApprovalScope } from './ApprovalStore.js';

interface Target {
  userId: string;
  sessionId: string;
  approvalId: string;
}

interface Decision extends Target {
  decision: 'approved' | 'denied';
  key: string;
  scope?: ConsoleApprovalScope;
  confirmationMethod?: 'biometric' | 'passcode';
}

type Result = { status: 200; body: SessionApprovalDto; changed: boolean }
  | { status: 400 | 404 | 409; body: { code: string } };

function activeOwner(userId: string) {
  return and(eq(presence.userId, userId), eq(presence.status, 'active'),
    isNull(presence.closedAt), gt(presence.leaseUntil, new Date()));
}

async function replay(tx: DrizzleTx, input: Decision, dto: SessionApprovalDto, hash: string): Promise<Result> {
  const [receipt] = await tx.select({ hash: audit.idempotencyKeyHash }).from(audit).where(and(
    eq(audit.userId, input.userId), eq(audit.sessionId, input.sessionId), eq(audit.id, input.approvalId),
    eq(audit.result, input.decision), eq(audit.decisionSource, 'companion_mobile'),
  ));
  if (dto.status === input.decision && receipt?.hash === hash) {
    return { status: 200, body: dto, changed: false };
  }
  return { status: 409, body: { code: 'approval_not_pending' } };
}

export class PostgresCompanionApprovalStore {
  constructor(private readonly db: DatabaseInstance, private readonly system: DatabaseInstance,
    private readonly resolver?: AuditHmacResolver) {}

  private normalize(record: CliApprovalRecord) {
    return normalizeCliApprovalRecord(record, env.DOLLHOUSE_AUDIT_RETAIN_RAW_INPUT, this.resolver);
  }

  // Presence is system-only. Read the actual approvals through the application role under RLS.
  private async activeSessions(userId: string, sessionId?: string) {
    const rows = await withSystemContext(this.system, tx => tx.select({ id: presence.sessionId })
      .from(presence).where(and(activeOwner(userId), sessionId === undefined ? undefined : eq(presence.sessionId, sessionId))));
    return rows.map(row => row.id);
  }

  async listPendingAcrossSessions(userId: string, limit = 50): Promise<SessionApprovalDto[]> {
    const ids = await this.activeSessions(userId);
    if (!ids.length) return [];
    const cap = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
    // Each JSONB entry is [requestId, record]. Filter before the global limit.
    const rows = await withUserContext(this.db, userId, tx => tx.execute<{
      session_id: string; record: CliApprovalRecord;
    }>(sql`
      SELECT ${sessions.sessionId}, item->1 AS record
      FROM ${sessions} CROSS JOIN LATERAL jsonb_array_elements(${sessions.cliApprovals}) AS item
      WHERE ${eq(sessions.userId, userId)} AND ${inArray(sessions.sessionId, ids)}
        AND item->>0 = item->1->>'requestId'
        AND item->1->>'approvedAt' IS NULL AND item->1->>'deniedAt' IS NULL
        AND item->1->>'cancelledAt' IS NULL AND item->1->>'expiredAt' IS NULL
        AND item->1->>'consumed' IS DISTINCT FROM 'true'
        AND (item->1->>'requestedAt')::timestamptz
          + COALESCE((item->1->>'ttlMs')::bigint, ${env.DOLLHOUSE_CLI_APPROVAL_TTL_MS}) * interval '1 millisecond' > clock_timestamp()
      ORDER BY (item->1->>'requestedAt')::timestamptz DESC, item->>0
      LIMIT ${cap}
    `));
    const approvals = await Promise.all(rows.map(async row =>
      ApprovalService.toDto(row.session_id, await this.normalize(row.record))));
    return approvals.filter(dto => dto.status === 'pending');
  }

  async find({ userId, sessionId, approvalId }: Target): Promise<SessionApprovalDto | null> {
    if (!(await this.activeSessions(userId, sessionId)).length) return null;
    const [row] = await withUserContext(this.db, userId, tx => tx.select({ entries: sessions.cliApprovals })
      .from(sessions).where(and(eq(sessions.userId, userId), eq(sessions.sessionId, sessionId))));
    const record = confirmationEntries(row?.entries ?? []).get(approvalId) as CliApprovalRecord | undefined;
    return record?.requestId === approvalId ? ApprovalService.toDto(sessionId, await this.normalize(record)) : null;
  }

  async decide(input: Decision): Promise<Result> {
    // Both audit tables require the system role. Lock the owned session and its
    // active lease together so concurrent callers see the committed receipt.
    const result = await withSystemContext(this.system, tx => this.decideLocked(tx, input));
    if (result.status === 200 && result.changed) {
      SecurityMonitor.logSecurityEvent({
        type: input.decision === 'approved' ? 'CLI_APPROVAL_GRANTED' : 'PERMISSION_PROMPT_DENIED',
        severity: 'LOW', source: 'CompanionApprovals', details: `Mobile approval ${input.decision}`,
      });
    }
    return result;
  }

  private async decideLocked(tx: DrizzleTx, input: Decision): Promise<Result> {
    const { userId, sessionId, approvalId, decision, confirmationMethod } = input;
    const owner = and(eq(sessions.userId, userId), eq(sessions.sessionId, sessionId));
    const [row] = await tx.select({ approvals: sessions.cliApprovals, grants: sessions.cliSessionApprovals,
      lease: presence.leaseUntil }).from(sessions).innerJoin(presence, eq(presence.sessionId, sessions.sessionId))
      .where(and(owner, activeOwner(userId))).for('update');
    const approvals = confirmationEntries(row?.approvals ?? []);
    const stored = approvals.get(approvalId) as CliApprovalRecord | undefined;
    if (!row || stored?.requestId !== approvalId) return { status: 404, body: { code: 'approval_not_found' } };
    const record = await this.normalize(stored);
    const now = new Date();
    if (row.lease <= now) return { status: 404, body: { code: 'approval_not_found' } };
    const dto = ApprovalService.toDto(sessionId, record, now);
    const hash = createHash('sha256').update(input.key).digest('hex');
    if (dto.status !== 'pending' || record.consumed) return replay(tx, input, dto, hash);
    const scope = input.scope ?? 'once';
    if (decision === 'approved' && !dto.allowed_scopes.includes(scope)) {
      return { status: 400, body: { code: 'scope_not_allowed' } };
    }
    const next = decision === 'approved'
      ? { ...record, approvedAt: now.toISOString(), scope: toCliApprovalScope(scope) }
      : { ...record, deniedAt: now.toISOString() };
    approvals.set(approvalId, next);
    const grants = confirmationEntries(row.grants);
    if (decision === 'approved' && next.scope === 'tool_session') grants.set(next.toolName, next);
    await tx.update(sessions).set({ cliApprovals: [...approvals], cliSessionApprovals: [...grants],
      updatedAt: now, lastActive: now }).where(owner);
    await PostgresSessionApprovalEventSink.recordInTransaction(tx, {
      type: 'console.session.approval.decided.v1', userId, sessionId, approvalId, decision, scope,
      toolName: record.toolName, operation: null, decisionSource: 'companion_mobile', confirmationMethod,
      idempotencyKeyHash: hash, correlationId: null, occurredAt: now,
    });
    return { status: 200, body: ApprovalService.toDto(sessionId, next, now), changed: true };
  }
}
