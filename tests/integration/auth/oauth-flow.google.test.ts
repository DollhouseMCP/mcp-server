import { describe, expect, it, jest } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { GOOGLE_OIDC } from '../../../src/auth/embedded-as/methods/googleOidc.js';
import { authAccounts, users } from '../../../src/database/schema/index.js';
import { SIGNUP_INTENT_COOKIE_NAME } from '../../../src/web-console/signup/index.js';
import { useOidcConsole } from './oauth-flow-oidc-helpers.js';

describe('Google OIDC through the console and embedded AS', () => {
  const fixture = useOidcConsole(GOOGLE_OIDC);
  const { startConsole, browser, sub, externalSub, email, callbackPath } = fixture;

  it('claims signup once, then authenticates the same subject after an email change and revokes old grants', async () => {
    const { storage, consented } = await startConsole();
    const user = await browser().finish(true);
    expect(consented).toEqual([user]);
    expect(await storage.findAccountByExternalId('google', externalSub)).toMatchObject({ sub, email, emailVerified: true });
    const grants = await storage.findGrantsByAccountId(sub);
    expect(grants.length).toBeGreaterThan(0);
    await storage.genericSet('Grant', 'unrelated', { accountId: 'unrelated' });
    fixture.providerEmail = 'new@example.test';
    expect(await browser().finish(false)).toBe(user);
    expect(consented).toHaveLength(1);
    expect(fixture.exchanges).toBe(2);
    expect(fixture.keyRequests).toBe(1);
    for (const grant of grants) expect(await storage.genericGet('Grant', grant)).toBeNull();
    expect(await storage.genericGet('Grant', 'unrelated')).not.toBeNull();
    expect((await storage.findGrantsByAccountId(sub)).length).toBeGreaterThan(0);
    expect(await browser().finish(false)).toBe(user);
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toMatchObject([{
      sub, provider: 'google', externalSub, details: { previousEmail: email, newEmail: fixture.providerEmail, grantsRevoked: grants.length },
    }]);
  });

  it('keeps prior grants revoked without reporting success when the mapping write fails', async () => {
    const { storage } = await startConsole();
    await browser().finish(true);
    const grants = await storage.findGrantsByAccountId(sub);
    expect(grants.length).toBeGreaterThan(0);
    fixture.providerEmail = 'rejected@example.test';
    jest.spyOn(storage, 'upsertAccount').mockRejectedValueOnce(new Error('write rejected'));
    const client = browser();
    expect((await client.visit(await client.authorize(false))).status).toBeGreaterThanOrEqual(400);
    expect((await storage.getAccount(sub))?.email).toBe(email);
    for (const grant of grants) expect(await storage.genericGet('Grant', grant)).toBeNull();
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toEqual([]);
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_change_failed' })).toHaveLength(1);
  });

  it('denies unlisted logins before writes, then allows an explicit email policy match', async () => {
    const { storage } = await startConsole();
    const client = browser();
    expect((await client.visit(await client.authorize(false))).status).toBe(403);
    expect(await storage.findAccountByExternalId('google', externalSub)).toBeNull();
    expect(await storage.listIdentityEvents({ type: 'auth.allowlist_denied' })).toMatchObject([{ sub, provider: 'google', externalSub }]);
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toEqual([]);
    await storage.allowlistAdd({ kind: 'email', value: email });
    expect(await browser().finish(false)).toBeTruthy();
  });

  it('enforces signup CSRF, Turnstile and the IP budget before issuing an intent', async () => {
    await startConsole();
    expect((await browser().signup(false)).status).toBe(403);
    expect((await browser().signup(true, 'bad')).status).toBe(403);
    const blocked = await browser().signup();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(blocked.headers.getSetCookie().join()).not.toContain(SIGNUP_INTENT_COOKIE_NAME);
    expect(fixture.exchanges).toBe(0);
  });

  it('requires the bound signup intent cookie even with a valid interaction and Google identity', async () => {
    const { storage } = await startConsole();
    const client = browser();
    const callback = await client.authorize(true);
    const cookies = client.jar.header().split('; ').filter(pair => !pair.startsWith(SIGNUP_INTENT_COOKIE_NAME + '='));
    const response = await fetch(callback, { redirect: 'manual', headers: { Cookie: cookies.join('; ') } });
    expect(response.status).toBe(403);
    expect(await storage.findAccountByExternalId('google', externalSub)).toBeNull();
  });

  it('limits callback traffic before exchange', async () => {
    await startConsole();
    const client = browser();
    for (let i = 0; i < 30; i++) expect((await client.visit(callbackPath)).status).toBe(400);
    const blocked = await client.visit(await client.authorize(true));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(fixture.exchanges).toBe(0);
  });

  it('persists (google, sub) and ToS in PostgreSQL without linking a different account with the same email', async () => {
    const signup = await fixture.signupBesideLocalAccount();
    if (!signup) return;
    const { db, otherSub, otherId, userId } = signup;
    const rows = await db.select().from(authAccounts).where(eq(authAccounts.email, email));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'google', externalSub, sub, userId, emailVerified: true, rawProfile: null }),
      expect.objectContaining({ sub: otherSub, userId: otherId }),
    ]));
    expect((await db.select().from(users).where(eq(users.id, userId)))[0].tosAcceptedAt).toBeInstanceOf(Date);
  });
});
