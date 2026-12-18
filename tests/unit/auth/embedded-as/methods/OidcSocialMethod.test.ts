import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import express from 'express';
import Keygrip from 'keygrip';
import request from 'supertest';
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT, type JWTPayload } from 'jose';
import type { ContributeRoutesDeps } from '../../../../../src/auth/embedded-as/IAuthMethod.js';
import { GOOGLE_OIDC } from '../../../../../src/auth/embedded-as/methods/googleOidc.js';
import { OidcSocialMethod } from '../../../../../src/auth/embedded-as/methods/OidcSocialMethod.js';
import { OidcSocialClient } from '../../../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { InMemoryAuthStorageLayer } from '../../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { logger } from '../../../../../src/utils/logger.js';

const credentials = { clientId: 'web-client', clientSecret: 'private-client-secret', baseUrl: 'https://example.test/' };
const callbackPath = '/auth/social/google/callback';
const ctx = { interactionId: 'interaction-1', clientId: 'local-client', requestedScopes: [], requestUrl: '/' };
const cookieKey = 'cookie-signing-key';
const email = 'person@example.test';
const nonce = 'expected-nonce';
const now = Math.floor(Date.now() / 1000);
const claims: JWTPayload = {
  iss: 'https://accounts.google.com', aud: credentials.clientId, sub: '12345', name: 'Person',
  nonce, email, email_verified: true, iat: now, exp: now + 3600,
};
let signing: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: string;
beforeAll(async () => {
  signing = await generateKeyPair('RS256');
  jwks = JSON.stringify({ keys: [{ ...await exportJWK(signing.publicKey), kid: 'current', alg: 'RS256' }] });
});
afterEach(() => { jest.restoreAllMocks(); });

function sign(changes: JWTPayload = {}, key = signing.privateKey) {
  return new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'RS256', kid: 'current' }).sign(key);
}

function mockProvider(idToken: string) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (String(url) === GOOGLE_OIDC.jwksUri) return new Response(jwks);
    if (String(url) !== GOOGLE_OIDC.tokenEndpoint || options?.redirect !== 'error') throw new Error('Unexpected request');
    return Response.json({ id_token: idToken, access_token: 'private-token', refresh_token: 'private-refresh' });
  });
}

function verify(token: string) {
  mockProvider(token);
  return new OidcSocialClient(GOOGLE_OIDC, credentials).exchange('code', 'verifier', nonce);
}

describe('Google ID token verification', () => {
  it.each<[string, JWTPayload]>([
    ['issuer', { iss: 'https://accounts.google.com.evil.test' }],
    ['wrong audience', { aud: 'other-client' }],
    ['additional audience', { aud: [credentials.clientId, 'other-client'] }],
    ['wrong authorized party', { azp: 'other-client' }],
    ['expired', { exp: now - 1, iat: now - 60 }],
    ['missing expiration', { exp: undefined }],
    ['future nbf', { nbf: now + 300 }],
    ['future iat', { iat: now + 300 }],
    ['stale iat', { iat: now - 1000 }],
    ['missing iat', { iat: undefined }],
    ['missing nonce', { nonce: undefined }],
    ['other nonce', { nonce: 'replayed' }],
    ['missing subject despite verified email', { sub: undefined }],
    ['unrepresentable subject', { sub: 'invalid/sub' }],
    ['missing email', { email: undefined }],
    ['unverified email', { email_verified: false }],
    ['string verification', { email_verified: 'true' }],
    ['absent verification', { email_verified: undefined }],
  ])('rejects %s even with a valid signature', async (_label, changes) => {
    expect(await verify(await sign(changes))).toBeNull();
  });

  it('rejects a different signing key with the same kid', async () => {
    const other = await generateKeyPair('RS256');
    expect(await verify(await sign({}, other.privateKey))).toBeNull();
  });

  it('rejects alg none', async () => {
    expect(await verify(new UnsecuredJWT(claims).encode())).toBeNull();
  });

  it('accepts small clock skew and projects only account fields', async () => {
    expect(await verify(await sign({ nbf: now + 10, iat: now + 10, opaque: 'private' })))
      .toEqual({ provider: 'google', externalSub: '12345', email, displayName: 'Person' });
  });

  it.each(['missing', 'error', 'malformed', 'oversized', 'unavailable'])('rejects %s token results', async kind => {
    const responses: Record<string, Response> = {
      missing: Response.json({ access_token: 'private' }),
      error: Response.json({ error: 'invalid_grant', id_token: await sign() }),
      malformed: new Response('{'),
      oversized: Response.json({ data: 'x'.repeat(65536), id_token: await sign() }),
      unavailable: Response.json({ id_token: await sign() }, { status: 503 }),
    };
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(responses[kind]);
    expect(await new OidcSocialClient(GOOGLE_OIDC, credentials).exchange('code', 'verifier', nonce)).toBeNull();
  });
});

