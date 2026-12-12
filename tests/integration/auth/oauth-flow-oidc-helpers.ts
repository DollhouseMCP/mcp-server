/** Real browser redirects, BFF, embedded AS, PKCE exchanges and JWKS. Only the upstream provider and Turnstile are local doubles. */
import { afterAll, afterEach, beforeAll, expect } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { GithubSocialMethod } from '../../../src/auth/embedded-as/methods/GithubSocialMethod.js';
import { sha256, type OidcSocialProvider } from '../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { OidcSocialMethod } from '../../../src/auth/embedded-as/methods/OidcSocialMethod.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { PostgresRateLimitStore } from '../../../src/auth/embedded-as/storage/PostgresRateLimitStore.js';
import { PostgresAuthStorageLayer } from '../../../src/auth/embedded-as/storage/PostgresAuthStorageLayer.js';
import { authAccounts, users } from '../../../src/database/schema/index.js';
import {
  AeadSecretEncryptionService, assembleSecuredConsoleRouter, ConsoleModuleRegistry, createConsoleBffAuthModule,
  EmbeddedAsConsoleOAuthClient, HmacConsoleOpaqueValueService, InMemoryAdminAuditWriter,
  InMemoryConsoleAccountAdminStore, InMemoryConsoleIdentityResolver, InMemoryConsoleSessionStore,
  InMemoryIdempotencyStore, InMemoryLoginTransactionStore, InMemoryRuntimeSessionControlStore,
} from '../../../src/web-console/index.js';
import { PostgresConsoleIdentityResolver } from '../../../src/web-console/identity/PostgresConsoleIdentityResolver.js';
import { ConsoleAccountAllowlistSignInAuthority } from '../../../src/web-console/services/account-allowlist/ConsoleAccountAllowlistSignInAuthority.js';
import { PostgresConsoleAccountAllowlistStore } from '../../../src/web-console/stores/PostgresConsoleAccountAllowlistStore.js';
import {
  createSelfSignupRouter, PostgresTosConsentStore, resolveSelfSignupConfiguration, SelfSignupAccountProvisioner,
  SIGNUP_INTENT_COOKIE_NAME, SignupRateLimiter,
} from '../../../src/web-console/signup/index.js';
import { closeTestDb, getTestAdminDb, isDatabaseAvailable } from '../database/test-db-helpers.js';
import { approveClientConsentPage, CookieJar, getFreePort, pkceS256, startASHarness, type ASHarness } from './oauth-flow-helpers.js';

