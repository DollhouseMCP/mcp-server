import { randomBytes } from 'node:crypto';
import express from 'express';
import { jest } from '@jest/globals';
import { sendExpressRequest } from '../../../helpers/sendExpressRequest.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { InviteTokenStore } from '../../../../src/auth/embedded-as/inviteTokens.js';
import { checkAllowlistGate } from '../../../../src/auth/embedded-as/allowlistGate.js';
import { GithubSocialMethod } from '../../../../src/auth/embedded-as/methods/GithubSocialMethod.js';
import { MagicLinkMethod, type SendMagicLinkInput } from '../../../../src/auth/embedded-as/methods/MagicLinkMethod.js';
import {
  createInteractionRouter,
  type OidcInteractionDetails,
  type OidcProviderForInteractions,
} from '../../../../src/auth/embedded-as/InteractionRouter.js';
import { createConsoleBffAuthModule } from '../../../../src/web-console/auth/ConsoleBffAuthModule.js';
import type { IConsoleOAuthClient } from '../../../../src/web-console/auth/IConsoleOAuthClient.js';
import { InMemoryLoginTransactionStore } from '../../../../src/web-console/stores/InMemoryLoginTransactionStore.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import { InMemoryConsoleAccountAdminStore } from '../../../../src/web-console/stores/InMemoryConsoleAccountAdminStore.js';
import { InMemoryConsoleIdentityResolver } from '../../../../src/web-console/identity/InMemoryConsoleIdentityResolver.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';
import { AeadSecretEncryptionService } from '../../../../src/web-console/security/SecretEncryption.js';
import {
  CONSOLE_LOGIN_STATE_COOKIE,
  CONSOLE_SIGNUP_INTENT_COOKIE,
} from '../../../../src/web-console/middleware/ConsoleCookies.js';
import type { ConsoleRequest } from '../../../../src/web-console/platform/ConsolePlatformTypes.js';
import {
  bindSignupIntentToInteraction,
  claimSignupIntentForSubject,
  createSelfSignupRouter,
  createSignupIntent,
  getClaimedSignupIntentSubject,
  resolveSelfSignupConfiguration,
  SelfSignupAccountProvisioner,
  SIGNUP_CSRF_COOKIE,
  STARTER_ELEMENT_COUNT,
  SignupRateLimiter,
  verifySignupIntentForInteraction,
  type ISelfSignupBillingProvisioner,
  type IStarterPortfolioProvisioner,
  type ITosConsentStore,
  type ITurnstileVerifier,
} from '../../../../src/web-console/signup/index.js';

function extractCookieValue(setCookies: string[], name: string): string | undefined {
  for (const header of setCookies) {
    const first = header.split(';')[0];
    const eqIdx = first.indexOf('=');
    if (eqIdx > 0 && first.slice(0, eqIdx).trim() === name) {
      return decodeURIComponent(first.slice(eqIdx + 1).trim());
    }
  }
  return undefined;
}

function makeConsoleRequest(input: {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers?: Record<string, string>;
}): ConsoleRequest {
  return {
    method: input.method,
    path: input.path,
    params: {},
    query: input.query,
    headers: input.headers ?? {},
    body: undefined,
    ip: '127.0.0.1',
  } as unknown as ConsoleRequest;
}

