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
