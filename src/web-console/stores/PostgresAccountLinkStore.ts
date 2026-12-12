import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { invitationIdentityAllowedSql } from '../../auth/InvitationAuthenticationPolicy.js';
import type { VerifiedLogin } from '../../auth/embedded-as/accountLink.js';
import { withSystemContext } from '../../database/admin.js';
import { subjectDeniedWithTx } from '../../database/allowlistTombstone.js';
import { lockAuthAllowlistIdentitiesWithTx, lockAuthPrincipalsWithTx } from '../../database/authPrincipalLock.js';
import type { DatabaseInstance } from '../../database/connection.js';
import type { DrizzleTx } from '../../database/db-utils.js';
import { accountFactors, authAccounts, authIdentityEvents, consoleSessions, users } from '../../database/schema/index.js';
import { githubLogin, revokeSubjectGrantsWithTx, type DeletionIdentityAccount } from '../../database/userDataPurge.js';
import { hasRecentAuthentication } from '../modules/self-service/SelfServiceDeletionReauth.js';
import { consoleSessionFromRow } from './PostgresConsoleSessionStore.js';
import {
  accountAllowlistIdentityDecisionWithTx, allowlistLockIdentities, bootstrapAdminMatcherWithTx, hasActiveAccountAllowlistEntriesWithTx,
} from './PostgresConsoleAccountAllowlistStore.js';

export interface LinkActor {
  userId: string;
  sessionIdHash: Buffer;
  authSub: string;
}

export type LinkOperation = 'link' | 'unlink';
type Login = typeof authAccounts.$inferSelect;
type Outcome = 'linked' | 'unlinked' | 'already_linked' | 'conflict' | 'policy_denied' | 'last_method'
  | 'reauth_required' | 'invalid_state' | 'verification_failed' | 'rate_limited' | 'not_linked';

export interface LoginPolicy {
  /** Keys are persisted provider names, which may differ from registry IDs. */
  providers: ReadonlyMap<string, { id: string; kind: string; displayName: string }>;
  required: boolean;
  selfSignup: boolean;
}

function aliases(login: DeletionIdentityAccount) {
  return {
    email: login.provider === 'microsoft' ? undefined : login.email ?? undefined,
    githubId: login.provider === 'github' ? login.externalSub : undefined,
    githubUsername: githubLogin(login) ?? undefined,
  };
}

function supportsSubjectOnlyLogin(provider: string): provider is 'microsoft' | 'apple' {
  return provider === 'microsoft' || provider === 'apple';
}

// Apply subject denials before any allowlist or bootstrap exemption for
// actors, targets and remaining logins. Only Apple can also prove an email.
async function identityDecision(tx: DrizzleTx, login: DeletionIdentityAccount, lock = false) {
  const { provider, externalSub, sub } = login;
  if (supportsSubjectOnlyLogin(provider)) {
    const denied = sub !== `${provider}_${externalSub}` || !/^[A-Za-z0-9_-]{43}$/.test(externalSub)
      || await subjectDeniedWithTx(tx, provider, sub);
    if (denied || provider === 'microsoft') return { matched: false, denied };
  }
  return accountAllowlistIdentityDecisionWithTx(tx, aliases(login), lock);
}

async function allowed(
  tx: DrizzleTx, policy: LoginPolicy, login: DeletionIdentityAccount, lock: boolean,
  matchesBootstrap?: (sub: string, method: string) => boolean,
) {
  const method = policy.providers.get(login.provider);
  if (!method || login.sub !== `${login.provider}_${login.externalSub}`) return false;
  const decision = await identityDecision(tx, login, lock);
  if (decision.denied) return false;
  // Only an existing sign-in can count through this exemption. Never use it
  // to authorize a new attachment or bypass an explicit denial.
  if (matchesBootstrap?.(login.sub, method.id)) return true;
  if (decision.matched || (policy.selfSignup && method.kind !== 'password')) return true;
  return !policy.required && !await hasActiveAccountAllowlistEntriesWithTx(tx);
}

async function audit(tx: DrizzleTx, actor: LinkActor, operation: LinkOperation, result: Outcome, provider?: string) {
  const success = ['linked', 'already_linked', 'unlinked'].includes(result);
  await tx.insert(authIdentityEvents).values({
    type: `auth.account.${operation}.${success ? 'success' : 'refused'}`,
    sub: actor.authSub, provider, details: { userId: actor.userId, result }, timestamp: Date.now(),
  });
  return result;
}

/** The locked user serializes membership changes. Match provisioning's order:
 * all subjects, then current allowlist identities, then login rows. A sign-in
 * may refresh a profile while we wait, so read aliases after locking subjects. */
