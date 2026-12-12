import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from 'jose';
import { PerformanceMonitor } from '../../../../../src/utils/PerformanceMonitor.js';
import { instrumentAuthMethod } from '../../../../../src/auth/embedded-as/instrumentAuthMethod.js';
import { microsoftOidc } from '../../../../../src/auth/embedded-as/methods/microsoftOidc.js';
import { OidcSocialClient, sha256 } from '../../../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { OidcSocialMethod } from '../../../../../src/auth/embedded-as/methods/OidcSocialMethod.js';
import { InMemoryAuthStorageLayer } from '../../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';

const credentials = { clientId: 'app-id', clientSecret: 'test-secret', baseUrl: 'https://example.test/' };
const host = 'https://login.microsoftonline.com';
const work = 'fdc7dae8-0bc0-4556-b625-f78b4ef34742';
const personal = '9188040d-6c67-4c5b-b112-36a304b66dad';
const issuer = (tid: string) => `${host}/${tid}/v2.0`;
const template = issuer('{tenantid}');
const nonce = 'bound-nonce';
const sub = 'P4irwise-sub_123';
const now = Math.floor(Date.now() / 1000);
const claims: JWTPayload = {
  iss: issuer(work), tid: work, sub, aud: credentials.clientId, name: 'Person',
  nonce, nbf: now - 60, iat: now, exp: now + 3600,
};
const email = 'existing@example.test';
let signing: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: JWK;
beforeAll(async () => {
  signing = await generateKeyPair('RS256');
  jwk = { ...await exportJWK(signing.publicKey), kid: 'current', alg: 'RS256' };
});
afterEach(() => { jest.restoreAllMocks(); });

async function exchange(changes: JWTPayload = {}, options: {
  tenant?: string; keyIssuer?: string | null; callbackIssuer?: string; wrongKey?: boolean; missingKid?: boolean;
} = {}) {
  const provider = microsoftOidc(options.tenant);
  const signingKey = options.wrongKey ? (await generateKeyPair('RS256')).privateKey : signing.privateKey;
  const token = await new SignJWT({ ...claims, ...changes })
    .setProtectedHeader({ alg: 'RS256', kid: options.missingKid ? undefined : jwk.kid }).sign(signingKey);
  const keyIssuer = options.keyIssuer === undefined ? template : options.keyIssuer;
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === provider.jwksUri) return Response.json({ keys: [{ ...jwk, issuer: keyIssuer ?? undefined }] });
    if (String(url) !== provider.tokenEndpoint || init?.redirect !== 'error') throw new Error('Unexpected request');
    return Response.json({ id_token: token });
  });
  const result = await new OidcSocialClient(provider, credentials).exchange('code', 'verifier', nonce, options.callbackIssuer);
  if (options.callbackIssuer === 'untrusted') expect(fetchSpy).not.toHaveBeenCalled();
  return result;
}