function cookie(uid = ctx.interactionId): string {
  const value = `_interaction=${uid}`;
  const signature = new Keygrip([cookieKey]).sign(value);
  return `${value}; _interaction.sig=${signature}`;
}

async function fixture() {
  const storage = new InMemoryAuthStorageLayer();
  const rateLimitStore = new InMemoryRateLimitStore();
  const method = new OidcSocialMethod(GOOGLE_OIDC, { storage, rateLimitStore, ...credentials });
  const app = express();
  const details = { uid: ctx.interactionId, params: { client_id: ctx.clientId, scope: 'openid' }, prompt: { name: 'login', details: {} } };
  const provider = { interactionDetails: async () => details } as unknown as Awaited<ReturnType<ContributeRoutesDeps['ensureInitialized']>>['provider'];
  method.contributeRoutes(app, {
    storage, defaultResource: 'https://example.test/mcp', ensureInitialized: async () => ({ cookieKeys: [cookieKey], provider }),
  });
  const start = async () => {
    const step = await method.beginInteraction(ctx);
    if (step.kind !== 'redirect') throw new Error('Expected authorization redirect');
    return new URL(step.url);
  };
  const url = await start();
  const state = url.searchParams.get('state')!;
  const callback = (query = `state=${state}&code=private-code`, cookies = cookie()) =>
    request(app).get(`${callbackPath}?${query}`).set('Cookie', cookies);
  return { method, storage, rateLimitStore, details, start, url, state, callback };
}

