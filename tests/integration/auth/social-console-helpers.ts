import { expect } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import type { OidcSocialCredentials, OidcSocialProvider } from '../../../src/auth/embedded-as/methods/oidcSocialClient.js';
import { GithubSocialMethod } from '../../../src/auth/embedded-as/methods/GithubSocialMethod.js';
import { OidcSocialMethod } from '../../../src/auth/embedded-as/methods/OidcSocialMethod.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { PostgresRateLimitStore } from '../../../src/auth/embedded-as/storage/PostgresRateLimitStore.js';
import { PostgresAuthStorageLayer } from '../../../src/auth/embedded-as/storage/PostgresAuthStorageLayer.js';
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
import { getTestAdminDb } from '../database/test-db-helpers.js';
import { approveClientConsentPage, type CookieJar, getFreePort, startASHarness } from './oauth-flow-helpers.js';

export async function startSocialConsole(
  provider: OidcSocialProvider, credentials: Omit<OidcSocialCredentials, 'baseUrl'>, sub: string, database: boolean,
) {
  const db = database ? getTestAdminDb() : undefined;
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const storage = db ? new PostgresAuthStorageLayer({ db }) : new InMemoryAuthStorageLayer();
  const rateLimitStore = db ? new PostgresRateLimitStore(db) : new InMemoryRateLimitStore();
  const social = new OidcSocialMethod(provider, {
    storage, ...credentials, rateLimitStore, baseUrl: origin, allowlistRequired: true, selfSignupEnabled: true,
    signInAllowlistAuthority: db ? new ConsoleAccountAllowlistSignInAuthority(new PostgresConsoleAccountAllowlistStore(db)) : undefined,
  });
  const github = new GithubSocialMethod({
    storage, clientId: randomUUID(), clientSecret: randomUUID(), callbackUrl: origin + '/auth/social/github/callback',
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
    secretEncryption: new AeadSecretEncryptionService({ keyId: 'social-login-test', key: randomBytes(32) }),
    selfSignupCompletion: new SelfSignupAccountProvisioner({
      authStorage: storage,
      tosConsentStore: db ? new PostgresTosConsentStore(db) : {
        recordTosAcceptance: async userId => { consented.push(userId); },
      },
    }),
  }));
  const configuration = resolveSelfSignupConfiguration({
    NODE_ENV: 'test', DOLLHOUSE_SELF_SIGNUP_ENABLED: true, DOLLHOUSE_PUBLIC_BASE_URL: origin,
    DOLLHOUSE_AUTH_METHODS: ['github', provider.id], DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_IP: db ? 20 : 1,
  })!;
  const harness = await startASHarness({
    methods: [github, social], storage, port, publicBaseUrl: origin, selfSignupEnabled: true, rateLimitStore,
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
  return { storage, consented, harness };
}

export async function finishSocialConsent(
  origin: string, consent: Response, jar: CookieJar, visit: (path: string) => Promise<Response>, signupFlow: boolean, sub: string,
) {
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