async function lockUnlinkIdentities(tx: DrizzleTx, actor: LinkActor) {
  const owned = eq(authAccounts.userId, actor.userId);
  const logins = await tx.select({ sub: authAccounts.sub }).from(authAccounts).where(owned);
  const subjects = new Set(logins.map(login => login.sub));
  if (!subjects.has(actor.authSub)) return false;
  await lockAuthPrincipalsWithTx(tx, [...subjects]);
  const current = await tx.select().from(authAccounts).where(owned);
  if (current.some(login => !subjects.has(login.sub))) return false;
  await lockAuthAllowlistIdentitiesWithTx(tx, current.flatMap(login => allowlistLockIdentities(aliases(login))));
  return true;
}

/** Recheck the live mapping, principal, factor policy and session under lock after upstream I/O. */
async function fresh(tx: DrizzleTx, actor: LinkActor, change?: { link: string } | { unlink: true }): Promise<boolean> {
  const [user] = await tx.select({ id: users.id }).from(users).where(and(
    eq(users.id, actor.userId), eq(users.activationState, 'active'), isNull(users.disabledAt), isNull(users.deletedAt),
  )).for('update');
  if (!user) return false;
  if (change && 'unlink' in change) {
    if (!await lockUnlinkIdentities(tx, actor)) return false;
  } else {
    await lockAuthPrincipalsWithTx(tx, change ? [actor.authSub, change.link] : [actor.authSub]);
  }
  const [source] = await tx.select().from(authAccounts).where(and(
    eq(authAccounts.userId, actor.userId), eq(authAccounts.sub, actor.authSub),
    invitationIdentityAllowedSql(sql`${actor.userId}::uuid`, authAccounts),
  )).for('update');
  if (!source || (await identityDecision(tx, source)).denied) return false;
  const now = new Date();
  const [session] = await tx.select().from(consoleSessions).where(and(
    eq(consoleSessions.idHash, actor.sessionIdHash), eq(consoleSessions.userId, actor.userId),
    eq(consoleSessions.authSub, actor.authSub), isNull(consoleSessions.revokedAt),
    gt(consoleSessions.idleExpiresAt, now), gt(consoleSessions.absoluteExpiresAt, now),
  )).for('update');
  if (!session) return false;
  const factors = await tx.select({ id: accountFactors.factorId }).from(accountFactors).where(and(
    eq(accountFactors.userId, actor.userId), eq(accountFactors.factorType, 'totp'), isNull(accountFactors.disabledAt),
  )).limit(1);
  return hasRecentAuthentication(consoleSessionFromRow(session), factors.length > 0, new Date());
}

function linkedRows(tx: DrizzleTx, userId: string, lock: boolean) {
  const query = tx.select({ login: authAccounts, permitted: invitationIdentityAllowedSql(sql`${userId}::uuid`, authAccounts) })
    .from(authAccounts).where(eq(authAccounts.userId, userId)).orderBy(authAccounts.sub);
  return lock ? query.for('update') : query;
}

async function workingLogins(tx: DrizzleTx, userId: string, policy: LoginPolicy, lock: boolean) {
  const matchesBootstrap = await bootstrapAdminMatcherWithTx(tx, lock);
  const rows = await linkedRows(tx, userId, lock);
  return Promise.all(rows.map(async ({ login, permitted }) => {
    const method = policy.providers.get(login.provider);
    const usable = method?.kind === 'password'
      ? Boolean(login.passwordHash)
      : supportsSubjectOnlyLogin(login.provider) || login.emailVerified;
    const active = permitted === true && usable && await allowed(tx, policy, login, lock, matchesBootstrap);
    return { sub: login.sub, label: method?.displayName ?? login.provider, name: login.displayName, active };
  }));
}

function findTarget(tx: DrizzleTx, login: DeletionIdentityAccount) {
  return tx.select().from(authAccounts).where(or(
    eq(authAccounts.sub, login.sub),
    and(eq(authAccounts.provider, login.provider), eq(authAccounts.externalSub, login.externalSub)),
  )).for('update');
}

async function conflictingOwner(tx: DrizzleTx, userId: string, target: DeletionIdentityAccount, matches: Login[]) {
  const [row] = matches;
  if (matches.length > 1) return true;
  if (row && (row.sub !== target.sub || row.provider !== target.provider || row.externalSub !== target.externalSub)) return true;
  if (row?.userId) return row.userId !== userId;
  // A legacy, pre-provisioned CLI principal can own the subject before first login.
  const [prior] = await tx.select({ id: users.id }).from(users).where(eq(users.username, target.sub));
  return !!prior && prior.id !== userId;
}

