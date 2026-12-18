import { describe, it, expect, afterEach } from '@jest/globals';
import { exportPKCS8, generateKeyPair } from 'jose';
import {
  selectAuthMode,
  resolveAuthMethods,
  createAuthProvider,
  type AuthConfig,
} from '../../../src/auth/AuthProviderFactory.js';
import {
  ALL_AUTH_METHOD_IDS,
  AuthMethodFactory,
  type AuthMethodId,
  createDefaultAuthMethodFactory,
} from '../../../src/auth/embedded-as/AuthMethodFactory.js';
import { isSignupProvider } from '../../../src/auth/embedded-as/signupIntentStore.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { InMemorySigningKeyStore } from '../../../src/storage/signingKeys/InMemorySigningKeyStore.js';
import type { SignInAllowlistAuthority } from '../../../src/auth/embedded-as/allowlistGate.js';
import type { AdminTotpService } from '../../../src/auth/embedded-as/totp/AdminTotpService.js';
import type { IConsoleIdentityResolver } from '../../../src/web-console/identity/IConsoleIdentityResolver.js';
import { PerformanceMonitor } from '../../../src/utils/PerformanceMonitor.js';

const TRIVIAL_CONSENT_ID = 'trivial-consent';
const LOOPBACK_BASE_URL = 'http://127.0.0.1:65530';
const ALICE_EMAIL = 'alice@example.com';

