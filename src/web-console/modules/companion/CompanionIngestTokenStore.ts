import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { withSystemContext } from '../../../database/admin.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withUserContext } from '../../../database/rls.js';
import { companionIngestTokens as tokens } from '../../../database/schema/companion.js';
import { users } from '../../../database/schema/users.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import type { TokenRequest } from './CompanionIngestRouter.js';

const metadata = {
  token_id: tokens.id, label: tokens.label, source_scope: tokens.sourceScope,
  created_at: tokens.createdAt, expires_at: tokens.expiresAt,
};

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function audit(details: string): void {
  SecurityMonitor.logSecurityEvent({
    type: 'OPERATION_COMPLETED', severity: 'LOW', source: 'CompanionIngestTokenStore', details,
  });
}

export class CompanionIngestTokenStore {
  constructor(private readonly db: DatabaseInstance, private readonly system: DatabaseInstance) {}

  async mint(userId: string, input: TokenRequest) {
    const token = 'dhc_ing_' + randomBytes(32).toString('base64url');
    const [row] = await withUserContext(this.db, userId, tx => tx.insert(tokens).values({
      userId, label: input.label, sourceScope: input.source_scope, tokenHash: digest(token).toString('hex'),
      expiresAt: sql`now() + ${input.expires_in_days}::integer * interval '1 day'`,
    }).returning(metadata));
    audit('Companion ingest token minted');
    return { ...row, token };
  }

  list(userId: string) {
    return withUserContext(this.db, userId, tx => tx.select({ ...metadata, last_used_at: tokens.lastUsedAt })
      .from(tokens).where(and(eq(tokens.userId, userId), isNull(tokens.revokedAt))));
  }

  // The console shows history. Keep the mobile list's non-revoked contract intact.
  listForConsole(userId: string) {
    return withUserContext(this.db, userId, tx => tx.select({
      ...metadata, last_used_at: tokens.lastUsedAt,
      status: sql<string>`case when ${tokens.revokedAt} is not null then 'revoked'
        when ${tokens.expiresAt} <= now() then 'expired' else 'active' end`,
    }).from(tokens).where(eq(tokens.userId, userId)));
  }

  async revoke(userId: string, tokenId: string): Promise<boolean> {
    const rows = await withUserContext(this.db, userId, tx => tx.update(tokens).set({ revokedAt: sql`now()` })
      .where(and(eq(tokens.userId, userId), eq(tokens.id, tokenId), isNull(tokens.revokedAt)))
      .returning({ id: tokens.id }));
    if (rows.length) audit('Companion ingest token revoked');
    return rows.length > 0;
  }

  async authenticate(token: string) {
    const hash = digest(token);
    // Only the unique digest can identify the tenant before authentication.
    // Lock the matching credential through the last-use update to serialize revocation.
    return withSystemContext(this.system, async tx => {
      const [row] = await tx.select({
        id: tokens.id, userId: tokens.userId, sourceScope: tokens.sourceScope, hash: tokens.tokenHash,
      }).from(tokens).innerJoin(users, eq(users.id, tokens.userId)).where(and(
        eq(tokens.tokenHash, hash.toString('hex')), isNull(tokens.revokedAt),
        or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`now()`)),
        eq(users.activationState, 'active'), isNull(users.disabledAt), isNull(users.deletedAt),
      )).for('update', { of: tokens });
      if (!row || !timingSafeEqual(hash, Buffer.from(row.hash, 'hex'))) return null;
      await tx.update(tokens).set({ lastUsedAt: sql`clock_timestamp()` }).where(eq(tokens.id, row.id));
      return { userId: row.userId, sourceScope: row.sourceScope };
    });
  }
}
