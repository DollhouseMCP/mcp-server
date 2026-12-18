import { randomBytes, randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { InvitationError } from '../../../../src/invitations/InvitationTypes.js';
import { generateInvitationToken } from '../../../../src/invitations/InvitationToken.js';
import { createOnboardingRouter, type OnboardingRouterOptions } from '../../../../src/invitations/onboarding/OnboardingRouter.js';
import { OnboardingCredentials } from '../../../../src/invitations/onboarding/OnboardingCredentials.js';
import { GitHubEnrollmentFlowError } from '../../../../src/invitations/onboarding/GitHubEnrollmentOrchestrationService.js';
import type { OnboardingOwnerRecord, OnboardingSessionRecord } from '../../../../src/invitations/onboarding/OnboardingRecords.js';
import { ONBOARDING_OWNER_COOKIE, ONBOARDING_SESSION_COOKIE } from '../../../../src/invitations/onboarding/OnboardingBrowserPolicy.js';
import {
  AeadSecretEncryptionService,
  assembleSecuredConsoleRouter,
  ConsoleModuleRegistry,
  createConsoleBffAuthModule,
  InMemoryAdminAuditWriter,
  InMemoryConsoleAccountAdminStore,
  InMemoryConsoleIdentityResolver,
  InMemoryConsoleSessionStore,
  InMemoryIdempotencyStore,
  InMemoryLoginTransactionStore,
  InMemoryRuntimeSessionControlStore,
  type IConsoleOAuthClient,
} from '../../../../src/web-console/index.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';

const origin = 'https://console.example.test';
function fixture() {
  const now = new Date();
  const credentials = new OnboardingCredentials(new HmacConsoleOpaqueValueService(randomBytes(32)));
  const ownerCredential = credentials.issue('owner');
  const csrf = credentials.issue('csrf');
  const owner: OnboardingOwnerRecord = { ownerHash: ownerCredential.hash, csrfTokenHash: csrf.hash,
    createdAt: now, refreshedAt: now, expiresAt: new Date(now.getTime() + 900000), revokedAt: null };
  const token = generateInvitationToken(randomUUID(), 1);
  const store = {
    createOwner: jest.fn(async (ownerHash: Buffer, csrfTokenHash: Buffer) => ({ ...owner, ownerHash, csrfTokenHash })),
    findOwner: jest.fn(async () => owner as OnboardingOwnerRecord | null),
    findSession: jest.fn(async () => null as OnboardingSessionRecord | null),
    rotateOwnerCsrf: jest.fn(async (_hash: Buffer, csrfTokenHash: Buffer) => ({ ...owner, csrfTokenHash })),
    rotateSessionCsrf: jest.fn<OnboardingRouterOptions['store']['rotateSessionCsrf']>(),
    exchangeClaim: jest.fn<OnboardingRouterOptions['store']['exchangeClaim']>(async input => ({
      ownerHash: input.ownerHash, idHash: input.sessionHash, csrfTokenHash: input.csrfTokenHash,
      userId: randomUUID(), invitationId: input.invitationId, generation: input.generation, claimAssertionId: randomUUID(),
      emailVerifiedAt: now, scope: 'onboarding:github-enrollment', createdAt: now,
      expiresAt: new Date(now.getTime() + 120000), revokedAt: null,
    })),
    endSession: jest.fn(async () => true),
  };
  const rateLimits = new InMemoryRateLimitStore();
  const metadataReader = { read: jest.fn<OnboardingRouterOptions['metadataReader']['read']>(async () => null) };
  const githubEnrollment = {
    start: jest.fn<OnboardingRouterOptions['githubEnrollment']['start']>(async () => ({
      authorizationUrl: 'https://github.com/login/oauth/authorize?fixed=test',
      expiresAt: new Date(now.getTime() + 300000),
    })),
    complete: jest.fn<OnboardingRouterOptions['githubEnrollment']['complete']>(async () => ({
      status: 'activated',
      userId: randomUUID(),
      invitationId: randomUUID(),
    })),
  };
  const options: OnboardingRouterOptions = { store, metadataReader, githubEnrollment, credentials, rateLimits, trustedOrigin: origin,
    audit: { kind: 'system', appendSecurityEvent: async () => {} }, now: () => now };
  const app = express().use('/auth/onboarding', createOnboardingRouter(options));
  const cookie = `${ONBOARDING_OWNER_COOKIE}=${ownerCredential.value}`;
  const post = (path: string) => request(app).post(`/auth/onboarding/${path}`).set('Origin', origin).set('Cookie', cookie).set('X-Onboarding-CSRF', csrf.value);
  return { app, store, metadataReader, githubEnrollment, rateLimits, token, owner, csrf, cookie, post, options, credentials };
}
function safe(response: request.Response, forbidden: string[] = []) {
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.headers['content-security-policy']).toContain("script-src 'none'");
  for (const secret of forbidden) expect(response.text).not.toContain(secret);
}
function mountOrdinaryLogin(app: express.Express) {
  const opaqueValues = new HmacConsoleOpaqueValueService(randomBytes(32));
  const sessionStore = new InMemoryConsoleSessionStore();
  const authSub = 'github_onboarding_landing';
  const identityResolver = new InMemoryConsoleIdentityResolver([{
    sub: authSub, userId: randomUUID(), disabledAt: null, authzVersion: 1, roles: [],
  }]);
  const oauthClient: IConsoleOAuthClient = {
    createAuthorizationUrl: input => `https://github.example/login?state=${encodeURIComponent(input.state)}`,
    exchangeAuthorizationCode: async () => ({ sub: authSub, displayName: 'Onboarded User' }),
  };
  const registry = new ConsoleModuleRegistry();
  registry.register(createConsoleBffAuthModule({
    oauthClient,
    loginTransactions: new InMemoryLoginTransactionStore(),
    sessionStore,
    identityResolver,
    accountAdminStore: new InMemoryConsoleAccountAdminStore(),
    opaqueValues,
    secretEncryption: new AeadSecretEncryptionService({ keyId: 'test-key', key: randomBytes(32) }),
    publicBaseUrl: origin,
  }));
  app.use(assembleSecuredConsoleRouter(registry, {
    sessionStore,
    identityResolver,
    opaqueValues,
    consoleOrigin: origin,
    adminAuditWriter: new InMemoryAdminAuditWriter(),
    idempotencyStore: new InMemoryIdempotencyStore(),
    runtimeStore: new InMemoryRuntimeSessionControlStore(),
    idleTimeoutMs: 60 * 60 * 1000,
  }));
  return { opaqueValues, sessionStore };
}

