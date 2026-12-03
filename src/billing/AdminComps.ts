import { and, eq, isNull } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import type { DrizzleTx } from '../database/db-utils.js';
import { withSystemContext } from '../database/admin.js';
import { userAdminRoles, users } from '../database/schema/index.js';
import { adminComps } from '../database/schema/billing.js';
import type { ConsoleAdminAuditEvent } from '../web-console/audit/IAdminAuditWriter.js';
import type { PostgresAdminAuditWriter } from '../web-console/audit/PostgresAdminAuditWriter.js';
import { lockBillingPrincipal } from './PostgresBilling.js';
import type { Module, Principal, Tier } from './model.js';

export type AdminCompAuditWriter = Pick<PostgresAdminAuditWriter, 'writeWithTx'>;

export type AdminCompAuditContext = Pick<
  ConsoleAdminAuditEvent,
  | 'actorUserId'
  | 'actorSub'
  | 'actorRole'
  | 'actorCapabilityRole'
  | 'actorConsoleSessionHash'
  | 'capability'
  | 'elevationAcr'
  | 'elevationAmr'
  | 'elevationAuthTime'
  | 'correlationId'
  | 'endpoint'
  | 'clientIp'
  | 'userAgent'
>;

export interface AdminCompGrantInput {
  readonly tier: Tier;
  readonly modules: Module[];
  readonly reason: string;
  readonly expiresAt?: Date;
}

async function requireAdmin(tx: DrizzleTx, actor: string): Promise<void> {
  const [role] = await tx.select({ id: userAdminRoles.id }).from(userAdminRoles)
    .innerJoin(users, eq(users.id, userAdminRoles.userId))
    .where(and(eq(userAdminRoles.userId, actor), eq(userAdminRoles.role, 'admin'), isNull(userAdminRoles.revokedAt),
      isNull(users.deletedAt), isNull(users.disabledAt), eq(users.activationState, 'active'))).for('share');
  if (!role) throw new Error('Active billing administrator required');
}

function buildCompAuditEvent(
  audit: AdminCompAuditContext,
  operation: 'billing.comp.granted' | 'billing.comp.revoked',
  compId: string,
  targetUserId: string | null,
  argsRedacted: Readonly<Record<string, unknown>>,
  occurredAt: Date,
): ConsoleAdminAuditEvent {
  return {
    occurredAt,
    actorUserId: audit.actorUserId,
    actorSub: audit.actorSub,
    actorRole: audit.actorRole ?? 'admin',
    actorCapabilityRole: audit.actorCapabilityRole,
    actorConsoleSessionHash: Buffer.from(audit.actorConsoleSessionHash),
    capability: audit.capability,
    elevationAcr: audit.elevationAcr,
    elevationAmr: [...audit.elevationAmr],
    elevationAuthTime: audit.elevationAuthTime ? new Date(audit.elevationAuthTime) : null,
    correlationId: audit.correlationId,
    endpoint: audit.endpoint,
    operation,
    resourceKind: 'billing_admin_comp',
    resourceId: compId,
    targetUserId,
    argsRedacted,
    result: 'approved',
    errorCode: null,
    resultDetailRedacted: null,
    clientIp: audit.clientIp,
    userAgent: audit.userAgent,
  };
}

/**
 * Console-only integration boundary: #3381 must additionally enforce CSRF/elevation.
 * Never register with MCP-AQL. Grant and revoke append fixed metadata (never the
 * free-form reason) into the HMAC-chained `admin_audit_events` trail in the same tx.
 */
export class AdminComps {
  constructor(
    private readonly db: DatabaseInstance,
    private readonly auditWriter: AdminCompAuditWriter,
  ) {}

  async grant(
    audit: AdminCompAuditContext,
    principal: Principal,
    input: AdminCompGrantInput,
    now = new Date(),
  ): Promise<string> {
    return withSystemContext(this.db, async tx => {
      await requireAdmin(tx, audit.actorUserId);
      await lockBillingPrincipal(tx, principal);
      const [row] = await tx.insert(adminComps)
        .values({ ...principal, ...input, grantedBy: audit.actorUserId })
        .returning({ id: adminComps.id });
      // Keys are ordered by ascending length to match PostgreSQL JSONB canonical order
      // so verifyAdminAuditRow HMAC verification stays identical across DB roundtrips.
      const argsRedacted: Record<string, unknown> = principal.orgId
        ? {
            tier: input.tier,
            orgId: principal.orgId,
            compId: row.id,
            modules: [...input.modules],
            expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
            principalKind: 'org',
          }
        : {
            tier: input.tier,
            compId: row.id,
            modules: [...input.modules],
            expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
            principalKind: 'user',
          };
      await this.auditWriter.writeWithTx(
        tx,
        buildCompAuditEvent(audit, 'billing.comp.granted', row.id, principal.userId ?? null, argsRedacted, now),
      );
      return row.id;
    });
  }

  async revoke(audit: AdminCompAuditContext, id: string, now = new Date()): Promise<boolean> {
    return withSystemContext(this.db, async tx => {
      await requireAdmin(tx, audit.actorUserId);
      const [comp] = await tx.select().from(adminComps).where(eq(adminComps.id, id));
      if (!comp || comp.revokedAt) return false;
      await lockBillingPrincipal(tx, comp.userId ? { userId: comp.userId } : { orgId: comp.orgId! });
      const rows = await tx.update(adminComps).set({ revokedBy: audit.actorUserId, revokedAt: now })
        .where(and(eq(adminComps.id, id), isNull(adminComps.revokedAt))).returning({ id: adminComps.id });
      if (rows.length !== 1) return false;
      const argsRedacted: Record<string, unknown> = comp.orgId
        ? { orgId: comp.orgId, compId: id, principalKind: 'org' }
        : { compId: id, principalKind: 'user' };
      await this.auditWriter.writeWithTx(
        tx,
        buildCompAuditEvent(audit, 'billing.comp.revoked', id, comp.userId ?? null, argsRedacted, now),
      );
      return true;
    });
  }
}
