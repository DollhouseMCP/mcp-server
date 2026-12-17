import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { env } from '../../../src/config/env.js';
import { GithubSocialMethod } from '../../../src/auth/embedded-as/methods/GithubSocialMethod.js';
import { AccountLinkService } from '../../../src/web-console/modules/self-security/AccountLinkService.js';
import { HmacConsoleOpaqueValueService } from '../../../src/web-console/security/ConsoleOpaqueValues.js';
import type { ConsoleRequest } from '../../../src/web-console/platform/ConsolePlatformTypes.js';
import { UserIdentityService } from '../../../src/services/UserIdentityService.js';
import { isSubjectAccountAllowed } from '../../../src/auth/AccountAccess.js';
import { hashEmail } from '../../../src/auth/embedded-as/methods/MagicLinkMethod.js';
import { PostgresAuthStorageLayer } from '../../../src/auth/embedded-as/storage/PostgresAuthStorageLayer.js';
import { PostgresRateLimitStore } from '../../../src/auth/embedded-as/storage/PostgresRateLimitStore.js';
import { DEFAULT_BILLING_PLAN_CATALOG } from '../../../src/billing/BillingConfig.js';
import { updateSubjectDenialsWithTx } from '../../../src/database/allowlistTombstone.js';
import { lockAuthAllowlistIdentitiesWithTx, lockAuthPrincipalsWithTx } from '../../../src/database/authPrincipalLock.js';
import { authAccounts, authIdentityEvents, users } from '../../../src/database/schema/index.js';
import { promoRedemptions } from '../../../src/database/schema/billing.js';
import { PostgresConsoleIdentityResolver } from '../../../src/web-console/identity/PostgresConsoleIdentityResolver.js';
import { createPostgresSelfSignupBillingProvisioner } from '../../../src/web-console/signup/SelfSignupBillingProvisioner.js';
import { PostgresConsoleAccountAdminStore } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { PostgresConsoleAccountAllowlistStore } from '../../../src/web-console/stores/PostgresConsoleAccountAllowlistStore.js';
import { PostgresConsoleFactorStore } from '../../../src/web-console/stores/PostgresConsoleFactorStore.js';
import { CONSOLE_ADMIN_STEPUP_ACR } from '../../../src/web-console/platform/ConsolePlatformTypes.js';
import { PostgresConsoleSessionStore } from '../../../src/web-console/stores/PostgresConsoleSessionStore.js';
import { PostgresAccountLinkStore, type LinkActor } from '../../../src/web-console/stores/PostgresAccountLinkStore.js';
import { closeTestDb, getTestAdminDb, isDatabaseAvailable, TEST_DB_ADMIN_URL } from './test-db-helpers.js';

const db = getTestAdminDb();
const sessions = new PostgresConsoleSessionStore(db);
const resolver = new PostgresConsoleIdentityResolver(db);
const storage = new PostgresAuthStorageLayer({ db });
const directory = new PostgresConsoleAccountAdminStore(db);
const providers = new Map(['github', 'google', 'magic-link', 'future'].map(provider =>
  [provider, { id: provider, displayName: provider, kind: provider === 'magic-link' ? 'email' : 'redirect' }]));
const store = new PostgresAccountLinkStore(db, { providers, required: true, selfSignup: true });
const subjectProviders = ['microsoft', 'apple'] as const;
const enabled = new Map(providers);
for (const id of subjectProviders) enabled.set(id, { id, displayName: id, kind: 'redirect' });
const links = new PostgresAccountLinkStore(db, { providers: enabled, required: true, selfSignup: true });

function setSubjectDenial(provider: typeof subjectProviders[number], sub: string, retain: boolean) {
  return db.transaction(async tx => {
    await lockAuthPrincipalsWithTx(tx, [sub]);
    await updateSubjectDenialsWithTx(tx, provider, [sub], retain);
  });
}

let available = false;
let github = BigInt(Date.now());

beforeAll(async () => {
  available = await isDatabaseAvailable();
  if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('PostgreSQL is required');
});
afterAll(closeTestDb);