it('sets the original 168h owner horizon before exchange, while retaining a 15min server record', async () => {
  const f = fixture();
  const res = await request(f.app).post('/auth/onboarding/bootstrap').set('Origin', origin).send({});
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ state: 'ready', expiresAt: f.owner.expiresAt.toISOString(), csrfToken: expect.any(String) });
  expect(res.headers['set-cookie'][0]).toMatch(/Max-Age=604800; Secure; HttpOnly; SameSite=Lax/);
  expect(f.store.createOwner).toHaveBeenCalledTimes(1);
  safe(res);
});
it('rotates owner CSRF on reload without replacing the owner or extending its TTL', async () => {
  const f = fixture();
  const res = await f.post('bootstrap').send({});
  expect(res.status).toBe(200);
  expect(f.store.createOwner).not.toHaveBeenCalled();
  expect(f.store.rotateOwnerCsrf.mock.calls[0][0]).toEqual(f.owner.ownerHash);
  expect(res.body.csrfToken).not.toBe(f.csrf.value);
  expect(res.body.expiresAt).toBe(f.owner.expiresAt.toISOString());
  expect(res.headers['set-cookie'].join('')).not.toContain(ONBOARDING_OWNER_COOKIE);
});
it('derives hashes only from cookies, exchanges POST credential, and caps cookie life to persisted remaining expiry', async () => {
  const f = fixture();
  const res = await f.post('exchange').send({ credential: f.token.token });
  expect(res.status).toBe(200);
  expect(res.headers['set-cookie'][0]).toMatch(/Max-Age=120; Secure; HttpOnly; SameSite=Lax/);
  const input = f.store.exchangeClaim.mock.calls[0][0];
  expect(input.ownerHash).toEqual(f.owner.ownerHash);
  expect(input.invitationId).toBe(f.token.invitationId);
  expect(input.credentialSecret).toEqual(Buffer.alloc(32)); // zeroed after the awaited call
  expect(Object.keys(res.body).sort()).toEqual(['csrfToken', 'expiresAt', 'state']);
  safe(res, [f.token.token, f.cookie, input.ownerHash.toString('hex')]);
});
it.each([undefined, 'null', 'https://evil.example'])('rejects Origin %s before any store or limiter mutation', async supplied => {
  const f = fixture();
  const update = jest.spyOn(f.rateLimits, 'update');
  const call = request(f.app).post('/auth/onboarding/bootstrap');
  if (supplied) call.set('Origin', supplied);
  const res = await call.send({});
  expect(res.status).toBe(403);
  expect(update).not.toHaveBeenCalled();
  expect(f.store.createOwner).not.toHaveBeenCalled();
  safe(res);
});
it.each(['ownerHash', 'sessionHash', 'invitationId', 'redirect'])('rejects injected %s request keys', async key => {
  const f = fixture();
  expect((await f.post('exchange').send({ credential: f.token.token, [key]: 'injected' })).status).toBe(400);
  expect(f.store.exchangeClaim).not.toHaveBeenCalled();
});
it('rejects missing/wrong CSRF and never consumes a token on GET or query parameters', async () => {
  const f = fixture();
  expect((await f.post('exchange').unset('X-Onboarding-CSRF').send({ credential: f.token.token })).status).toBe(403);
  expect((await f.post('exchange').set('X-Onboarding-CSRF', f.credentials.issue('csrf').value).send({ credential: f.token.token })).status).toBe(403);
  const query = await request(f.app).get('/auth/onboarding/status').query({ token: f.token.token });
  expect(query.status).toBe(400);
  safe(query, [f.token.token]);
  expect((await request(f.app).get('/auth/onboarding/exchange')).status).toBe(404);
  expect(f.store.exchangeClaim).not.toHaveBeenCalled();
});
it('rejects duplicate cookies and security headers before selecting a binding', async () => {
  const f = fixture();
  const duplicateCookie = await f.post('bootstrap').set('Cookie', `${f.cookie}; ${f.cookie}`).send({});
  expect(duplicateCookie.status).toBe(400);
  expect(duplicateCookie.body).toEqual({ error: 'onboarding_request_rejected' });
  expect((await f.post('bootstrap').set('Origin', [origin, origin] as unknown as string).send({})).status).toBe(400);
  expect((await f.post('exchange').set('X-Onboarding-CSRF', [f.csrf.value, f.csrf.value] as unknown as string).send({ credential: f.token.token })).status).toBe(400);
  expect(f.store.exchangeClaim).not.toHaveBeenCalled();
});
it('contains malformed JSON, oversized, compressed, and non-JSON bodies in sanitized no-store responses', async () => {
  const f = fixture();
  const cases = [
    f.post('exchange').set('Content-Type', 'application/json').send(`{"credential":"${f.token.token}"`),
    f.post('exchange').send({ credential: f.token.token + 'x'.repeat(2000) }),
    f.post('exchange').set('Content-Encoding', 'gzip').send({ credential: f.token.token }),
    f.post('exchange').type('form').send({ credential: f.token.token }),
  ];
  for (const [index, call] of cases.entries()) {
    const res = await call;
    expect(res.status).toBe([400, 413, 415, 415][index]);
    safe(res, [f.token.token]);
  }
  expect(f.store.exchangeClaim).not.toHaveBeenCalled();
});
it('fails closed on limiter/store outage without echoing credentials or errors', async () => {
  const f = fixture();
  jest.spyOn(f.rateLimits, 'update').mockRejectedValueOnce(new Error(f.token.token));
  const limited = await f.post('bootstrap').send({});
  expect(limited.status).toBe(503);
  expect(f.store.rotateOwnerCsrf).not.toHaveBeenCalled();
  safe(limited, [f.token.token]);
  f.store.exchangeClaim.mockRejectedValueOnce(new Error(f.token.token));
  const failed = await f.post('exchange').send({ credential: f.token.token });
  expect(failed.status).toBe(503);
  expect(failed.headers['set-cookie']).toBeUndefined();
  safe(failed, [f.token.token]);
});
it('limits admission using Express IP rather than a credential or arbitrary forwarded header', async () => {
  const f = fixture();
  const update = jest.spyOn(f.rateLimits, 'update');
  for (let index = 0; index < 30; index++) expect((await f.post('bootstrap').set('X-Forwarded-For', `spoof-${index}`).send({})).status).toBe(200);
  const blocked = await f.post('github/start').send({});
  expect(blocked.status).toBe(429);
  expect(new Set(update.mock.calls.map(call => call[1])).size).toBe(1);
  expect(JSON.stringify(update.mock.calls)).not.toContain(f.token.token);
  expect(f.githubEnrollment.start).not.toHaveBeenCalled();
  safe(blocked);
});
it('returns only sanitized read-only status and logs out a session while retaining its owner', async () => {
  const f = fixture();
  const status = await request(f.app).get('/auth/onboarding/status').set('Cookie', f.cookie);
  expect(status.body).toEqual({ state: 'ready', expiresAt: f.owner.expiresAt.toISOString() });
  expect(f.store.rotateOwnerCsrf).not.toHaveBeenCalled();
  safe(status);
  const session = f.credentials.issue('session');
  f.store.findSession.mockResolvedValue({ ...f.owner, idHash: session.hash, userId: randomUUID(),
    invitationId: f.token.invitationId, generation: 1, claimAssertionId: randomUUID(),
    emailVerifiedAt: f.owner.createdAt, scope: 'onboarding:github-enrollment' });
  const logout = await f.post('logout').set('Cookie', `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`).send({});
  expect(logout.status).toBe(204);
  expect(f.store.endSession).toHaveBeenCalledWith(f.owner.ownerHash, session.hash);
  expect(logout.headers['set-cookie'].join('')).not.toContain(ONBOARDING_OWNER_COOKIE);
});
it('returns neutral409 without a session cookie when persisted session life is exhausted before the response', async () => {
  const f = fixture();
  const original = f.store.exchangeClaim.getMockImplementation()!;
  f.store.exchangeClaim.mockImplementationOnce(async (input, audit) => ({
    ...await original(input, audit), expiresAt: new Date(f.options.now!().getTime() - 1),
  }));
  const rejected = await f.post('exchange').send({ credential: f.token.token });
  expect(rejected.status).toBe(409);
  expect(rejected.headers['set-cookie']).toBeUndefined();
  safe(rejected, [f.token.token]);
  expect(f.store.createOwner).not.toHaveBeenCalled();
  // The boundary leaves the original owner binding untouched. The store owns
  // authoritative same-claim recovery when the caller retries the credential.
  const retry = await f.post('exchange').send({ credential: f.token.token });
  expect(retry.status).toBe(200);
  expect(f.store.exchangeClaim.mock.calls[1][0].ownerHash).toEqual(f.owner.ownerHash);
});

