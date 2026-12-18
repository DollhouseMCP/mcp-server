import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import * as crypto from 'node:crypto';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { ITokenStore } from '../../../src/security/tokenStores/ITokenStore.js';
import type { UnifiedIndexManager } from '../../../src/portfolio/UnifiedIndexManager.js';
import type { GitHubPortfolioIndexer } from '../../../src/portfolio/GitHubPortfolioIndexer.js';

const draw = jest.fn((size: number) => size === 1 ? Buffer.alloc(1) : crypto.randomBytes(size));
jest.unstable_mockModule('node:crypto', () => ({ ...crypto, randomBytes: draw }));
const { TokenManager } = await import('../../../src/security/tokenManager.js');
const { GitHubRateLimiter } = await import('../../../src/utils/GitHubRateLimiter.js');
const { DollhouseContainer } = await import('../../../src/di/Container.js');
const { env } = await import('../../../src/config/env.js');
const { logger } = await import('../../../src/utils/logger.js');
const { SecurityMonitor } = await import('../../../src/security/securityMonitor.js');
const { admitHttpRuntime } = await import('../../../src/server/RuntimeAdmission.js');
const { httpLayoutFixture } = await import('../../helpers/httpLayoutFixture.js');

let f: Awaited<ReturnType<typeof httpLayoutFixture>>;
beforeEach(async () => {
  f = await httpLayoutFixture();
  TokenManager.resetStaticState();
  draw.mockClear();
});
afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  TokenManager.resetStaticState();
  await f.dispose();
});

function admit() {
  env.DOLLHOUSE_AUTH_ENABLED = true;
  env.DOLLHOUSE_ALLOW_MEMORY_AUTH_STORAGE = true;
  env.DOLLHOUSE_AUTH_METHODS = ['local-password'];
  process.env.GITHUB_TOKEN = 'ghp_publicCollection';
  admitHttpRuntime();
}

it('refreshes a queued submit with an unavailable store', async () => {
  admit();
  const store = { retrieveToken: jest.fn(async () => { throw new Error('unavailable'); }),
    storeToken: async () => {}, deleteToken: async () => {} };
  const source = new TokenManager(store, () => 'alice');
  const unresolved = new TokenManager(store, () => { throw new Error('missing user'); });
  await expect(unresolved.getUserGitHubToken()).resolves.toBeNull();
  await expect(source.getUserGitHubToken()).resolves.toBeNull();
  const limiter = new GitHubRateLimiter(source);
  try {
    await limiter['ensureInitialized']();
    store.retrieveToken.mockClear();
    await expect(limiter.queueRequest('submit', async () => 'done')).resolves.toBe('done');
    expect(draw).toHaveBeenCalledWith(6);
    expect(draw).toHaveBeenCalledWith(1);
    expect(store.retrieveToken).toHaveBeenCalledTimes(1);
  } finally {
    limiter.cleanup();
  }
});

it('keeps the periodic credential lookup on stdio', async () => {
  jest.useFakeTimers();
  const lookup = jest.fn(async () => null);
  const limiter = new GitHubRateLimiter({ getUserGitHubToken: lookup });
  try {
    await jest.advanceTimersByTimeAsync(300000);
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    limiter.cleanup();
  }
});

it('keeps root and session limiters idle between multi-user requests', async () => {
  admit();
  const root = new DollhouseContainer();
  try {
    await root.preparePortfolio();
    const store = root.resolve<ITokenStore>('TokenStore');
    const reads = jest.spyOn(store, 'retrieveToken');
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
    const ticks = jest.spyOn(globalThis, 'setInterval');
    await root.bootstrapHttpHandlers();
    expect(ticks.mock.calls.some(([, ms]) => ms === 300000)).toBe(true);
    const rootLookup = jest.spyOn(root.resolve<InstanceType<typeof TokenManager>>('TokenManager'), 'getUserGitHubToken');
    const user = new TokenManager(store, () => 'alice');
    const userLookup = jest.spyOn(user, 'getUserGitHubToken');
    const session = new GitHubRateLimiter(user);
    try {
      reads.mockClear();
      const event = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      const error = jest.spyOn(logger, 'error');
      await jest.advanceTimersByTimeAsync(300000);
      expect(rootLookup).not.toHaveBeenCalled();
      expect(userLookup).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(event).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      session.cleanup();
    }
  } finally {
    jest.useRealTimers();
    await root.dispose();
  }
}, 30000);

it('alternates file users through the shared unified index', async () => {
  admit();
  const root = new DollhouseContainer();
  try {
    await root.preparePortfolio();
    const tracker = root.resolve<ContextTracker>('ContextTracker');
    const tokens = root.resolve<InstanceType<typeof TokenManager>>('TokenManager');
    const validate = jest.spyOn(tokens, 'validateTokenScopes');
    const index = root.resolve<GitHubPortfolioIndexer>('GitHubPortfolioIndexer');
    const unified = root.resolve<UnifiedIndexManager>('UnifiedIndexManager');
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      String(input).endsWith('/user') ? Response.json({ login: 'reader' }) : new Response(null, { status: 404 }));
    for (const [position, userId] of ['alice', 'bob', 'alice'].entries()) {
      const context = tracker.createSessionContext('test', { userId, tenantId: null, sessionId: userId, transport: 'http', createdAt: 1 });
      await tracker.runAsync(context, async () => {
        const token = 'gho_' + userId;
        if (!await tokens.retrieveGitHubToken()) await tokens.storeGitHubToken(token);
        index.clearCache();
        fetch.mockClear();
        const result = await unified.searchReport({ query: userId + position, includeLocal: false, includeGitHub: true, includeCollection: false });
        expect(result.complete).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        for (const [, options] of fetch.mock.calls) expect(options?.headers).toMatchObject({ Authorization: 'Bearer ' + token });
      });
    }
    expect(validate).not.toHaveBeenCalled();
  } finally {
    await root.dispose();
  }
}, 30000);
