import { visitSequentially } from '../../../utils/visitSequentially.js';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, not, notInArray, or, sql } from 'drizzle-orm';
import { lockHookPolicyScopes } from '../../../database/hookPolicyLocks.js';
import { verifiedHookHost } from '../../../utils/localPermissionHookSessions.js';
import { sessions } from '../../../database/schema/sessions.js';
import { runtimeSessionPresence, sessionActivationRecords } from '../../../database/schema/webConsole.js';
import { readHookElementRevisions, type HookElementRevisions } from './HostedHookPolicy.js';
import { agentStates } from '../../../database/schema/agents.js';
import type { DrizzleTx } from '../../../database/db-utils.js';
import type { CliApprovalRecord } from '../../../handlers/mcp-aql/GatekeeperTypes.js';
import { currentHookPolicies, usableHookApproval, type HookApprovalGrant, type HookPolicyCheck } from './HookApprovalGrant.js';
import { timingSafeEqual } from 'node:crypto';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withSystemContext } from '../../../database/admin.js';
import { withUserContext } from '../../../database/rls.js';
import { users } from '../../../database/schema/users.js';
import { hookCredentials, hookDecisions, hookApprovalConsumptions } from '../../../database/schema/hookCredentials.js';
import { integrityFields } from '../../../utils/modelIntegrity.js';
import { assertUuid } from '../../stores/ConsoleStoreValidation.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { createHookCredential, hookTokenHash, hookTokenId, newHookToken, publicHookCredential,
  type HookCredential, type HookCredentialInput, type HookDecisionAudit, type HookStore } from './HookTypes.js';

const LAST_USED_REFRESH_MS = 60_000;
const INACTIVE_LIST_LIMIT = 200;
// Bound the time spent waiting for live session state while holding the locks.
const POLICY_RELOAD_TIMEOUT_MS = 5_000;
const inactiveCredential = or(isNotNull(hookCredentials.revokedAt), lte(hookCredentials.expiresAt, sql`now()`))!;

/** Authentication is the only unscoped read; every management/audit operation is tenant-bound. */
export class PostgresHookStore implements HookStore {
  constructor(private readonly db: DatabaseInstance) {}

  async issue(userId: string, input: HookCredentialInput) {
    const [issued] = await withSystemContext(this.db, tx => this.issueInTransaction(tx, userId, [input]));
    return issued;
  }

