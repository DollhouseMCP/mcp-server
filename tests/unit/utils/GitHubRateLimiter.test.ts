/**
 * Tests for GitHubRateLimiter
 *
 * Coverage for PR #1161 fixes:
 * - Lazy initialization pattern
 * - Error recovery behavior
 * - Secure ID generation with crypto
 * - Concurrent initialization handling
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

// Create mock before importing
const mockRandomBytes = jest.fn<(size: number) => Buffer>();
const mockCreateHash = jest.fn(() => ({
  update: jest.fn().mockReturnThis(),
  digest: jest.fn().mockReturnValue('token-hash-for-test'),
}));
const mockGetGitHubTokenAsync = jest.fn<() => Promise<string | null>>();
const mockLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
};

jest.unstable_mockModule('node:crypto', () => ({
  createHash: mockCreateHash,
  randomBytes: mockRandomBytes
}));

const mockTokenManagerInstance = {
  getUserGitHubToken: mockGetGitHubTokenAsync,
  getGitHubToken: jest.fn().mockReturnValue('test-token'),
  validateTokenFormat: jest.fn().mockReturnValue(true),
  getTokenType: jest.fn().mockReturnValue('Personal Access Token'),
  getTokenPrefix: jest.fn().mockReturnValue('ghp_...'),
  redactToken: jest.fn().mockReturnValue('[REDACTED]'),
  createSafeErrorMessage: jest.fn((msg: string) => msg),
};

jest.unstable_mockModule('../../../src/security/tokenManager.js', () => ({
  processTokenServesUserOperations: () => true,
  getActiveProcessGitHubTokenVar: () => null,
  userOperationsProcessTokenVar: () => null,
  TokenManager: jest.fn().mockImplementation(() => mockTokenManagerInstance)
}));

jest.unstable_mockModule('../../../src/utils/logger.js', () => ({
  logger: mockLogger
}));

// Import after mocks are set up
const { GitHubRateLimiter } = await import('../../../src/utils/GitHubRateLimiter.js');
const { RateLimiter } = await import('../../../src/utils/RateLimiter.js');

// Helper function to create unique random bytes for request IDs
const createRandomBytesForId = (callCount: number) => {
  return Buffer.from(`${callCount}234567890ab`.slice(0, 12), 'hex');
};

describe('GitHubRateLimiter', () => {
  let rateLimiter: InstanceType<typeof GitHubRateLimiter>;
  let hadStatusCheckInterval: boolean;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();

    // Setup default mock implementations
    mockGetGitHubTokenAsync.mockResolvedValue('test-token');

    mockRandomBytes.mockImplementation((size: number) => {
      if (size === 6) {
        return Buffer.from('1234567890ab', 'hex');
      } else if (size === 1) {
        return Buffer.from([25]); // < 26, so shouldUpdate is true ~10% of the time
      }
      return Buffer.alloc(size);
    });

    // GitHubRateLimiter needs a TokenManager instance
    rateLimiter = new GitHubRateLimiter(mockTokenManagerInstance as any);

    // Save whether interval was set, then clear it to prevent infinite timer loops in tests
    hadStatusCheckInterval = !!(rateLimiter as any).statusCheckInterval;
    if ((rateLimiter as any).statusCheckInterval) {
      clearInterval((rateLimiter as any).statusCheckInterval);
      (rateLimiter as any).statusCheckInterval = undefined;
    }
  });

  afterEach(() => {
    // Cleanup the rate limiter to clear intervals
    if (rateLimiter) {
      rateLimiter.cleanup();
      rateLimiter.dispose();
    }

    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('Constructor behavior', () => {
    it('should not call async functions in constructor', () => {
      // Constructor already called in beforeEach
      expect(mockGetGitHubTokenAsync).not.toHaveBeenCalled();
    });

    it('should set up periodic check timer', () => {
      // Verify that the rate limiter had set up an interval (we saved this before clearing it)
      expect(hadStatusCheckInterval).toBe(true);
    });

    it('should initialize with default rate limiter synchronously', () => {
      // The constructor should complete without any async operations
      expect(rateLimiter).toBeDefined();
      // Should not have called token manager yet
      expect(mockGetGitHubTokenAsync).not.toHaveBeenCalled();
    });
  });

  describe('Lazy initialization', () => {
    it('should initialize on first queueRequest call', async () => {
      const apiCall = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test' });

      // Queue a request - this should trigger initialization
      const promise = rateLimiter.queueRequest('test-operation', apiCall);

      // Allow microtasks to run
      await Promise.resolve();

      // Process the queue
      jest.runOnlyPendingTimers();

      await promise;

      // Now token should have been fetched
      expect(mockGetGitHubTokenAsync).toHaveBeenCalled();
    });

    it('should only initialize once even with multiple concurrent requests', async () => {
      // Mock randomBytes to prevent periodic auth updates during queue processing
      mockRandomBytes.mockImplementation((size: number) => {
        if (size === 6) {
          return Buffer.from('1234567890ab', 'hex');
        } else if (size === 1) {
          return Buffer.from([100]); // > 26, so shouldUpdate is false
        }
        return Buffer.alloc(size);
      });

      const apiCall1 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test1' });
      const apiCall2 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test2' });
      const apiCall3 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test3' });

      // Queue multiple requests concurrently
      const promises = [
        rateLimiter.queueRequest('operation1', apiCall1),
        rateLimiter.queueRequest('operation2', apiCall2),
        rateLimiter.queueRequest('operation3', apiCall3)
      ];

      // Allow microtasks to run and advance timers
      await jest.runAllTimersAsync();

      await Promise.all(promises);

      // Token should only be fetched once
      expect(mockGetGitHubTokenAsync).toHaveBeenCalledTimes(1);
    });
  });

  describe('Error recovery', () => {
    it('rejects all waiting requests on dispatch failure and processes the next batch', async () => {
      const failure = new Error('Auth refresh failed');
      mockGetGitHubTokenAsync.mockResolvedValueOnce('test-token').mockRejectedValueOnce(failure);
      const apiCall = jest.fn<() => Promise<string>>().mockResolvedValue('ok');

      const results = await Promise.allSettled([
        rateLimiter.queueRequest('first', apiCall),
        rateLimiter.queueRequest('second', apiCall, 'high')
      ]);

      expect(results).toEqual([
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure }
      ]);
      expect(apiCall).not.toHaveBeenCalled();
      expect(rateLimiter.getStatus().queueLength).toBe(0);
      await expect(rateLimiter.queueRequest('retry', apiCall)).resolves.toBe('ok');
      expect(apiCall).toHaveBeenCalledTimes(1);
    });

    it('keeps the next request rejectable if consuming a token throws', async () => {
      const failure = new Error('Token consumption failed');
      const consume = jest.spyOn(RateLimiter.prototype, 'consumeToken').mockImplementationOnce(() => {
        throw failure;
      });
      const apiCall = jest.fn<() => Promise<string>>().mockResolvedValue('ok');

      try {
        await expect(rateLimiter.queueRequest('waiting', apiCall)).rejects.toBe(failure);
        expect(apiCall).not.toHaveBeenCalled();
        expect(rateLimiter.getStatus().queueLength).toBe(0);
      } finally {
        consume.mockRestore();
      }
    });

    it('should continue with defaults if initialization fails', async () => {
      // Mock randomBytes to prevent periodic auth updates
      mockRandomBytes.mockImplementation((size: number) => {
        if (size === 6) {
          return Buffer.from('1234567890ab', 'hex');
        } else if (size === 1) {
          return Buffer.from([100]); // > 26, so shouldUpdate is false
        }
        return Buffer.alloc(size);
      });

      // Make token fetching fail
      mockGetGitHubTokenAsync.mockRejectedValue(new Error('Auth service down'));

      const apiCall = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test' });

      // Queue a request - initialization will fail but should continue
      const promise = rateLimiter.queueRequest('test-operation', apiCall);

      // Allow microtasks to run and advance timers
      await jest.runAllTimersAsync();

      await promise;

      // Should have attempted to get token
      expect(mockGetGitHubTokenAsync).toHaveBeenCalled();

      // Should have logged the error at both levels
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Failed to check authentication status for rate limiting',
        expect.objectContaining({ error: expect.any(Error) })
      );
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Continuing with default rate limits after init failure',
        expect.objectContaining({ error: expect.any(Error) })
      );

      // API call should still have been made (with fallback defaults)
      expect(apiCall).toHaveBeenCalled();
    });

    it('should retry initialization on subsequent requests after failure', async () => {
      // Mock randomBytes to prevent periodic auth updates
      mockRandomBytes.mockImplementation((size: number) => {
        if (size === 6) {
          return Buffer.from('1234567890ab', 'hex');
        } else if (size === 1) {
          return Buffer.from([100]); // > 26, so shouldUpdate is false
        }
        return Buffer.alloc(size);
      });

      // First call fails
      mockGetGitHubTokenAsync.mockRejectedValueOnce(new Error('Temporary failure'));
      // Second call succeeds
      mockGetGitHubTokenAsync.mockResolvedValueOnce('test-token');

      const apiCall1 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test1' });
      const apiCall2 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test2' });

      // First request - initialization fails
      const promise1 = rateLimiter.queueRequest('operation1', apiCall1);
      await jest.runAllTimersAsync();
      await promise1;

      expect(mockGetGitHubTokenAsync).toHaveBeenCalledTimes(1);

      // Second request - should retry initialization
      const promise2 = rateLimiter.queueRequest('operation2', apiCall2);
      await jest.runAllTimersAsync();
      await promise2;

      // Should have attempted to get token again
      expect(mockGetGitHubTokenAsync).toHaveBeenCalledTimes(2);
    });
  });

  describe('Secure ID generation', () => {
    it('should use crypto.randomBytes for request ID generation', async () => {
      const apiCall = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test' });

      const promise = rateLimiter.queueRequest('test-operation', apiCall);
      await Promise.resolve();
      jest.runOnlyPendingTimers();
      await promise;

      // Should have called randomBytes for ID generation
      expect(mockRandomBytes).toHaveBeenCalledWith(6);
    });

    it('should generate unique request IDs with crypto', async () => {
      // Mock different random values for each call
      const callCount = { value: 0 };
      mockRandomBytes.mockImplementation((size: number) => {
        if (size === 6) {
          callCount.value++;
          return createRandomBytesForId(callCount.value);
        } else if (size === 1) {
          return Buffer.from([100]); // > 26, so shouldUpdate is false
        }
        return Buffer.alloc(size);
      });

      const apiCall = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test' });

      // Queue multiple requests
      const promises = [
        rateLimiter.queueRequest('operation1', apiCall),
        rateLimiter.queueRequest('operation2', apiCall)
      ];

      // Allow microtasks to run and advance timers
      await jest.runAllTimersAsync();
      await Promise.all(promises);

      // Should have called randomBytes for each request ID
      const randomBytesCalls = mockRandomBytes.mock.calls.filter(call => call[0] === 6);
      expect(randomBytesCalls.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('Periodic auth status updates', () => {
    it('should use crypto.randomBytes for periodic update decision', async () => {
      const apiCall = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test' });

      // Mock to return value < 26 (will trigger update)
      mockRandomBytes.mockImplementation((size: number) => {
        if (size === 1) return Buffer.from([20]); // < 26
        return Buffer.from('1234567890ab', 'hex');
      });

      const promise = rateLimiter.queueRequest('test-operation', apiCall);
      // Allow microtasks to run
      await Promise.resolve();
      // Process the queue
      jest.runOnlyPendingTimers();
      await promise;

      // Should have called randomBytes(1) for the periodic check
      const singleByteCalls = mockRandomBytes.mock.calls.filter(call => call[0] === 1);
      expect(singleByteCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Race condition prevention', () => {
    it('should handle concurrent initialization attempts properly', async () => {
      // Mock randomBytes to prevent periodic auth updates
      mockRandomBytes.mockImplementation((size: number) => {
        if (size === 6) {
          return Buffer.from('1234567890ab', 'hex');
        } else if (size === 1) {
          return Buffer.from([100]); // > 26, so shouldUpdate is false
        }
        return Buffer.alloc(size);
      });

      let resolveInit: (value: string) => void;
      const initPromise = new Promise<string>((resolve) => {
        resolveInit = resolve;
      });

      // Mock a slow initialization
      mockGetGitHubTokenAsync.mockImplementationOnce(() => initPromise);

      const apiCall1 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test1' });
      const apiCall2 = jest.fn<() => Promise<{ data: string }>>().mockResolvedValue({ data: 'test2' });

      // Start both requests
      const promise1 = rateLimiter.queueRequest('operation1', apiCall1);
      const promise2 = rateLimiter.queueRequest('operation2', apiCall2);

      // Let microtasks run
      await Promise.resolve();

      // Complete initialization
      resolveInit!('test-token');
      await Promise.resolve();

      // Process the queue
      await jest.runAllTimersAsync();
      await Promise.all([promise1, promise2]);

      // Token should only be fetched once (no race condition)
      expect(mockGetGitHubTokenAsync).toHaveBeenCalledTimes(1);
    });
  });
});