it('requires a metadata authority and performs no lookup for a missing owner or restricted session cookie', async () => {
  const f = fixture();
  expect(() => createOnboardingRouter({ ...f.options, metadataReader: undefined as never })).toThrow('configuration');
  for (const cookie of ['', f.cookie, `${ONBOARDING_SESSION_COOKIE}=${f.credentials.issue('session').value}`]) {
    const res = await request(f.app).get('/auth/onboarding/context').set('Cookie', cookie);
    expect(res.status).toBe(409); safe(res);
  }
  expect(f.metadataReader.read).not.toHaveBeenCalled(); expect(f.store.findOwner).not.toHaveBeenCalled(); expect(f.store.findSession).not.toHaveBeenCalled();
});

it('reads metadata once from cookie-derived hashes and explicitly excludes extra private properties', async () => {
  const f = fixture(); const session = f.credentials.issue('session');
  const value = { state: 'claimed' as const, account: { username: 'invited', displayName: 'Invited', verifiedEmail: 'invited@example.test', secret: 'private-account' },
    intendedRoles: ['operator' as const], emailVerifiedAt: '2026-09-21T01:00:00Z', invitationExpiresAt: '2026-09-22T01:00:00Z',
    sessionExpiresAt: '2026-09-21T01:15:00Z', serverTime: '2026-09-21T01:01:00Z', credentialHash: 'private-hash', invitationId: 'private-id' };
  let hashes: Buffer[] = [];
  f.metadataReader.read.mockImplementationOnce(async (ownerHash, sessionHash) => { hashes = [Buffer.from(ownerHash), Buffer.from(sessionHash)]; return value; });
  const result = await request(f.app).get('/auth/onboarding/context').set('Cookie', `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`);
  expect(result.status).toBe(200); expect(result.body.account.verifiedEmail).toBe('invited@example.test');
  expect(Object.keys(result.body).sort()).toEqual(['account', 'emailVerifiedAt', 'intendedRoles', 'invitationExpiresAt', 'serverTime', 'sessionExpiresAt', 'state']);
  expect(Object.keys(result.body.account).sort()).toEqual(['displayName', 'username', 'verifiedEmail']);
  safe(result, [session.value, f.cookie, 'private-account', 'private-id', 'private-hash']);
  expect(hashes).toEqual([f.owner.ownerHash, session.hash]); expect(f.metadataReader.read).toHaveBeenCalledTimes(1);
  expect(f.store.findOwner).not.toHaveBeenCalled(); expect(f.store.findSession).not.toHaveBeenCalled();
  expect(f.store.exchangeClaim).not.toHaveBeenCalled(); expect(f.store.rotateOwnerCsrf).not.toHaveBeenCalled();
});