describe('OIDC social callback binding', () => {
  it('normalizes only the display name and exchanges the original authorization code', async () => {
    const { url, state, callback, storage } = await fixture();
    const code = 'opaque-e\u0301-Ａ';
    const upstream = mockProvider(await sign({ nonce: url.searchParams.get('nonce'), name: 'Jose\u0301\u202e' }));
    expect((await callback(new URLSearchParams({ state, code }).toString())).status).toBe(200);
    const body = upstream.mock.calls[0][1]!.body as URLSearchParams;
    expect(body.get('code')).toBe(code);
    expect(await storage.getAccount('google_12345')).toMatchObject({ displayName: 'José', email });
  });

  it('sends S256 and independent state and nonce, and spends the verifier only at the token endpoint', async () => {
    const { url, state, start, callback, method } = await fixture();
    const params = url.searchParams;
    expect(url.origin + url.pathname).toBe(GOOGLE_OIDC.authorizationEndpoint);
    expect(Object.fromEntries(params)).toMatchObject({
      client_id: credentials.clientId, redirect_uri: 'https://example.test' + callbackPath,
      response_type: 'code', scope: 'openid email profile', code_challenge_method: 'S256',
    });
    expect(url.href).not.toContain(credentials.clientSecret);
    expect(params.has('code_verifier')).toBe(false);
    const second = await start();
    for (const name of ['nonce', 'state', 'code_challenge']) {
      expect(params.get(name)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(params.get(name)).not.toBe(second.searchParams.get(name));
    }
    expect(state).not.toBe(params.get('nonce'));
    const upstream = mockProvider(await sign({ nonce: params.get('nonce') }));
    expect((await callback()).status).toBe(200);
    const body = upstream.mock.calls[0][1]!.body as URLSearchParams;
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(params.get('code_challenge'));
    expect((await callback()).status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect((await callback(`state=${second.searchParams.get('state')}&code=new`)).status).toBe(400);
    expect(await method.completeInteraction(ctx, {})).toMatchObject({ kind: 'denied' });
  });

  it('requires the original signed interaction before spending state, even for concurrent callbacks', async () => {
    const { url, callback, state } = await fixture();
    const upstream = mockProvider(await sign({ nonce: url.searchParams.get('nonce') }));
    for (const cookies of ['', cookie('other'), '_interaction=interaction-1', cookie() + 'x']) {
      expect((await callback(undefined, cookies)).status).toBe(400);
    }
    expect((await callback(`state=${state}&state=${state}&code=code`)).status).toBe(400);
    expect((await callback('state=' + 'a'.repeat(43) + '&code=code')).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    const responses = await Promise.all([callback(), callback()]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it.each(['error=access_denied&error_description=private', 'code=one&error=private', 'code=', 'code=a&code=b',
    'code=a&iss=untrusted', 'code=%00'])('rejects and spends a bound callback with %s', async query => {
    const { state, callback } = await fixture();
    const upstream = mockProvider('unused');
    const response = await callback(`state=${state}&${query}`);
    expect(response.status).toBe(400);
    expect(response.text).not.toContain('private');
    expect((await callback()).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('expires unused state and never exchanges an expired callback', async () => {
    const { callback } = await fixture();
    const upstream = mockProvider('unused');
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000);
    expect((await callback()).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('does not fall through to ordinary consent for admin step-up without a configured factor', async () => {
    const { callback, details, url } = await fixture();
    Object.assign(details.params, { acr_values: 'urn:dollhouse:acr:admin-stepup' });
    mockProvider(await sign({ nonce: url.searchParams.get('nonce') }));
    const response = await callback();
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('access_denied');
    expect(response.text).not.toContain('authorize_oauth_client');
  });

  it('fails closed before token exchange on a different live interaction', async () => {
    const { details, callback } = await fixture();
    details.uid = 'other';
    const upstream = mockProvider('unused');
    expect((await callback()).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('does not expose upstream credentials or internal errors', async () => {
    const { callback, rateLimitStore, state } = await fixture();
    const secrets = [state, credentials.clientSecret, 'private-code', 'private-token'];
    const failure = new Error(secrets.join(' '));
    const log = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(failure);
    const badToken = await callback();
    expect(badToken.status).toBe(400);
    jest.spyOn(rateLimitStore, 'update').mockRejectedValue(failure);
    const unavailable = await callback();
    expect(unavailable.status).toBe(503);
    for (const secret of secrets) expect(JSON.stringify([log.mock.calls, badToken.text, unavailable.text])).not.toContain(secret);
  });

  it('never uses a matching email as an account key across or within providers', async () => {
    const { storage, method, callback, url } = await fixture();
    for (const [provider, externalSub] of [['github', '12345'], ['google', 'second']]) {
      await storage.upsertAccount({ provider, externalSub, sub: `${provider}_${externalSub}`, email,
        emailVerified: true, createdAt: 1, updatedAt: 1 });
    }
    mockProvider(await sign({ nonce: url.searchParams.get('nonce') }));
    expect((await callback()).status).toBe(200);
    expect(await method.findAccount('github_12345')).toBeNull();
    expect(await method.findAccount('google_12345')).toMatchObject({ sub: 'google_12345', email });
    expect(await storage.findAccountByExternalId('google', email)).toBeNull();
    for (const sub of ['github_12345', 'google_second']) expect(await storage.getAccount(sub)).toMatchObject({ updatedAt: 1 });
  });
});
