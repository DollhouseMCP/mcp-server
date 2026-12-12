/** Real browser redirects, BFF, embedded AS, PKCE exchanges and JWKS. Only the upstream provider and Turnstile are local doubles. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { GOOGLE_OIDC } from '../../../src/auth/embedded-as/methods/googleOidc.js';
import { finishSocialConsent, startSocialConsole } from './social-console-helpers.js';
import { authAccounts, users } from '../../../src/database/schema/index.js';
import { SIGNUP_INTENT_COOKIE_NAME } from '../../../src/web-console/signup/index.js';
import { closeTestDb, getTestAdminDb, isDatabaseAvailable } from '../database/test-db-helpers.js';
import { CookieJar, pkceS256, type ASHarness } from './oauth-flow-helpers.js';

const clientId = 'google-web-app';
const clientSecret = randomUUID();
const callbackPath = '/auth/social/google/callback';
const email = `${randomUUID()}@example.test`;
const externalSub = '109876543210123456789';
const sub = `google_${externalSub}`;
let server: Server;
let upstream: string;
let harness: ASHarness;
let providerEmail: string;
let exchanges: number;
let keyRequests: number;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256' };
  const codes = new Map<string, { nonce: string; challenge: string; redirect: string }>();
  const mock = express();
  mock.disable('x-powered-by');
  mock.get('/authorize', (req, res) => {
    const { scope, state, nonce, code_challenge: challenge, redirect_uri: redirect } = req.query;
    if (req.query.client_id !== clientId || req.query.response_type !== 'code' || scope !== 'openid email profile'
      || req.query.code_challenge_method !== 'S256' || typeof challenge !== 'string' || typeof nonce !== 'string'
      || typeof state !== 'string' || redirect !== harness.baseUrl + callbackPath) {
      res.sendStatus(400);
      return;
    }
    const code = randomUUID();
    codes.set(code, { nonce, challenge, redirect });
    res.redirect(302, `${redirect}?code=${code}&state=${state}`);
  });
  mock.post('/token', express.urlencoded({ extended: false }), (req, res) => {
    exchanges++;
    const grant = codes.get(req.body.code);
    codes.delete(req.body.code);
    if (!grant || req.body.grant_type !== 'authorization_code' || req.body.client_id !== clientId
      || req.body.client_secret !== clientSecret || req.body.redirect_uri !== grant.redirect
      || pkceS256(req.body.code_verifier) !== grant.challenge) {
      res.status(400).json({ error: 'invalid_grant' });
      return;
    }
    new SignJWT({ name: '<script>alert(1)</script>', email: providerEmail, email_verified: true, nonce: grant.nonce })
      .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(upstream).setSubject(externalSub)
      .setAudience(clientId).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey)
      .then(idToken => { res.json({ id_token: idToken, access_token: 'discard-me' }); })
      .catch(() => { res.sendStatus(500); });
  });
  mock.get('/keys', (_req, res) => {
    keyRequests++;
    res.json({ keys: [jwk] });
  });
  server = mock.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local provider address');
  upstream = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => { await harness?.close(); });
afterAll(async () => {
  await closeTestDb();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
});

async function startConsole(database = false) {
  providerEmail = email;
  exchanges = 0;
  keyRequests = 0;
  const result = await startSocialConsole({
    ...GOOGLE_OIDC, issuers: [upstream], authorizationEndpoint: upstream + '/authorize',
    tokenEndpoint: upstream + '/token', jwksUri: upstream + '/keys',
  }, { clientId, clientSecret }, sub, database);
  harness = result.harness;
  return result;
}

function browser() {
  const jar = new CookieJar();
  const origin = harness.baseUrl;
  async function visit(path: string, body?: URLSearchParams) {
    const target = new URL(path, origin);
    if (target.origin !== origin) throw new Error('Unexpected remote navigation');
    const response = await fetch(target, {
      redirect: 'manual', method: body ? 'POST' : 'GET', body, headers: { Cookie: jar.header(), Origin: origin },
    });
    jar.ingest(response.headers);
    return response;
  }

  async function signup(csrfValid = true, turnstile = 'bot-check') {
    const page = await visit('/signup');
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self' https://github.com https://accounts.google.com;");
    const html = await page.text();
    expect(html).toContain('Continue with Google');
    expect(html).not.toContain('Sign in with Apple');
    expect(html).toMatch(/value="google"[^>]*formnovalidate/);
    const csrf = /name="_csrf" value="([^"]+)"/.exec(html)![1];
    return visit('/signup', new URLSearchParams({
      provider: 'google', tos_accepted: '1', _csrf: csrfValid ? csrf : 'invalid', 'cf-turnstile-response': turnstile,
    }));
  }

  async function authorize(isSignup: boolean) {
    const start = isSignup ? await signup() : null;
    if (start) expect(start.status).toBe(303);
    const login = await visit(start?.headers.get('location') ?? '/api/v1/auth/login?return_to=/console');
    expect(login.status).toBe(302);
    const auth = await visit(login.headers.get('location')!);
    const path = auth.headers.get('location')!;
    if (!isSignup) {
      const chooser = await visit(path);
      expect(await chooser.text()).toContain('?method=google">Google</a>');
    }
    const redirect = await visit(isSignup ? path : path + '?method=google');
    expect(redirect.status).toBe(303);
    const providerUrl = new URL(redirect.headers.get('location')!);
    expect(providerUrl.origin).toBe(upstream);
    const provider = await fetch(providerUrl, { redirect: 'manual' });
    expect(provider.status).toBe(302);
    return provider.headers.get('location')!;
  }

  async function finish(signupFlow: boolean) {
    const callback = await authorize(signupFlow);
    const consent = await visit(callback);
    expect(consent.status).toBe(200);
    const html = await consent.clone().text();
    expect(html).toContain('Google account');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect((await visit(callback)).status).toBe(400);
    return finishSocialConsent(origin, consent, jar, visit, signupFlow, sub);
  }
  return { signup, authorize, visit, finish, jar };
}

describe('Google OIDC through the console and embedded AS', () => {
  it('claims signup once, then authenticates the same subject after an email change and revokes old grants', async () => {
    const { storage, consented } = await startConsole();
    const user = await browser().finish(true);
    expect(consented).toEqual([user]);
    expect(await storage.findAccountByExternalId('google', externalSub)).toMatchObject({ sub, email, emailVerified: true });
    const grants = await storage.findGrantsByAccountId(sub);
    expect(grants.length).toBeGreaterThan(0);
    providerEmail = 'new@example.test';
    expect(await browser().finish(false)).toBe(user);
    expect(consented).toHaveLength(1);
    expect(exchanges).toBe(2);
    expect(keyRequests).toBe(1);
    for (const grant of grants) expect(await storage.genericGet('Grant', grant)).toBeNull();
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toMatchObject([{
      sub, provider: 'google', externalSub, details: { previousEmail: email, newEmail: providerEmail, grantsRevoked: grants.length },
    }]);
  });

  it('denies unlisted logins before writes, then allows an explicit email policy match', async () => {
    const { storage } = await startConsole();
    const client = browser();
    expect((await client.visit(await client.authorize(false))).status).toBe(403);
    expect(await storage.findAccountByExternalId('google', externalSub)).toBeNull();
    expect(await storage.listIdentityEvents({ type: 'auth.allowlist_denied' })).toMatchObject([{ sub, provider: 'google', externalSub }]);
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
    expect(exchanges).toBe(0);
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
    expect(exchanges).toBe(0);
  });

  it('persists (google, sub) and ToS in PostgreSQL without linking a different account with the same email', async () => {
    if (!await isDatabaseAvailable()) {
      if (process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL unavailable');
      return;
    }
    const db = getTestAdminDb();
    const otherId = randomUUID();
    const otherSub = 'local_' + otherId;
    await db.insert(users).values({ id: otherId, username: otherSub, email });
    await db.insert(authAccounts).values({ userId: otherId, provider: 'local', externalSub: otherId, sub: otherSub, email, emailVerified: true });
    await startConsole(true);
    const userId = await browser().finish(true);
    expect(userId).not.toBe(otherId);
    expect(await browser().finish(false)).toBe(userId);
    const rows = await db.select().from(authAccounts).where(eq(authAccounts.email, email));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'google', externalSub, sub, userId, emailVerified: true, rawProfile: null }),
      expect.objectContaining({ sub: otherSub, userId: otherId }),
    ]));
    expect((await db.select().from(users).where(eq(users.id, userId)))[0].tosAcceptedAt).toBeInstanceOf(Date);
  });
});
