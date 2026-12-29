import { randomBytes } from 'node:crypto';
import { createLocalJWKSet } from 'jose';
import { URI } from 'otpauth';
import express from 'express';
import request from 'supertest';
import { EmbeddedAuthorizationServer } from '../../../src/auth/embedded-as/EmbeddedAuthorizationServer.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { AdminTotpService } from '../../../src/auth/embedded-as/totp/AdminTotpService.js';
import { InMemoryConsoleFactorStore } from '../../../src/web-console/stores/InMemoryConsoleFactorStore.js';
import { InMemorySigningKeyStore } from '../../../src/storage/signingKeys/InMemorySigningKeyStore.js';
import type { CompanionLogin } from '../../../src/auth/embedded-as/CompanionLogin.js';
import {
  AeadSecretEncryptionService, assembleSecuredConsoleRouter, ConsoleModuleRegistry, createConsoleBffAuthModule,
  EmbeddedAsConsoleOAuthClient, HmacConsoleOpaqueValueService, InMemoryAdminAuditWriter,
  InMemoryConsoleAccountAdminStore, InMemoryConsoleSessionStore, InMemoryIdempotencyStore,
  InMemoryLoginTransactionStore, InMemoryRuntimeSessionControlStore,
} from '../../../src/web-console/index.js';

export function browserBinding() {
  return { storage: new InMemoryAuthStorageLayer(), opaqueValues: new HmacConsoleOpaqueValueService(randomBytes(32)) };
}

function formToken(html: string): string {
  const token = /name="csrf_token"\s+value="([^"]+)"/u.exec(html)?.[1];
  if (!token) throw new Error('Expected sign-in form');
  return token;
}

/** Real signed AS interaction and BFF exchange. Only the first factor and network transport are fixtures. */
export async function browserLogin(login: CompanionLogin, { storage, opaqueValues }: ReturnType<typeof browserBinding>,
  editAuthorization?: (params: URLSearchParams) => void) {
  const publicBaseUrl = login.challenges.origin;
  const account = { sub: 'mobile', emailVerified: true };
  const secretEncryption = new AeadSecretEncryptionService({ keyId: 'fixture', key: randomBytes(32) });
  const adminTotpService = new AdminTotpService({ authStorage: storage, factorStore: new InMemoryConsoleFactorStore(), secretEncryption });
  async function enroll(userId: string) {
    const pending = await adminTotpService.beginEnrollment(userId, 'Browser');
    const otp = URI.parse(pending.otpauthUri).generate();
    return adminTotpService.confirmEnrollment(userId, pending.pendingId, otp);
  }
  await storage.markBootstrapComplete(account.sub, 'local-password');
  await storage.upsertAccount({ ...account, externalSub: 'fixture', provider: 'local', createdAt: Date.now(), updatedAt: Date.now() });
  const as = new EmbeddedAuthorizationServer({
    publicBaseUrl, storage, signingKeyStore: new InMemorySigningKeyStore(),
    adminTotpService, consoleIdentityResolver: login.identity, adminTotpRateLimitStore: login.windows,
    methods: [{
      id: 'local-password', displayName: 'Password',
      async findAccount(sub) { return sub === account.sub ? account : null; },
      async beginInteraction() { return { kind: 'render-html', html: '<form></form>', csrfToken: '' }; },
      async completeInteraction() { return { kind: 'authenticated', identity: account }; },
    }],
  });
  as.companionLogin = login;
  const headers = { Host: new URL(publicBaseUrl).host, 'X-Forwarded-Proto': 'https' };
  const auth = express().set('trust proxy', 'loopback').use(as.createRouter());
  const keys = await request(auth).get('/jwks').set(headers).expect(200);
  const oauthClient = new EmbeddedAsConsoleOAuthClient({
    publicBaseUrl, jwks: createLocalJWKSet(keys.body),
    fetch: async (url, init) => {
      const target = typeof url === 'string' || url instanceof URL ? url : url.url;
      const body = init?.body instanceof URLSearchParams ? init.body.toString() : init?.body;
      if (typeof body !== 'string') throw new TypeError('Expected a form-encoded token request');
      const exchange = await request(auth).post(new URL(target).pathname).set(headers).type('form').send(body);
      return new Response(exchange.text, { status: exchange.status });
    },
  });
  const registry = new ConsoleModuleRegistry();
  const sessionStore = new InMemoryConsoleSessionStore();
  const shared = { sessionStore, identityResolver: login.identity, opaqueValues };
  registry.register(createConsoleBffAuthModule({
    ...shared, publicBaseUrl, oauthClient, loginTransactions: new InMemoryLoginTransactionStore(),
    accountAdminStore: new InMemoryConsoleAccountAdminStore(),
    secretEncryption,
  }));
  const bff = express().use(assembleSecuredConsoleRouter(registry, {
    ...shared, consoleOrigin: publicBaseUrl, idleTimeoutMs: 60_000, adminAuditWriter: new InMemoryAdminAuditWriter(),
    idempotencyStore: new InMemoryIdempotencyStore(), runtimeStore: new InMemoryRuntimeSessionControlStore(),
  }));
  const loginResponse = await request(bff).get('/api/v1/auth/login').expect(302);
  const stateCookie = loginResponse.headers['set-cookie'][0].split(';')[0];
  const jar = new Map<string, string>();
  const cookies = () => Array.from(jar.values()).join('; ');
  function remember(response: request.Response) {
    for (const cookie of response.headers['set-cookie'] ?? []) {
      const pair = cookie.split(';')[0];
      jar.set(pair.split('=')[0], pair);
    }
    return response;
  }
  const get = (url: string) => {
    const route = new URL(url, publicBaseUrl);
    return request(auth).get(route.pathname + route.search).set(headers).set('Cookie', cookies()).then(remember);
  };
  const authorization = new URL(loginResponse.headers.location);
  editAuthorization?.(authorization.searchParams);
  const redirect = await get(authorization.href);
  const path = new URL(redirect.headers.location, publicBaseUrl).pathname;
  const chooser = await get(path);
  const post = (html: string, action = 'companion', extra = {}) => request(auth).post(path)
    .set(headers).set('Origin', publicBaseUrl).set('Cookie', cookies()).type('form')
    .send({ action, csrf_token: formToken(html), ...extra }).then(remember);
  async function finish(consent: string) {
    const resume = await post(consent, 'authorize_oauth_client');
    const callback = await get(resume.headers.location);
    const location = new URL(callback.headers.location);
    return request(bff).get(location.pathname + location.search).set('Cookie', stateCookie).expect(302);
  }
  return { chooser, get, path, post, finish, sessionStore, enroll, adminTotpService };
}