async function session(userId: string, authSub: string, authTime: Date | null = new Date(), sessionIdHash: Buffer = randomBytes(32)) {
  const now = new Date();
  await sessions.create({
    userId, authSub, idHash: sessionIdHash, csrfTokenHash: randomBytes(32), grantedCapabilities: ['console:self'],
    elevation: null, authTime, createdAt: now, lastUsedAt: now,
    idleExpiresAt: new Date(now.getTime() + 600_000), absoluteExpiresAt: new Date(now.getTime() + 900_000),
    revokedAt: null, lastIp: null, userAgent: null,
  });
  return { userId, authSub, sessionIdHash };
}

async function fixture() {
  const userId = randomUUID();
  const email = `${userId}@example.test`;
  const externalSub = String(++github);
  const sub = 'github_' + externalSub;
  await db.insert(users).values({ id: userId, username: sub, email });
  await db.insert(authAccounts).values({ userId, provider: 'github', externalSub, sub, email, emailVerified: true });
  return { actor: await session(userId, sub), email };
}

async function outcomes(actor: LinkActor) {
  const rows = await db.select().from(authIdentityEvents).where(eq(authIdentityEvents.sub, actor.authSub));
  return rows.map(row => [row.type, row.details]);
}

describe('self-service login ownership in PostgreSQL', () => {
  it.each([...providers.keys()])('links %s solely by its verified subject, then detaches it', async provider => {
    if (!available) return;
    const { actor, email } = await fixture();
    const externalSub = provider === 'github' ? String(++github) : randomUUID();
    const proof = { email, externalSub: provider === 'magic-link' ? hashEmail(email) : externalSub };
    const sub = `${provider}_${proof.externalSub}`;
    expect(await store.link(actor, provider, proof)).toBe('linked');
    expect(await store.link(actor, provider, proof)).toBe('already_linked');
    await resolver.linkAccount(sub);
    expect(await resolver.resolveEnabledPrincipal(sub)).toMatchObject({ userId: actor.userId });
    expect(await store.list(actor.userId)).toHaveLength(2);
    const otherSession = await session(actor.userId, sub);
    const grant = randomUUID();
    await storage.genericSet('Grant', grant, { accountId: sub }, 600);
    expect(await store.unlink(actor, sub)).toBe('unlinked');
    expect(await sessions.findActiveByIdHash(otherSession.sessionIdHash)).toBeNull();
    expect(await storage.genericGet('Grant', grant)).toBeFalsy();
    expect((await directory.listUnlinkedIdentities()).items.some(login => login.sub === sub)).toBe(true);
    await resolver.linkAccount(sub);
    expect(await isSubjectAccountAllowed(db, sub)).toBe(false);
    expect(await resolver.resolveEnabledPrincipal(sub)).toBeNull();
    expect(await outcomes(actor)).toEqual(expect.arrayContaining([
      ['auth.account.link.success', { userId: actor.userId, result: 'linked' }],
      ['auth.account.unlink.success', { userId: actor.userId, result: 'unlinked' }],
    ]));
    expect(await store.link(actor, provider, proof)).toBe('linked');
    expect((await directory.listUnlinkedIdentities()).items.some(login => login.sub === sub)).toBe(false);
  });

  it.each(subjectProviders)('checks %s subject denials for the target, actor and last login', async provider => {
    if (!available) return;
    const { actor, email } = await fixture();
    const externalSub = randomBytes(32).toString('base64url');
    const sub = `${provider}_${externalSub}`;
    const proof = provider === 'microsoft' ? { externalSub, email, rawProfile: { email } } : { externalSub };
    expect(await links.link(actor, provider, { externalSub: randomUUID() })).toBe('policy_denied');
    await setSubjectDenial(provider, sub, true);
    try {
      expect(await links.link(actor, provider, proof)).toBe('policy_denied');
      expect(await storage.getAccount(sub)).toBeFalsy();
      await setSubjectDenial(provider, sub, false);
      expect(await links.link(actor, provider, proof)).toBe('linked');
      const [login] = await db.select().from(authAccounts).where(eq(authAccounts.sub, sub));
      expect(login).toMatchObject({ userId: actor.userId, email: null, emailVerified: false, rawProfile: null });
      expect(await store.unlink(actor, actor.authSub)).toBe('last_method');
      await setSubjectDenial(provider, sub, true);
      expect(await links.unlink(actor, actor.authSub)).toBe('last_method');
      const other = await session(actor.userId, sub);
      expect(await links.authorize(other, 'link')).toBe(false);
      expect(await links.link(other, 'google', { externalSub: randomUUID(), email })).toBe('reauth_required');
      expect(await links.unlink(other, actor.authSub)).toBe('reauth_required');
      await setSubjectDenial(provider, sub, false);
      expect(await links.list(actor.userId)).toContainEqual(expect.objectContaining({ sub, active: true }));
      expect(await links.unlink(actor, actor.authSub)).toBe('unlinked');
      expect(await links.unlink(other, sub)).toBe('last_method');
    } finally {
      await setSubjectDenial(provider, sub, false);
    }
  });

  it('honors verified Apple email without overriding a subject denial or accepting Microsoft mailbox hints', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const restricted = new PostgresAccountLinkStore(db, { providers: enabled, required: true, selfSignup: false });
    const allowlist = new PostgresConsoleAccountAllowlistStore(db);
    const grant = await allowlist.add({ kind: 'email', value: email, createdByUserId: actor.userId, createdAt: new Date() });
    const externalSub = randomBytes(32).toString('base64url');
    const sub = 'apple_' + externalSub;
    expect(await restricted.link(actor, 'microsoft', { externalSub, email })).toBe('policy_denied');
    expect(await restricted.link(actor, 'apple', { externalSub })).toBe('policy_denied');
    await setSubjectDenial('apple', sub, true);
    try {
      expect(await restricted.link(actor, 'apple', { externalSub, email })).toBe('policy_denied');
    } finally {
      await setSubjectDenial('apple', sub, false);
    }
    expect(await restricted.link(actor, 'apple', { externalSub, email, displayName: 'First' })).toBe('linked');
    expect(await restricted.unlink(actor, sub)).toBe('unlinked');
    expect(await restricted.link(actor, 'apple', { externalSub, email, displayName: 'Later' })).toBe('linked');
    expect(await storage.getAccount(sub)).toMatchObject({ email, emailVerified: true, displayName: 'First' });
    await allowlist.remove({ id: grant.id, revokedAt: new Date(), revokedByUserId: actor.userId });
    expect(await links.list(actor.userId)).toContainEqual(expect.objectContaining({ sub, active: false }));
  });

  it('preserves one canonical user, trial grant and original expiry through the next login', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const provisioner = createPostgresSelfSignupBillingProvisioner({
      db, rateLimitStore: new PostgresRateLimitStore(db), catalog: DEFAULT_BILLING_PLAN_CATALOG,
      trial: { durationDays: 14, tier: 'pro', modules: ['dollhouse'] },
    });
    const { userId } = actor;
    expect(await provisioner.provisionInitialEntitlement({ userId })).toMatchObject({ grantKind: 'reverse_trial' });
    const grants = () => db.select().from(promoRedemptions).where(eq(promoRedemptions.userId, userId));
    const before = await grants();
    expect(before).toHaveLength(1);
    const count = async () => (await db.select({ count: sql<number>`count(*)::int` }).from(users))[0].count;
    const total = await count();
    const externalSub = randomUUID();
    await store.link(actor, 'google', { externalSub, email });
    await resolver.linkAccount('google_' + externalSub);
    expect(await resolver.resolveEnabledPrincipal('google_' + externalSub)).toMatchObject({ userId });
    expect(await count()).toBe(total);
    expect(await grants()).toEqual(before);
  });

  it('refuses a foreign owner without updating metadata and never adopts an email match', async () => {
    if (!available) return;
    const first = await fixture();
    const second = await fixture();
    const sub = second.actor.authSub;
    const proof = { externalSub: sub.slice(7), email: first.email };
    expect(await store.link(first.actor, 'github', proof)).toBe('conflict');
    expect(await directory.findIdentityBySub(sub)).toMatchObject({ linkedUserId: second.actor.userId, email: second.email });
    expect(await outcomes(first.actor)).toContainEqual(['auth.account.link.refused', {
      userId: first.actor.userId, result: 'conflict',
    }]);
    const externalSub = randomUUID();
    expect(await store.link(first.actor, 'google', { externalSub, email: second.email })).toBe('linked');
    expect((await resolver.resolveEnabledPrincipal('google_' + externalSub))?.userId).toBe(first.actor.userId);
    expect(await store.list(second.actor.userId)).toHaveLength(1);
  });

  it('serializes two owners racing to claim an unseen subject', async () => {
    if (!available) return;
    const a = await fixture();
    const b = await fixture();
    const proof = { externalSub: randomUUID(), email: a.email };
    const results = await Promise.all([a, b].map(user => store.link(user.actor, 'google', proof)));
    expect(results.sort()).toEqual(['conflict', 'linked']);
  });

  it('refuses opposing cross-account requests without deadlocking', async () => {
    if (!available) return;
    const a = await fixture();
    const b = await fixture();
    const results = await Promise.all([
      store.link(a.actor, 'github', { externalSub: b.actor.authSub.slice(7), email: b.email }),
      store.link(b.actor, 'github', { externalSub: a.actor.authSub.slice(7), email: a.email }),
    ]);
    expect(results).toEqual(['conflict', 'conflict']);
  });

  it('atomically spends one signed intent across concurrent callbacks on separate instances', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const opaque = new HmacConsoleOpaqueValueService(randomBytes(32));
    const raw = opaque.createOpaqueValue();
    const owner = await session(actor.userId, actor.authSub, new Date(), opaque.hashOpaqueValue(raw));
    const method = new GithubSocialMethod({
      storage, clientId: randomUUID(), clientSecret: randomUUID(), callbackUrl: 'https://console.example.test/auth/social/github/callback',
    });
    const replica = () => new AccountLinkService({
      registry: { methods: [method] }, store, storage, sessions, opaque, rates: new PostgresRateLimitStore(db),
    });
    const result = await replica().start({ consoleAuthentication: owner, body: { method: method.id } } as ConsoleRequest);
    const state = new URL((result.body as { url: string }).url).searchParams.get('state')!;
    const directive = result.cookies?.[0];
    if (directive?.operation !== 'set') throw new Error('Missing browser binding');
    const cookie = `dh_session=${raw}; ${directive.name}=${directive.value}`;
    let calls = 0;
    const verify = async () => { calls++; return { externalSub: String(++github), email }; };
    const input = { state, cookie, method: method.id, verify };
    const statuses = await Promise.all([replica().complete(input), replica().complete(input)]);
    expect(statuses.sort()).toEqual([200, 400]);
    expect(calls).toBe(1);
    expect(await store.list(actor.userId)).toHaveLength(2);
  });

  it('keeps the original username detached across ordinary console and MCP sign-in', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const externalSub = randomUUID();
    await store.link(actor, 'google', { email, externalSub });
    expect(await store.unlink(actor, actor.authSub)).toBe('unlinked');
    await resolver.linkAccount(actor.authSub);
    expect(await resolver.resolveEnabledPrincipal(actor.authSub)).toBeNull();
    const mcp = new UserIdentityService({ db, appConnectionUrl: TEST_DB_ADMIN_URL, ssl: 'disable' });
    await expect(mcp.resolveUserForSub(actor.authSub)).rejects.toThrow('Account is not available');
    expect(await mcp.resolveUserForSub('google_' + externalSub)).toBe(actor.userId);
  });

  it('lets sign-in lock a remaining login row while unlink waits for its identity locks', async () => {
    if (!available) return;
    const { actor } = await fixture();
    const externalSub = randomUUID();
    const email = randomUUID() + '@example.test';
    const sub = 'google_' + externalSub;
    expect(await store.link(actor, 'google', { externalSub, email })).toBe('linked');
    let unlink: Promise<string> | undefined;
    await db.transaction(async tx => {
      // Pause provisioning just before its upsert, then observe the competing
      // transaction in PostgreSQL instead of relying on a scheduling delay.
      await lockAuthPrincipalsWithTx(tx, [sub]);
      await lockAuthAllowlistIdentitiesWithTx(tx, [{ kind: 'email', normalizedValue: email }]);
      unlink = store.unlink(actor, actor.authSub);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const waiting = await tx.execute(sql`
          SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'advisory'
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `);
        if (waiting.length > 0) {
          const rows = await tx.select().from(authAccounts).where(eq(authAccounts.sub, sub)).for('update', { noWait: true });
          expect(rows).toHaveLength(1);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Unlink did not wait for the remaining sign-in');
    });
    expect(await unlink).toBe('unlinked');
  });

  it('serializes concurrent detaches and refuses the last working login', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const externalSub = randomUUID();
    await store.link(actor, 'google', { externalSub, email });
    const other = await session(actor.userId, 'google_' + externalSub);
    const results = await Promise.all([store.unlink(actor, other.authSub), store.unlink(other, actor.authSub)]);
    expect(results.filter(result => result === 'unlinked')).toHaveLength(1);
    const [remaining] = await store.list(actor.userId);
    expect(await store.list(actor.userId)).toHaveLength(1);
    const current = remaining.sub === actor.authSub ? actor : other;
    expect(await store.unlink(current, remaining.sub)).toBe('last_method');
    expect(await outcomes(current)).toContainEqual(['auth.account.unlink.refused', {
      userId: actor.userId, result: 'last_method',
    }]);
  });

  it('serializes admin and self-service removal on the same user before locking login rows', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const externalSub = randomUUID();
    expect(await store.link(actor, 'google', { externalSub, email })).toBe('linked');
    const other = await session(actor.userId, 'google_' + externalSub);
    const original = {
      DOLLHOUSE_AUTH_ENABLED: env.DOLLHOUSE_AUTH_ENABLED,
      DOLLHOUSE_AUTH_PROVIDER: env.DOLLHOUSE_AUTH_PROVIDER,
      DOLLHOUSE_AUTH_METHODS: env.DOLLHOUSE_AUTH_METHODS,
    };
    Object.assign(env, {
      DOLLHOUSE_AUTH_ENABLED: true, DOLLHOUSE_AUTH_PROVIDER: 'embedded', DOLLHOUSE_AUTH_METHODS: ['github', 'google'],
    });
    try {
      const [self, admin] = await Promise.allSettled([
        store.unlink(other, actor.authSub),
        directory.unlinkIdentity({ userId: actor.userId, sub: other.authSub, unlinkedAt: new Date() }),
      ]);
      if (self.status === 'rejected') throw self.reason;
      // If self-service wins, the admin operation must refuse the last usable login.
      if (self.value === 'unlinked') {
        expect(admin).toEqual({ status: 'rejected', reason: new Error('Cannot unlink the last usable login') });
      } else {
        expect(admin).toMatchObject({ status: 'fulfilled', value: { sub: other.authSub, linkedUserId: null } });
      }
      const remaining = await store.list(actor.userId);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].active).toBe(true);
      expect(remaining[0].sub).toBe(self.value === 'unlinked' ? other.authSub : actor.authSub);
    } finally {
      Object.assign(env, original);
    }
  });

  it('counts the bootstrap login only when its subject and method match under a required allowlist', async () => {
    if (!available) return;
    const { actor } = await fixture();
    const restricted = new PostgresAccountLinkStore(db, { providers, required: true, selfSignup: false });
    const email = randomUUID() + '@example.test';
    const externalSub = randomUUID();
    const allowlist = new PostgresConsoleAccountAllowlistStore(db);
    await allowlist.add({ kind: 'email', value: email, createdByUserId: actor.userId, createdAt: new Date() });
    expect(await restricted.link(actor, 'google', { email, externalSub })).toBe('linked');
    const alternative = 'google_' + externalSub;
    const prior = await storage.genericGet('AuthBootstrap', 'state');
    try {
      const bootstrap = { completed: true, adminSub: actor.authSub };
      await storage.genericSet('AuthBootstrap', 'state', { ...bootstrap, adminMethod: 'magic-link' });
      expect(await restricted.unlink(actor, alternative)).toBe('last_method');
      await storage.genericSet('AuthBootstrap', 'state', { ...bootstrap, adminMethod: 'github' });
      expect(await restricted.list(actor.userId)).toContainEqual(expect.objectContaining({ sub: actor.authSub, active: true }));
      expect(await restricted.unlink(actor, alternative)).toBe('unlinked');
    } finally {
      if (prior) await storage.genericSet('AuthBootstrap', 'state', prior);
      else await storage.genericDestroy('AuthBootstrap', 'state');
    }
  });

  it('rejects tombstones on both link and remaining-login checks, even with public signup', async () => {
    if (!available) return;
    const { actor } = await fixture();
    const email = randomUUID() + '@example.test';
    const allowlist = new PostgresConsoleAccountAllowlistStore(db);
    const grant = await allowlist.add({ kind: 'email', value: email, createdByUserId: actor.userId, createdAt: new Date() });
    await store.link(actor, 'google', { email, externalSub: randomUUID() });
    await allowlist.remove({ id: grant.id, revokedAt: new Date(), revokedByUserId: actor.userId });
    expect(await store.unlink(actor, actor.authSub)).toBe('last_method');
    const externalSub = hashEmail(email);
    expect(await store.link(actor, 'magic-link', { externalSub, email })).toBe('policy_denied');
    expect(await storage.getAccount('magic-link_' + externalSub)).toBeFalsy();
    expect(await outcomes(actor)).toContainEqual(['auth.account.link.refused', {
      userId: actor.userId, result: 'policy_denied',
    }]);
  });

  it('requires fresh OTP when a factor is enrolled and refuses a subsequently disabled principal', async () => {
    if (!available) return;
    const { actor } = await fixture();
    await new PostgresConsoleFactorStore(db).createTotpFactor({
      userId: actor.userId, factorId: randomUUID(), factorType: 'totp', secretCiphertext: randomBytes(64),
      enrolledAt: new Date(), disabledAt: null, lastUsedAt: null,
    }, [randomBytes(32)]);
    expect(await store.authorize(actor, 'link')).toBe(false);
    await sessions.setReauthProof(actor.sessionIdHash, { acr: CONSOLE_ADMIN_STEPUP_ACR, amr: ['otp'], authTime: new Date() });
    expect(await store.authorize(actor, 'link')).toBe(true);
    await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, actor.userId));
    expect(await store.authorize(actor, 'link')).toBe(false);
  });

  it('refuses stale, missing, future, revoked and principal-swapped proof', async () => {
    if (!available) return;
    const { actor, email } = await fixture();
    const target = { externalSub: randomUUID(), email };
    for (const time of [null, new Date(Date.now() - 301_000), new Date(Date.now() + 60_000)]) {
      const stale = await session(actor.userId, actor.authSub, time);
      expect(await store.authorize(stale, 'link')).toBe(false);
      expect(await store.unlink(stale, actor.authSub)).toBe('reauth_required');
    }
    expect(await store.link({ ...actor, userId: randomUUID() }, 'google', target)).toBe('reauth_required');
    await sessions.revoke(actor.sessionIdHash);
    expect(await store.link(actor, 'google', target)).toBe('reauth_required');
    expect(await storage.getAccount('google_' + target.externalSub)).toBeFalsy();
    expect(await outcomes(actor)).toContainEqual(['auth.account.link.refused', {
      userId: actor.userId, result: 'reauth_required',
    }]);
  });
});