describe('Self-serve public signup end-to-end flows (#3377)', () => {
  describe('Feature flag DOLLHOUSE_SELF_SIGNUP_ENABLED=false preserves invite/allowlist behavior identically', () => {
    it('does not mount /signup when selfSignupRouter is absent and keeps allowlistGate strictly enforced', async () => {
      const app = createStreamableHttpApp({ host: '127.0.0.1' });
      const res = await sendExpressRequest(app, '/signup');
      expect(res.status).toBe(404);


      const storage = new InMemoryAuthStorageLayer();
      // With selfSignupEnabled=false, even a caller passing selfSignupVerified=true is denied
      // when DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED=true and the identity is not on the allowlist.
      const denied = await checkAllowlistGate(
        { sub: 'github_999', method: 'github', email: 'new@example.com', githubId: '999' },
        { storage, required: true, selfSignupEnabled: false, selfSignupVerified: true },
      );
      expect(denied.allowed).toBe(false);

      // Allowlisted user still passes identically.
      await storage.allowlistAdd({ kind: 'email', value: 'invited@example.com', createdBy: 'admin' });
      const allowed = await checkAllowlistGate(
        { sub: 'github_100', method: 'github', email: 'invited@example.com', githubId: '100' },
        { storage, required: true, selfSignupEnabled: false },
      );
      expect(allowed.allowed).toBe(true);
    });
  });

  describe('Public /signup route security, Turnstile, rate limits, ToS, and query param safety', () => {
    it('enforces ToS consent, CSRF, Turnstile, per-IP + per-email rate limits, and rejects invalid/open-redirect params', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const turnstileVerifier: ITurnstileVerifier = {
        verify: jest.fn(({ token }) => Promise.resolve(
          token === 'good-token'
            ? { ok: true as const, hostname: '127.0.0.1', action: 'signup' }
            : { ok: false as const, reason: 'challenge_failed' as const }
        )),
      };

      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
        DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_WINDOW_MS: 60_000,
        DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_IP: 5,
        DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_EMAIL: 2,
      })!;

      const signupRouter = createSelfSignupRouter({
        configuration: config,
        authStorage: storage,
        rateLimiter: new SignupRateLimiter({
          store: rateLimitStore,
          windowMs: config.rateLimit.windowMs,
          maxPerIp: config.rateLimit.maxPerIp,
          maxPerEmail: config.rateLimit.maxPerEmail,
        }),
        turnstileVerifier,
      });

      const app = createStreamableHttpApp({ host: '127.0.0.1', selfSignupRouter: signupRouter });
      // 1. Invalid / open-redirect query params on GET /signup rejected with 400.
      const badGet = await sendExpressRequest(app, '/signup?plan=evil&client=https://evil.example', {
        headers: { Accept: 'application/json' },
      });
      expect(badGet.status).toBe(400);

      const openRedirectGet = await sendExpressRequest(app, '/signup?return_to=https://evil.example/phish', {
        headers: { Accept: 'application/json' },
      });
      expect(openRedirectGet.status).toBe(400);

      // 2. Valid GET /signup sets strict CSP (Turnstile-only script-src), security headers, and CSRF cookie.
      const okGet = await sendExpressRequest(app, '/signup?plan=pro&interval=year&client=claude-code');
      expect(okGet.status).toBe(200);
      expect(okGet.headers.get('content-security-policy')).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+' https:\/\/challenges\.cloudflare\.com/);
      expect(okGet.headers.get('x-frame-options')).toBe('DENY');
      expect(okGet.headers.get('cache-control')).toBe('no-store');
      expect(okGet.headers.get('referrer-policy')).toBe('same-origin');
      const html = await okGet.text();
      expect(html).toContain('name="tos_accepted"');
      expect(html).toContain('href="https://dollhousemcp.com/terms/"');
      expect(html).toContain('href="https://dollhousemcp.com/privacy/"');
      expect(html).toContain('data-sitekey="test-site-key"');
      expect(html).toContain('Continue with GitHub');
      expect(html).toContain('Continue with email link');
      expect(html.match(/<div class="divider">or<\/div>/g)).toHaveLength(2);
      expect(html).toContain('Already have an account?');
      expect(html).toContain('<a href="/api/v1/auth/login?return_to=%2Fui%2F" class="btn btn-secondary">Sign in</a>');

      const csrf = extractCookieValue(okGet.headers.getSetCookie(), SIGNUP_CSRF_COOKIE)!;
      expect(csrf).toBeTruthy();

      const postSignup = (body: Record<string, unknown>, extraHeaders?: Record<string, string>) =>
        sendExpressRequest(app, '/signup', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
            ...extraHeaders,
          },
          body: JSON.stringify({ _csrf: csrf, ...body }),
        });

      // 3. Missing CSRF fails with 403.
      const noCsrf = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ provider: 'github', tos_accepted: true, turnstileToken: 'good-token' }),
      });
      expect(noCsrf.status).toBe(403);

      // 4. Missing ToS consent rejected with 400 (does not even invoke Turnstile).
      const noTos = await postSignup({
        provider: 'github',
        tos_accepted: false,
        turnstileToken: 'good-token',
      });
      expect(noTos.status).toBe(400);
      expect((await noTos.json() as { error: string }).error).toBe('tos_consent_required');
      expect(turnstileVerifier.verify).not.toHaveBeenCalled();

      // 5. Invalid Turnstile token rejected with 403.
      const badTurnstile = await postSignup({
        provider: 'github',
        tos_accepted: true,
        turnstileToken: 'bad-token',
      });
      expect(badTurnstile.status).toBe(403);
      expect((await badTurnstile.json() as { error: string }).error).toBe('turnstile_verification_failed');

      // 6. Per-email rate limit trips on 3rd magic-link attempt for same email (maxPerEmail=2).
      const ml1 = await postSignup({
        provider: 'magic-link',
        email: 'alice@example.com',
        tos_accepted: true,
        turnstileToken: 'good-token',
      });
      expect(ml1.status).toBe(200);
      const ml2 = await postSignup({
        provider: 'magic-link',
        email: 'ALICE@example.com',
        tos_accepted: true,
        turnstileToken: 'good-token',
      });
      expect(ml2.status).toBe(200);
      const ml3 = await postSignup({
        provider: 'magic-link',
        email: 'alice@example.com',
        tos_accepted: true,
        turnstileToken: 'good-token',
      });
      expect(ml3.status).toBe(429);
      expect(ml3.headers.get('retry-after')).toBeTruthy();

      // 7. Per-IP rate limit trips after 5th IP-consuming request (badTurnstile + ml1 + ml2 + ml3 + ml4 = 5; 6th = 429).
      const ml4 = await postSignup({
        provider: 'github',
        tos_accepted: true,
        turnstileToken: 'good-token',
      });
      expect(ml4.status).toBe(200);
      const ipBlocked = await postSignup({
        provider: 'github',
        tos_accepted: true,
        turnstileToken: 'good-token',
      });
      expect(ipBlocked.status).toBe(429);
    });

    it('includes https://github.com in CSP form-action when GitHub is enabled and keeps form-action self-only for magic-link-only', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const turnstileVerifier: ITurnstileVerifier = {
        verify: () => Promise.resolve({ ok: true, hostname: '127.0.0.1', action: 'signup' }),
      };

      const withGithubConfig = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
      })!;
      const withGithubApp = createStreamableHttpApp({
        host: '127.0.0.1',
        selfSignupRouter: createSelfSignupRouter({
          configuration: withGithubConfig,
          authStorage: storage,
          rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
          turnstileVerifier,
        }),
      });
      const githubRes = await sendExpressRequest(withGithubApp, '/signup');
      expect(githubRes.status).toBe(200);
      expect(githubRes.headers.get('content-security-policy')).toContain("form-action 'self' https://github.com");

      const magicOnlyConfig = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
      })!;
      const magicOnlyApp = createStreamableHttpApp({
        host: '127.0.0.1',
        selfSignupRouter: createSelfSignupRouter({
          configuration: magicOnlyConfig,
          authStorage: storage,
          rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
          turnstileVerifier,
        }),
      });
      const magicOnlyRes = await sendExpressRequest(magicOnlyApp, '/signup');
      expect(magicOnlyRes.status).toBe(200);
      const magicOnlyCsp = magicOnlyRes.headers.get('content-security-policy')!;
      expect(magicOnlyCsp).toContain("form-action 'self';");
      expect(magicOnlyCsp).not.toContain('https://github.com');
      expect(magicOnlyCsp).not.toContain('https://accounts.google.com');
      expect(magicOnlyCsp).not.toContain('https://login.microsoftonline.com');
      expect(await magicOnlyRes.text()).not.toContain('Continue with Microsoft');
      expect(githubRes.headers.get('content-security-policy')).not.toContain('https://login.microsoftonline.com');
      expect(await githubRes.text()).not.toContain('value="microsoft"');
      expect(githubRes.headers.get('content-security-policy')).not.toContain('https://accounts.google.com');
    });

    it('re-renders /signup inline on HTML form POST without ToS consent instead of navigating to a dead-end page', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const turnstileVerifier: ITurnstileVerifier = {
        verify: () => Promise.resolve({ ok: true as const, hostname: '127.0.0.1', action: 'signup' }),
      };
      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
      })!;
      const app = createStreamableHttpApp({
        host: '127.0.0.1',
        selfSignupRouter: createSelfSignupRouter({
          configuration: config,
          authStorage: storage,
          rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
          turnstileVerifier,
        }),
      });

      // GET /signup to obtain a CSRF token.
      const getRes = await sendExpressRequest(app, '/signup?plan=pro&interval=year');
      expect(getRes.status).toBe(200);
      const csrf = extractCookieValue(getRes.headers.getSetCookie(), SIGNUP_CSRF_COOKIE)!;
      expect(csrf).toBeTruthy();

      // POST with form encoding but WITHOUT checking the ToS checkbox.
      const noTosHtml = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: new URLSearchParams({
          _csrf: csrf,
          provider: 'github',
          plan: 'pro',
          interval: 'year',
          // tos_accepted intentionally omitted
        }),
      });

      // Must stay on /signup (400), NOT navigate to the dead-end "Unable to continue" page.
      expect(noTosHtml.status).toBe(400);
      const errorHtml = await noTosHtml.text();
      expect(errorHtml).toContain('Create your DollhouseMCP account');
      expect(errorHtml).not.toContain('Unable to continue');
      expect(errorHtml).toContain('id="tos-alert"');
      expect(errorHtml).toContain('Please agree to the Terms of Service');
      expect(errorHtml).toContain('tos-error');
      expect(errorHtml).toContain('aria-invalid="true"');
      // The re-rendered page must include the validation script.
      expect(errorHtml).toContain('tos-checkbox');
      // A fresh CSRF cookie must be set so the user can retry without reloading.
      const newCsrf = extractCookieValue(noTosHtml.headers.getSetCookie(), SIGNUP_CSRF_COOKIE);
      expect(newCsrf).toBeTruthy();
      expect(newCsrf).not.toBe(csrf);
    });

    it('P1-1: magic-link submit button has no formnovalidate; GitHub button retains formnovalidate', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const turnstileVerifier: ITurnstileVerifier = {
        verify: () => Promise.resolve({ ok: true as const, hostname: '127.0.0.1', action: 'signup' }),
      };
      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
      })!;
      const app = createStreamableHttpApp({
        host: '127.0.0.1',
        selfSignupRouter: createSelfSignupRouter({
          configuration: config,
          authStorage: storage,
          rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
          turnstileVerifier,
        }),
      });
      const res = await sendExpressRequest(app, '/signup');
      expect(res.status).toBe(200);
      const html = await res.text();
      // GitHub button keeps formnovalidate so non-JS email field doesn't block GitHub OAuth.
      expect(html).toMatch(/value="github"[^>]*formnovalidate/);
      // Magic-link button must NOT have formnovalidate so native email validation fires.
      expect(html).not.toMatch(/value="magic-link"[^>]*formnovalidate/);
    });

    it('P1-2 + P2-1: external script uses form.noValidate + submit listener + reportValidity; aria-describedby absent on clean GET, present on tos_consent_required re-render', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const turnstileVerifier: ITurnstileVerifier = {
        verify: () => Promise.resolve({ ok: true as const, hostname: '127.0.0.1', action: 'signup' }),
      };
      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
      })!;
      const app = createStreamableHttpApp({
        host: '127.0.0.1',
        selfSignupRouter: createSelfSignupRouter({
          configuration: config,
          authStorage: storage,
          rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
          turnstileVerifier,
        }),
      });

      // Clean GET: script uses form submit listener, not click listener; aria-describedby absent.
      const getRes = await sendExpressRequest(app, '/signup');
      expect(getRes.status).toBe(200);
      const getHtml = await getRes.text();
      expect(getHtml).toMatch(/<script nonce="[A-Za-z0-9_-]+" src="\/signup\/form.js" defer><\/script>/);
      expect(getHtml).not.toMatch(/<script[^>]*>[^<]+/i);
      const script = await sendExpressRequest(app, '/signup/form.js');
      expect(script.status).toBe(200);
      expect(script.headers.get('content-type')).toContain('javascript');
      const scriptText = await script.text();
      expect(scriptText).toContain('form.noValidate = true');
      expect(scriptText).toContain("form.addEventListener('submit'");
      expect(scriptText).toContain('email.reportValidity()');
      expect(scriptText).not.toContain("bs[i].addEventListener('click'");
      // aria-describedby must be absent on clean render (P2-1).
      expect(getHtml).not.toMatch(/id="tos-checkbox"[^>]*aria-describedby/);

      // SSR 400 tos_consent_required: aria-describedby must be present.
      const csrf = extractCookieValue(getRes.headers.getSetCookie(), SIGNUP_CSRF_COOKIE)!;
      const noTosRes = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: new URLSearchParams({
          _csrf: csrf,
          provider: 'github',
          // tos_accepted intentionally omitted
        }),
      });
      expect(noTosRes.status).toBe(400);
      const errorHtml = await noTosRes.text();
      expect(errorHtml).toMatch(/id="tos-checkbox"[^>]*aria-describedby="tos-alert"/);
    });

    it('emits Referrer-Policy: same-origin and accepts same-origin form POST while rejecting null and cross-origin Origins (#3416)', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const turnstileVerifier: ITurnstileVerifier = {
        verify: () => Promise.resolve({ ok: true, hostname: '127.0.0.1', action: 'signup' }),
      };

      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'test-site-key',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'test-secret-key',
      })!;

      const app = createStreamableHttpApp({
        host: '127.0.0.1',
        selfSignupRouter: createSelfSignupRouter({
          configuration: config,
          authStorage: storage,
          rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
          turnstileVerifier,
        }),
      });

      const getRes = await sendExpressRequest(app, '/signup');
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('referrer-policy')).toBe('same-origin');
      const csrf = extractCookieValue(getRes.headers.getSetCookie(), SIGNUP_CSRF_COOKIE)!;
      expect(csrf).toBeTruthy();

      const formBody = new URLSearchParams({
        _csrf: csrf,
        tos_accepted: '1',
        provider: 'github',
        'cf-turnstile-response': 'good-token',
      }).toString();

      const nullOriginRes = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Origin: 'null',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: formBody,
      });
      expect(nullOriginRes.status).toBe(403);
      expect(nullOriginRes.headers.get('referrer-policy')).toBe('same-origin');
      expect((await nullOriginRes.json() as { error: string }).error).toBe('invalid_origin');

      const crossOriginRes = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          Origin: 'https://evil.example',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: formBody,
      });
      expect(crossOriginRes.status).toBe(403);
      expect((await crossOriginRes.json() as { error: string }).error).toBe('invalid_origin');

      const sameOriginRes = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'http://127.0.0.1:3000',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: formBody,
      });
      expect(sameOriginRes.status).toBe(303);
      expect(sameOriginRes.headers.get('referrer-policy')).toBe('same-origin');
      expect(sameOriginRes.headers.get('location')).toBe('/api/v1/auth/login?return_to=%2Fui%2F%3Fwelcome%3D1');
    });
  });

  describe('GitHub OAuth & Magic-Link full self-signup round-trips with query param preservation', () => {
    function buildBffAndProvisioner(storage: InMemoryAuthStorageLayer, claimsByCode: Record<string, { sub: string; displayName: string; email: string }>) {
      const loginTransactions = new InMemoryLoginTransactionStore();
      const sessionStore = new InMemoryConsoleSessionStore();
      const identityResolver = new InMemoryConsoleIdentityResolver();
      const accountAdminStore = new InMemoryConsoleAccountAdminStore();
      const opaqueValues = new HmacConsoleOpaqueValueService(randomBytes(32));
      const secretEncryption = new AeadSecretEncryptionService({ keyId: 'k1', key: randomBytes(32) });

      const tosRecords = new Map<string, Date>();
      const provisionedPortfolios: string[] = [];
      const provisionedBilling: Array<{ userId: string; promoCode?: string }> = [];

      const tosConsentStore: ITosConsentStore = {
        recordTosAcceptance: (userId, acceptedAt) => {
          tosRecords.set(userId, acceptedAt);
          return Promise.resolve();
        },
      };
      const starterPortfolio: IStarterPortfolioProvisioner = {
        provisionForUser: (userId) => {
          provisionedPortfolios.push(userId);
          return Promise.resolve({ provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false });
        },
      };
      const billingProvisioner: ISelfSignupBillingProvisioner = {
        provisionInitialEntitlement: (input) => {
          provisionedBilling.push(input);
          return Promise.resolve({
            effectiveTier: input.promoCode ? 'pro' : 'free',
            grantKind: input.promoCode ? 'promo' : 'free',
            ...(input.promoCode ? { promoStatus: 'applied' as const } : {}),
          });
        },
      };

      const selfSignupCompletion = new SelfSignupAccountProvisioner({
        authStorage: storage,
        tosConsentStore,
        starterPortfolio,
        billingProvisioner,
      });

      const oauthClient: IConsoleOAuthClient = {
        createAuthorizationUrl: (req) => `https://app.example.com/auth?state=${encodeURIComponent(req.state)}`,
        exchangeAuthorizationCode: ({ code }) => {
          const claims = claimsByCode[code];
          return claims ? Promise.resolve(claims) : Promise.reject(new Error('unknown code'));
        },
      };

      const authModule = createConsoleBffAuthModule({
        oauthClient,
        loginTransactions,
        sessionStore,
        identityResolver,
        accountAdminStore,
        opaqueValues,
        secretEncryption,
        publicBaseUrl: 'https://app.example.com',
        selfSignupCompletion,
      });

      const startLogin = authModule.routes.find(r => r.path === '/api/v1/auth/login')!.handler;
      const completeLogin = authModule.routes.find(r => r.path === '/api/v1/auth/callback')!.handler;

      return {
        identityResolver,
        startLogin,
        completeLogin,
        tosRecords,
        provisionedPortfolios,
        provisionedBilling,
      };
    }

    it('completes GitHub OAuth self-signup preserving plan/interval/code/client and provisioning ToS + portfolio + billing', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const promoCode = 'P'.repeat(40);
      const userId = '33333333-3333-4333-8333-333333333333';

      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'https://app.example.com',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'site',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'secret',
      })!;

      const githubMethod = new GithubSocialMethod({
        clientId: 'gh-client',
        clientSecret: 'gh-secret',
        callbackUrl: 'https://app.example.com/auth/social/github/callback',
        storage,
        allowlistRequired: true,
        selfSignupEnabled: true,
        fetchImpl: ((url: string | URL | Request) => {
          const href = String(url);
          if (href.includes('github.com/login/oauth/access_token')) {
            return Promise.resolve(new Response(JSON.stringify({ access_token: 'gh-tok' }), { status: 200 }));
          }
          if (href.endsWith('/user')) {
            return Promise.resolve(new Response(JSON.stringify({ id: 4242, login: 'newdev', name: 'New Dev' }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify([{ email: 'newdev@example.com', verified: true, primary: true }]), { status: 200 }));
        }) as typeof fetch,
      });

      const interactionDetails: OidcInteractionDetails = {
        uid: 'interaction-gh-1',
        params: { scope: 'openid profile email', client_id: 'console-bff' },
        prompt: { name: 'login', details: {} },
      };
      const fakeProvider: OidcProviderForInteractions = {
        interactionDetails: () => Promise.resolve(interactionDetails),
        interactionFinished: () => Promise.resolve(),
        Grant: class {
          addOIDCScope() {}
          addResourceScope() {}
          save() { return Promise.resolve('grant-1'); }
          static find() { return Promise.resolve(undefined); }
        },
      };

      const app = express();
      app.use('/signup', createSelfSignupRouter({
        configuration: config,
        authStorage: storage,
        rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
        turnstileVerifier: { verify: () => Promise.resolve({ ok: true, hostname: 'app.example.com', action: 'signup' }) },
      }));
      app.use('/interaction', createInteractionRouter({
        provider: fakeProvider,
        methods: [githubMethod],
        storage,
        defaultResource: 'https://app.example.com/mcp',
        selfSignupEnabled: true,
      }));

      // 1. GET /signup?plan=pro&interval=year&code=...&client=claude-code
      const getRes = await sendExpressRequest(app, `/signup?plan=pro&interval=year&code=${promoCode}&client=claude-code`);
      expect(getRes.status).toBe(200);
      const csrf = extractCookieValue(getRes.headers.getSetCookie(), SIGNUP_CSRF_COOKIE)!;

      // 2. POST /signup (GitHub + ToS + Turnstile)
      const postRes = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: new URLSearchParams({
          _csrf: csrf,
          provider: 'github',
          tos_accepted: '1',
          'cf-turnstile-response': 'ok',
          plan: 'pro',
          interval: 'year',
          code: promoCode,
          client: 'claude-code',
        }),
      });
      expect(postRes.status).toBe(303);
      const loginUrl = postRes.headers.get('location')!;
      expect(loginUrl).toContain('/api/v1/auth/login?return_to=');
      expect(loginUrl).not.toContain(promoCode);
      const signupIntentCookie = extractCookieValue(postRes.headers.getSetCookie(), CONSOLE_SIGNUP_INTENT_COOKIE)!;
      expect(signupIntentCookie).toBeTruthy();

      // 3. GET /interaction/interaction-gh-1 binds interaction to signup intent and redirects straight to GitHub.
      const interRes = await sendExpressRequest(app, '/interaction/interaction-gh-1', {
        headers: { Cookie: `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(signupIntentCookie)}` },
      });
      expect(interRes.status).toBe(303);
      expect(interRes.headers.get('location')).toContain('https://github.com/login/oauth/authorize');
      expect(interRes.headers.get('location')).toContain('state=interaction-gh-1');

      // 4. Verify signup intent binding + allowlist gate allows verified self-signup even when allowlistRequired=true.
      const verifiedBinding = await verifySignupIntentForInteraction(
        `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(signupIntentCookie)}`,
        'interaction-gh-1',
        'github',
        storage,
      );
      expect(verifiedBinding).not.toBeNull();
      const ghCb = await githubMethod.processCallback({
        code: 'gh-code-1',
        state: 'interaction-gh-1',
        selfSignupVerified: Boolean(verifiedBinding),
        signupIntentHash: verifiedBinding?.intentHash,
      });
      expect(ghCb.kind).toBe('ok');
      await expect(getClaimedSignupIntentSubject(storage, verifiedBinding!.intentHash))
        .resolves.toEqual({ sub: 'github_4242', isNewAccount: true });

      // 4b. A brand-new user bypassing /signup (selfSignupVerified=false) is DENIED when allowlistRequired=true!
      const bypassCb = await githubMethod.processCallback({
        code: 'gh-code-bypass',
        state: 'interaction-other',
        selfSignupVerified: false,
      });
      // Wait: github_4242 now exists as a returning user so it succeeds; test a fresh user id (9999) for bypass!
      expect(bypassCb.kind).toBe('ok'); // returning self-signup user allowed!

      const freshGithubMethod = new GithubSocialMethod({
        clientId: 'gh-client',
        clientSecret: 'gh-secret',
        callbackUrl: 'https://app.example.com/auth/social/github/callback',
        storage,
        allowlistRequired: true,
        selfSignupEnabled: true,
        fetchImpl: ((url: string | URL | Request) => {
          const href = String(url);
          if (href.includes('github.com/login/oauth/access_token')) {
            return Promise.resolve(new Response(JSON.stringify({ access_token: 'gh-tok-2' }), { status: 200 }));
          }
          if (href.endsWith('/user')) {
            return Promise.resolve(new Response(JSON.stringify({ id: 9999, login: 'bypasser', name: 'Bypasser' }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify([{ email: 'bypass@example.com', verified: true, primary: true }]), { status: 200 }));
        }) as typeof fetch,
      });
      const freshBypass = await freshGithubMethod.processCallback({
        code: 'gh-code-bypass-2',
        state: 'interaction-bypass',
        selfSignupVerified: false,
      });
      expect(freshBypass.kind).toBe('denied');

      // 5. Console BFF login -> callback completes signup: persists tos_accepted_at, starter portfolio, promo billing, and redirects safely.
      const bff = buildBffAndProvisioner(storage, {
        'oidc-code-gh': { sub: 'github_4242', displayName: 'New Dev', email: 'newdev@example.com' },
      });
      bff.identityResolver.set({ sub: 'github_4242', userId, disabledAt: null, authzVersion: 1 });

      const loginReturnTo = new URL(loginUrl, 'https://app.example.com').searchParams.get('return_to')!;
      const loginStart = await bff.startLogin(makeConsoleRequest({
        method: 'GET',
        path: '/api/v1/auth/login',
        query: { return_to: loginReturnTo },
      }));
      const state = new URL(loginStart.redirectTo!).searchParams.get('state')!;
      const loginCookie = loginStart.cookies!.find(c => c.name === CONSOLE_LOGIN_STATE_COOKIE && c.operation === 'set')!;
      const loginCookieVal = loginCookie.operation === 'set' ? loginCookie.value : '';

      const callbackRes = await bff.completeLogin(makeConsoleRequest({
        method: 'GET',
        path: '/api/v1/auth/callback',
        query: { code: 'oidc-code-gh', state },
        headers: {
          cookie: `${CONSOLE_LOGIN_STATE_COOKIE}=${encodeURIComponent(loginCookieVal)}; ${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(signupIntentCookie)}`,
        },
      }));

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.redirectTo).toBe('/ui/?welcome=1&plan=pro&interval=year&client=claude-code&promo_status=applied');
      expect(callbackRes.cookies?.some(c => c.name === CONSOLE_SIGNUP_INTENT_COOKIE && c.operation === 'clear')).toBe(true);
      expect(bff.tosRecords.get(userId)).toBeInstanceOf(Date);
      expect(bff.provisionedPortfolios).toEqual([userId]);
      expect(bff.provisionedBilling).toEqual([{ userId, promoCode }]);
    });

    it.each(['HTML', 'JSON'])('completes %s magic-link self-signup with one email prompt and preserves query params', async responseType => {
      const json = responseType === 'JSON';
      const accept = json ? 'application/json' : 'text/html';
      const storage = new InMemoryAuthStorageLayer();
      const rateLimitStore = new InMemoryRateLimitStore();
      const invites = new InviteTokenStore(randomBytes(32), storage);
      const sentEmails: SendMagicLinkInput[] = [];
      const userId = '44444444-4444-4444-8444-444444444444';

      const config = resolveSelfSignupConfiguration({
        NODE_ENV: 'test',
        DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
        DOLLHOUSE_PUBLIC_BASE_URL: 'https://app.example.com',
        DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
        DOLLHOUSE_TURNSTILE_SITE_KEY: 'site',
        DOLLHOUSE_TURNSTILE_SECRET_KEY: 'secret',
      })!;

      const magicLinkMethod = new MagicLinkMethod({
        storage,
        invites,
        emailSender: {
          sendMagicLink: input => {
            sentEmails.push(input);
            return Promise.resolve();
          },
        },
        verifyUrl: 'https://app.example.com/auth/email/verify',
        requestResponseFloorMs: 0,
        allowlistRequired: true,
        rateLimitStore,
        selfSignupEnabled: true,
      });

      const interactionDetails: OidcInteractionDetails = {
        uid: 'interaction-ml-1',
        params: { scope: 'openid profile email', client_id: 'console-bff' },
        prompt: { name: 'login', details: {} },
      };
      const fakeProvider: OidcProviderForInteractions = {
        interactionDetails: () => Promise.resolve(interactionDetails),
        interactionFinished: () => Promise.resolve(),
        Grant: class {
          addOIDCScope() {}
          addResourceScope() {}
          save() { return Promise.resolve('grant-2'); }
          static find() { return Promise.resolve(undefined); }
        },
      };

      const app = express();
      app.use('/signup', createSelfSignupRouter({
        configuration: config,
        authStorage: storage,
        rateLimiter: new SignupRateLimiter({ store: rateLimitStore, windowMs: 60_000, maxPerIp: 10, maxPerEmail: 3 }),
        turnstileVerifier: { verify: () => Promise.resolve({ ok: true, hostname: 'app.example.com', action: 'signup' }) },
      }));
      app.use('/interaction', createInteractionRouter({
        provider: fakeProvider,
        methods: [magicLinkMethod],
        storage,
        defaultResource: 'https://app.example.com/mcp',
        selfSignupEnabled: true,
      }));

      // 1. GET /signup?plan=team&interval=month&client=cursor
      const getRes = await sendExpressRequest(app, '/signup?plan=team&interval=month&client=cursor');
      const csrf = extractCookieValue(getRes.headers.getSetCookie(), SIGNUP_CSRF_COOKIE)!;

      // 2. POST /signup (Magic-Link + email + ToS + Turnstile)
      const postRes = await sendExpressRequest(app, '/signup', {
        method: 'POST',
        headers: {
          Accept: accept,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${SIGNUP_CSRF_COOKIE}=${encodeURIComponent(csrf)}`,
        },
        body: new URLSearchParams({
          _csrf: csrf,
          provider: 'magic-link',
          email: 'founder@example.com',
          tos_accepted: '1',
          'cf-turnstile-response': 'ok',
          plan: 'team',
          interval: 'month',
          client: 'cursor',
        }),
      });
      expect(postRes.status).toBe(json ? 200 : 303);
      const loginUrl = json
        ? (await postRes.json() as { redirectTo: string }).redirectTo
        : postRes.headers.get('location')!;
      const signupIntentCookie = extractCookieValue(postRes.headers.getSetCookie(), CONSOLE_SIGNUP_INTENT_COOKIE)!;

      // 3. GET /interaction/interaction-ml-1 auto-dispatches the magic link without a second email form!
      const interRes = await sendExpressRequest(app, '/interaction/interaction-ml-1', {
        headers: { Accept: accept, Cookie: `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(signupIntentCookie)}` },
      });
      if (json) {
        expect(interRes.status).toBe(202);
        expect(await interRes.json()).toEqual({ status: 'check_email' });
      } else {
        expect(interRes.status).toBe(200);
        expect(await interRes.text()).toContain('Check your email');
      }
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0].to).toBe('founder@example.com');

      const token = new URL(sentEmails[0].url).searchParams.get('token')!;
      const verified = magicLinkMethod.verifyMagicLink(token);
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error('expected valid magic link');

      // 4. Verify cookie + interaction + email binding, then consume magic link.
      const binding = await verifySignupIntentForInteraction(
        `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(signupIntentCookie)}`,
        verified.interactionId,
        'magic-link',
        storage,
        { expectedEmail: verified.email },
      );
      expect(binding).not.toBeNull();

      const consumed = await magicLinkMethod.consumeMagicLink(token, {
        selfSignupVerified: Boolean(binding),
        signupIntentHash: binding?.intentHash,
      });
      expect(consumed.kind).toBe('ok');
      if (consumed.kind !== 'ok') throw new Error('expected ok magic link consume');
      await expect(getClaimedSignupIntentSubject(storage, binding!.intentHash))
        .resolves.toEqual({ sub: consumed.identity.sub, isNewAccount: true });

      // 5. Console BFF callback completes signup, persists tos_accepted_at, provisions portfolio + Free tier, preserves query params.
      const bff = buildBffAndProvisioner(storage, {
        'oidc-code-ml': { sub: consumed.identity.sub, displayName: 'founder@example.com', email: 'founder@example.com' },
      });
      bff.identityResolver.set({ sub: consumed.identity.sub, userId, disabledAt: null, authzVersion: 1 });

      const loginReturnTo = new URL(loginUrl, 'https://app.example.com').searchParams.get('return_to')!;
      const loginStart = await bff.startLogin(makeConsoleRequest({
        method: 'GET',
        path: '/api/v1/auth/login',
        query: { return_to: loginReturnTo },
      }));
      const state = new URL(loginStart.redirectTo!).searchParams.get('state')!;
      const loginCookie = loginStart.cookies!.find(c => c.name === CONSOLE_LOGIN_STATE_COOKIE && c.operation === 'set')!;
      const loginCookieVal = loginCookie.operation === 'set' ? loginCookie.value : '';

      const callbackRes = await bff.completeLogin(makeConsoleRequest({
        method: 'GET',
        path: '/api/v1/auth/callback',
        query: { code: 'oidc-code-ml', state },
        headers: {
          cookie: `${CONSOLE_LOGIN_STATE_COOKIE}=${encodeURIComponent(loginCookieVal)}; ${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(signupIntentCookie)}`,
        },
      }));

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.redirectTo).toBe('/ui/?welcome=1&plan=team&interval=month&client=cursor');
      expect(bff.tosRecords.get(userId)).toBeInstanceOf(Date);
      expect(bff.provisionedPortfolios).toEqual([userId]);
      expect(bff.provisionedBilling).toEqual([{ userId, promoCode: undefined }]);
    });

    it('claims each signup intent for only one interaction and one subject even if BFF callback is withheld', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const handle = await createSignupIntent(storage, {
        provider: 'github',
        tosAcceptedAt: new Date(),
        params: {},
      });
      const cookieHeader = `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(handle.cookieValue)}`;

      // First interaction wins the atomic claim; retry for the exact same interaction also succeeds.
      expect(await bindSignupIntentToInteraction(storage, 'uid-first', handle.intentHash)).toBe(true);
      expect(await bindSignupIntentToInteraction(storage, 'uid-first', handle.intentHash)).toBe(true);

      // A second interaction attempting to reuse the same signup intent is rejected.
      expect(await bindSignupIntentToInteraction(storage, 'uid-second', handle.intentHash)).toBe(false);
      expect(await verifySignupIntentForInteraction(cookieHeader, 'uid-first', 'github', storage)).not.toBeNull();
      expect(await verifySignupIntentForInteraction(cookieHeader, 'uid-second', 'github', storage)).toBeNull();

      // Subject claim allows one GitHub identity (plus retries for that same identity)
      // and blocks provisioning a second identity even when the BFF callback was withheld.
      let activeUser = { id: 5001, login: 'first-user', email: 'first@example.com' };
      const githubMethod = new GithubSocialMethod({
        clientId: 'gh-client',
        clientSecret: 'gh-secret',
        callbackUrl: 'https://app.example.com/auth/social/github/callback',
        storage,
        allowlistRequired: true,
        selfSignupEnabled: true,
        fetchImpl: ((url: string | URL | Request) => {
          const href = String(url);
          if (href.includes('github.com/login/oauth/access_token')) {
            return Promise.resolve(new Response(JSON.stringify({ access_token: 'gh-tok' }), { status: 200 }));
          }
          if (href.endsWith('/user')) {
            return Promise.resolve(new Response(JSON.stringify({ id: activeUser.id, login: activeUser.login, name: activeUser.login }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify([{ email: activeUser.email, verified: true, primary: true }]), { status: 200 }));
        }) as typeof fetch,
      });

      const firstResult = await githubMethod.processCallback({
        code: 'code-first',
        state: 'uid-first',
        selfSignupVerified: true,
        signupIntentHash: handle.intentHash,
      });
      expect(firstResult.kind).toBe('ok');

      // Retry for the exact same subject still succeeds.
      expect(await claimSignupIntentForSubject(storage, handle.intentHash, 'github_5001')).toBe(true);

      // Second distinct GitHub identity reusing the same intent while withholding BFF callback is denied.
      activeUser = { id: 5002, login: 'second-user', email: 'second@example.com' };
      const secondResult = await githubMethod.processCallback({
        code: 'code-second',
        state: 'uid-first',
        selfSignupVerified: true,
        signupIntentHash: handle.intentHash,
      });
      expect(secondResult.kind).toBe('denied');
    });

    it('gates existing-account sign-in on the current mount state and records existing accounts on signup claims', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const email = 'returning@example.test';
      const sub = 'github_6001';
      const now = Date.now();
      await storage.upsertAccount({
        sub, provider: 'github', externalSub: '6001', email, emailVerified: true,
        displayName: 'Returning User', createdAt: now, updatedAt: now,
      });
      let mounted = false;
      const githubMethod = new GithubSocialMethod({
        clientId: 'github-client',
        clientSecret: 'github-secret',
        callbackUrl: 'https://console.example.test/auth/social/github/callback',
        storage,
        allowlistRequired: true,
        selfSignupEnabled: () => mounted,
        fetchImpl: request => {
          const url = String(request);
          if (url.endsWith('/access_token')) return Promise.resolve(Response.json({ access_token: 'test-token' }));
          if (url.endsWith('/user')) return Promise.resolve(Response.json({ id: 6001, login: 'returning-user' }));
          return Promise.resolve(Response.json([{ email, verified: true, primary: true }]));
        },
      });
      const handle = await createSignupIntent(storage, { provider: 'github', tosAcceptedAt: new Date(now), params: {} });
      const callback = { code: 'test-code', state: 'test-interaction', selfSignupVerified: true, signupIntentHash: handle.intentHash };
      await expect(githubMethod.processCallback(callback)).resolves.toMatchObject({ kind: 'denied' });
      await expect(getClaimedSignupIntentSubject(storage, handle.intentHash)).resolves.toBeNull();

      mounted = true;
      await expect(githubMethod.processCallback(callback)).resolves.toMatchObject({ kind: 'ok' });
      await expect(getClaimedSignupIntentSubject(storage, handle.intentHash)).resolves.toEqual({ sub, isNewAccount: false });
    });

    it('still denies explicitly tombstoned/revoked identities even when selfSignupEnabled=true', async () => {
      const storage = new InMemoryAuthStorageLayer();
      const denied = await checkAllowlistGate(
        { sub: 'github_777', method: 'github', email: 'revoked@example.com', githubId: '777' },
        {
          storage,
          required: true,
          selfSignupEnabled: true,
          selfSignupVerified: true,
          authority: {
            matchesIdentity: () => Promise.resolve(false),
            deniesIdentity: () => Promise.resolve(true),
            hasAnyEntries: () => Promise.resolve(true),
            listEntries: () => Promise.resolve([]),
          },
        },
      );
      expect(denied.allowed).toBe(false);
    });
  });
});
