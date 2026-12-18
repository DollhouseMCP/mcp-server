import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import Keygrip from 'keygrip';
import request from 'supertest';
import { EmbeddedAuthorizationServer } from '../../../../../src/auth/embedded-as/EmbeddedAuthorizationServer.js';
import { InMemorySigningKeyStore } from '../../../../../src/storage/signingKeys/InMemorySigningKeyStore.js';
import { env } from '../../../../../src/config/env.js';
import type { ContributeRoutesDeps } from '../../../../../src/auth/embedded-as/IAuthMethod.js';
import { appleCredentials } from '../../../../../src/auth/embedded-as/methods/appleClientSecret.js';
import { APPLE_ISSUER, APPLE_OIDC, appleDisplayName } from '../../../../../src/auth/embedded-as/methods/appleOidc.js';
import { OidcSocialMethod } from '../../../../../src/auth/embedded-as/methods/OidcSocialMethod.js';
import { OidcSocialClient, sha256 } from '../../../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { InMemoryAuthStorageLayer } from '../../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { logger } from '../../../../../src/utils/logger.js';

const clientId = 'org.example.web';
const teamId = 'EXAMPLEABC';
const keyId = 'EXAMPLEKEY';
const baseUrl = 'https://example.test';
const callback = '/auth/social/apple/callback';
const config = {
  DOLLHOUSE_AUTH_APPLE_CLIENT_ID: clientId,
  DOLLHOUSE_AUTH_APPLE_TEAM_ID: teamId,
  DOLLHOUSE_AUTH_APPLE_KEY_ID: keyId,
  DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: undefined,
  DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE: undefined,
};
const subject = '001.' + randomBytes(48).toString('hex') + '.0001';
const email = randomUUID() + '@example.test';
const nonce = randomUUID();
let pem: string;
let publicKey: CryptoKey;
let signer: CryptoKey;
let jwks: string;
beforeAll(async () => {
  const service = await generateKeyPair('ES256', { extractable: true });
  pem = await exportPKCS8(service.privateKey);
  publicKey = service.publicKey;
  const issuer = await generateKeyPair('RS256');
  signer = issuer.privateKey;
  jwks = JSON.stringify({ keys: [{ ...await exportJWK(issuer.publicKey), kid: 'current', alg: 'RS256' }] });
});
afterEach(() => { jest.restoreAllMocks(); });

function credentials() {
  return appleCredentials({ ...config, DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: pem });
}

describe('Apple client authentication', () => {
  it('signs a ten-minute JWT, caches only for nine minutes and binds public configuration to the mode', async () => {
    const service = await credentials();
    const now = Math.floor(Date.now() / 1000);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const token = await service.clientSecret();
    const { protectedHeader, payload } = await jwtVerify(token, publicKey, { algorithms: ['ES256'] });
    expect(protectedHeader).toMatchObject({ alg: 'ES256', kid: keyId });
    expect(payload).toEqual({ iss: teamId, sub: clientId, aud: APPLE_ISSUER, iat: now, exp: now + 600 });
    clock.mockReturnValue((now + 539) * 1000);
    expect(await service.clientSecret()).toBe(token);
    clock.mockReturnValue((now + 540) * 1000);
    const refreshed = await service.clientSecret();
    expect((await jwtVerify(refreshed, publicKey)).payload.iat).toBe(now + 540);
    for (const name of ['DOLLHOUSE_AUTH_APPLE_TEAM_ID', 'DOLLHOUSE_AUTH_APPLE_CLIENT_ID', 'DOLLHOUSE_AUTH_APPLE_KEY_ID']) {
      const changed = await appleCredentials({ ...config, [name]: 'NEWVALUE01', DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: pem });
      expect(changed.modeIdentity).not.toBe(service.modeIdentity);
    }
    expect(JSON.parse(service.modeIdentity)).toEqual([clientId, teamId, keyId]);
  });

  it('reloads a replacement .p8 before a cache hit and refuses unreadable, malformed and wrong-curve keys', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'apple-'));
    const file = join(directory, 'signing.p8');
    const source = { ...config, DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE: file };
    try {
      await expect(appleCredentials(source)).rejects.toThrow(/PKCS#8/);
      await writeFile(file, pem, { mode: 0o600 });
      const service = await appleCredentials(source);
      await jwtVerify(await service.clientSecret(), publicKey);
      const next = await generateKeyPair('ES256', { extractable: true });
      await writeFile(file, await exportPKCS8(next.privateKey));
      await jwtVerify(await service.clientSecret(), next.publicKey);
      const wrong = await generateKeyPair('ES384', { extractable: true });
      await writeFile(file, await exportPKCS8(wrong.privateKey));
      await expect(service.clientSecret()).rejects.toThrow('Apple client authentication unavailable');
      await writeFile(file, pem.slice(0, 80));
      await expect(service.clientSecret()).rejects.toThrow('Apple client authentication unavailable');
      await rm(file);
      await expect(service.clientSecret()).rejects.toThrow('Apple client authentication unavailable');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on incomplete or ambiguous configuration without echoing key material', async () => {
    const { envSchema } = await import('../../../../../src/config/env.js');
    for (const settings of [{ DOLLHOUSE_AUTH_METHODS: 'apple' }, config, { DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: pem },
      { ...config, DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: pem, DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE: 'unused' }]) {
      const result = envSchema.safeParse(settings);
      expect(result.success).toBe(false);
      expect(String(result.error).includes('BEGIN PRIVATE KEY')).toBe(false);
    }
    await expect(appleCredentials({ ...config, DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: pem.slice(0, 80) }))
      .rejects.toThrow(/^Apple sign-in requires a readable PKCS#8 P-256 private key$/);
  });
});

