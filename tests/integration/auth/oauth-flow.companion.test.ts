import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { env } from '../../../src/config/env.js';
import { createUnifiedAuthMiddleware } from '../../../src/auth/authMiddleware.js';
import { instrumentAuthProvider } from '../../../src/auth/instrumentAuthProvider.js';
import { PerformanceMonitor } from '../../../src/utils/PerformanceMonitor.js';
import { TrivialConsentMethod } from '../../../src/auth/embedded-as/methods/TrivialConsentMethod.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { createStreamableHttpApp } from '../../../src/server/createStreamableHttpApp.js';
import { createCompanionRouter } from '../../../src/web-console/modules/companion/CompanionRouter.js';
import {
  type ASHarness, approveClientConsentPage, followToCodeRedirect, startASHarness, startAuthorizeFlow,
} from './oauth-flow-helpers.js';

const redirectUri = 'com.dollhousemcp.companion:/oauth/callback';
const clientId = 'dollhouse-companion';
const scope = 'openid offline_access companion:mobile';

describe('Embedded AS Companion client', () => {
  const enabled = env.DOLLHOUSE_COMPANION_API_ENABLED;
  const configured = env.DOLLHOUSE_COMPANION_REDIRECT_URI;
  let harness: ASHarness;
  let resource: string;

  beforeEach(async () => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = true;
    env.DOLLHOUSE_COMPANION_REDIRECT_URI = undefined;
    const storage = new InMemoryAuthStorageLayer();
    harness = await startASHarness({ storage, methods: [new TrivialConsentMethod({ defaultSubject: 'mobile', storage })] });
    resource = harness.baseUrl + '/mcp';
  });

  afterEach(async () => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = enabled;
    env.DOLLHOUSE_COMPANION_REDIRECT_URI = configured;
    await harness?.close();
  });

  it('does not advertise or register Companion when disabled', async () => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = false;
    const metadata = await request(harness.app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(metadata.body.scopes_supported).not.toContain('companion:mobile');
    await request(harness.app).get('/auth').query({
      client_id: clientId, redirect_uri: redirectUri, scope, resource, response_type: 'code',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    }).expect(400);
  });

  it.each(['missing', 'plain'])('rejects %s PKCE before login', async method => {
    const response = await request(harness.app).get('/auth').query({
      client_id: clientId, redirect_uri: redirectUri, scope, resource, response_type: 'code',
      ...(method === 'plain' ? { code_challenge: 'a'.repeat(43), code_challenge_method: method } : {}),
    });
    const location = new URL(response.headers.location);
    expect(location.searchParams.get('error')).toBe('invalid_request');
  });

  it('rejects mcp scope for the Companion client before consent', async () => {
    const response = await request(harness.app).get('/auth').query({
      client_id: clientId, redirect_uri: redirectUri, scope: `${scope} mcp`, resource, response_type: 'code',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    });
    const location = new URL(response.headers.location);
    expect(location.searchParams.get('error')).toBe('invalid_scope');
  });

  it('rejects an unregistered reverse-DNS callback before login', async () => {
    const response = await request(harness.app).get('/auth').query({
      client_id: clientId, redirect_uri: 'org.example.other:/callback', scope, resource, response_type: 'code',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    }).expect(400);
    expect(response.headers.location).toBeUndefined();
    expect(response.headers['content-security-policy']).toContain("form-action 'self';");
  });

  it('uses a configured callback for S256 authorization', async () => {
    env.DOLLHOUSE_COMPANION_REDIRECT_URI = 'org.example.companion:/callback';
    const { interactionUrl } = await startAuthorizeFlow({ baseUrl: harness.baseUrl, clientId, scope, resource,
      redirectUri: env.DOLLHOUSE_COMPANION_REDIRECT_URI,
      authServerMetadata: { authorization_endpoint: harness.baseUrl + '/auth' } });
    expect(new URL(interactionUrl).origin).toBe(harness.baseUrl);
  });

  it('issues a refreshable mobile grant usable at /me without granting MCP access', async () => {
    const { baseUrl } = harness;
    const { body: metadata } = await request(harness.app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(metadata.scopes_supported).toContain('companion:mobile');
    expect(metadata.code_challenge_methods_supported).toEqual(['S256']);
    const { interactionUrl, jar, verifier } = await startAuthorizeFlow({
      baseUrl, authServerMetadata: metadata, clientId, redirectUri, scope, resource,
    });
    const page = await fetch(interactionUrl, { headers: { Cookie: jar.header() } });
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self';");
    jar.ingest(page.headers);
    const csrf = /name="csrf_token"\s+value="([^"]+)"/u.exec(await page.text())?.[1];
    if (!csrf) throw new Error('Missing consent form');
    const response = await fetch(interactionUrl, {
      method: 'POST', redirect: 'manual', headers: { Cookie: jar.header() },
      body: new URLSearchParams({ csrf_token: csrf, action: 'approve' }),
    });
    expect(response.headers.get('content-security-policy')).toContain("form-action 'self' com.dollhousemcp.companion:;");
    expect(await response.clone().text()).toContain('Use Dollhouse Companion');
    const approved = await approveClientConsentPage({ baseUrl, response, jar });
    expect(approved.headers.get('content-security-policy')).toContain("form-action 'self';");
    jar.ingest(approved.headers);
    const code = await followToCodeRedirect({ baseUrl, start: approved.headers.get('location'), jar, redirectUriPrefix: redirectUri });
    const { body: tokens } = await request(harness.app).post('/token').type('form').send({
      grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier, resource,
    }).expect(200);
    expect(tokens.refresh_token).toEqual(expect.any(String));

    const auth = instrumentAuthProvider(harness.as, new PerformanceMonitor());
    const userId = randomUUID();
    const companionRouter = createCompanionRouter({
      auth, windows: new InMemoryRateLimitStore(),
      devices: {
        register: async () => { throw new Error('Unexpected registration'); },
        list: async principal => {
          expect(principal).toBe(userId);
          return [];
        },
        revoke: async () => false,
      },
      identity: {
        linkAccount: async () => {},
        resolveEnabledPrincipal: async sub => sub === 'local_mobile' ? { sub, userId, disabledAt: null, authzVersion: 1 } : null,
      },
    });
    const app = createStreamableHttpApp({ host: '127.0.0.1', companionRouter });
    app.use('/mcp', createUnifiedAuthMiddleware({ provider: auth, requiredScopes: ['mcp'] }));
    await request(app).get('/api/v1/companion/me').auth(tokens.access_token, { type: 'bearer' }).expect(200, {
      user_id: userId, scope: 'companion:mobile', client_id: clientId, companion_api_version: 'v1',
    });
    const listed = await request(app).get('/api/v1/companion/devices').auth(tokens.access_token, { type: 'bearer' });
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual({ devices: [] });
    const denied = await request(app).post('/mcp').auth(tokens.access_token, { type: 'bearer' }).expect(401);
    expect(denied.body.error).toContain('token missing mcp scope');
  });
});