  /** Issue a batch in the caller's system transaction, alongside its handoff. */
  async issueInTransaction(tx: Parameters<Parameters<DatabaseInstance['transaction']>[0]>[0],
    userId: string, inputs: HookCredentialInput[]) {
    assertUuid(userId, 'userId');
    const [user] = await tx.select({ version: users.authzVersion }).from(users)
      .where(and(eq(users.id, userId), isNull(users.disabledAt), isNull(users.deletedAt),
        eq(users.activationState, 'active'))).limit(1).for('share');
    if (!user) throw new Error('Active account required');
    const issued = inputs.map(input => createHookCredential(userId, input, user.version));
    await tx.insert(hookCredentials).values(issued.map(entry => entry.credential));
    return issued.map(({ credential, token }) => ({ credential: publicHookCredential(credential), token }));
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
      if (row?.credential.scope !== 'permission:evaluate' || row.userVersion !== row.credential.authzVersion ||
          !/^[a-f0-9]{64}$/u.test(row.credential.tokenHash) ||
          !timingSafeEqual(Buffer.from(row.credential.tokenHash, 'hex'), Buffer.from(parsed.hash, 'hex'))) return null;
      const before = new Date(now.getTime() - LAST_USED_REFRESH_MS);
      if (row.credential.lastUsedAt === null || row.credential.lastUsedAt < before) {
        // Skip fresh rows entirely; the predicate also prevents concurrent stale
        // readers from each writing after the first request refreshes the row.
        await tx.update(hookCredentials).set({ lastUsedAt: now }).where(and(
          eq(hookCredentials.id, row.credential.id),
          or(isNull(hookCredentials.lastUsedAt), lt(hookCredentials.lastUsedAt, before)),
        ));
      }
      return fromRow(row.credential);
    });
  }

  async list(userId: string) {
    assertUuid(userId, 'userId');
    const owned = eq(hookCredentials.userId, userId);
    const newestFirst = [desc(hookCredentials.createdAt), asc(hookCredentials.id)];
    const rows = await withUserContext(this.db, userId, tx => {
      const recentInactive = tx.select({ id: hookCredentials.id }).from(hookCredentials)
        .where(and(owned, inactiveCredential)).orderBy(...newestFirst).limit(INACTIVE_LIST_LIMIT);
      return tx.select().from(hookCredentials)
        .where(and(owned, or(not(inactiveCredential), inArray(hookCredentials.id, recentInactive))))
        .orderBy(asc(inactiveCredential), ...newestFirst);
    });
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

  async revokeAllForUser(userId: string, revokedAt = new Date()): Promise<number> {
    assertUuid(userId, 'userId');
    const rows = await withUserContext(this.db, userId, tx => tx.update(hookCredentials).set({ revokedAt })
      .where(and(eq(hookCredentials.userId, userId), isNull(hookCredentials.revokedAt)))
      .returning({ id: hookCredentials.id }));
    return rows.length;
  }

  async purgeInactive(userId: string, id: string): Promise<'deleted' | 'active' | 'not_found'> {
    assertUuid(userId, 'userId'); assertUuid(id, 'credentialId');
    const owned = and(eq(hookCredentials.userId, userId), eq(hookCredentials.id, id));
    const result = await withUserContext(this.db, userId, async tx => {
      // Keep rotation or revocation from changing eligibility between lookup and delete.
      const [row] = await tx.select({ id: hookCredentials.id }).from(hookCredentials).where(owned).for('update');
      if (!row) return 'not_found';
      const { count } = await tx.delete(hookCredentials).where(and(owned, inactiveCredential));
      return count === 1 ? 'deleted' : 'active';
    });
    if (result === 'deleted') {
      SecurityMonitor.logSecurityEvent({
        type: 'OPERATION_COMPLETED', severity: 'LOW', source: 'PostgresHookStore',
        details: 'Inactive hook installation deleted', additionalData: { userId, id },
      });
    }
    return result;
  }

  async clearInactive(userId: string): Promise<number> {
    assertUuid(userId, 'userId');
    const { count } = await withUserContext(this.db, userId, tx => tx.delete(hookCredentials)
      .where(and(eq(hookCredentials.userId, userId), inactiveCredential)));
    SecurityMonitor.logSecurityEvent({
      type: 'OPERATION_COMPLETED', severity: 'LOW', source: 'PostgresHookStore',
      details: 'Inactive hook installations cleared', additionalData: { userId, count },
    });
    return count;
  }

  async audit(input: HookDecisionAudit): Promise<void> {
    await withUserContext(this.db, input.userId, async tx => { await tx.insert(hookDecisions).values(input); });
  }
  async decisions(userId: string): Promise<HookDecisionAudit[]> {
    assertUuid(userId, 'userId');
    const rows = await withUserContext(this.db, userId, tx => tx.select().from(hookDecisions)
      .where(eq(hookDecisions.userId, userId)).orderBy(desc(hookDecisions.createdAt)).limit(100));
    return rows.map(({ model_integrity, sessionIds, ...row }) => ({
      ...row,
      // Legacy JSONB values need not be arrays. Keep arbitrary JSON out of owner history.
      sessionIds: Array.isArray(sessionIds) ? sessionIds.filter(id => typeof id === 'string') : [],
      ...integrityFields(model_integrity),
    })) as HookDecisionAudit[];
  }
  async claimApprovals(c: HookCredential, grants: HookApprovalGrant[], policy: HookPolicyCheck, audit?: HookDecisionAudit): Promise<boolean> {
    if (!grants.length) return true;
    if (audit && (audit.userId !== c.userId || audit.credentialId !== c.id || audit.installationId !== c.installationId)) return false;
    if (grants.length > 500 || new Set(grants.map(g => g.approvalId)).size !== grants.length) return false;
    try {
      return await withUserContext(this.db, c.userId, async tx => {
        const credential = await tx.select().from(hookCredentials).where(and(eq(hookCredentials.id, c.id), eq(hookCredentials.userId, c.userId),
          eq(hookCredentials.version, c.version), isNull(hookCredentials.revokedAt), gt(hookCredentials.expiresAt, new Date()))).for('update');
        if (!credential[0]) throw new GrantUnavailable();
        const rows = await lockApprovedSessions(tx, fromRow(credential[0]), grants, policy);
        const claimed = await tx.insert(hookApprovalConsumptions).values(grants.map(g => ({ userId: c.userId,
          credentialId: c.id, approvalId: g.approvalId }))).onConflictDoNothing().returning({ id: hookApprovalConsumptions.approvalId });
        if (claimed.length !== grants.length) throw new GrantUnavailable();
        await visitSequentially(rows.values(), async row => {
          const wanted = new Set(grants.filter(g => g.sessionId === row.sessionId).map(g => g.approvalId));
          const entries = row.cliApprovals as Array<[string, CliApprovalRecord]>;
          const consumed = entries.map(([id, record]) => [id, wanted.has(id) ? { ...record, consumed: true } : record]);
          await tx.update(sessions).set({ cliApprovals: consumed, updatedAt: new Date() }).where(and(eq(sessions.userId, c.userId), eq(sessions.id, row.id)));
        });
        if (audit) await tx.insert(hookDecisions).values(audit);
        return true;
      });
    } catch (error_) {
      if (error_ instanceof GrantUnavailable) return false;
      throw error_;
    }
  }

}
function fromRow(row: typeof hookCredentials.$inferSelect): HookCredential {
  return row as HookCredential;
}