function linkedProfile(target: DeletionIdentityAccount, proof: VerifiedLogin, existing?: Login) {
  const name = target.provider === 'apple' ? existing?.displayName ?? proof.displayName : proof.displayName;
  return { email: target.email, emailVerified: !!target.email, displayName: name?.slice(0, 255), rawProfile: target.rawProfile };
}

async function attach(tx: DrizzleTx, actor: LinkActor, policy: LoginPolicy, provider: string, proof: VerifiedLogin): Promise<Outcome> {
  const { externalSub } = proof;
  const sub = `${provider}_${externalSub}`;
  const target = {
    sub, provider, externalSub,
    email: provider === 'microsoft' ? null : proof.email ?? null,
    rawProfile: provider === 'microsoft' ? null : proof.rawProfile ?? null,
  };
  const matches = await findTarget(tx, target);
  if (await conflictingOwner(tx, actor.userId, target, matches)) return 'conflict';
  const [existing] = matches;
  const password = policy.providers.get(provider)?.kind === 'password';
  if (password && !existing?.passwordHash) return 'verification_failed';
  const values = aliases(target);
  await lockAuthAllowlistIdentitiesWithTx(tx, allowlistLockIdentities(values));
  if (!await allowed(tx, policy, target, true)) return 'policy_denied';
  const permitted = invitationIdentityAllowedSql(sql`${actor.userId}::uuid`, target);
  const [check] = await tx.execute(sql`SELECT ${permitted} AS allowed`);
  if (check.allowed !== true) return 'policy_denied';
  if (existing?.userId === actor.userId) return 'already_linked';

  // Invalidate grants issued before the ownership change. Never run signup,
  // create a user, redeem a promo, or overwrite an existing local password.
  await revokeSubjectGrantsWithTx(tx, sub);
  const owner = { userId: actor.userId, unlinkedAt: null, updatedAt: new Date() };
  const profile = linkedProfile(target, proof, existing);
  if (!existing) {
    await tx.insert(authAccounts).values({ ...target, ...owner, ...profile });
  } else {
    await tx.update(authAccounts).set(password ? owner : { ...owner, ...profile })
      .where(and(eq(authAccounts.sub, sub), isNull(authAccounts.userId)));
  }
  return 'linked';
}

export class PostgresAccountLinkStore {
  constructor(private readonly db: DatabaseInstance, private readonly policy: LoginPolicy) {}

  list(userId: string) {
    return withSystemContext(this.db, tx => workingLogins(tx, userId, this.policy, false));
  }

  refuse(actor: LinkActor, operation: LinkOperation, reason: Outcome) {
    return withSystemContext(this.db, tx => audit(tx, actor, operation, reason));
  }

  async authorize(actor: LinkActor, operation: LinkOperation) {
    return withSystemContext(this.db, async tx => {
      if (await fresh(tx, actor)) return true;
      await audit(tx, actor, operation, 'reauth_required');
      return false;
    });
  }

  link(actor: LinkActor, provider: string, proof: VerifiedLogin) {
    return withSystemContext(this.db, async tx => {
      if (!await fresh(tx, actor, { link: `${provider}_${proof.externalSub}` })) return audit(tx, actor, 'link', 'reauth_required');
      const result = await attach(tx, actor, this.policy, provider, proof);
      return audit(tx, actor, 'link', result, provider);
    });
  }

  unlink(actor: LinkActor, sub: string) {
    return withSystemContext(this.db, async tx => {
      if (!await fresh(tx, actor, { unlink: true })) return audit(tx, actor, 'unlink', 'reauth_required');
      const logins = await workingLogins(tx, actor.userId, this.policy, true);
      if (!logins.some(row => row.sub === sub)) return audit(tx, actor, 'unlink', 'not_linked');
      if (!logins.some(row => row.sub !== sub && row.active)) return audit(tx, actor, 'unlink', 'last_method');
      const now = new Date();
      const [removed] = await tx.update(authAccounts).set({ userId: null, unlinkedAt: now, updatedAt: now })
        .where(and(eq(authAccounts.sub, sub), eq(authAccounts.userId, actor.userId)))
        .returning({ provider: authAccounts.provider });
      await tx.update(consoleSessions).set({ revokedAt: now }).where(and(
        eq(consoleSessions.authSub, sub), eq(consoleSessions.userId, actor.userId), isNull(consoleSessions.revokedAt),
      ));
      await revokeSubjectGrantsWithTx(tx, sub);
      return audit(tx, actor, 'unlink', 'unlinked', removed.provider);
    });
  }
}