async function mockApple(overrides: JWTPayload, key = signer) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    sub: subject, email, email_verified: 'true', iss: APPLE_ISSUER, aud: clientId, iat: now, exp: now + 300, nonce, ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: 'current' }).sign(key);
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (String(url) === APPLE_OIDC.jwksUri) return new Response(jwks);
    if (String(url) === APPLE_OIDC.tokenEndpoint) return Response.json({ id_token: token });
    throw new Error('Unexpected request');
  });
}

async function exchange(claims: JWTPayload, key = signer) {
  await mockApple(claims, key);
  return new OidcSocialClient(APPLE_OIDC, { ...await credentials(), baseUrl }).exchange(randomUUID(), '', nonce);
}

describe('Apple identity verification', () => {
  it.each<[string, JWTPayload]>([
    ['issuer', { iss: APPLE_ISSUER + '.example.test' }], ['audience', { aud: 'other' }],
    ['audience array', { aud: [clientId] }], ['authorized party', { azp: 'other' }],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 1, iat: Math.floor(Date.now() / 1000) - 30 }],
    ['missing expiry', { exp: undefined }], ['missing issue time', { iat: undefined }],
    ['future issue time', { iat: Math.floor(Date.now() / 1000) + 90 }],
    ['nonce', { nonce: randomUUID() }], ['missing nonce', { nonce: undefined }],
    ['empty subject', { sub: '' }], ['whitespace', { sub: ' ' }], ['missing subject', { sub: undefined }],
  ])('rejects an invalid %s', async (_label, overrides) => {
    expect(await exchange(overrides)).toBeNull();
  });

  it('rejects an unknown signing key even with a matching kid', async () => {
    expect(await exchange({}, (await generateKeyPair('RS256')).privateKey)).toBeNull();
  });

  it.each<[string, JWTPayload]>([
    ['private', { is_private_email: true }], ['string private', { is_private_email: 'true' }],
    ['unknown private flag', { is_private_email: 0 }], ['unverified', { email_verified: false }],
    ['string unverified', { email_verified: 'false' }], ['absent verification', { email_verified: undefined }],
    ['absent email', { email: undefined }], ['relay domain', { email: 'alias@PrivateRelay.appleid.com', is_private_email: false }],
  ])('keeps only the stable Apple subject for %s', async (_label, overrides) => {
    expect(await exchange(overrides)).toEqual({ provider: 'apple', externalSub: sha256(subject) });
  });

  it.each([true, 'true'])('accepts verified public email with %s', async verified => {
    expect(await exchange({ email_verified: verified, is_private_email: 'false' }))
      .toEqual({ provider: 'apple', externalSub: sha256(subject), email });
  });
});