describe('Microsoft v2.0 ID tokens', () => {
  it('pins discovery endpoints and uses only the requested OIDC scopes', () => {
    expect(microsoftOidc()).toMatchObject({
      id: 'microsoft', authorizationEndpoint: host + '/common/oauth2/v2.0/authorize',
      tokenEndpoint: host + '/common/oauth2/v2.0/token', jwksUri: host + '/common/discovery/v2.0/keys',
      algorithms: ['RS256'], scopes: ['openid', 'profile', 'email'],
    });
    expect(microsoftOidc(work).tokenEndpoint).toBe(`${host}/${work}/oauth2/v2.0/token`);
    expect(() => microsoftOidc('../evil')).toThrow(/tenant/);
  });

  it.each([
    ['common', work, template], ['common', personal, issuer(personal)], ['consumers', personal, template],
    ['organizations', work, template], [work, work, issuer(work)],
  ])('accepts %s with tenant %s and a matching signing key', async (tenant, tid, keyIssuer) => {
    const iss = issuer(tid);
    expect(await exchange({ tid, iss }, { tenant, keyIssuer, callbackIssuer: iss })).toEqual({
      provider: 'microsoft', externalSub: sha256(`${iss}\0${sub}`), displayName: 'Person',
    });
  });

  it.each([['consumers', work], ['organizations', personal], [work, personal], [personal, work]])(
    'enforces the configured %s restriction against %s', async (tenant, tid) => {
      expect(await exchange({ tid, iss: issuer(tid) }, { tenant })).toBeNull();
    });

  it.each(['', work.toUpperCase(), work + ' ', work + '\n', '../evil', '{tenantid}', work + '?x', '*', 'common', '0'])(
    'rejects malformed tid %j even in an otherwise matching issuer', async tid => {
      expect(await exchange({ tid, iss: issuer(tid) })).toBeNull();
    });

  it.each<[string, JWTPayload]>([
    ['missing tenant', { tid: undefined }], ['non-string tenant', { tid: [work] }],
    ['issuer mismatch', { iss: issuer(personal) }], ['missing issuer', { iss: undefined }],
    ['spoofed host', { iss: `https://evil.test/${work}/v2.0` }], ['literal template', { iss: template }],
    ['alternate scheme', { iss: issuer(work).replace('https:', 'http:') }],
    ['trailing slash', { iss: issuer(work) + '/' }], ['extra path', { iss: issuer(work) + '/extra' }],
    ['missing sub despite oid', { sub: undefined, oid: work }], ['empty subject', { sub: '' }],
    ['wrong audience', { aud: 'other' }], ['second audience', { aud: [credentials.clientId, 'other'] }],
    ['wrong authorized party', { azp: 'other' }], ['expired', { iat: now - 60, exp: now - 1 }],
    ['future nbf', { nbf: now + 300 }], ['missing nbf', { nbf: undefined }], ['future iat', { iat: now + 300 }],
    ['missing nonce', { nonce: undefined }], ['wrong nonce', { nonce: 'replayed' }],
  ])('rejects signed tokens with %s', async (_label, changes) => {
    expect(await exchange(changes)).toBeNull();
  });

  it.each([
    { keyIssuer: issuer(personal) }, { keyIssuer: null }, { keyIssuer: 'https://evil.test/{tenantid}/v2.0' },
    { wrongKey: true }, { missingKid: true }, { callbackIssuer: 'untrusted' }, { callbackIssuer: issuer(personal) },
  ])('rejects invalid key or callback binding %j', async options => {
    expect(await exchange({}, options)).toBeNull();
  });

  it.each([
    {}, { preferred_username: email }, { email }, { email, email_verified: false },
    { email, xms_edov: false }, { email, xms_edov: 0 }, { email, xms_edov: true },
    { email, email_verified: true, xms_edov: true, preferred_username: email, upn: email },
  ])('discards email hints and verification flags %j', async changes => {
    expect(await exchange(changes)).toEqual({
      provider: 'microsoft', externalSub: sha256(`${issuer(work)}\0${sub}`), displayName: 'Person',
    });
  });

  it('separates subjects with identical emails and equal subjects from different tenants', async () => {
    const first = await exchange({ email });
    const second = await exchange({ email, sub: 'other' });
    const third = await exchange({ email, tid: personal, iss: issuer(personal) });
    const ids = [first, second, third].map(profile => profile?.externalSub);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(ids).size).toBe(3);
  });

  it('invalidates grants on a change of tenant or app registration and excludes secrets from the mode', () => {
    const options = { ...credentials, storage: new InMemoryAuthStorageLayer(), rateLimitStore: new InMemoryRateLimitStore() };
    const method = new OidcSocialMethod(microsoftOidc(), options);
    const mode = instrumentAuthMethod(method, new PerformanceMonitor()).modeFingerprint;
    expect(mode).toBe(method.modeFingerprint);
    expect(mode).not.toContain(credentials.clientSecret);
    expect(new OidcSocialMethod(microsoftOidc(work), options).modeFingerprint).not.toBe(mode);
    expect(new OidcSocialMethod(microsoftOidc(), { ...options, clientId: 'another' }).modeFingerprint).not.toBe(mode);
  });
});