it('keeps invalid bindings neutral, contains dependency errors, and rejects context lookup inputs', async () => {
  const f = fixture(); const session = f.credentials.issue('session');
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`;
  const get = () => request(f.app).get('/auth/onboarding/context').set('Cookie', cookies);
  const absent = await get(); expect(absent.status).toBe(409); safe(absent);
  f.metadataReader.read.mockRejectedValueOnce(new Error(f.token.token));
  const outage = await get(); expect(outage.status).toBe(503); safe(outage, [f.token.token]);
  f.metadataReader.read.mockClear();
  for (const name of ['invitationId', 'email', 'token']) {
    expect((await get().query({ [name]: 'private' })).status).toBe(400);
    expect((await get().send({ [name]: 'private' })).status).toBe(400);
  }
  expect(f.metadataReader.read).not.toHaveBeenCalled();
});

it('rejects any unauthenticated presented session without downgrading or clearing its cookie', async () => {
  const f = fixture();
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${f.credentials.issue('session').value}`;
  for (const path of ['bootstrap', 'exchange', 'logout']) {
    const response = await f.post(path).set('Cookie', cookies).send(path === 'exchange' ? { credential: f.token.token } : {});
    expect(response.status).toBe(409);
    expect(response.headers['set-cookie']).toBeUndefined();
    safe(response, [f.token.token, f.csrf.value]);
  }
  expect((await request(f.app).get('/auth/onboarding/status').set('Cookie', cookies)).status).toBe(409);
  for (const operation of [f.store.createOwner, f.store.rotateOwnerCsrf, f.store.rotateSessionCsrf,
    f.store.exchangeClaim, f.store.endSession]) expect(operation).not.toHaveBeenCalled();
});

