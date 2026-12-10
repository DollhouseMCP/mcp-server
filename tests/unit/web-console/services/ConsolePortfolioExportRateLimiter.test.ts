import { derivePortfolioExportRateLimitKey } from '../../../../src/web-console/WebConsoleRegistrar.js';
import { describe, expect, it, jest } from '@jest/globals';

import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { IRateLimitStore } from '../../../../src/auth/embedded-as/storage/IRateLimitStore.js';
import {
  ConsolePortfolioExportRateLimitDependencyError,
  ConsolePortfolioExportRateLimiter,
  PORTFOLIO_EXPORT_RATE_LIMIT_MAX,
  PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS,
  PORTFOLIO_IMPORT_RATE_LIMIT_WINDOW_MS,
} from '../../../../src/web-console/services/rate-limit/ConsolePortfolioExportRateLimiter.js';

jest.mock('../../../../src/security/securityMonitor.js', () => ({
  SecurityMonitor: { logSecurityEvent: jest.fn() },
}));

const KEY = Buffer.alloc(32, 1);
const TEST_IP = '198.51.100.7';
const USER_A = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const USER_B = '118f3d47-73ae-7f10-a0de-0742618d4fb2';
// InMemoryRateLimitStore expires against the real clock, so anchor to Date.now().
const START = Date.now();

function createLimiter(now: () => Date, store: IRateLimitStore = new InMemoryRateLimitStore()) {
  return new ConsolePortfolioExportRateLimiter({ store, selectorHmacKey: KEY, now });
}

describe('ConsolePortfolioExportRateLimiter', () => {
  it('allows the budgeted number of exports then denies with Retry-After', async () => {
    const limiter = createLimiter(() => new Date(START));
    for (let i = 0; i < PORTFOLIO_EXPORT_RATE_LIMIT_MAX; i++) {
      const allowed = await limiter.consume({ userId: USER_A, ip: TEST_IP });
      expect(allowed.allowed).toBe(true);
      expect(allowed.retryAfterSeconds).toBeNull();
    }
    const denied = await limiter.consume({ userId: USER_A, ip: TEST_IP });
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThan(0);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS / 1000);
  });

  it('isolates budgets per user', async () => {
    const limiter = createLimiter(() => new Date(START));
    for (let i = 0; i <= PORTFOLIO_EXPORT_RATE_LIMIT_MAX; i++) {
      await limiter.consume({ userId: USER_A, ip: TEST_IP });
    }
    expect((await limiter.consume({ userId: USER_B, ip: TEST_IP })).allowed).toBe(true);
  });

  it('starts a fresh window after the window elapses', async () => {
    let nowMs = START;
    const limiter = createLimiter(() => new Date(nowMs));
    for (let i = 0; i <= PORTFOLIO_EXPORT_RATE_LIMIT_MAX; i++) {
      await limiter.consume({ userId: USER_A, ip: TEST_IP });
    }
    nowMs += PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS + 1;
    expect((await limiter.consume({ userId: USER_A, ip: TEST_IP })).allowed).toBe(true);
  });

  it('sweeps expired preview buckets once per import window without using the durable store', async () => {
    jest.useFakeTimers({ now: START });
    const sweep = jest.spyOn(InMemoryRateLimitStore.prototype, 'sweep');
    const durableStore = new InMemoryRateLimitStore();
    const durableUpdate = jest.spyOn(durableStore, 'update');
    const limiter = createLimiter(() => new Date(), durableStore);
    try {
      await limiter.consumeImport({ userId: USER_A, ip: TEST_IP }, false);
      sweep.mockClear();
      await limiter.consumeImport({ userId: USER_A, ip: TEST_IP }, false);
      expect(sweep).not.toHaveBeenCalled();

      jest.advanceTimersByTime(PORTFOLIO_IMPORT_RATE_LIMIT_WINDOW_MS * 2 + 1);
      await limiter.consumeImport({ userId: USER_B, ip: TEST_IP }, false);
      expect(sweep).toHaveBeenCalledTimes(1);
      expect(sweep.mock.contexts[0]).not.toBe(durableStore);
      expect(durableUpdate).not.toHaveBeenCalled();
    } finally {
      sweep.mockRestore();
      jest.useRealTimers();
    }
  });

  it('fails closed with a dependency error when the store is unavailable', async () => {
    const store = new InMemoryRateLimitStore();
    jest.spyOn(store, 'update').mockRejectedValue(new Error('db down'));
    const limiter = createLimiter(() => new Date(START), store);
    await expect(limiter.consume({ userId: USER_A, ip: TEST_IP }))
      .rejects.toBeInstanceOf(ConsolePortfolioExportRateLimitDependencyError);
  });

  it('rejects a short HMAC key', () => {
    expect(() => new ConsolePortfolioExportRateLimiter({
      store: new InMemoryRateLimitStore(),
      selectorHmacKey: Buffer.alloc(8),
    })).toThrow();
  });
});

describe('derivePortfolioExportRateLimitKey', () => {
  it('is deterministic for a configured key (shared by every replica) and differs across keys', () => {
    const a = derivePortfolioExportRateLimitKey(Buffer.alloc(32, 1));
    expect(derivePortfolioExportRateLimitKey(Buffer.alloc(32, 1)).equals(a)).toBe(true);
    expect(derivePortfolioExportRateLimitKey(Buffer.alloc(32, 2)).equals(a)).toBe(false);
    expect(a).toHaveLength(32);
  });
});
