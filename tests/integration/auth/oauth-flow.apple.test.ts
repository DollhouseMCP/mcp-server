/** Exercise the BFF, embedded AS and signed Apple code exchange without sending credentials to Apple. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import express from 'express';
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { appleCredentials } from '../../../src/auth/embedded-as/methods/appleClientSecret.js';
import { APPLE_ISSUER, APPLE_OIDC } from '../../../src/auth/embedded-as/methods/appleOidc.js';
import { sha256 } from '../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { withSystemContext } from '../../../src/database/admin.js';
import { APPLE_DENY_MODEL } from '../../../src/database/allowlistTombstone.js';
import { authAccounts, authKv, auditHmacKeys, users } from '../../../src/database/schema/index.js';
import { decodeAuditHmacDbKey, DENY_KEY_ID } from '../../../src/security/auditHmacKey.js';
import { databaseSecrets } from '../../../src/security/keys/databaseSecrets.js';
import { deleteConsolePrincipalWithTx } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { PostgresConsoleAccountAllowlistStore } from '../../../src/web-console/stores/PostgresConsoleAccountAllowlistStore.js';
import { SIGNUP_INTENT_COOKIE_NAME } from '../../../src/web-console/signup/index.js';
import { closeTestDb, getTestAdminDb, isDatabaseAvailable } from '../database/test-db-helpers.js';
import { CookieJar, type ASHarness } from './oauth-flow-helpers.js';
import { finishSocialConsent, startSocialConsole } from './social-console-helpers.js';

const clientId = 'org.example.apple';
const teamId = 'EXAMPLETEA';
const keyId = 'EXAMPLEKEY';
const subject = '0001.' + randomUUID() + '.0002';
const sub = 'apple_' + sha256(subject);
const email = randomUUID() + '@example.test';
const callback = '/auth/social/apple/callback';
const codes = new Map<string, string>();
let server: Server;
let upstream: string;
let credentials: Awaited<ReturnType<typeof appleCredentials>>;
let harness: ASHarness;
let claims: JWTPayload;
let exchanges: number;

beforeAll(async () => {
  const service = await generateKeyPair('ES256', { extractable: true });
  credentials = await appleCredentials({
    DOLLHOUSE_AUTH_APPLE_CLIENT_ID: clientId, DOLLHOUSE_AUTH_APPLE_TEAM_ID: teamId, DOLLHOUSE_AUTH_APPLE_KEY_ID: keyId,
    DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: await exportPKCS8(service.privateKey), DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE: undefined,
  });
  const issuer = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(issuer.publicKey), kid: randomUUID(), alg: 'RS256' };
  const mock = express();
  mock.disable('x-powered-by');
  mock.get('/keys', (_req, res) => { res.json({ keys: [jwk] }); });
  mock.post('/token', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    exchanges++;
    const nonce = codes.get(req.body.code);
    codes.delete(req.body.code);
    try {
      const { protectedHeader } = await jwtVerify(req.body.client_secret, service.publicKey, {
        issuer: teamId, audience: APPLE_ISSUER, subject: clientId, algorithms: ['ES256'],
      });
      if (!nonce || protectedHeader.kid !== keyId || req.body.client_id !== clientId
        || req.body.redirect_uri !== harness.baseUrl + callback || req.body.grant_type !== 'authorization_code') {
        res.sendStatus(400);
        return;
      }
      const token = await new SignJWT({ ...claims, nonce })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(APPLE_ISSUER).setSubject(subject)
        .setAudience(clientId).setIssuedAt().setExpirationTime('5m').sign(issuer.privateKey);
      res.json({ id_token: token });
    } catch {
      res.sendStatus(400);
    }
  });
  server = mock.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local issuer');
  upstream = 'http://127.0.0.1:' + address.port;
});

afterEach(async () => { await harness?.close(); });
afterAll(async () => {
  await closeTestDb();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
});

async function start(database = false) {
  exchanges = 0;
  claims = { email, email_verified: 'true', is_private_email: 'true' };
  const result = await startSocialConsole({
    ...APPLE_OIDC, tokenEndpoint: upstream + '/token', jwksUri: upstream + '/keys',
  }, credentials, sub, database);
  harness = result.harness;
  return result.storage;
}

function browser() {
  const origin = harness.baseUrl;
  const jar = new CookieJar();
  async function visit(path: string, body?: URLSearchParams) {
    const target = new URL(path, origin);
    if (target.origin !== origin) throw new Error('Unexpected navigation');
    const response = await fetch(target, {
      redirect: 'manual', method: body ? 'POST' : 'GET', body, headers: { Cookie: jar.header(), Origin: origin },
    });
    jar.ingest(response.headers);
    return response;
  }

  async function signup() {
    const page = await visit('/signup');
    const csp = page.headers.get('content-security-policy')!;
    expect(csp).toContain("form-action 'self' https://github.com https://appleid.apple.com;");
    expect(csp.split(APPLE_ISSUER)).toHaveLength(2);
    const html = await page.text();
    expect(html).toMatch(/value="apple"[^>]*formnovalidate>Sign in with Apple<\/button>/);
    expect(html).not.toContain('Continue with Google');
    const csrf = /name="_csrf" value="([^"]+)"/.exec(html)![1];
    return visit('/signup', new URLSearchParams({
      provider: 'apple', tos_accepted: '1', _csrf: csrf, 'cf-turnstile-response': 'bot-check',
    }));
  }

  async function authorize(isSignup: boolean, firstLogin = false) {
    const start = isSignup ? await signup() : null;
    if (start) expect(start.status).toBe(303);
    const login = await visit(start?.headers.get('location') ?? '/api/v1/auth/login?return_to=/console');
    const auth = await visit(login.headers.get('location')!);
    const path = auth.headers.get('location')!;
    if (!isSignup) expect(await (await visit(path)).text()).toContain('?method=apple">Sign in with Apple</a>');
    const redirect = await visit(isSignup ? path : path + '?method=apple');
    const url = new URL(redirect.headers.get('location')!);
    expect(url.origin + url.pathname).toBe(APPLE_OIDC.authorizationEndpoint);
    expect(url.searchParams.get('response_mode')).toBe('form_post');
    const code = randomUUID();
    codes.set(code, url.searchParams.get('nonce')!);
    const body = new URLSearchParams({ code, state: url.searchParams.get('state')! });
    if (firstLogin) {
      body.set('user', JSON.stringify({
        name: { firstName: 'Alex', middleName: null, lastName: 'A & B', namePrefix: 'Dr' },
        email, locale: 'en',
      }));
    }
    // Deliberately omit every browser cookie on the cross-site POST.
    const response = await fetch(origin + callback, { method: 'POST', redirect: 'manual', body, headers: { Origin: APPLE_ISSUER } });
    expect(response.status).toBe(303);
    return response.headers.get('location')!;
  }

  async function finish(isSignup: boolean, firstLogin = false) {
    const consent = await visit(await authorize(isSignup, firstLogin));
    expect(consent.status).toBe(200);
    const html = await consent.clone().text();
    expect(html).toContain('Apple account');
    if (firstLogin) expect(html).toContain('Alex A &amp; B');
    return finishSocialConsent(origin, consent, jar, visit, isSignup, sub);
  }
  return { signup, authorize, visit, finish, jar };
}

describe('Sign in with Apple through the embedded AS', () => {
  it('admits only a verified, non-relay email via the email allowlist', async () => {
    const storage = await start();
    await storage.allowlistAdd({ kind: 'email', value: email });
    for (const flags of [{ is_private_email: true }, { is_private_email: 'true' }, { email_verified: 'false' }]) {
      claims = { email, email_verified: true, ...flags };
      const client = browser();
      expect((await client.visit(await client.authorize(false))).status).toBe(403);
      expect(await storage.getAccount(sub)).toBeNull();
    }
    claims = { email, email_verified: 'true', is_private_email: 'false' };
    expect(await browser().finish(false)).toBeTruthy();
  });

  it('requires the signup cookie on the continuation and enforces both IP budgets', async () => {
    const storage = await start();
    const client = browser();
    const path = await client.authorize(true);
    const cookies = client.jar.header().split('; ').filter(pair => !pair.startsWith(SIGNUP_INTENT_COOKIE_NAME + '='));
    expect((await fetch(harness.baseUrl + path, { headers: { Cookie: cookies.join('; ') } })).status).toBe(403);
    expect(await storage.getAccount(sub)).toBeNull();
    expect((await browser().signup()).status).toBe(429);
    const post = () => fetch(harness.baseUrl + callback, { method: 'POST', body: new URLSearchParams({ code: randomUUID() }) });
    for (let i = 1; i < 30; i++) expect((await post()).status).toBe(400);
    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect(exchanges).toBe(1);
  });

  it('persists first-login data, permits self-erasure and prevents re-enrollment after admin deletion in PostgreSQL', async () => {
    if (!await isDatabaseAvailable()) {
      if (process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL unavailable');
      return;
    }
    const db = getTestAdminDb();
    const storage = await start(true);
    const actor = randomUUID();
    await db.insert(users).values({ id: actor, username: 'local_' + actor, email });
    await db.insert(authAccounts).values({ userId: actor, provider: 'local', externalSub: actor, sub: 'local_' + actor, email });
    const bans = () => db.select().from(authKv).where(eq(authKv.model, APPLE_DENY_MODEL));
    const erase = (userId: string, admin: boolean) => withSystemContext(db, tx => deleteConsolePrincipalWithTx(tx, {
      userId, deletedByUserId: admin ? actor : userId, deletedAt: new Date(), createAllowlistDenyTombstone: admin,
    }));
    const user = await browser().finish(true, true);
    expect(user).not.toBe(actor);
    expect((await db.select().from(users).where(eq(users.id, user)))[0].tosAcceptedAt).toBeInstanceOf(Date);
    claims = {};
    expect(await browser().finish(false)).toBe(user);
    expect(await storage.getAccount(sub)).toMatchObject({ displayName: 'Alex A & B', emailVerified: false });
    expect((await storage.getAccount(sub))?.email).toBeUndefined();
    const before = await bans();
    await erase(user, false);
    expect(await bans()).toEqual(before);
    claims = { email, email_verified: true };
    const replacement = await browser().finish(true);
    expect([user, actor]).not.toContain(replacement);
    expect((await db.select().from(authAccounts).where(eq(authAccounts.email, email)))).toHaveLength(2);
    claims = { email: randomUUID() + '@privaterelay.appleid.com', email_verified: true };
    expect(await browser().finish(false)).toBe(replacement);
    expect((await storage.getAccount(sub))?.email).toBeUndefined();
    await erase(replacement, true);
    expect(await storage.getAccount(sub)).toBeNull();
    const [row] = await db.select().from(auditHmacKeys).where(eq(auditHmacKeys.kid, DENY_KEY_ID));
    expect(row.formatVersion).toBe(2);
    const { key } = decodeAuditHmacDbKey(row.kid, row.secret, row.formatVersion, databaseSecrets());
    const digest = createHmac('sha256', key).update('allowlist-deny-v1\0apple_sub\0' + sub).digest('hex');
    key.fill(0);
    expect(await bans()).toContainEqual(expect.objectContaining({ id: 'hmac-sha256:v1:' + digest, payload: {}, expiresAt: null }));
    claims = {};
    const denied = browser();
    expect((await denied.visit(await denied.authorize(true))).status).toBe(403);
    claims = { email, email_verified: true };
    await new PostgresConsoleAccountAllowlistStore(db).add({ kind: 'email', value: email, createdByUserId: actor, createdAt: new Date() });
    const changed = browser();
    expect((await changed.visit(await changed.authorize(true))).status).toBe(403);
    expect(await storage.getAccount(sub)).toBeNull();
    expect(await storage.listIdentityEvents({ type: 'auth.allowlist_denied', sub })).toMatchObject([
      { provider: 'apple', externalSub: sha256(subject), details: { method: 'apple' } },
      { provider: 'apple', externalSub: sha256(subject), details: { method: 'apple', email } },
    ]);
  });
});