describe('AuthProviderFactory two-level structure', () => {
  describe('selectAuthMode', () => {
    it('routes local to embedded mode', () => {
      expect(selectAuthMode('local')).toBe('embedded');
    });

    it('routes embedded to embedded mode', () => {
      expect(selectAuthMode('embedded')).toBe('embedded');
    });

    it('routes oidc to oidc-bridge mode', () => {
      expect(selectAuthMode('oidc')).toBe('oidc-bridge');
    });
  });

  describe('resolveAuthMethods', () => {
    it('defaults to trivial-consent for embedded mode', () => {
      const config: AuthConfig = { enabled: true, provider: 'embedded' };
      expect(resolveAuthMethods(config)).toEqual([TRIVIAL_CONSENT_ID]);
    });

    it('honors explicit methods config', () => {
      const config: AuthConfig = {
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID, 'github'],
      };
      expect(resolveAuthMethods(config)).toEqual([TRIVIAL_CONSENT_ID, 'github']);
    });

    it('returns empty methods list for oidc provider (bypasses embedded-AS methods)', () => {
      const config: AuthConfig = { enabled: true, provider: 'oidc' };
      expect(resolveAuthMethods(config)).toEqual([]);
    });

    it('ignores explicit methods when provider=oidc', () => {
      const config: AuthConfig = {
        enabled: true,
        provider: 'oidc',
        methods: [TRIVIAL_CONSENT_ID],
      };
      expect(resolveAuthMethods(config)).toEqual([]);
    });
  });

  describe('AuthMethodFactory validation', () => {
    it('rejects unregistered methods', async () => {
      const factory = new AuthMethodFactory();
      // Intentionally do NOT register 'github'
      factory.register(TRIVIAL_CONSENT_ID);

      await expect(
        createAuthProvider({
          enabled: true,
          provider: 'embedded',
          methods: ['github'],
          methodFactory: factory,
        }),
      ).rejects.toThrow(/methods are not registered: github/);
    });

    it('accepts methods registered in the default factory', async () => {
      const factory = createDefaultAuthMethodFactory();
      // TRIVIAL_CONSENT_ID is registered by default; this should not throw at validation.
      // We catch errors from later construction (key file IO etc.) and only assert
      // the validation step passes.
      const result = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        methodFactory: factory,
        publicBaseUrl: LOOPBACK_BASE_URL,
      }).catch(err => err);
      // Either we got a provider back, or the failure is NOT about method registration.
      if (result instanceof Error) {
        expect(result.message).not.toMatch(/methods are not registered/);
      } else {
        expect(result).toBeDefined();
      }
    });

    it('returns null when auth is disabled (no validation)', async () => {
      const factory = new AuthMethodFactory(); // empty registry
      const provider = await createAuthProvider({
        enabled: false,
        provider: 'embedded',
        methods: ['github'], // would fail validation if checked
        methodFactory: factory,
      });
      expect(provider).toBeNull();
    });
  });

  describe('createDefaultAuthMethodFactory', () => {
    it('registers trivial-consent', () => {
      const factory = createDefaultAuthMethodFactory();
      expect(factory.has(TRIVIAL_CONSENT_ID)).toBe(true);
    });

    it('keeps the method type, registry and signup providers in sync', () => {
      const expected = ['trivial-consent', 'github', 'google', 'microsoft', 'apple', 'local-password', 'magic-link'] as const;
      const signup: Record<AuthMethodId, boolean> = {
        'trivial-consent': false, github: true, google: true, microsoft: true, apple: true, 'local-password': false, 'magic-link': true,
      };
      expect(Object.keys(signup)).toEqual(expected);
      for (const id of expected) expect(isSignupProvider(id)).toBe(signup[id]);
      expect(isSignupProvider('unknown')).toBe(false);
      expect(ALL_AUTH_METHOD_IDS).toEqual(expected);
      expect(createDefaultAuthMethodFactory().list()).toEqual(expected);
      expect(ALL_AUTH_METHOD_IDS.filter(isSignupProvider)).toEqual(['github', 'google', 'microsoft', 'apple', 'magic-link']);
    });

    it('registers github (C7)', () => {
      const factory = createDefaultAuthMethodFactory();
      expect(factory.has('github')).toBe(true);
    });

    it('registers Stage C methods (C8): local-password, magic-link', () => {
      const factory = createDefaultAuthMethodFactory();
      expect(factory.has('local-password')).toBe(true);
      expect(factory.has('magic-link')).toBe(true);
    });

    it('does NOT include oidc-bridge in the method ID type union (use DOLLHOUSE_AUTH_PROVIDER=oidc instead)', () => {
      // The scaffold method was removed from AuthMethodId in C9. The legacy
      // `provider: oidc` branch in AuthProviderFactory constructs OidcAuthProvider
      // directly, bypassing the embedded-AS method system entirely.
      const factory = createDefaultAuthMethodFactory();
      // Cast through unknown to assert runtime behavior on a string the type
      // system would otherwise reject.
      expect(factory.has('oidc-bridge' as unknown as Parameters<typeof factory.has>[0])).toBe(false);
    });
  });

  describe('invite secret store wiring', () => {
    it('uses the injected signing-key store for local-password invites', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const signingKeyStore = new InMemorySigningKeyStore();

      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: ['local-password'],
        storage,
        signingKeyStore,
        rateLimitStore: new InMemoryRateLimitStore(),
        publicBaseUrl: LOOPBACK_BASE_URL,
      });

      expect(provider).toBeDefined();
      const active = await signingKeyStore.getActive('invite');
      expect(active).not.toBeNull();
      expect(active?.payload.secret).toEqual(expect.any(String));
    });
  });

  describe('provider diagnostics wiring', () => {
    it('forwards the performance monitor to the embedded authorization server', async () => {
      const performanceMonitor = new PerformanceMonitor();
      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        storage: new InMemoryAuthStorageLayer(),
        rateLimitStore: new InMemoryRateLimitStore(),
        publicBaseUrl: LOOPBACK_BASE_URL,
        performanceMonitor,
      });

      expect((provider as unknown as { performanceMonitor: PerformanceMonitor }).performanceMonitor)
        .toBe(performanceMonitor);
    });
  });

  describe('sign-in allowlist authority cutover', () => {
    it('accepts cutover when legacy auth_allowlist entries are represented by the injected authority', async () => {
      const storage = new InMemoryAuthStorageLayer();
      await storage.allowlistAdd({ kind: 'email', value: ALICE_EMAIL });

      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: ['local-password'],
        storage,
        signingKeyStore: new InMemorySigningKeyStore(),
        rateLimitStore: new InMemoryRateLimitStore(),
        publicBaseUrl: LOOPBACK_BASE_URL,
        signInAllowlistAuthority: fixedAuthority([{ kind: 'email', value: 'ALICE@example.com' }]),
      });

      expect(provider).toBeDefined();
    });

    it('refuses cutover when legacy auth_allowlist entries are missing from the injected authority', async () => {
      const storage = new InMemoryAuthStorageLayer();
      await storage.allowlistAdd({ kind: 'email', value: ALICE_EMAIL });

      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: ['local-password'],
        storage,
        signingKeyStore: new InMemorySigningKeyStore(),
        rateLimitStore: new InMemoryRateLimitStore(),
        publicBaseUrl: LOOPBACK_BASE_URL,
        signInAllowlistAuthority: fixedAuthority([]),
      })).rejects.toThrow(/cutover refused/);
    });
  });

  describe('trivial-consent reachability guard (must-fix #8)', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('refuses bind to 0.0.0.0 with trivial-consent (the canonical misconfig)', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '0.0.0.0';
      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
      })).rejects.toThrow(/non-loopback bind '0\.0\.0\.0'/);
    });

    it('refuses bind to a public IP with trivial-consent', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '203.0.113.5';
      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
      })).rejects.toThrow(/non-loopback bind/);
    });

    it('refuses publicBaseUrl=https://public.example.com with trivial-consent (proxy-fronted loopback bind is still externally reachable)', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.1';
      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        publicBaseUrl: 'https://public.example.com',
      })).rejects.toThrow(/non-loopback public URL/);
    });

    it('accepts bind to 127.0.0.1 with trivial-consent', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.1';
      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        publicBaseUrl: LOOPBACK_BASE_URL,
      });
      expect(provider).toBeDefined();
    });

    it('accepts bind to 127.0.0.2 with trivial-consent (covers 127.0.0.0/8)', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.2';
      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        publicBaseUrl: 'http://127.0.0.2:65530',
      });
      expect(provider).toBeDefined();
    });

    it('accepts bind to ::1 with trivial-consent', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '::1';
      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        publicBaseUrl: 'http://[::1]:65530', // NOSONAR — test asserts http:// IS accepted on loopback per assertSafePublicBaseUrl spec
      });
      expect(provider).toBeDefined();
    });

    it('does NOT trip the guard for non-trivial-consent methods on any bind', async () => {
      // github method on 0.0.0.0 — method-specific config is missing so
      // the GH constructor will throw, but it must throw with the GitHub
      // env-var message, not the trivial-consent guard.
      process.env.DOLLHOUSE_HTTP_HOST = '0.0.0.0';
      delete process.env.DOLLHOUSE_GITHUB_CLIENT_ID;
      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: ['github'],
      })).rejects.toThrow(/DOLLHOUSE_AUTH_GITHUB_CLIENT_ID/);
    });
  });

  it('invalidates grants on Apple public identifier changes through the instrumented factory', async () => {
    const { env } = await import('../../../src/config/env.js');
    const settings = {
      DOLLHOUSE_AUTH_APPLE_CLIENT_ID: 'org.example.web',
      DOLLHOUSE_AUTH_APPLE_TEAM_ID: 'TESTTEAM01',
      DOLLHOUSE_AUTH_APPLE_KEY_ID: 'EXAMPLEKEY',
      DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: await exportPKCS8((await generateKeyPair('ES256', { extractable: true })).privateKey),
      DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE: undefined,
    };
    const original = { ...env };
    const storage = new InMemoryAuthStorageLayer();
    const config: AuthConfig = {
      enabled: true, provider: 'embedded', methods: ['apple'], publicBaseUrl: LOOPBACK_BASE_URL, storage,
      rateLimitStore: new InMemoryRateLimitStore(), signingKeyStore: new InMemorySigningKeyStore(),
      performanceMonitor: new PerformanceMonitor(),
    };
    const initialize = async () => {
      const provider = await createAuthProvider(config);
      await provider!.validate('warmup');
    };
    try {
      Object.assign(env, settings);
      await expect(createAuthProvider({ ...config, rateLimitStore: undefined })).rejects.toThrow(/rateLimitStore/);
      await initialize();
      await storage.genericSet('Grant', 'prior', {});
      await initialize();
      expect(await storage.genericGet('Grant', 'prior')).toEqual({});
      for (const field of ['DOLLHOUSE_AUTH_APPLE_CLIENT_ID', 'DOLLHOUSE_AUTH_APPLE_TEAM_ID', 'DOLLHOUSE_AUTH_APPLE_KEY_ID'] as const) {
        await storage.genericSet('Grant', 'prior', {});
        env[field] = 'NEWVALUE01';
        await initialize();
        expect(await storage.genericGet('Grant', 'prior')).toBeNull();
      }
    } finally {
      for (const name of Object.keys(settings) as Array<keyof typeof settings>) env[name] = original[name];
    }
  });

  it('defaults Microsoft to common and rejects malformed tenant overrides', async () => {
    const { envSchema } = await import('../../../src/config/env.js');
    expect(envSchema.parse({}).DOLLHOUSE_AUTH_MICROSOFT_TENANT).toBe('common');
    for (const value of ['', 'common ', '../common', 'example.org', 'consumers?x', 'https://evil.test']) {
      expect(envSchema.safeParse({ DOLLHOUSE_AUTH_MICROSOFT_TENANT: value }).success).toBe(false);
    }
  });

  describe.each(['google', 'microsoft'] as const)('%s OAuth configuration', method => {
    const id = method === 'google' ? 'DOLLHOUSE_AUTH_GOOGLE_CLIENT_ID' : 'DOLLHOUSE_AUTH_MICROSOFT_CLIENT_ID';
    const secret = method === 'google' ? 'DOLLHOUSE_AUTH_GOOGLE_CLIENT_SECRET' : 'DOLLHOUSE_AUTH_MICROSOFT_CLIENT_SECRET';
    const required = `${id} and ${secret}`;
    const config: AuthConfig = {
      enabled: true, provider: 'embedded', methods: [method], publicBaseUrl: LOOPBACK_BASE_URL,
      storage: new InMemoryAuthStorageLayer(), rateLimitStore: new InMemoryRateLimitStore(),
    };

    it.each([id, secret])('rejects the single setting %s without disclosing it', async name => {
      const { envSchema } = await import('../../../src/config/env.js');
      const parse = () => envSchema.parse({ [name]: 'sensitive-value' });
      expect(parse).toThrow(required);
      expect(parse).not.toThrow(/sensitive-value/);
    });

    it('requires credentials only when explicitly selected, and the shared rate limit store', async () => {
      const { env } = await import('../../../src/config/env.js');
      const original = [env[id], env[secret]];
      try {
        env[id] = undefined;
        env[secret] = undefined;
        await expect(createAuthProvider({ ...config, methods: [TRIVIAL_CONSENT_ID] })).resolves.toBeDefined();
        await expect(createAuthProvider(config)).rejects.toThrow(required);
        env[id] = 'web-client';
        env[secret] = 'test-secret';
        await expect(createAuthProvider({ ...config, rateLimitStore: undefined })).rejects.toThrow(/rateLimitStore/);
        await expect(createAuthProvider(config)).resolves.toBeDefined();
      } finally {
        [env[id], env[secret]] = original;
      }
    });
  });

  describe('GitHub method env-var coverage (cycle-16 gap)', () => {
    const ORIGINAL_HOST = process.env.DOLLHOUSE_HTTP_HOST;
    const ORIGINAL_ID = process.env.DOLLHOUSE_GITHUB_CLIENT_ID;
    const ORIGINAL_SECRET = process.env.DOLLHOUSE_GITHUB_CLIENT_SECRET;
    const ORIGINAL_AUTH_ID = process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_ID;
    const ORIGINAL_AUTH_SECRET = process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET;

    afterEach(() => {
      if (ORIGINAL_HOST === undefined) delete process.env.DOLLHOUSE_HTTP_HOST;
      else process.env.DOLLHOUSE_HTTP_HOST = ORIGINAL_HOST;
      if (ORIGINAL_ID === undefined) delete process.env.DOLLHOUSE_GITHUB_CLIENT_ID;
      else process.env.DOLLHOUSE_GITHUB_CLIENT_ID = ORIGINAL_ID;
      if (ORIGINAL_SECRET === undefined) delete process.env.DOLLHOUSE_GITHUB_CLIENT_SECRET;
      else process.env.DOLLHOUSE_GITHUB_CLIENT_SECRET = ORIGINAL_SECRET;
      if (ORIGINAL_AUTH_ID === undefined) delete process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_ID;
      else process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_ID = ORIGINAL_AUTH_ID;
      if (ORIGINAL_AUTH_SECRET === undefined) delete process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET;
      else process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET = ORIGINAL_AUTH_SECRET;
    });

    it('rejects when DOLLHOUSE_GITHUB_CLIENT_SECRET is missing but ID is set', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.1';
      process.env.DOLLHOUSE_GITHUB_CLIENT_ID = 'gh-app-id';
      delete process.env.DOLLHOUSE_GITHUB_CLIENT_SECRET;
      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: ['github'],
      })).rejects.toThrow(/DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET/);
    });

    it('cycle-17: error message names BOTH new and legacy env-var pairs', async () => {
      // Operators landing on the throw should know which set of env
      // vars to set; either pair works. The message must mention both.
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.1';
      delete process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_ID;
      delete process.env.DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET;
      delete process.env.DOLLHOUSE_GITHUB_CLIENT_ID;
      delete process.env.DOLLHOUSE_GITHUB_CLIENT_SECRET;
      try {
        await createAuthProvider({
          enabled: true,
          provider: 'embedded',
          methods: ['github'],
        });
        throw new Error('expected throw');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).toMatch(/DOLLHOUSE_AUTH_GITHUB_CLIENT_ID/);
        expect(message).toMatch(/DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET/);
        expect(message).toMatch(/DOLLHOUSE_GITHUB_CLIENT_ID/);
        expect(message).toMatch(/DOLLHOUSE_GITHUB_CLIENT_SECRET/);
      }
    });
  });

  describe('admin step-up rate-limit store guard', () => {
    const originalHost = process.env.DOLLHOUSE_HTTP_HOST;
    // The fakes are never invoked — both assertions resolve at construction
    // time, before the AS would call into either service.
    const fakeAdminTotpService = {} as unknown as AdminTotpService;
    const fakeConsoleIdentityResolver: IConsoleIdentityResolver = {
      resolveEnabledPrincipal: () => Promise.resolve(null),
      linkAccount: () => Promise.resolve(),
    };

    afterEach(() => {
      if (originalHost === undefined) delete process.env.DOLLHOUSE_HTTP_HOST;
      else process.env.DOLLHOUSE_HTTP_HOST = originalHost;
    });

    it('refuses to construct when admin step-up is enabled without a rate-limit store', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.1';
      await expect(createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        publicBaseUrl: LOOPBACK_BASE_URL,
        adminTotpService: fakeAdminTotpService,
        consoleIdentityResolver: fakeConsoleIdentityResolver,
        // rateLimitStore intentionally omitted — admin step-up must fail closed.
      })).rejects.toThrow(/admin step-up.*requires AuthConfig\.rateLimitStore/);
    });

    it('constructs when admin step-up is enabled with a rate-limit store', async () => {
      process.env.DOLLHOUSE_HTTP_HOST = '127.0.0.1';
      const provider = await createAuthProvider({
        enabled: true,
        provider: 'embedded',
        methods: [TRIVIAL_CONSENT_ID],
        publicBaseUrl: LOOPBACK_BASE_URL,
        rateLimitStore: new InMemoryRateLimitStore(),
        adminTotpService: fakeAdminTotpService,
        consoleIdentityResolver: fakeConsoleIdentityResolver,
      });
      expect(provider).toBeDefined();
    });
  });
});

function fixedAuthority(entries: readonly { readonly kind: 'email' | 'github_username' | 'github_id'; readonly value: string }[]): SignInAllowlistAuthority {
  return {
    hasAnyEntries: () => Promise.resolve(entries.length > 0),
    listEntries: () => Promise.resolve(entries.map((entry, index) => ({
      id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      kind: entry.kind,
      value: entry.value,
      note: null,
      createdBy: null,
      createdAt: new Date('2026-05-31T00:00:00.000Z'),
    }))),
    matchesIdentity: values => Promise.resolve(entries.some(entry => {
      if (entry.kind === 'email') return values.email?.toLowerCase() === entry.value.toLowerCase();
      if (entry.kind === 'github_username') return values.githubUsername?.toLowerCase() === entry.value.toLowerCase();
      return values.githubId === entry.value;
    })),
  };
}