it.each(['configuration_invalid', 'concurrent_update'] as const)('returns sanitized503 for metadata %s failures', async code => {
  const f = fixture(), session = f.credentials.issue('session');
  f.metadataReader.read.mockRejectedValueOnce(new InvitationError(code, f.token.token));
  const result = await request(f.app).get('/auth/onboarding/context')
    .set('Cookie', `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`);
  expect(result.status).toBe(503); expect(result.body).toEqual({ error: 'onboarding_unavailable' });
  safe(result, [f.token.token]); expect(result.headers['set-cookie']).toBeUndefined();
  expect(f.metadataReader.read).toHaveBeenCalledTimes(1); expect(f.store.findSession).not.toHaveBeenCalled();
});

it('starts GitHub enrollment only for the current session through the existing POST guards', async () => {
  const f = fixture();
  const sessionCredential = f.credentials.issue('session');
  const session: OnboardingSessionRecord = {
    ownerHash: f.owner.ownerHash,
    idHash: sessionCredential.hash,
    csrfTokenHash: f.csrf.hash,
    userId: randomUUID(),
    invitationId: randomUUID(),
    generation: 1,
    claimAssertionId: randomUUID(),
    emailVerifiedAt: f.options.now!(),
    scope: 'onboarding:github-enrollment',
    createdAt: f.options.now!(),
    expiresAt: new Date(f.options.now!().getTime() + 120000),
    revokedAt: null,
  };
  f.store.findSession.mockResolvedValue(session);
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${sessionCredential.value}`;
  const response = await f.post('github/start').set('Cookie', cookies).send({});
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    authorizationUrl: 'https://github.com/login/oauth/authorize?fixed=test',
    expiresAt: new Date(f.options.now!().getTime() + 300000).toISOString(),
  });
  expect(f.githubEnrollment.start).toHaveBeenCalledWith({
    ownerHash: f.owner.ownerHash,
    sessionHash: sessionCredential.hash,
  });
  safe(response, [f.cookie, sessionCredential.value]);

  f.githubEnrollment.start.mockClear();
  expect((await f.post('github/start').unset('X-Onboarding-CSRF').set('Cookie', cookies).send({})).status).toBe(403);
  expect((await f.post('github/start').set('Origin', 'https://evil.example').set('Cookie', cookies).send({})).status).toBe(403);
  f.store.findSession.mockResolvedValue(null);
  expect((await f.post('github/start').send({})).status).toBe(409);
  expect((await f.post('github/start').set('Cookie', cookies).send({ extra: true })).status).toBe(400);
  expect(f.githubEnrollment.start).not.toHaveBeenCalled();
});

it.each([undefined, 'https://github.com/login/oauth'])('accepts a strict callback with issuer %s and clears restricted cookies on success', async issuer => {
  const f = fixture();
  const session = f.credentials.issue('session');
  const state = 's'.repeat(43);
  const code = 'github-code';
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`;
  let received: Parameters<OnboardingRouterOptions['githubEnrollment']['complete']>[0] | undefined;
  f.githubEnrollment.complete.mockImplementationOnce(async input => {
    received = {
      ownerHash: Buffer.from(input.ownerHash),
      sessionHash: Buffer.from(input.sessionHash),
      callback: input.callback,
    };
    return { status: 'activated', userId: randomUUID(), invitationId: randomUUID() };
  });
  const response = await request(f.app).get('/auth/onboarding/github/callback')
    .query({ state, code, ...(issuer === undefined ? {} : { iss: issuer }) }).set('Cookie', cookies);
  expect(response.status).toBe(303);
  expect(response.headers.location).toBe('/api/v1/auth/login?return_to=%2Fui');
  expect(response.headers['set-cookie']).toEqual(expect.arrayContaining([
    expect.stringContaining(`${ONBOARDING_OWNER_COOKIE}=; Path=/; Max-Age=0`),
    expect.stringContaining(`${ONBOARDING_SESSION_COOKIE}=; Path=/; Max-Age=0`),
  ]));
  expect(received).toEqual({
    ownerHash: f.owner.ownerHash,
    sessionHash: session.hash,
    callback: { kind: 'code', state, code },
  });
  expect(f.githubEnrollment.complete.mock.calls[0][0].ownerHash).toEqual(Buffer.alloc(32));
  expect(f.githubEnrollment.complete.mock.calls[0][0].sessionHash).toEqual(Buffer.alloc(32));
  expect(f.store.findOwner).not.toHaveBeenCalled();
  expect(f.store.findSession).not.toHaveBeenCalled();
  safe(response, [state, code, f.cookie, session.value]);
});

