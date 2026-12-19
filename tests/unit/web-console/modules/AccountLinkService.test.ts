import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import argon2 from 'argon2';
import request from 'supertest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { IAuthMethod } from '../../../../src/auth/embedded-as/IAuthMethod.js';
import type { AccountLinkRegistry } from '../../../../src/auth/embedded-as/accountLink.js';
import { InviteTokenStore } from '../../../../src/auth/embedded-as/inviteTokens.js';
import { instrumentAuthMethod } from '../../../../src/auth/embedded-as/instrumentAuthMethod.js';
import { LocalAccountMethod } from '../../../../src/auth/embedded-as/methods/LocalAccountMethod.js';
import { LocalLoginRateLimiter } from '../../../../src/auth/embedded-as/rateLimit.js';
import { GithubSocialMethod } from '../../../../src/auth/embedded-as/methods/GithubSocialMethod.js';
import { APPLE_ISSUER, APPLE_OIDC } from '../../../../src/auth/embedded-as/methods/appleOidc.js';
import { GOOGLE_OIDC } from '../../../../src/auth/embedded-as/methods/googleOidc.js';
import { microsoftOidc } from '../../../../src/auth/embedded-as/methods/microsoftOidc.js';
import { sha256 } from '../../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { OidcSocialMethod } from '../../../../src/auth/embedded-as/methods/OidcSocialMethod.js';
import { MagicLinkMethod, hashEmail } from '../../../../src/auth/embedded-as/methods/MagicLinkMethod.js';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import {
  assembleSecuredConsoleRouter, ConsoleModuleRegistry, createSelfSecurityModule, HmacConsoleOpaqueValueService,
  InMemoryAdminAuditWriter, InMemoryConsoleFactorStore, InMemoryConsoleIdentityResolver, InMemoryConsoleSessionStore,
  InMemoryIdempotencyStore, InMemoryRuntimeSessionControlStore,
} from '../../../../src/web-console/index.js';
import { AccountLinkService } from '../../../../src/web-console/modules/self-security/AccountLinkService.js';
import type { PostgresAccountLinkStore } from '../../../../src/web-console/stores/PostgresAccountLinkStore.js';

const origin = 'https://console.example.test';
const path = '/api/v1/me/security/logins';
const githubCallback = '/auth/social/github/callback';
const verifyPath = '/auth/email/verify';
const email = 'person@example.test';
afterEach(() => { jest.restoreAllMocks(); });

function methodsFor(storage: InMemoryAuthStorageLayer) {
  const credentials = { clientId: randomUUID(), clientSecret: randomUUID() };
  const rateLimitStore = new InMemoryRateLimitStore();
  const fetchImpl = jest.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: randomUUID() }))
    .mockResolvedValueOnce(Response.json({ login: 'sample', id: 54321 }))
    .mockResolvedValueOnce(Response.json([{ email, primary: true, verified: true }]));
  const github = new GithubSocialMethod({ storage, fetchImpl, ...credentials, callbackUrl: origin + githubCallback });
  const apple = new OidcSocialMethod(APPLE_OIDC, { storage, rateLimitStore, ...credentials, baseUrl: origin });
  const google = new OidcSocialMethod(GOOGLE_OIDC, { storage, rateLimitStore, ...credentials, baseUrl: origin });
  const microsoft = new OidcSocialMethod(microsoftOidc(), { storage, rateLimitStore, ...credentials, baseUrl: origin });
  const sendMagicLink = jest.fn<(input: { url: string }) => Promise<void>>().mockResolvedValue(undefined);
  const magic = new MagicLinkMethod({
    storage, rateLimitStore, invites: new InviteTokenStore(randomBytes(32), storage),
    emailSender: { sendMagicLink }, verifyUrl: origin + verifyPath, requestResponseFloorMs: 0,
  });
  const local = new LocalAccountMethod({
    storage, invites: new InviteTokenStore(randomBytes(32), storage),
    rateLimiter: new LocalLoginRateLimiter({ storage, store: rateLimitStore, storeBackend: 'memory' }),
  });
  const future: IAuthMethod = {
    id: 'future' as IAuthMethod['id'], displayName: 'New method', accountLink: { kind: 'redirect' },
    beginInteraction: async ctx => ({ kind: 'redirect', url: origin + '/start?state=' + ctx.interactionId }),
    completeInteraction: async () => ({ kind: 'denied', reason: 'unused' }), findAccount: async () => null,
  };
  const registry: AccountLinkRegistry = { methods: [github, google, microsoft, apple, magic, local, future].map(method => instrumentAuthMethod(method)) };
  return { registry, fetchImpl, sendMagicLink, credentials };
}