const uid = randomUUID();
const cookieKey = randomBytes(32).toString('hex');
function cookie(value = uid) {
  const data = '_interaction=' + value;
  return data + '; _interaction.sig=' + new Keygrip([cookieKey]).sign(data);
}

async function fixture(origin = baseUrl) {
  const storage = new InMemoryAuthStorageLayer();
  const service = await credentials();
  const method = new OidcSocialMethod(APPLE_OIDC, {
    ...service, baseUrl: origin, storage, rateLimitStore: new InMemoryRateLimitStore(),
  });
  const app = express();
  app.disable('x-powered-by');
  const details = { uid, params: { client_id: 'console', scope: 'openid' }, prompt: { name: 'login', details: {} } };
  const provider = { interactionDetails: async () => details } as unknown as Awaited<ReturnType<ContributeRoutesDeps['ensureInitialized']>>['provider'];
  method.contributeRoutes(app, {
    storage, defaultResource: origin + '/mcp', ensureInitialized: async () => ({ cookieKeys: [cookieKey], provider }),
  });
  const step = await method.beginInteraction({ interactionId: uid, clientId: 'console', requestedScopes: [], requestUrl: '/' });
  if (step.kind !== 'redirect') throw new Error('Expected redirect');
  const url = new URL(step.url);
  const fields = { state: url.searchParams.get('state')!, code: randomUUID() };
  const post = (body: object = fields, from = APPLE_ISSUER) =>
    request(app).post(callback).set('Origin', from).type('form').send(body);
  const resume = (path: string, cookies = cookie()) => request(app).get(path).set('Cookie', cookies);
  return { app, fields, post, resume, service, url, storage };
}