it.each([
  '?state=x&code=y&extra=z',
  '?state=x&code=y&iss=',
  '?state=x&code=y&iss=https%3A%2F%2Fevil.example',
  '?state=x&code=y&iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth%2F',
  '?state=x&code=y&iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth&iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth',
  '?state=x&code=y&iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth&extra=z',
  '?state=x&error=access_denied&iss=https%3A%2F%2Fevil.example',
  '?state=x&state=y&code=z',
  '?state=x&code=y&error=access_denied',
  '?state=x',
  '?code=y',
  '?state=x&code=',
  '?state=x&code=%20',
])('rejects malformed GitHub callback query %s without consuming state', async query => {
  const f = fixture();
  const session = f.credentials.issue('session');
  const response = await request(f.app)
    .get(`/auth/onboarding/github/callback${query}`)
    .set('Cookie', `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`);
  expect(response.status).toBe(400);
  expect(f.githubEnrollment.complete).not.toHaveBeenCalled();
  expect(response.headers['set-cookie']).toBeUndefined();
  expect(response.text).toContain('start GitHub enrollment again');
  expect(response.text).toContain('href="/auth/onboarding/invitation"');
  safe(response, [query, f.cookie, session.value]);
});

it.each([undefined, 'https://github.com/login/oauth'])('maps cancellation and failures with issuer %s to fixed help without clearing the session', async issuer => {
  const f = fixture();
  const session = f.credentials.issue('session');
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`;
  const state = 's'.repeat(43);
  f.githubEnrollment.complete.mockResolvedValueOnce({ status: 'cancelled' });
  const cancelled = await request(f.app).get('/auth/onboarding/github/callback')
    .query({ state, error: 'access_denied', ...(issuer === undefined ? {} : { iss: issuer }) }).set('Cookie', cookies);
  expect(cancelled.status).toBe(400);
  expect(cancelled.headers['set-cookie']).toBeUndefined();
  expect(cancelled.text).toContain('<html lang="en">');
  expect(cancelled.text).toContain('name="viewport"');
  expect(cancelled.text).toContain('href="/auth/onboarding/invitation"');
  expect(f.githubEnrollment.complete.mock.calls[0][0].callback).toEqual({
    kind: 'provider_error', state, error: 'access_denied',
  });

  f.githubEnrollment.complete.mockRejectedValueOnce(new GitHubEnrollmentFlowError('provider_unavailable'));
  const failed = await request(f.app).get('/auth/onboarding/github/callback')
    .query({ state, error: 'provider_secret', ...(issuer === undefined ? {} : { iss: issuer }) }).set('Cookie', cookies);
  expect(failed.status).toBe(503);
  expect(failed.text).toBe(cancelled.text);
  expect(failed.headers['set-cookie']).toBeUndefined();
  expect(f.githubEnrollment.complete.mock.calls[1][0].callback).toEqual({
    kind: 'provider_error', state, error: 'other',
  });
  safe(cancelled, [state, 'access_denied', f.cookie, session.value]);
  safe(failed, [state, 'provider_secret', f.cookie, session.value]);
});

it('rejects callback bodies and missing managed cookies with the same fixed page', async () => {
  const f = fixture();
  const state = 's'.repeat(43);
  const query = { state, code: 'github-code' };
  const missing = await request(f.app).get('/auth/onboarding/github/callback').query(query);
  const body = await request(f.app).get('/auth/onboarding/github/callback').query(query)
    .set('Cookie', f.cookie).set('Content-Type', 'application/json').send({ hidden: true });
  expect(missing.status).toBe(400);
  expect(body.status).toBe(400);
  expect(missing.text).toBe(body.text);
  expect(f.githubEnrollment.complete).not.toHaveBeenCalled();
  safe(body, [state, 'github-code', f.cookie]);
});

it('offers ordinary sign-in recovery after a committed callback response is lost', async () => {
  const f = fixture();
  const session = f.credentials.issue('session');
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`;
  const query = { state: 's'.repeat(43), code: 'github-code' };
  const committed = await request(f.app).get('/auth/onboarding/github/callback').query(query).set('Cookie', cookies);
  expect(committed.status).toBe(303);

  f.githubEnrollment.complete.mockRejectedValueOnce(new GitHubEnrollmentFlowError('state_invalid'));
  const recovered = await request(f.app).get('/auth/onboarding/github/callback').query(query).set('Cookie', cookies);
  expect(recovered.status).toBe(400);
  const signInTarget = /<a href="([^"]+)">continue to sign in<\/a>/.exec(recovered.text)?.[1];
  expect(signInTarget).toBe('/api/v1/auth/login?return_to=%2Fui');

  mountOrdinaryLogin(f.app);
  const signIn = await request(f.app).get(signInTarget!).set('Cookie', cookies);
  expect(signIn.status).toBe(302);
  expect(signIn.headers.location).toMatch(/^https:\/\/github\.example\/login\?state=/);
  expect(f.githubEnrollment.complete).toHaveBeenCalledTimes(2);
  safe(recovered, [...Object.values(query), f.cookie, session.value]);
});

