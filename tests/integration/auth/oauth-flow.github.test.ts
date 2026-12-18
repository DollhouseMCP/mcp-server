/**
 * GithubSocialMethod E2E (Phase 6.4).
 *
 * Drives the OAuth/PKCE flow against an EmbeddedAuthorizationServer
 * configured with GithubSocialMethod and a mocked `fetchImpl` that
 * stands in for github.com/api.github.com. Asserts:
 *   - /interaction/:uid begins the flow with a 303 redirect to GitHub
 *   - The callback consumes the code → fetches user/emails → finishes
 *     the OAuth interaction → token exchange yields an access_token
 *   - When the same external GitHub user comes back with a different
 *     primary email, an `auth.social.identity_changed` audit event is
 *     emitted AND any active grants for that sub are revoked (H14 +
 *     must-fix #21)
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { decodeJwt } from 'jose';
import { GithubSocialMethod } from '../../../src/auth/embedded-as/methods/GithubSocialMethod.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import {
  type ASHarness,
  type CookieJar,
  approveClientConsentPage,
  followToCodeRedirect,
  getFreePort,
  startAuthorizeFlow,
  startASHarness,
} from './oauth-flow-helpers.js';

const REDIRECT_URI = 'http://127.0.0.1/callback';
const CLIENT_ID = 'dollhouse-claude-connector';

interface GithubFetchProfile {
  userId: number;
  login: string;
  name: string | null;
  primaryEmail: string;
}

/**
 * Build a minimal stub for `fetch` that satisfies GithubSocialMethod's three
 * upstream calls (token exchange, /user, /user/emails). The profile is
 * mutable per-call so tests can simulate identity changes.
 */