export function useOidcConsole(provider: OidcSocialProvider, tid?: string) {
  const { id } = provider;
  const clientId = `${id}-web-app`;
  const clientSecret = randomBytes(32).toString('base64url');
  const callbackPath = `/auth/social/${id}/callback`;
  const email = `${randomUUID()}@example.test`;
  const subject = '109876543210123456789';
  const issuer = `https://login.microsoftonline.com/${tid}/v2.0`;
  const externalSub = id === 'google' ? subject : sha256(`${issuer}\0${subject}`);
  const sub = `${id}_${externalSub}`;
  let server: Server;
  let upstream: string;
  let harness: ASHarness;
  let providerEmail: string | undefined;
  let exchanges = 0;
  let keyRequests = 0;

  beforeAll(async () => {
    const keys = await generateKeyPair('RS256');
    const jwk = {
      ...await exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256',
      issuer: id === 'microsoft' ? 'https://login.microsoftonline.com/{tenantid}/v2.0' : undefined,
    };
    const codes = new Map<string, { nonce: string; challenge: string; redirect: string }>();
    const mock = express();
    mock.disable('x-powered-by');
    mock.get('/authorize', (req, res) => {
      const { scope, state, nonce, code_challenge: challenge, redirect_uri: redirect } = req.query;
      if (req.query.client_id !== clientId || req.query.response_type !== 'code' || scope !== (id === 'google' ? 'openid email profile' : 'openid profile email')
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
      const claims = id === 'google' ? { email_verified: true } : { tid, preferred_username: email, xms_edov: true };
      new SignJWT({ name: '<script>alert(1)</script>', email: providerEmail, ...claims, nonce: grant.nonce })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(id === 'google' ? upstream : issuer)
        .setSubject(subject).setNotBefore('0s')
        .setAudience(clientId).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey)
        .then(idToken => { res.json({ id_token: idToken, access_token: randomUUID() }); })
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
    const db = database ? getTestAdminDb() : undefined;
    const port = await getFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const storage = db ? new PostgresAuthStorageLayer({ db }) : new InMemoryAuthStorageLayer();
    const rateLimitStore = db ? new PostgresRateLimitStore(db) : new InMemoryRateLimitStore();
    const oidc = new OidcSocialMethod({
      ...(provider.id === 'google' ? { ...provider, issuers: [upstream] } : provider),
      authorizationEndpoint: upstream + '/authorize',
      tokenEndpoint: upstream + '/token', jwksUri: upstream + '/keys',
    }, {
      storage, clientId, clientSecret, rateLimitStore, baseUrl: origin, allowlistRequired: true, selfSignupEnabled: true,
      signInAllowlistAuthority: db ? new ConsoleAccountAllowlistSignInAuthority(new PostgresConsoleAccountAllowlistStore(db)) : undefined,
    });
    const github = new GithubSocialMethod({
      storage, clientId, clientSecret, callbackUrl: origin + '/auth/social/github/callback',
      fetchImpl: async () => { throw new Error('Unexpected GitHub request'); },
    });

    const sessionStore = new InMemoryConsoleSessionStore();
    const identityResolver = db ? new PostgresConsoleIdentityResolver(db) : new InMemoryConsoleIdentityResolver([
      { userId: randomUUID(), sub, authzVersion: 1, disabledAt: null },
    ]);
    const opaqueValues = new HmacConsoleOpaqueValueService(randomBytes(32));
    const consented: string[] = [];
    const registry = new ConsoleModuleRegistry();
    registry.register(createConsoleBffAuthModule({
      oauthClient: new EmbeddedAsConsoleOAuthClient({ publicBaseUrl: origin }),
      loginTransactions: new InMemoryLoginTransactionStore(), sessionStore, identityResolver,
      accountAdminStore: new InMemoryConsoleAccountAdminStore(), opaqueValues, publicBaseUrl: origin,
      secretEncryption: new AeadSecretEncryptionService({ keyId: `${id}-login-test`, key: randomBytes(32) }),
      selfSignupCompletion: new SelfSignupAccountProvisioner({
        authStorage: storage,
        tosConsentStore: db ? new PostgresTosConsentStore(db) : {
          recordTosAcceptance: async userId => { consented.push(userId); },
        },
      }),
    }));
    const configuration = resolveSelfSignupConfiguration({
      NODE_ENV: 'test', DOLLHOUSE_SELF_SIGNUP_ENABLED: true, DOLLHOUSE_PUBLIC_BASE_URL: origin,
      DOLLHOUSE_AUTH_METHODS: ['github', id],
      // Only the isolated rate-limit tests need a single attempt. Database
      // signups from both providers share the same loopback IP budget.
      DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_IP: database ? undefined : 1,
    })!;
    harness = await startASHarness({
      methods: [github, oidc], storage, port, publicBaseUrl: origin, selfSignupEnabled: true, rateLimitStore,
      configureApp: app => {
        app.use('/signup', createSelfSignupRouter({
          configuration, authStorage: storage, rateLimiter: new SignupRateLimiter({ store: rateLimitStore, ...configuration.rateLimit }),
          turnstileVerifier: { verify: async ({ token }) => token === 'bot-check'
            ? { ok: true, hostname: '127.0.0.1', action: 'signup' }
            : { ok: false, reason: 'missing_or_invalid_token' } },
        }));
        app.use(assembleSecuredConsoleRouter(registry, {
          sessionStore, identityResolver, opaqueValues, consoleOrigin: origin, adminAuditWriter: new InMemoryAdminAuditWriter(),
          idempotencyStore: new InMemoryIdempotencyStore(), runtimeStore: new InMemoryRuntimeSessionControlStore(), idleTimeoutMs: 3600000,
        }));
      },
    });
    return { storage, consented };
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
      const loginHost = id === 'google' ? 'https://accounts.google.com' : 'https://login.microsoftonline.com';
      expect(page.headers.get('content-security-policy')).toContain(`form-action 'self' https://github.com ${loginHost};`);
      const html = await page.text();
      expect(html).toContain(`Continue with ${provider.displayName}`);
      expect(html).toContain(`value="${id}" class="btn btn-secondary" formnovalidate`);
      const csrf = /name="_csrf" value="([^"]+)"/.exec(html)![1];
      return visit('/signup', new URLSearchParams({
        provider: id, tos_accepted: '1', _csrf: csrfValid ? csrf : 'invalid', 'cf-turnstile-response': turnstile,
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
        expect(await chooser.text()).toContain(`?method=${id}">${provider.displayName}</a>`);
      }
      const redirect = await visit(isSignup ? path : path + '?method=' + id);
      expect(redirect.status).toBe(303);
      const providerUrl = new URL(redirect.headers.get('location')!);
      expect(providerUrl.origin).toBe(upstream);
      const response = await fetch(providerUrl, { redirect: 'manual' });
      expect(response.status).toBe(302);
      return response.headers.get('location')!;
    }

    async function finish(signupFlow: boolean) {
      const callback = await authorize(signupFlow);
      const consent = await visit(callback);
      expect(consent.status).toBe(200);
      const html = await consent.clone().text();
      expect(html).toContain(`${provider.displayName} account`);
      if (id === 'microsoft') expect(html).not.toContain(email);
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;');
      expect((await visit(callback)).status).toBe(400);
      const approved = await approveClientConsentPage({ baseUrl: origin, response: consent, jar });
      jar.ingest(approved.headers);
      const resume = await visit(approved.headers.get('location')!);
      const bff = await visit(resume.headers.get('location')!);
      expect(bff.headers.get('location')).toContain(signupFlow ? 'welcome=1' : '/console');
      expect(jar.header()).not.toContain(SIGNUP_INTENT_COOKIE_NAME);
      const me = await visit('/api/v1/auth/me');
      expect(me.status).toBe(200);
      const profile = await me.json() as { user_id: string; auth_sub: string };
      expect(profile.auth_sub).toBe(sub);
      return profile.user_id;
    }
    return { signup, authorize, visit, finish, jar };
  }

  async function signupBesideLocalAccount() {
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
    return { db, otherSub, otherId, userId };
  }

  return {
    signupBesideLocalAccount, browser, startConsole, callbackPath, sub, externalSub, email,
    get exchanges() { return exchanges; },
    get keyRequests() { return keyRequests; },
    set providerEmail(value: string | undefined) { providerEmail = value; },
    get providerEmail() { return providerEmail; },
  };
}