it('carries successful onboarding through ordinary login to the console UI', async () => {
  const f = fixture();
  const session = f.credentials.issue('session');
  const callback = await request(f.app).get('/auth/onboarding/github/callback')
    .query({ state: 's'.repeat(43), code: 'github-code', iss: 'https://github.com/login/oauth' })
    .set('Cookie', `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`);
  expect(callback.status).toBe(303);
  expect(callback.headers.location).toBe('/api/v1/auth/login?return_to=%2Fui');

  mountOrdinaryLogin(f.app);
  const login = await request(f.app).get(callback.headers.location);
  expect(login.status).toBe(302);
  const authorization = new URL(login.headers.location);
  const loginState = authorization.searchParams.get('state');
  const loginCookie = login.headers['set-cookie']?.find((value: string) => value.startsWith('dh_login_state='))
    ?.split(';', 1)[0];
  expect(loginState).toBeTruthy();
  expect(loginCookie).toBeTruthy();

  const completed = await request(f.app).get('/api/v1/auth/callback')
    .query({ code: 'ordinary-code', state: loginState }).set('Cookie', loginCookie!);
  expect(completed.status).toBe(302);
  expect(completed.headers.location).toBe('/ui');
});

it('renders shared callback guard failures as the same fixed help page', async () => {
  const f = fixture();
  const session = f.credentials.issue('session');
  const state = 's'.repeat(43);
  const path = `/auth/onboarding/github/callback?state=${state}&code=github-code`;
  const cookies = `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}`;
  const reference = await request(f.app).get(path);
  const guarded = await Promise.all([
    request(f.app).get(path).set('Origin', [origin, origin] as unknown as string).set('Cookie', cookies),
    request(f.app).get(path).set('X-Onboarding-CSRF', ['one', 'two'] as unknown as string).set('Cookie', cookies),
    request(f.app).get(path).set('Cookie', `${cookies}; ${f.cookie}`),
    request(f.app).get(path).set('Cookie', `${ONBOARDING_OWNER_COOKIE}=malformed; ${ONBOARDING_SESSION_COOKIE}=${session.value}`),
  ]);
  expect(reference.status).toBe(400);
  expect(guarded.map(response => response.status)).toEqual([400, 400, 400, 400]);
  for (const response of guarded) {
    expect(response.type).toBe('text/html');
    expect(response.text).toBe(reference.text);
    expect(response.headers['set-cookie']).toBeUndefined();
    safe(response, [state, 'github-code', f.cookie, session.value]);
  }
  expect(f.githubEnrollment.complete).not.toHaveBeenCalled();
});

it.each(['cursor', 'antigravity'])('carries a validated %s signup hint into the normal BFF login after activation', async client => {
  const f = fixture(), session = f.credentials.issue('session');
  f.githubEnrollment.complete.mockResolvedValueOnce({ status: 'activated', userId: randomUUID(), invitationId: randomUUID() });
  const response = await request(f.app).get('/auth/onboarding/github/callback').query({ state: 's'.repeat(43), code: 'fixture-code' })
    .set('Cookie', `${f.cookie}; ${ONBOARDING_SESSION_COOKIE}=${session.value}; __Host-dh_connect_client=${client}`);
  expect(response.status).toBe(303);
  expect(new URL(response.headers.location, 'https://console.example.test').searchParams.get('return_to')).toBe('/ui?tab=connect&client=' + client);
  expect(response.headers['set-cookie']).toContainEqual(expect.stringContaining('__Host-dh_connect_client=; Path=/; Max-Age=0'));
});
