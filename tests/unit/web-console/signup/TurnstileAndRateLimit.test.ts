import express from 'express';
import { sendExpressRequest } from '../../../helpers/sendExpressRequest.js';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { resolveSelfSignupConfiguration } from '../../../../src/web-console/signup/SelfSignupConfiguration.js';
import { createSelfSignupRouter, SIGNUP_CSRF_COOKIE } from '../../../../src/web-console/signup/SelfSignupRouter.js';
import { jest } from '@jest/globals';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { IRateLimitStore } from '../../../../src/auth/embedded-as/storage/IRateLimitStore.js';
import {
  CLOUDFLARE_TURNSTILE_SITEVERIFY_URL,
  CloudflareTurnstileVerifier,
} from '../../../../src/web-console/signup/TurnstileVerifier.js';
import {
  hashEmailKey,
  SIGNUP_EMAIL_RATE_LIMIT_SCOPE,
  SIGNUP_IP_RATE_LIMIT_SCOPE,
  SignupRateLimitDependencyError,
  SignupRateLimiter,
} from '../../../../src/web-console/signup/SignupRateLimiter.js';

describe('CloudflareTurnstileVerifier', () => {
  it('verifies a valid Turnstile token via native fetch POST to siteverify', async () => {
    const fetchImpl = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({
        success: true,
        hostname: 'app.example.com',
        action: 'signup',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );

    const verifier = new CloudflareTurnstileVerifier({
      secretKey: 'test-secret',
      expectedHostnames: ['app.example.com'],
      fetchImpl,
    });

    const result = await verifier.verify({
      token: 'valid-turnstile-token',
      remoteIp: '203.0.113.10',
      expectedAction: 'signup',
    });

    expect(result).toEqual({ ok: true, hostname: 'app.example.com', action: 'signup' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(CLOUDFLARE_TURNSTILE_SITEVERIFY_URL);
    expect(init?.method).toBe('POST');
    const body = init?.body as URLSearchParams;
    expect(body.get('secret')).toBe('test-secret');
    expect(body.get('response')).toBe('valid-turnstile-token');
    expect(body.get('remoteip')).toBe('203.0.113.10');
  });

  it('fails closed when secret is missing, token is empty/oversize, or network fails', async () => {
    const fetchImpl = jest.fn<typeof fetch>();

    const noSecret = new CloudflareTurnstileVerifier({
      secretKey: undefined,
      expectedHostnames: ['app.example.com'],
      fetchImpl,
    });
    expect(await noSecret.verify({ token: 'tok' })).toEqual({ ok: false, reason: 'secret_missing' });
    expect(fetchImpl).not.toHaveBeenCalled();

    const withSecret = new CloudflareTurnstileVerifier({
      secretKey: 'test-secret',
      expectedHostnames: ['app.example.com'],
      fetchImpl,
    });
    expect(await withSecret.verify({ token: '' })).toEqual({ ok: false, reason: 'missing_or_invalid_token' });
    expect(await withSecret.verify({ token: 'a'.repeat(2049) })).toEqual({ ok: false, reason: 'missing_or_invalid_token' });

    fetchImpl.mockRejectedValueOnce(new Error('network down'));
    expect(await withSecret.verify({ token: 'tok' })).toEqual({ ok: false, reason: 'siteverify_unavailable' });

    fetchImpl.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
    expect(await withSecret.verify({ token: 'tok' })).toEqual({ ok: false, reason: 'siteverify_unavailable' });
  });

  it('rejects failed challenges, wrong action, and wrong hostname', async () => {
    const fetchImpl = jest.fn<typeof fetch>();
    const verifier = new CloudflareTurnstileVerifier({
      secretKey: 'test-secret',
      expectedHostnames: ['app.example.com'],
      fetchImpl,
    });

    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), { status: 200 }),
    );
    expect(await verifier.verify({ token: 'bad' })).toEqual({
      ok: false,
      reason: 'challenge_failed',
      errorCodes: ['invalid-input-response'],
    });

    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, hostname: 'evil.example.com', action: 'signup' }), { status: 200 }),
    );
    expect(await verifier.verify({ token: 'tok' })).toEqual({ ok: false, reason: 'hostname_mismatch' });

    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, hostname: 'app.example.com', action: 'login' }), { status: 200 }),
    );
    expect(await verifier.verify({ token: 'tok', expectedAction: 'signup' })).toEqual({
      ok: false,
      reason: 'action_mismatch',
    });
  });
});