async function fixture() {
  const opaque = new HmacConsoleOpaqueValueService(randomBytes(32));
  const browser = opaque.createOpaqueValue();
  const second = opaque.createOpaqueValue();
  const csrf = opaque.createOpaqueValue();
  const actor = { userId: randomUUID(), authSub: 'github_42' };
  const sessions = new InMemoryConsoleSessionStore();
  const now = new Date();
  for (const value of [browser, second]) {
    await sessions.create({
      ...actor, idHash: opaque.hashOpaqueValue(value), csrfTokenHash: opaque.hashOpaqueValue(csrf),
      authTime: now, grantedCapabilities: ['console:self'], elevation: null, createdAt: now, lastUsedAt: now,
      idleExpiresAt: new Date(now.getTime() + 600_000), absoluteExpiresAt: new Date(now.getTime() + 900_000),
      revokedAt: null, lastIp: null, userAgent: null,
    });
  }
  const storage = new InMemoryAuthStorageLayer();
  const { registry, fetchImpl, sendMagicLink, credentials } = methodsFor(storage);
  const store = {
    list: jest.fn<PostgresAccountLinkStore['list']>().mockResolvedValue([]),
    authorize: jest.fn<PostgresAccountLinkStore['authorize']>().mockResolvedValue(true),
    refuse: jest.fn<PostgresAccountLinkStore['refuse']>().mockResolvedValue('invalid_state'),
    link: jest.fn<PostgresAccountLinkStore['link']>().mockResolvedValue('linked'),
    unlink: jest.fn<PostgresAccountLinkStore['unlink']>().mockResolvedValue('unlinked'),
  };
  const service = new AccountLinkService({ registry, sessions, store, storage, opaque, rates: new InMemoryRateLimitStore() });
  const modules = new ConsoleModuleRegistry();
  modules.register(createSelfSecurityModule({ sessionStore: sessions, factorStore: new InMemoryConsoleFactorStore(), accountLinks: service }));
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use(assembleSecuredConsoleRouter(modules, {
    sessionStore: sessions, opaqueValues: opaque, consoleOrigin: origin, idleTimeoutMs: 600_000,
    identityResolver: new InMemoryConsoleIdentityResolver([{
      userId: actor.userId, sub: actor.authSub, disabledAt: null, authzVersion: 1,
    }]),
    adminAuditWriter: new InMemoryAdminAuditWriter(), runtimeStore: new InMemoryRuntimeSessionControlStore(),
    idempotencyStore: new InMemoryIdempotencyStore(),
  }));
  for (const method of registry.methods) {
    method.contributeRoutes?.(app, {
      storage, accountLinks: registry, defaultResource: origin,
      ensureInitialized: async () => { throw new Error('Must never enter ordinary sign-in'); },
    });
  }
  const cookie = `dh_session=${browser}; dh_csrf=${csrf}`;
  const post = (operation: string) => request(app).post(path + '/' + operation).set('Cookie', cookie)
    .set('X-Console-Request', '1').set('Origin', origin).set('X-CSRF-Token', csrf).set('Idempotency-Key', randomUUID());
  const start = async (method: string) => {
    const response = await post('link').send({ method, email }).expect(200);
    const header = response.headers['set-cookie'][0];
    expect(header).toMatch(/^__Host-dh_link=.*Path=\/; Max-Age=300; Secure; SameSite=Lax; HttpOnly$/);
    const url = new URL(response.body.url ?? origin, origin);
    const state = url.searchParams.get('state')!;
    return { state, url, bound: cookie + '; ' + header.split(';')[0] };
  };
  return { app, start, post, storage, cookie, registry, store, actor, browser, second, fetchImpl, sendMagicLink, credentials };
}