describe('Cross-site Apple form_post', () => {
  it.each([
    { name: { firstName: 'Jane', middleName: null, lastName: 'Doe' }, expected: 'Jane Doe' },
    { name: { firstName: 'Jane', middleName: 'M', lastName: null }, expected: 'Jane' },
    { name: { firstName: null, lastName: '<Doe>\u0000', namePrefix: 'Dr' }, expected: 'Doe' },
    { name: { firstName: null, middleName: null, lastName: null }, expected: undefined },
  ])('uses only the sanitized first and last names from $name', ({ name, expected }) => {
    expect(appleDisplayName(JSON.stringify({ name, email, locale: 'en' }))).toBe(expected);
  });

  it.each([baseUrl, 'http://127.0.0.1:8080'])('uses a cookie-less POST and a bound, one-use GET at %s', async origin => {
    const { fields, post, resume, url, storage } = await fixture(origin);
    expect(url.origin + url.pathname).toBe(APPLE_ISSUER + '/auth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: clientId, response_mode: 'form_post', response_type: 'code', scope: 'name email', redirect_uri: origin + callback,
    });
    const upstream = await mockApple({ nonce: url.searchParams.get('nonce') });
    const user = JSON.stringify({ name: { firstName: ' Alice\u0301\u202e  ', middleName: 'M', lastName: null } });
    const code = 'opaque-e\u0301-Ａ';
    const response = await post({ ...fields, code, user });
    expect(response.status).toBe(303);
    expect(response.headers['set-cookie']).toBeUndefined();
    const path = response.headers.location;
    expect(path).toMatch(/^\/auth\/social\/apple\/callback\/continue\?ticket=[\w-]{43}$/);
    for (const cookies of ['', cookie(randomUUID()), cookie() + 'x']) expect((await resume(path, cookies)).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    const results = await Promise.all([resume(path), resume(path)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect((await post()).status).toBe(400);
    expect((await resume(path)).status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
    const body = upstream.mock.calls[0][1]!.body as URLSearchParams;
    expect(body.get('code')).toBe(code);
    expect(await storage.getAccount('apple_' + sha256(subject))).toMatchObject({ displayName: 'Alicé' });
  });

  it('rejects malformed, duplicate, oversized, wrong-origin and wrong-type data before exchange', async () => {
    const { app, fields, post } = await fixture();
    const upstream = jest.spyOn(globalThis, 'fetch');
    for (const body of [{ state: fields.state }, { code: fields.code }, { ...fields, state: 'x'.repeat(43) },
      { ...fields, state: [fields.state, fields.state] }, { ...fields, code: ['one', 'two'] },
      { ...fields, user: '{' }, { ...fields, user: 'null' }, { ...fields, user: '{"name":{"firstName":1}}' },
      { ...fields, user: 'x'.repeat(2049) }, { ...fields, iss: 'other' }, { ...fields, error: 'cancelled' }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post(fields, 'https://example.org')).status).toBe(400);
    expect((await post({ ...fields, user: 'x'.repeat(9000) })).status).toBe(413);
    expect((await request(app).post(callback).send(fields)).status).toBe(415);
    expect((await request(app).get(callback).query(fields)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    expect(appleDisplayName(JSON.stringify({ name: { firstName: 'A'.repeat(300) } }))).toHaveLength(100);
  });

  it('restores real Secure Lax interaction cookies behind an HTTPS reverse proxy', async () => {
    const storage = new InMemoryAuthStorageLayer();
    await storage.markBootstrapComplete('test-admin', 'github');
    const method = new OidcSocialMethod(APPLE_OIDC, {
      ...await credentials(), baseUrl, storage, rateLimitStore: new InMemoryRateLimitStore(),
    });
    const server = new EmbeddedAuthorizationServer({
      publicBaseUrl: baseUrl, storage, methods: [method], signingKeyStore: new InMemorySigningKeyStore(),
    });
    const app = express();
    app.disable('x-powered-by');
    app.use(server.createRouter());
    const headers = { Host: new URL(baseUrl).host, 'X-Forwarded-Proto': 'https' };
    const original = env.DOLLHOUSE_TRUSTED_PROXIES;
    try {
      env.DOLLHOUSE_TRUSTED_PROXIES = ['127.0.0.1/32'];
      const auth = await request(app).get('/auth').set(headers).query({
        client_id: 'dollhouse-web-console', response_type: 'code', scope: 'openid profile email',
        redirect_uri: baseUrl + '/api/v1/auth/callback', state: randomUUID(),
        code_challenge_method: 'S256', code_challenge: sha256(randomUUID()),
      });
      const cookies = auth.get('Set-Cookie') ?? [];
      const interaction = cookies.filter(value => value.startsWith('_interaction=') || value.startsWith('_interaction.sig='));
      expect(interaction).toHaveLength(2);
      for (const value of interaction) {
        expect(value).toMatch(/; secure/i);
        expect(value).toMatch(/; httponly/i);
        expect(value).toMatch(/; samesite=lax/i);
      }
      const cookieHeader = interaction.map(value => value.split(';')[0]).join('; ');
      const redirect = await request(app).get(new URL(auth.headers.location, baseUrl).pathname).set(headers).set('Cookie', cookieHeader);
      const upstream = new URL(redirect.headers.location);
      await mockApple({ nonce: upstream.searchParams.get('nonce') });
      const post = await request(app).post(callback).set(headers).set('Origin', APPLE_ISSUER).type('form')
        .send({ code: randomUUID(), state: upstream.searchParams.get('state') });
      expect(post.status).toBe(303);
      const finish = await request(app).get(post.headers.location).set(headers).set('Cookie', cookieHeader);
      expect(finish.status).toBe(200);
      expect(finish.text).toContain('Apple account');
    } finally {
      env.DOLLHOUSE_TRUSTED_PROXIES = original;
    }
  });

  it('expires the continuation independently of state', async () => {
    const { post, resume } = await fixture();
    const response = await post();
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    expect((await resume(response.headers.location)).status).toBe(400);
  });

  it('contains upstream exceptions including private key bytes and the generated JWT', async () => {
    const { post, resume, service } = await fixture();
    const token = await service.clientSecret();
    const log = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(pem + token));
    const response = await resume((await post()).headers.location);
    expect(response.status).toBe(400);
    const output = JSON.stringify([response.text, log.mock.calls]);
    expect(output.includes(token) || output.includes(pem.split('\n')[1])).toBe(false);
  });
});
