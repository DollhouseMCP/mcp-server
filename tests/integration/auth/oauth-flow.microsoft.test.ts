import { describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { microsoftOidc } from '../../../src/auth/embedded-as/methods/microsoftOidc.js';
import { withSystemContext } from '../../../src/database/admin.js';
import { deleteConsolePrincipalWithTx } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { authAccounts, authIdentityEvents, authKv, users } from '../../../src/database/schema/index.js';
import { SIGNUP_INTENT_COOKIE_NAME } from '../../../src/web-console/signup/index.js';
import { useOidcConsole } from './oauth-flow-oidc-helpers.js';

const work = 'fdc7dae8-0bc0-4556-b625-f78b4ef34742';
const personal = '9188040d-6c67-4c5b-b112-36a304b66dad';

describe.each([work, personal])('Microsoft signup and returning login for tenant %s', tid => {
  const fixture = useOidcConsole(microsoftOidc(), tid);
  const { startConsole, browser, sub, externalSub, email } = fixture;

  it('claims the signup once and preserves identity when the email disappears or changes', async () => {
    const { storage, consented } = await startConsole();
    fixture.providerEmail = undefined;
    const user = await browser().finish(true);
    fixture.providerEmail = 'different@example.test';
    expect(await browser().finish(false)).toBe(user);
    const account = await storage.findAccountByExternalId('microsoft', externalSub);
    expect(account).toMatchObject({ sub, emailVerified: false });
    expect(account?.email).toBeUndefined();
    expect(account?.rawProfile).toBeUndefined();
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toEqual([]);
    expect(consented).toEqual([user]);
    expect(fixture.exchanges).toBe(2);
    expect(fixture.keyRequests).toBe(1);
  });

  it('denies an email allowlist match without a bound signup and records no untrusted address', async () => {
    const { storage } = await startConsole();
    await storage.allowlistAdd({ kind: 'email', value: email });
    const client = browser();
    expect((await client.visit(await client.authorize(false))).status).toBe(403);
    expect(await storage.listIdentityEvents({ type: 'auth.allowlist_denied' })).toHaveLength(1);
    const callback = await client.authorize(true);
    const cookies = client.jar.header().split('; ').filter(pair => !pair.startsWith(SIGNUP_INTENT_COOKIE_NAME + '='));
    const denied = await fetch(callback, { redirect: 'manual', headers: { Cookie: cookies.join('; ') } });
    expect(denied.status).toBe(403);
    expect(await storage.findAccountByExternalId('microsoft', externalSub)).toBeNull();
    const events = await storage.listIdentityEvents({ type: 'auth.allowlist_denied' });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ provider: 'microsoft', sub, externalSub });
    expect(JSON.stringify(events)).not.toContain(email);
  });
});

describe('Microsoft callback and account controls', () => {
  const fixture = useOidcConsole(microsoftOidc(), work);
  const { startConsole, browser, sub, externalSub, callbackPath } = fixture;

  it('requires the signed browser cookie and state before exchanging a code', async () => {
    const { storage } = await startConsole();
    const client = browser();
    const url = new URL(await client.authorize(true));
    expect(url.pathname).toBe('/auth/social/microsoft/callback');
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await browser().visit(url.href)).status).toBe(400);
    url.searchParams.set('state', 'x'.repeat(43));
    expect((await client.visit(url.href)).status).toBe(400);
    expect(fixture.exchanges).toBe(0);
    expect(await storage.getAccount(sub)).toBeNull();
  });

  it('rate limits both signup and callback before exchange', async () => {
    await startConsole();
    const client = browser();
    const callback = await client.authorize(true);
    const signup = await browser().signup();
    expect(signup.status).toBe(429);
    expect(signup.headers.get('retry-after')).toBeTruthy();
    for (let i = 0; i < 30; i++) expect((await client.visit(callbackPath)).status).toBe(400);
    const blocked = await client.visit(callback);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(fixture.exchanges).toBe(0);
  });

  it('isolates accounts in PostgreSQL and distinguishes voluntary erasure from an admin ban', async () => {
    const signup = await fixture.signupBesideLocalAccount();
    if (!signup) return;
    const { db, userId, otherId } = signup;
    const rows = await db.select().from(authAccounts).where(eq(authAccounts.sub, sub));
    expect(rows).toMatchObject([{ provider: 'microsoft', externalSub, userId, email: null, emailVerified: false, rawProfile: null }]);
    expect((await db.select().from(users).where(eq(users.id, userId)))[0].tosAcceptedAt).toBeInstanceOf(Date);

    // Self-service erasure allows a fresh signup. Administrative deletion
    // denies the same tenant-scoped subject even with a new verified intent.
    await withSystemContext(db, tx => deleteConsolePrincipalWithTx(tx, {
      userId, deletedByUserId: userId, deletedAt: new Date(), createAllowlistDenyTombstone: false,
    }));
    const replacement = await browser().finish(true);
    expect(replacement).not.toBe(userId);
    await withSystemContext(db, tx => deleteConsolePrincipalWithTx(tx, {
      userId: replacement, deletedByUserId: otherId, deletedAt: new Date(),
    }));
    const denies = await db.select().from(authKv).where(eq(authKv.model, 'MicrosoftSubjectDeny'));
    expect(denies).toMatchObject([{ id: expect.stringMatching(/^hmac-sha256:v1:[a-f0-9]{64}$/), payload: {} }]);
    const retry = browser();
    expect((await retry.visit(await retry.authorize(true))).status).toBe(403);
    expect(await db.select().from(authAccounts).where(eq(authAccounts.sub, sub))).toHaveLength(0);
    const events = await db.select().from(authIdentityEvents).where(eq(authIdentityEvents.sub, sub));
    expect(events.filter(row => row.type === 'auth.allowlist_denied')).toMatchObject([{ provider: 'microsoft', externalSub }]);
    expect(events.filter(row => row.type === 'auth.social.identity_changed')).toEqual([]);
  });
});