class GrantUnavailable extends Error {}

async function checkHostPeers(tx: DrizzleTx, c: HookCredential, sessionIds: string[], now: Date) {
  const peer = and(eq(runtimeSessionPresence.userId, c.userId), notInArray(runtimeSessionPresence.sessionId, sessionIds),
    eq(runtimeSessionPresence.transport, 'streamable-http'), eq(runtimeSessionPresence.status, 'active'),
    isNull(runtimeSessionPresence.closedAt));
  // Registration holds the host lock. A heartbeat can also revive an expired
  // lease without registering. Freeze those rows first, then use a fresh
  // READ COMMITTED snapshot to catch renewals that won the race.
  await tx.select({ sessionId: runtimeSessionPresence.sessionId }).from(runtimeSessionPresence)
    .where(and(peer, lte(runtimeSessionPresence.leaseUntil, now)))
    .orderBy(asc(runtimeSessionPresence.sessionId)).for('share');
  const peers = await tx.select({ clientName: runtimeSessionPresence.clientName }).from(runtimeSessionPresence)
    .where(and(peer, gt(runtimeSessionPresence.leaseUntil, now))).limit(500);
  if (peers.length + sessionIds.length >= 500 ||
      peers.some(p => verifiedHookHost(p.clientName ?? undefined) === c.hostPlatform)) throw new GrantUnavailable();
}