function buildFakeFetch(getProfile: () => GithubFetchProfile): typeof fetch {
  return async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (url.startsWith('https://github.com/login/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'gh-fake-access-token' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://api.github.com/user') {
      const p = getProfile();
      return new Response(
        JSON.stringify({ id: p.userId, login: p.login, name: p.name }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://api.github.com/user/emails') {
      const p = getProfile();
      return new Response(
        JSON.stringify([{ email: p.primaryEmail, verified: true, primary: true }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`fake fetch: unexpected URL ${url}`);
  };
}

async function fetchAuthServerMetadata(baseUrl: string) {
  const res = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
  return res.json() as Promise<{
    authorization_endpoint: string;
    token_endpoint: string;
    issuer: string;
  }>;
}

/**
 * Drive the GitHub-redirect interaction GET, capture the GitHub authorize URL
 * (so we can pull `state` from it), then simulate the GitHub callback hitting
 * /auth/social/github/callback with a fake `code` + correct `state`.
 */
async function simulateGithubCallback(opts: {
  publicBaseUrl: string;
  interactionUrl: string;
  jar: CookieJar;
  code: string;
}): Promise<Response> {
  const interactionResp = await fetch(opts.interactionUrl, {
    method: 'GET', redirect: 'manual',
    headers: { Cookie: opts.jar.header() },
  });
  opts.jar.ingest(interactionResp.headers);
  // Step is kind:'redirect' → router sends a 303 to GitHub. The state param
  // is the interactionId.
  const githubLocation = interactionResp.headers.get('location');
  if (!githubLocation) throw new Error('Expected 303 to GitHub authorize URL');
  const state = new URL(githubLocation).searchParams.get('state');
  if (!state) throw new Error('GitHub authorize URL missing state');

  const callbackUrl = `${opts.publicBaseUrl}/auth/social/github/callback?code=${opts.code}&state=${state}`;
  return fetch(callbackUrl, {
    method: 'GET', redirect: 'manual',
    headers: { Cookie: opts.jar.header() },
  });
}

describe('GithubSocialMethod — OAuth E2E', () => {
  let storage: InMemoryAuthStorageLayer;
  let method: GithubSocialMethod;
  let harness: ASHarness;
  let profile: GithubFetchProfile;
  let upstream: jest.MockedFunction<typeof fetch>;

  beforeEach(async () => {
    storage = new InMemoryAuthStorageLayer();
    profile = {
      userId: 4242,
      login: 'octocat',
      name: 'Octo Cat',
      primaryEmail: 'octo@example.com',
    };
    const port = await getFreePort();
    const publicBaseUrl = `http://127.0.0.1:${port}`;
    upstream = jest.fn(buildFakeFetch(() => profile));
    method = new GithubSocialMethod({
      clientId: 'gh-test-client-id',
      clientSecret: 'gh-test-client-secret',
      callbackUrl: `${publicBaseUrl}/auth/social/github/callback`,
      storage,
      fetchImpl: upstream,
      // Disable the cached emailVerified TTL downgrade so the
      // identity-change test below doesn't get an emailVerified:false
      // downgrade on its lookup (Round 5 / H6 changed the stale-cache
      // path from null-return to emailVerified:false; either shape
      // would interfere with this test's assertions).
      emailVerifiedCacheTtlMs: 0,
    });
    harness = await startASHarness({
      methods: [method],
      storage,
      publicBaseUrl,
      port,
    });
  });

  afterEach(async () => {
    await harness.close();
  });

  it('end-to-end: github redirect → callback → access token', async () => {
    const authServer = await fetchAuthServerMetadata(harness.baseUrl);
    const { interactionUrl, jar, verifier } = await startAuthorizeFlow({
      baseUrl: harness.baseUrl,
      authServerMetadata: authServer,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      resource: `${harness.publicBaseUrl}/mcp`,
      scope: 'mcp offline_access',
    });

    const callback = await simulateGithubCallback({
      publicBaseUrl: harness.publicBaseUrl,
      interactionUrl, jar,
      code: 'gh-fake-code',
    });
    expect(callback.status).toBe(200);
    const clientConsent = await approveClientConsentPage({
      baseUrl: harness.baseUrl,
      response: callback,
      jar,
    });
    expect([302, 303]).toContain(clientConsent.status);
    jar.ingest(clientConsent.headers);

    const code = await followToCodeRedirect({
      baseUrl: harness.baseUrl,
      start: clientConsent.headers.get('location'),
      jar,
      redirectUriPrefix: REDIRECT_URI,
    });

    const tokenResp = await fetch(authServer.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code,
        code_verifier: verifier,
        resource: `${harness.publicBaseUrl}/mcp`,
      }),
    });
    expect(tokenResp.status).toBe(200);
    const tokenBody = await tokenResp.json() as { access_token: string };
    const validation = await harness.as.validate(tokenBody.access_token);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.claims.sub).toBe('github_4242');
    }

    const decoded = decodeJwt(tokenBody.access_token);
    expect(typeof decoded.auth_time).toBe('number');

    // Account persisted with the GitHub external sub mapping.
    const stored = await storage.findAccountByExternalId('github', '4242');
    expect(stored?.email).toBe('octo@example.com');
    expect(stored?.emailVerified).toBe(true);
  }, 30_000);

  it('identity_changed: same GitHub user, new primary email → audit + grant revocation (H14, must-fix #21)', async () => {
    const authServer = await fetchAuthServerMetadata(harness.baseUrl);

    // First sign-in establishes the account at octo@example.com.
    {
      const { interactionUrl, jar } = await startAuthorizeFlow({
        baseUrl: harness.baseUrl,
        authServerMetadata: authServer,
        clientId: CLIENT_ID, redirectUri: REDIRECT_URI,
        resource: `${harness.publicBaseUrl}/mcp`, scope: 'mcp offline_access',
      });
      const cb = await simulateGithubCallback({
        publicBaseUrl: harness.publicBaseUrl, interactionUrl, jar, code: 'gh-fake-code-1',
      });
      expect(cb.status).toBe(200);
      // Drive the flow to completion so a grant is created in storage.
      const clientConsent = await approveClientConsentPage({
        baseUrl: harness.baseUrl,
        response: cb,
        jar,
      });
      expect([302, 303]).toContain(clientConsent.status);
      jar.ingest(clientConsent.headers);
      await followToCodeRedirect({
        baseUrl: harness.baseUrl,
        start: clientConsent.headers.get('location'),
        jar,
        redirectUriPrefix: REDIRECT_URI,
      });
    }

    const sub = 'github_4242';
    const grants = await storage.findGrantsByAccountId(sub);
    expect(grants.length).toBeGreaterThan(0);
    await storage.genericSet('Grant', 'unrelated', { accountId: 'github_123' });
    // Second sign-in: same userId, different primary email. processCallback
    // should detect the change, emit the audit event, and call
    // genericRevokeByGrantId for every active grant on this sub.
    profile.primaryEmail = 'newaddress@example.com';
    {
      const { interactionUrl, jar } = await startAuthorizeFlow({
        baseUrl: harness.baseUrl,
        authServerMetadata: authServer,
        clientId: CLIENT_ID, redirectUri: REDIRECT_URI,
        resource: `${harness.publicBaseUrl}/mcp`, scope: 'mcp offline_access',
      });
      const cb = await simulateGithubCallback({
        publicBaseUrl: harness.publicBaseUrl, interactionUrl, jar, code: 'gh-fake-code-2',
      });
      expect(cb.status).toBe(200);
    }

    // Audit event recorded with previous→new email + grants revoked.
    const events = await storage.listIdentityEvents({
      type: 'auth.social.identity_changed',
    });
    expect(events).toMatchObject([{
      sub, provider: 'github', externalSub: '4242', details: {
        previousEmail: 'octo@example.com', newEmail: profile.primaryEmail, grantsRevoked: grants.length,
      },
    }]);
    for (const grant of grants) expect(await storage.genericGet('Grant', grant)).toBeNull();
    expect(await storage.genericGet('Grant', 'unrelated')).not.toBeNull();
    expect((await storage.getAccount(sub))?.email).toBe(profile.primaryEmail);
    expect((await method.processCallback({ code: 'same-email', state: 'i' })).kind).toBe('ok');
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toEqual(events);
  }, 30_000);

  it.each(['deny', 'reject'])('does not report a changed identity on provisioning %s', async failure => {
    const sub = 'github_4242';
    const email = profile.primaryEmail;
    expect((await method.processCallback({ code: 'first', state: 'i' })).kind).toBe('ok');
    await storage.genericSet('Grant', 'prior', { accountId: sub });
    profile.primaryEmail = 'changed@example.test';
    if (failure === 'deny') {
      await storage.allowlistAdd({ kind: 'email', value: email });
      expect((await method.processCallback({ code: 'second', state: 'i' })).kind).toBe('denied');
      expect(await storage.genericGet('Grant', 'prior')).not.toBeNull();
    } else {
      jest.spyOn(storage, 'upsertAccount').mockRejectedValueOnce(new Error('write rejected'));
      await expect(method.processCallback({ code: 'second', state: 'i' })).rejects.toThrow('write rejected');
      expect(await storage.genericGet('Grant', 'prior')).toBeNull();
    }
    expect((await storage.getAccount(sub))?.email).toBe(email);
    expect(await storage.listIdentityEvents({ type: 'auth.social.identity_changed' })).toEqual([]);
  });

  async function pendingCallback() {
    const { interactionUrl, jar } = await startAuthorizeFlow({
      baseUrl: harness.baseUrl, authServerMetadata: await fetchAuthServerMetadata(harness.baseUrl),
      clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: `${harness.publicBaseUrl}/mcp`, scope: 'mcp',
    });
    const start = await fetch(interactionUrl, { redirect: 'manual', headers: { Cookie: jar.header() } });
    jar.ingest(start.headers);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const url = `${harness.publicBaseUrl}/auth/social/github/callback?code=valid&state=${state}`;
    const send = () => fetch(url, { redirect: 'manual', headers: { Cookie: jar.header() } });
    await storage.upsertAccount({
      sub: 'github_4242', provider: 'github', externalSub: '4242', email: 'previous@example.com',
      emailVerified: true, createdAt: Date.now(), updatedAt: Date.now(),
    });
    await storage.genericSet('Grant', 'previous-grant', { accountId: 'github_4242' }, 300);
    return {
      send, state,
      upsert: jest.spyOn(storage, 'upsertAccount'),
      revoke: jest.spyOn(storage, 'genericRevokeByGrantId'),
      audit: jest.spyOn(storage, 'recordIdentityEvent'),
    };
  }

  it('refuses a signed cookie after the live interaction disappears, without any GitHub or identity effects', async () => {
    const { send, state, upsert, revoke, audit } = await pendingCallback();
    expect(await storage.genericGet('Interaction', state)).toBeTruthy();
    await storage.genericDestroy('Interaction', state);
    expect((await send()).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(await storage.genericGet('Grant', 'previous-grant')).toBeTruthy();
    expect((await storage.findAccountByExternalId('github', '4242'))?.email).toBe('previous@example.com');
  });

  it('spends a live callback once across concurrent requests and a repeated start', async () => {
    const { send, state, upsert, revoke, audit } = await pendingCallback();
    const responses = await Promise.all([send(), send()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    await method.beginInteraction({
      interactionId: state, clientId: CLIENT_ID, requestedScopes: ['mcp'], requestUrl: `/interaction/${state}`,
    });
    expect((await send()).status).toBe(400);
    expect(upstream.mock.calls.filter(([url]) => String(url).endsWith('/access_token'))).toHaveLength(1);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls.map(([event]) => event.type)).toEqual([
      'auth.social.identity_change_pending', 'auth.social.identity_changed',
    ]);
    expect(await storage.genericGet('Grant', 'previous-grant')).toBeNull();
  });

  it('callback rejects when state does not match an active interaction', async () => {
    // Hit the callback directly with a bogus state. The processCallback path
    // depends on oidc-provider's interactionDetails — without a matching
    // interaction the route returns a 4xx rather than driving a redirect.
    const callback = await fetch(
      `${harness.publicBaseUrl}/auth/social/github/callback?code=anything&state=bogus-state`,
      { method: 'GET', redirect: 'manual' },
    );
    expect(callback.status).toBeGreaterThanOrEqual(400);
    expect(callback.status).toBeLessThan(500);
  }, 30_000);

  it('cycle-16: callback rejects when interaction cookie is absent (cookie-binding before code exchange)', async () => {
    // Phase 9 L1/Q8 fix: the cookie binding check fires BEFORE the
    // code exchange so a forged callback can't burn a real GitHub
    // one-time code. This test asserts (a) 400 returns, (b) the GitHub
    // token endpoint was NOT contacted (fetchImpl spy stays at zero
    // calls for this request).
    let tokenEndpointCalls = 0;
    const spyMethod = new GithubSocialMethod({
      clientId: 'gh-test', clientSecret: 'gh-secret',
      callbackUrl: `${harness.publicBaseUrl}/auth/social/github/callback`,
      storage,
      fetchImpl: ((url: string | URL, init?: RequestInit) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('github.com/login/oauth/access_token')) tokenEndpointCalls += 1;
        return buildFakeFetch(() => profile)(url, init);
      }) as typeof fetch,
      emailVerifiedCacheTtlMs: 0,
    });
    await harness.close();
    const port = await getFreePort();
    const publicBaseUrl = `http://127.0.0.1:${port}`;
    harness = await startASHarness({
      methods: [spyMethod], storage, publicBaseUrl, port,
    });

    // Start an authorize flow to get a real interaction in storage,
    // then hit the callback URL WITHOUT the cookie jar.
    const authServer = await fetchAuthServerMetadata(harness.baseUrl);
    const { interactionUrl, jar } = await startAuthorizeFlow({
      baseUrl: harness.baseUrl,
      authServerMetadata: authServer,
      clientId: CLIENT_ID, redirectUri: REDIRECT_URI,
      resource: `${harness.publicBaseUrl}/mcp`, scope: 'mcp',
    });
    // Walk to the github authorize redirect to extract the real state,
    // but use a fresh fetch (no jar header) for the callback.
    const interactionResp = await fetch(interactionUrl, {
      method: 'GET', redirect: 'manual',
      headers: { Cookie: jar.header() },
    });
    const githubLocation = interactionResp.headers.get('location');
    expect(githubLocation).toBeTruthy();
    const state = new URL(githubLocation ?? '').searchParams.get('state');
    expect(state).toBeTruthy();

    const noCookie = await fetch(
      `${harness.publicBaseUrl}/auth/social/github/callback?code=valid-code&state=${state}`,
      { method: 'GET', redirect: 'manual' },
    );
    expect(noCookie.status).toBeGreaterThanOrEqual(400);
    expect(noCookie.status).toBeLessThan(500);
    // Critical: GitHub token endpoint never contacted because cookie
    // binding fired first.
    expect(tokenEndpointCalls).toBe(0);
  }, 30_000);

  it('pre-claimed github admin sub authenticates but the JWT carries NO roles (admin is console-only)', async () => {
    // Rebuild harness without auto-bootstrap so we can pre-claim a
    // specific admin sub.
    await harness.close();
    storage = new InMemoryAuthStorageLayer();
    const port = await getFreePort();
    const publicBaseUrl = `http://127.0.0.1:${port}`;
    method = new GithubSocialMethod({
      clientId: 'gh-test-client-id',
      clientSecret: 'gh-test-client-secret',
      callbackUrl: `${publicBaseUrl}/auth/social/github/callback`,
      storage,
      fetchImpl: buildFakeFetch(() => profile),
      emailVerifiedCacheTtlMs: 0,
    });
    harness = await startASHarness({
      methods: [method], storage, publicBaseUrl, port,
      skipAutoBootstrap: true,
    });

    // Pre-claim the admin sub before the OAuth flow runs. Mirrors the
    // admin-bootstrap CLI's behavior for the github path.
    const adminSub = `github_${profile.userId}`;
    await storage.markBootstrapComplete(adminSub, 'github');

    const authServer = await fetchAuthServerMetadata(harness.baseUrl);
    const { interactionUrl, jar, verifier } = await startAuthorizeFlow({
      baseUrl: harness.baseUrl,
      authServerMetadata: authServer,
      clientId: CLIENT_ID, redirectUri: REDIRECT_URI,
      resource: `${harness.publicBaseUrl}/mcp`, scope: 'mcp',
    });
    const callback = await simulateGithubCallback({
      publicBaseUrl: harness.publicBaseUrl,
      interactionUrl, jar, code: 'gh-fake-code-admin',
    });
    expect(callback.status).toBe(200);
    const clientConsent = await approveClientConsentPage({
      baseUrl: harness.baseUrl,
      response: callback,
      jar,
    });
    expect([302, 303]).toContain(clientConsent.status);
    jar.ingest(clientConsent.headers);

    const code = await followToCodeRedirect({
      baseUrl: harness.baseUrl,
      start: clientConsent.headers.get('location'),
      jar, redirectUriPrefix: REDIRECT_URI,
    });
    const tokenResp = await fetch(authServer.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
        code, code_verifier: verifier,
        resource: `${harness.publicBaseUrl}/mcp`,
      }),
    });
    expect(tokenResp.status).toBe(200);
    const tokenBody = await tokenResp.json() as { access_token: string };

    // Token authenticates but carries NO roles — admin is console-only.
    const validation = await harness.as.validate(tokenBody.access_token);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.claims.sub).toBe(adminSub);
      expect(validation.claims.roles ?? []).toEqual([]);
    }
    const decoded = decodeJwt(tokenBody.access_token);
    expect(decoded.roles).toBeUndefined();
  }, 30_000);
});
