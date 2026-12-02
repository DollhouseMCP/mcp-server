import { and, eq, isNull } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import type { DrizzleTx } from '../database/db-utils.js';
import { withSystemContext } from '../database/admin.js';
import { userAdminRoles, users } from '../database/schema/index.js';
import { adminComps } from '../database/schema/billing.js';
import { lockBillingPrincipal } from './PostgresBilling.js';
import type { Module, Principal, Tier } from './model.js';

async function requireAdmin(tx: DrizzleTx, actor: string): Promise<void> {
  const [role] = await tx.select({ id: userAdminRoles.id }).from(userAdminRoles)
    .innerJoin(users, eq(users.id, userAdminRoles.userId))
    .where(and(eq(userAdminRoles.userId, actor), eq(userAdminRoles.role,'admin'), isNull(userAdminRoles.revokedAt),
      isNull(users.deletedAt), isNull(users.disabledAt), eq(users.activationState,'active'))).for('share');
  if (!role) throw new Error('Active billing administrator required');
}
/** Console-only integration boundary: #3381 must additionally enforce CSRF/elevation.
 * Never register with MCP-AQL. Audit trigger retains fixed metadata, not grant reasons.
 */
export class AdminComps {
  constructor(private readonly db: DatabaseInstance) {}
  async grant(actor: string, principal: Principal, input: { tier: Tier; modules: Module[]; reason: string; expiresAt?: Date }): Promise<string> {
    return withSystemContext(this.db, async tx => {
      await requireAdmin(tx, actor);
      await lockBillingPrincipal(tx, principal);
      const [row] = await tx.insert(adminComps).values({ ...principal, ...input, grantedBy: actor }).returning({ id: adminComps.id });
      return row.id;
    });
  }
  async revoke(actor: string, id: string, now = new Date()): Promise<boolean> {
    return withSystemContext(this.db, async tx => {
      await requireAdmin(tx, actor);
      const [comp] = await tx.select().from(adminComps).where(eq(adminComps.id,id));
      if (!comp || comp.revokedAt) return false;
      await lockBillingPrincipal(tx, comp.userId ? {userId:comp.userId} : {orgId:comp.orgId!});
      const rows = await tx.update(adminComps).set({ revokedBy: actor, revokedAt: now })
        .where(and(eq(adminComps.id,id),isNull(adminComps.revokedAt))).returning({id:adminComps.id});
      return rows.length === 1;
    });
  }
}