async function lockApprovedSessions(tx: DrizzleTx, c: HookCredential, grants: HookApprovalGrant[], policy: HookPolicyCheck) {
  const { userId } = c;
  const sessionIds = [...policy.snapshots.keys()];
  if (!sessionIds.length || sessionIds.length >= 500 || grants.some(g => !policy.snapshots.has(g.sessionId))) throw new GrantUnavailable();
  if (c.bindingMode !== 'host-strictest-union' && sessionIds.length !== 1) throw new GrantUnavailable();
  const pinned = c.bindingMode === 'pinned';
  if (pinned && sessionIds[0] !== c.pinnedSessionId) throw new GrantUnavailable();
  await lockHookPolicyScopes(tx, userId, sessionIds, pinned ? undefined : c.hostPlatform);
  const rows = await tx.select().from(sessions).where(and(eq(sessions.userId, userId),
    inArray(sessions.sessionId, sessionIds))).orderBy(asc(sessions.sessionId)).for('update');
  if (rows.length !== sessionIds.length) throw new GrantUnavailable();

  // Console activations reference runtime presence, not the approval session.
  // Lock that parent against FK inserts and its existing rows against removal.
  const now = new Date();
  if (!pinned) await checkHostPeers(tx, c, sessionIds, now);
  const presence = await tx.select({ sessionId: runtimeSessionPresence.sessionId, clientName: runtimeSessionPresence.clientName,
    leaseUntil: runtimeSessionPresence.leaseUntil }).from(runtimeSessionPresence)
    .where(and(eq(runtimeSessionPresence.userId, userId), inArray(runtimeSessionPresence.sessionId, sessionIds),
      eq(runtimeSessionPresence.transport, 'streamable-http'), eq(runtimeSessionPresence.status, 'active'),
      isNull(runtimeSessionPresence.closedAt), gt(runtimeSessionPresence.leaseUntil, now)))
    .orderBy(asc(runtimeSessionPresence.sessionId)).for('update');
  if (presence.length !== sessionIds.length) throw new GrantUnavailable();
  if (presence.some(p => verifiedHookHost(p.clientName ?? undefined) !== c.hostPlatform)) throw new GrantUnavailable();
  await tx.select({ sessionId: sessionActivationRecords.sessionId }).from(sessionActivationRecords)
    .where(inArray(sessionActivationRecords.sessionId, sessionIds))
    .orderBy(asc(sessionActivationRecords.sessionId), asc(sessionActivationRecords.elementType),
      asc(sessionActivationRecords.elementName)).for('share');

  // Reload the canonical reader after locking the running agents and definitions.
  await tx.select({ id: agentStates.id }).from(agentStates).where(and(eq(agentStates.userId, userId),
    inArray(agentStates.sessionId, sessionIds))).orderBy(asc(agentStates.id)).for('share');
  const names = new Set([...policy.snapshots.values()].flatMap(snapshot => snapshot.map(element => element.name)));
  const revisions = await readHookElementRevisions(tx, userId, [...names], true);
  await verifyCurrentPolicies(tx, userId, grants, policy, revisions);
  if (presence.some(p => p.leaseUntil.getTime() <= Date.now())) throw new GrantUnavailable();

  const approvals = new Map(rows.map(row => [row.sessionId, row.cliApprovals]));
  for (const grant of grants) {
    if (!findGrant(approvals.get(grant.sessionId), grant)) throw new GrantUnavailable();
  }
  const claimedSessions = new Set(grants.map(grant => grant.sessionId));
  return rows.filter(row => claimedSessions.has(row.sessionId));
}

async function verifyCurrentPolicies(tx: DrizzleTx, userId: string, grants: HookApprovalGrant[], policy: HookPolicyCheck,
  revisions: HookElementRevisions) {
  // A live lookup may resume after the timeout. Never give it a released connection.
  let active = true;
  const context = {
    revisions,
    get tx() {
      if (!active) throw new GrantUnavailable();
      return tx;
    },
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), POLICY_RELOAD_TIMEOUT_MS);
  });
  try {
    const current = await Promise.race([currentHookPolicies(userId, grants, policy, context), timeout]);
    if (!current) throw new GrantUnavailable();
  } finally {
    active = false;
    clearTimeout(timer);
  }
}

function findGrant(raw: unknown, grant: HookApprovalGrant): boolean {
  if (!Array.isArray(raw)) return false;
  const matches = raw.filter(entry => Array.isArray(entry) && entry[0] === grant.approvalId);
  return matches.length === 1 && usableHookApproval(matches[0][1] as CliApprovalRecord, grant.inputHash);
}