describe('account-link proof boundary', () => {
  it.each(['per\u200bson@example.test', 'pｅrson@example.test', 'cafe\u0301@example.test'])(
    'never redirects a proof to a rewritten email address (%s)', async address => {
      const { post, sendMagicLink } = await fixture();
      await post('link').send({ method: 'magic-link', email: address }).expect(400);
      expect(sendMagicLink).not.toHaveBeenCalled();
    },
  );

  it('reports only committed outcomes without exposing account or proof data', async () => {
    const { start, registry, store, post } = await fixture();
    const log = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const { state, bound } = await start('future');
    const externalSub = 'case-sensitive-Ａ';
    const input = { state, cookie: bound, method: 'future', verify: async () => ({ externalSub, email }) };
    expect(await registry.complete!(input)).toBe(200);
    expect(await registry.complete!(input)).toBe(400);
    const sub = 'future_' + externalSub;
    await post('unlink').send({ sub }).expect(200);
    expect(store.unlink).toHaveBeenCalledWith(expect.anything(), sub);
    store.unlink.mockRejectedValueOnce(new Error('transaction rolled back'));
    await post('unlink').send({ sub }).expect(500);
    const source = 'AccountLinkService';
    expect(log.mock.calls.map(([event]) => event).filter(event => event.source === source)).toEqual([
      { source, type: 'OPERATION_COMPLETED', severity: 'LOW', details: 'Account link: linked' },
      { source, type: 'OPERATION_FAILED', severity: 'MEDIUM', details: 'Account link: invalid_state' },
      { source, type: 'OPERATION_COMPLETED', severity: 'LOW', details: 'Account unlink: unlinked' },
    ]);
  });

  it('rejects absent session, missing CSRF, foreign origins and stale proof before dispatch', async () => {
    const { app, cookie, post, store, sendMagicLink } = await fixture();
    await request(app).get(path).expect(401);
    for (const op of ['link', 'unlink'] as const) {
      await request(app).post(path + '/' + op).set('Cookie', cookie).send({}).expect(403);
      await post(op).set('Origin', 'https://other.example.test').send({}).expect(403);
    }
    store.authorize.mockResolvedValue(false);
    await post('link').send({ method: 'magic-link', email }).expect(401);
    expect(sendMagicLink).not.toHaveBeenCalled();
    store.unlink.mockResolvedValue('reauth_required');
    await post('unlink').send({ sub: 'github_42' }).expect(401);
  });

  it('requires the initiating session and signature, consumes once, and binds GitHub S256', async () => {
    const { app, actor, start, fetchImpl, browser, second, cookie, store, storage } = await fixture();
    const { state, bound, url } = await start('github');
    const callback = (value: string) => request(app).get(githubCallback).query({ code: randomUUID(), state }).set('Cookie', value);
    for (const wrong of [cookie, bound + 'x', bound.replace(browser, second)]) await callback(wrong).expect(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    const results = await Promise.all([callback(bound), callback(bound)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect(store.link).toHaveBeenCalledTimes(1);
    expect(store.link).toHaveBeenCalledWith(expect.objectContaining(actor), 'github', expect.objectContaining({ externalSub: '54321', email }));
    const body = fetchImpl.mock.calls[0][1]?.body as URLSearchParams;
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
    expect(await storage.getAccount('github_54321')).toBeFalsy();
  });

  it('requires the same browser and a signed, unspent email token on the confirmation POST', async () => {
    const { app, start, cookie, sendMagicLink, store } = await fixture();
    const { bound } = await start('magic-link');
    const token = new URL(sendMagicLink.mock.calls[0][0].url).searchParams.get('token');
    const confirm = (value: string) => request(app).post(verifyPath).type('form').send({ token }).set('Cookie', value);
    await request(app).get(verifyPath).query({ token }).expect(200);
    await confirm(cookie).expect(400);
    expect(store.link).not.toHaveBeenCalled();
    await confirm(bound).expect(200);
    await confirm(bound).expect(400);
    expect(store.link).toHaveBeenCalledWith(expect.anything(), 'magic-link', expect.objectContaining({ externalSub: hashEmail(email) }));
  });

  it('validates a signed Google token and returns a neutral conflict without provisioning', async () => {
    const { app, start, store, credentials, storage } = await fixture();
    const { url, state, bound } = await start('google');
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const idToken = await new SignJWT({ email, email_verified: true, nonce: url.searchParams.get('nonce') })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuedAt().setExpirationTime('2m')
      .setIssuer(GOOGLE_OIDC.issuers[0]).setAudience(credentials.clientId).setSubject('12345').sign(privateKey);
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ id_token: idToken }))
      .mockResolvedValueOnce(Response.json({ keys: [{ ...await exportJWK(publicKey), kid: 'k' }] }));
    store.link.mockResolvedValue('conflict');
    const result = await request(app).get('/auth/social/google/callback').query({ state, code: randomUUID() })
      .set('Cookie', bound).expect(409);
    expect(result.text).not.toContain(email);
    expect(store.link).toHaveBeenCalledWith(expect.anything(), 'google', expect.objectContaining({ externalSub: '12345' }));
    expect(await storage.getAccount('google_12345')).toBeFalsy();
  });

  it.each([true, false])('links Apple once from the bound continuation (private email: %s)', async privateEmail => {
    const { app, start, store, credentials, storage, cookie } = await fixture();
    const { url, state, bound } = await start('apple');
    const subject = randomUUID();
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const idToken = await new SignJWT({
      email, email_verified: true, is_private_email: privateEmail, nonce: url.searchParams.get('nonce'),
    }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuedAt().setExpirationTime('2m')
      .setIssuer(APPLE_ISSUER).setAudience(credentials.clientId).setSubject(subject).sign(privateKey);
    const upstream = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ id_token: idToken }))
      .mockResolvedValueOnce(Response.json({ keys: [{ ...await exportJWK(publicKey), kid: 'k' }] }));
    const user = JSON.stringify({ name: { firstName: 'Alice' }, email: 'unsigned@example.test' });
    const response = await request(app).post('/auth/social/apple/callback').set('Origin', APPLE_ISSUER)
      .type('form').send({ state, code: randomUUID(), user }).expect(303);
    const path = response.headers.location;
    const ticket = new URL(path, origin).searchParams.get('ticket')!;
    const resume = (cookies: string) => request(app).get(path).set('Cookie', cookies);
    await resume(cookie).expect(400);
    expect(upstream).not.toHaveBeenCalled();
    await resume(bound).expect(200);
    expect(await storage.genericGet('SocialOidcContinuation', sha256(ticket))).toBeFalsy();
    await resume(bound).expect(400);
    expect(store.link).toHaveBeenCalledTimes(1);
    const externalSub = sha256(subject);
    expect(store.link).toHaveBeenCalledWith(expect.anything(), 'apple', {
      provider: 'apple', externalSub, displayName: 'Alice', email: privateEmail ? undefined : email,
    });
    expect(await storage.getAccount('apple_' + externalSub)).toBeFalsy();
  });

  it.each([true, false])('binds Microsoft linking to the signed tenant issuer (matches: %s)', async matches => {
    const { app, start, store, credentials, storage } = await fixture();
    const { url, state, bound } = await start('microsoft');
    const tid = randomUUID();
    const subject = randomUUID();
    const issuer = `https://login.microsoftonline.com/${tid}/v2.0`;
    const iss = matches ? issuer : `https://login.microsoftonline.com/${randomUUID()}/v2.0`;
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const idToken = await new SignJWT({ tid, email, email_verified: true, nonce: url.searchParams.get('nonce') })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuedAt().setNotBefore('0s').setExpirationTime('2m')
      .setIssuer(issuer).setAudience(credentials.clientId).setSubject(subject).sign(privateKey);
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ id_token: idToken }))
      .mockResolvedValueOnce(Response.json({ keys: [{ ...await exportJWK(publicKey), kid: 'k', issuer }] }));
    const callback = () => request(app).get('/auth/social/microsoft/callback')
      .query({ state, code: randomUUID(), iss }).set('Cookie', bound);
    await callback().expect(matches ? 200 : 400);
    await callback().expect(400);
    const externalSub = sha256(`${issuer}\0${subject}`);
    expect(await storage.getAccount('microsoft_' + externalSub)).toBeFalsy();
    if (matches) {
      expect(store.link).toHaveBeenCalledTimes(1);
      expect(store.link).toHaveBeenCalledWith(expect.anything(), 'microsoft', { provider: 'microsoft', externalSub });
    } else {
      expect(store.link).not.toHaveBeenCalled();
    }
  });

  it('dispatches a newly registered method and refuses cross-method state and expired intents', async () => {
    const { start, registry, store, app, cookie } = await fixture();
    const response = await request(app).get(path).set('Cookie', cookie).expect(200);
    expect(response.body.methods).toContainEqual({ id: 'future', label: 'New method', email: false });
    const { state, bound } = await start('future');
    const verify = jest.fn(async () => ({ externalSub: 'unchanged_subject', email }));
    const input = { cookie: bound, state, verify, method: 'future' };
    expect(await registry.complete!({ ...input, method: 'github' })).toBe(400);
    expect(verify).not.toHaveBeenCalled();
    expect(await registry.complete!(input)).toBe(200);
    expect(store.link).toHaveBeenCalledWith(expect.anything(), 'future', expect.objectContaining({ externalSub: 'unchanged_subject' }));
    const another = await start('future');
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
    expect(await registry.complete!({ ...input, cookie: another.bound, state: another.state })).toBe(400);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('requires local password verification and maps the method to its persisted provider', async () => {
    const { start, app, store, storage } = await fixture();
    const password = randomUUID();
    await storage.upsertAccount({
      provider: 'local', externalSub: 'alice', sub: 'local_alice', email, emailVerified: false,
      credentials: { passwordHash: await argon2.hash(password) }, createdAt: Date.now(), updatedAt: Date.now(),
    });
    const attempt = async (value: string) => {
      const { state, url, bound } = await start('local-password');
      return request(app).post(url.pathname).set('Cookie', bound).type('form').send({ username: 'Alice', password: value, state });
    };
    expect((await attempt(randomUUID())).status).toBe(400);
    expect(store.link).not.toHaveBeenCalled();
    expect((await attempt(password)).status).toBe(200);
    expect(store.link).toHaveBeenCalledWith(expect.anything(), 'local', { externalSub: 'alice', email });
  });

  it('limits link and unlink independently per authenticated principal', async () => {
    const { post, store } = await fixture();
    for (const op of ['link', 'unlink'] as const) {
      const call = () => post(op).send({ method: 'future', sub: 'future_1' });
      for (let i = 0; i < 5; i++) await call().expect(200);
      await call().expect(429);
      expect(store.refuse).toHaveBeenCalledWith(expect.anything(), op, 'rate_limited');
    }
  });
});