describe('SignupRateLimiter', () => {
  it('enforces per-IP and per-email limits and hashes email keys (no raw email PII)', async () => {
    let nowMs = Date.now();
    const store = new InMemoryRateLimitStore();
    const limiter = new SignupRateLimiter({
      store,
      windowMs: 60_000,
      maxPerIp: 3,
      maxPerEmail: 2,
      now: () => nowMs,
    });

    // 2 attempts for same email from different IPs succeed; 3rd is email-limited.
    expect((await limiter.consume({ ip: '198.51.100.1', email: 'Alice@Example.com' })).allowed).toBe(true);
    expect((await limiter.consume({ ip: '198.51.100.2', email: 'alice@example.com' })).allowed).toBe(true);
    const emailBlocked = await limiter.consume({ ip: '198.51.100.3', email: ' ALICE@example.com ' });
    expect(emailBlocked.allowed).toBe(false);
    expect(emailBlocked.exceededScope).toBe('email');
    expect(emailBlocked.retryAfterSeconds).toBeGreaterThan(0);

    // Raw email is never stored as a key; only its SHA-256 hash is present.
    expect(await store.get(SIGNUP_EMAIL_RATE_LIMIT_SCOPE, 'alice@example.com')).toBeNull();
    expect(await store.get(SIGNUP_EMAIL_RATE_LIMIT_SCOPE, hashEmailKey('alice@example.com'))).not.toBeNull();

    // Per-IP limit blocks across different emails (and normalizes IPv4-mapped IPv6).
    expect((await limiter.consume({ ip: '::ffff:203.0.113.5', email: 'u1@example.com' })).allowed).toBe(true);
    expect((await limiter.consume({ ip: '203.0.113.5', email: 'u2@example.com' })).allowed).toBe(true);
    expect((await limiter.consume({ ip: '203.0.113.5', email: 'u3@example.com' })).allowed).toBe(true);
    const ipBlocked = await limiter.consume({ ip: '203.0.113.5', email: 'u4@example.com' });
    expect(ipBlocked.allowed).toBe(false);
    expect(ipBlocked.exceededScope).toBe('ip');

    // Window expiry resets allowance.
    nowMs += 61_000;
    expect((await limiter.consume({ ip: '203.0.113.5', email: 'u4@example.com' })).allowed).toBe(true);
  });

  it('fails closed with SignupRateLimitDependencyError when the backing store fails', async () => {
    const brokenStore: IRateLimitStore = {
      async get() { return null; },
      async update() { throw new Error('db unavailable'); },
      async reset() { return undefined; },
      async sweep() { return undefined; },
    };
    const limiter = new SignupRateLimiter({
      store: brokenStore,
      windowMs: 60_000,
      maxPerIp: 5,
      maxPerEmail: 3,
    });

    await expect(limiter.consume({ ip: '198.51.100.9', email: 'a@example.com' })).rejects.toThrow(
      SignupRateLimitDependencyError,
    );
  });
});

describe('Signup router rate-limit ordering', () => {
  it('charges the IP bucket for failed bot checks while preserving the email bucket', async () => {
    const store = new InMemoryRateLimitStore();
    const configuration = resolveSelfSignupConfiguration({
      NODE_ENV: 'test',
      DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
      DOLLHOUSE_PUBLIC_BASE_URL: 'https://console.example.test',
      DOLLHOUSE_AUTH_METHODS: ['magic-link'],
    })!;
    const limiter = new SignupRateLimiter({ store, windowMs: 60_000, maxPerIp: 5, maxPerEmail: 2 });
    const app = express();
    app.use(createSelfSignupRouter({
      configuration,
      authStorage: new InMemoryAuthStorageLayer(),
      rateLimiter: limiter,
      turnstileVerifier: {
        verify: ({ token }) => Promise.resolve(token === 'valid-token'
          ? { ok: true, hostname: 'console.example.test' }
          : { ok: false, reason: 'challenge_failed' }),
      },
    }));
    const email = 'victim@example.com';
    const emailKey = hashEmailKey(email);

    await expect(postSignup(app, email, 'failed-1')).resolves.toBe(403);
    await expect(postSignup(app, email, 'failed-2')).resolves.toBe(403);
    await expect(postSignup(app, email, 'failed-3')).resolves.toBe(403);
    await expect(store.get(SIGNUP_EMAIL_RATE_LIMIT_SCOPE, emailKey)).resolves.toBeNull();
    await expect(store.get(SIGNUP_IP_RATE_LIMIT_SCOPE, '192.0.2.5')).resolves.toMatchObject({ state: { count: 3 } });

    await expect(postSignup(app, email, 'valid-token')).resolves.toBe(200);
    await expect(store.get(SIGNUP_EMAIL_RATE_LIMIT_SCOPE, emailKey)).resolves.toMatchObject({ state: { count: 1 } });
  });
});

function postSignup(app: express.Express, email: string, turnstileToken: string): Promise<number> {
  const csrf = 'signup-csrf-token';
  return sendExpressRequest(app, '/', {
    method: 'POST',
    ip: '192.0.2.5',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      cookie: `${SIGNUP_CSRF_COOKIE}=${csrf}`,
    },
    body: JSON.stringify({ _csrf: csrf, provider: 'magic-link', tos_accepted: true, email, turnstileToken }),
  }).then(response => response.status);
}
