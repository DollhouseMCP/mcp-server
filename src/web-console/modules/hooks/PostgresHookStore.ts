import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { timingSafeEqual } from 'node:crypto';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withSystemContext } from '../../../database/admin.js';
import { withUserContext } from '../../../database/rls.js';
import { users } from '../../../database/schema/users.js';
import { hookCredentials, hookDecisions, hookApprovalConsumptions } from '../../../database/schema/hookCredentials.js';
import { assertUuid } from '../../stores/ConsoleStoreValidation.js';
import { createHookCredential, hookTokenHash, hookTokenId, newHookToken, publicHookCredential,
  type HookCredential, type HookCredentialInput, type HookDecisionAudit, type HookStore } from './HookTypes.js';

/** Authentication is the only unscoped read; every management/audit operation is tenant-bound. */
export class PostgresHookStore implements HookStore {
  constructor(private readonly db: DatabaseInstance) {}

  async issue(userId: string, input: HookCredentialInput) {
    assertUuid(userId, 'userId');
    const user = await withSystemContext(this.db, tx => tx.select({ version: users.authzVersion }).from(users)
      .where(and(eq(users.id, userId), isNull(users.disabledAt), isNull(users.deletedAt), eq(users.activationState, 'active'))).limit(1));
    if (!user[0]) throw new Error('Active account required');
    const { credential, token } = createHookCredential(userId, input, user[0].version);
    await withUserContext(this.db, userId, async tx => { await tx.insert(hookCredentials).values(credential); });
    return { credential: publicHookCredential(credential), token };
  }

  async verify(authorization: unknown): Promise<HookCredential | null> {
    const parsed = hookTokenId(authorization);
    if (!parsed) return null;
    const now = new Date();
    return withSystemContext(this.db, async tx => {
      const rows = await tx.select({ credential: hookCredentials, userVersion: users.authzVersion }).from(hookCredentials)
        .innerJoin(users, eq(users.id, hookCredentials.userId))
        .where(and(eq(hookCredentials.id, parsed.id), isNull(hookCredentials.revokedAt), gt(hookCredentials.expiresAt, now),
          isNull(users.disabledAt), isNull(users.deletedAt), eq(users.activationState, 'active'))).limit(1);
      const row = rows[0];
      if (!row || row.credential.scope !== 'permission:evaluate' || row.userVersion !== row.credential.authzVersion ||
          !/^[a-f0-9]{64}$/u.test(row.credential.tokenHash) ||
          !timingSafeEqual(Buffer.from(row.credential.tokenHash, 'hex'), Buffer.from(parsed.hash, 'hex'))) return null;
      await tx.update(hookCredentials).set({ lastUsedAt: now }).where(eq(hookCredentials.id, row.credential.id));
      return fromRow(row.credential);
    });
  }

  async list(userId: string) {
    assertUuid(userId, 'userId');
    const rows = await withUserContext(this.db, userId, tx => tx.select().from(hookCredentials)
      .where(eq(hookCredentials.userId, userId)).orderBy(desc(hookCredentials.createdAt)).limit(200));
    return rows.map(row => publicHookCredential(fromRow(row)));
  }

  async update(userId: string, id: string, input: HookCredentialInput, rotate: boolean) {
    assertUuid(userId, 'userId'); assertUuid(id, 'credentialId');
    const token = rotate ? newHookToken(id) : undefined;
    const rows = await withUserContext(this.db, userId, async tx => {
      const previous = await tx.select().from(hookCredentials).where(and(eq(hookCredentials.userId, userId), eq(hookCredentials.id, id))).for('update');
      const current = previous[0];
      if (!current || current.revokedAt || current.hostPlatform !== input.hostPlatform) return [];
      return tx.update(hookCredentials).set({
        ...(rotate ? {} : { pinnedSessionId: input.pinnedSessionId, bindingMode: input.bindingMode,
          zeroSessionPolicy: input.zeroSessionPolicy, baselineElements: input.baselineElements }),
        version: current.version + 1,
        ...(token ? { tokenHash: hookTokenHash(token), expiresAt: new Date(Date.now() + input.expiresInDays * 86400000) } : {}),
      }).where(and(eq(hookCredentials.userId, userId), eq(hookCredentials.id, id))).returning();
    });
    return rows[0] ? { credential: publicHookCredential(fromRow(rows[0])), ...(token ? { token } : {}) } : null;
  }

  async revoke(userId: string, id: string): Promise<boolean> {
    assertUuid(userId, 'userId'); assertUuid(id, 'credentialId');
    const rows = await withUserContext(this.db, userId, tx => tx.update(hookCredentials).set({ revokedAt: new Date() })
      .where(and(eq(hookCredentials.userId, userId), eq(hookCredentials.id, id))).returning({ id: hookCredentials.id }));
    return rows.length === 1;
  }

  async audit(input: HookDecisionAudit): Promise<void> {
    await withUserContext(this.db, input.userId, async tx => { await tx.insert(hookDecisions).values(input); });
  }
  async decisions(userId: string): Promise<HookDecisionAudit[]> {
    assertUuid(userId, 'userId');
    const rows = await withUserContext(this.db, userId, tx => tx.select().from(hookDecisions)
      .where(eq(hookDecisions.userId, userId)).orderBy(desc(hookDecisions.createdAt)).limit(100));
    return rows as HookDecisionAudit[];
  }
  async claimApproval(userId: string, credentialId: string, approvalId: string): Promise<boolean> {
    const rows = await withUserContext(this.db, userId, tx => tx.insert(hookApprovalConsumptions)
      .values({ userId, credentialId, approvalId }).onConflictDoNothing().returning({ id: hookApprovalConsumptions.approvalId }));
    return rows.length === 1;
  }
}
function fromRow(row: typeof hookCredentials.$inferSelect): HookCredential {
  return row as HookCredential;
}
