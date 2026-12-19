import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { env, envSchema } from '../../../../src/config/env.js';
import type { AuthClaims, IAuthProvider } from '../../../../src/auth/IAuthProvider.js';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';

const path = '/api/v1/companion/me';
const originalFlag = env.DOLLHOUSE_COMPANION_API_ENABLED;

function fixture() {
  let userId = randomUUID();
  const claims: AuthClaims = {
    sub: 'mobile', scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' },
  };
  const auth: IAuthProvider = {
    name: 'fixture',
    validate: async token => token === 'fixture' ? { ok: true, claims } : { ok: false, reason: 'invalid' },
    isCredentialActive: async () => true,
  };
  const identity = {
    linkAccount: jest.fn(async () => {}),
    resolveEnabledPrincipal: async (sub: string) => sub === 'mobile' ? { sub, userId, disabledAt: null, authzVersion: 1 } : null,
  };
  const windows = new InMemoryRateLimitStore();
  const companionRouter = createCompanionRouter({ auth, identity, windows });
  const app = createStreamableHttpApp({ host: '127.0.0.1', allowedHosts: ['127.0.0.1', 'example.test'], companionRouter });
  const call = () => request(app).get(path).set('Authorization', 'Bearer fixture');
  return { app, auth, claims, identity, windows, userId, call, switchUser: (id: string) => { userId = id; } };
}

describe('Native Companion API', () => {
  beforeEach(() => { env.DOLLHOUSE_COMPANION_API_ENABLED = true; });
  afterEach(() => {
    jest.restoreAllMocks();
    env.DOLLHOUSE_COMPANION_API_ENABLED = originalFlag;
  });

  it.each([undefined, 'false', '1', 'TRUE'])('leaves the route unmounted for %s', async value => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = envSchema.parse({ DOLLHOUSE_COMPANION_API_ENABLED: value }).DOLLHOUSE_COMPANION_API_ENABLED;
    const res = await fixture().call();
    expect(res.status).toBe(404);
  });

  it('returns only the canonical user and native grant metadata on loopback', async () => {
    const f = fixture();
    const res = await f.call().query({ user_id: 'ignored' }).expect('Cache-Control', 'no-store').expect(200);
    expect(res.body).toEqual({
      user_id: f.userId, client_id: 'dollhouse-companion', scope: 'companion:mobile', companion_api_version: 'v1',
    });
  });

  it('requires HTTPS outside loopback and respects the configured proxy boundary', async () => {
    const f = fixture();
    const res = await f.call().set('Host', 'example.test').set('X-Forwarded-Proto', 'https').expect(400);
    expect(res.body).toEqual({ code: 'https_required' });
    f.app.set('trust proxy', 'loopback');
    await f.call().set('X-Forwarded-For', '192.0.2.1').expect(400);
    await f.call().set('Host', 'example.test').set('X-Forwarded-Proto', 'https').expect(200);
  });

  it('refuses cookie-only, malformed and invalid credentials', async () => {
    const { app } = fixture();
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    await request(app).get(path).set('Cookie', 'dh_session=fixture').expect(401);
    for (const header of ['Basic fixture', 'Bearer invalid', 'Bearer fixture extra']) {
      await request(app).get(path).set('Authorization', header).expect('Cache-Control', 'no-store').expect(401);
    }
    expect(audit).toHaveBeenCalledTimes(4);
    expect(audit).toHaveBeenCalledWith({
      type: 'OPERATION_FAILED', severity: 'LOW', source: 'CompanionAuthMiddleware', details: 'authentication_required',
    });
  });

  it.each([
    { scopes: ['mcp'] }, { scopes: undefined }, { credentialBinding: undefined },
    { credentialBinding: { clientId: 'another-client' } },
    { credentialBinding: { authorizedParty: 'dollhouse-companion' } },
    { credentialBinding: { clientId: 'dollhouse-companion', authorizedParty: 'other' } },
  ])('rejects invalid consent or binding %j', async overrides => {
    const f = fixture();
    Object.assign(f.claims, overrides);
    await f.call().expect(403);
    expect(f.identity.linkAccount).not.toHaveBeenCalled();
  });

  it('requires live credential verification and an enabled account', async () => {
    const f = fixture();
    f.auth.isCredentialActive = async () => false;
    await f.call().expect(403);
    delete f.auth.isCredentialActive;
    await f.call().expect(403);
    expect(f.identity.linkAccount).not.toHaveBeenCalled();
    f.auth.isCredentialActive = async () => true;
    f.claims.sub = 'disabled';
    await f.call().expect(403);
  });

  it('shares a rolling window per canonical user and frees capacity after a minute', async () => {
    const f = fixture();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    try {
      for (let i = 0; i < 60; i++) await f.call().expect(200);
      const res = await f.call().expect(429);
      expect(res.body).toEqual({ code: 'companion_rate_limited' });
      expect(audit).toHaveBeenCalledWith({
        type: 'RATE_LIMIT_EXCEEDED', severity: 'LOW', source: 'CompanionAuthMiddleware', details: 'companion_rate_limited',
      });
      f.switchUser(randomUUID());
      await f.call().expect(200);
      f.switchUser(f.userId);
      await f.call().expect(429);
      now.mockReturnValue(Date.now() + 60_000);
      await f.call().expect(200);
    } finally {
      now.mockRestore();
    }
  });

  it('fails closed on store errors without reflecting details', async () => {
    const f = fixture();
    jest.spyOn(f.windows, 'update').mockRejectedValue(new Error('internal detail'));
    const res = await f.call().expect(503);
    expect(res.body).toEqual({ code: 'companion_unavailable' });
  });
});
