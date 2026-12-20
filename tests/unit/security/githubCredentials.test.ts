import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'node:path';
import { TokenManager, processTokenServesUserOperations, getActiveProcessGitHubTokenVar,
  type PublicReadGitHubCredentialSource, type UserGitHubCredentialSource } from '../../../src/security/tokenManager.js';
import { GitHubAuthManager } from '../../../src/auth/GitHubAuthManager.js';
import { GitHubClient } from '../../../src/collection/GitHubClient.js';
import { GitHubAuthHandler } from '../../../src/handlers/GitHubAuthHandler.js';
import { PortfolioHandler } from '../../../src/handlers/PortfolioHandler.js';
import { PortfolioRepoManager } from '../../../src/portfolio/PortfolioRepoManager.js';
import { GitHubPortfolioIndexer } from '../../../src/portfolio/GitHubPortfolioIndexer.js';
import { PortfolioSyncManager } from '../../../src/portfolio/PortfolioSyncManager.js';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { PortfolioDownloader } from '../../../src/sync/PortfolioDownloader.js';
import { SubmitToPortfolioTool } from '../../../src/tools/portfolio/submitToPortfolioTool.js';
import { GitHubRateLimiter } from '../../../src/utils/GitHubRateLimiter.js';
import { ElementReadError } from '../../../src/elements/base/ElementReadError.js';
import { FileTokenStore } from '../../../src/security/tokenStores/FileTokenStore.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { env } from '../../../src/config/env.js';
import { logger } from '../../../src/utils/logger.js';
import { admitHttpRuntime } from '../../../src/server/RuntimeAdmission.js';
import { httpLayoutFixture } from '../../helpers/httpLayoutFixture.js';

const server = 'ghp_serverCredential';
const personal = 'gho_personalCredential';
const url = 'https://api.github.com/repos/example/public';
const repoUrl = 'https://github.com/alice/portfolio';
const push = { direction: 'push', force: false, dryRun: false };
const indicator = { getPersonaIndicator: () => '' };
const element = { id: 'sample', type: ElementType.SKILL, metadata: { name: 'sample' } };
let f: Awaited<ReturnType<typeof httpLayoutFixture>>;
const originalEnv = process.env;

beforeEach(async () => {
  process.env = { ...originalEnv };
  TokenManager.resetStaticState();
  f = await httpLayoutFixture();
});
afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await f.dispose();
  process.env = originalEnv;
  TokenManager.resetStaticState();
});

function mode(name: string) {
  env.DOLLHOUSE_AUTH_ENABLED = name !== 'off';
  env.DOLLHOUSE_AUTH_PROVIDER = name === 'local' ? 'local' : 'embedded';
  env.DOLLHOUSE_AUTH_METHODS = [name === 'single' ? 'trivial-consent' : 'github'];
  if (name === 'web') process.argv.push('--web');
  else if (name !== 'stdio') admitHttpRuntime();
}

function fixture(bound = false) {
  let stored: string | null = personal;
  const store = {
    retrieveToken: jest.fn(async () => stored),
    storeToken: async (_user: string, value: string) => { stored = value; },
    deleteToken: async () => { stored = null; },
  };
  const tokens = new TokenManager(store, () => 'alice');
  const repo = new PortfolioRepoManager(tokens, 'portfolio');
  const cache = { get: () => undefined, set: jest.fn(), clear: jest.fn() } as any;
  const auth = new GitHubAuthManager(cache, {} as any, tokens);
  const client = new GitHubClient(cache, new Map(), tokens);
  const index = new GitHubPortfolioIndexer(repo);
  const portfolio = { getElementDir: (type: string) => path.join(f.home, type), initialize: async () => {} };
  const files = { exists: async () => false, listDirectory: async () => [] };
  const pull = new PortfolioPullHandler({ portfolioRepoManager: repo, githubIndexer: index, portfolioManager: portfolio,
    indexManager: {}, downloader: new PortfolioDownloader(), fileOperations: files } as any);
  const handler = new PortfolioHandler(auth, portfolio as any, pull, {} as any, {} as any, {} as any,
    indicator as any, {} as any, files as any, tokens, repo);
  if (bound) Object.assign(handler, { boundOperation: { provider: { assertOperation: jest.fn() }, operation: {} } });
  const api = { scopes: 'public_repo', status: 200, body: null as unknown, userStatus: 200 };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/user') return Response.json({ login: 'alice' }, { status: api.userStatus,
      headers: { 'x-oauth-scopes': api.scopes, 'x-ratelimit-remaining': '5000' } });
    if (pathname.endsWith('/commits/HEAD')) return Response.json({ sha: 'head', commit: { committer: { date: '2026-01-01' } } });
    if (options?.method === 'PUT') return Response.json({ commit: { html_url: repoUrl + '/commit/abc' } });
    if (pathname.includes('/contents/')) return Response.json([]);
    if (api.status === 0) throw new Error('offline');
    return Response.json(api.status === 200 ? { html_url: repoUrl } : api.body, { status: api.status });
  });
  const validate = jest.spyOn(tokens, 'validateTokenScopes');
  return { tokens, repo, handler, store, auth, client, index, pull, api, fetch, validate, cache };
}

it('selects user and collection credentials after admission', async () => {
  const { tokens, repo, handler, store, auth, client, fetch } = fixture();
  await store.deleteToken();
  process.env.GITHUB_TOKEN = server;
  process.env.NODE_ENV = 'production';
  mode('multi');
  expect(processTokenServesUserOperations()).toBe(false);
  expect(await tokens.getUserGitHubToken()).toBeNull();
  expect(await auth.getAuthStatus()).toEqual({ isAuthenticated: false, hasToken: false });
  await expect(repo.checkPortfolioExists('alice')).rejects.toMatchObject({ reason: 'missing' });
  for (const result of [await handler.portfolioStatus('alice'), await handler.syncPortfolio(push)]) {
    expect(result.content[0].text).toContain('GitHub Authentication Required');
    expect(result.content[0].text).not.toContain('GITHUB_TOKEN');
  }
  expect(fetch).not.toHaveBeenCalled();
  await client.fetchFromGitHub(url);
  expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer ' + server });
});

it('reads the public collection outside a user context without consulting storage', async () => {
  mode('multi');
  const { tokens, store, client, fetch } = fixture();
  expect(await tokens.getPublicReadGitHubToken()).toBeNull();
  await client.fetchFromGitHub(url);
  expect(store.retrieveToken).not.toHaveBeenCalled();
  expect(fetch.mock.calls[0][1]?.headers).not.toHaveProperty('Authorization');
  expect(await tokens.getUserGitHubToken()).toBe(personal);
});

it.each(['stdio', 'web', 'off', 'single', 'local'])('uses environment then storage in %s', async name => {
  mode(name);
  const { tokens, store } = fixture();
  process.env.TEST_GITHUB_TOKEN = server;
  const both = () => Promise.all([tokens.getUserGitHubToken(), tokens.getPublicReadGitHubToken()]);
  expect(await both()).toEqual([server, server]);
  expect(store.retrieveToken).not.toHaveBeenCalled();
  process.env.GITHUB_TOKEN = 'malformed';
  expect(getActiveProcessGitHubTokenVar()).toBeNull();
  expect(await both()).toEqual([personal, personal]);
  delete process.env.GITHUB_TOKEN;
  delete process.env.TEST_GITHUB_TOKEN;
  expect(await both()).toEqual([personal, personal]);
});

it('selects each file user independently', async () => {
  const { paths } = await f.start();
  const store = new FileTokenStore(f.fileOperations, paths);
  let user = 'alice';
  const tokens = new TokenManager(store, () => user);
  await tokens.storeGitHubToken(personal);
  process.env.GITHUB_TOKEN = server;
  mode('multi');
  expect(await tokens.getUserGitHubToken()).toBe(personal);
  user = 'bob';
  expect(await tokens.getUserGitHubToken()).toBeNull();
});

describe.each(['stdio', 'single', 'multi'])('%s credentials', runtime => {
  beforeEach(() => mode(runtime));
  it.each(['production', 'test'])('handles repository status and sync in %s', async environment => {
    process.env.NODE_ENV = environment;
    for (const bound of [false, true]) {
      const { handler, api, store, fetch } = fixture(bound);
      await store.deleteToken();
      const status = async () => (await handler.portfolioStatus('alice')).content[0].text;
      expect(await status()).toContain('GitHub Authentication Required');
      expect(fetch).not.toHaveBeenCalled();
      await store.storeToken('alice', personal);
      process.env.TEST_GITHUB_TOKEN = server;
      api.status = 401;
      for (const body of [null, { message: 'rejected' }]) {
        api.body = body;
        const text = await status();
        expect(text).toContain('GitHub Authentication Required');
        if (runtime === 'multi') expect(text).not.toContain('GITHUB_TOKEN');
        else expect(text).toContain('TEST_GITHUB_TOKEN is set in the environment and is used first. If GitHub has rejected it, replace or unset it.');
      }
      if (bound) await expect(handler.syncPortfolio(push)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      else expect((await handler.syncPortfolio(push)).content[0].text).toContain(
        environment === 'production' ? 'Authentication required' : 'GitHub authentication failed');
      for (const statusCode of [403, 0]) {
        api.status = statusCode;
        expect(await status()).not.toContain('GitHub Authentication Required');
      }
      delete process.env.TEST_GITHUB_TOKEN;
      fetch.mockRestore();
    }
  });

  it('tailors GitHub authentication guidance to the credential source', async () => {
    const context = fixture();
    const { auth, client, store, api } = context;
    await store.deleteToken();
    const handler = new GitHubAuthHandler(auth, {} as any, { ensureInitialized: async () => {} } as any,
      indicator as any, f.fileOperations);
    const messages = [await handler.clearGitHubAuth(), handler['invalidTokenResponse'](),
      handler['oauthHelperLaunchFailedResponse'](new Error('offline'), null, 'client')];
    expect(messages[0].content[0].text.endsWith('\n')).toBe(false);
    expect(messages[1].content[0].text).toContain('\n\nNote: Browse');
    for (const result of messages) expect(result.content[0].text.includes('GITHUB_TOKEN')).toBe(runtime !== 'multi');
    const scopes = jest.spyOn(context.tokens, 'getRequiredScopes').mockReturnValue({
      required: ['first_scope', 'second_scope'], optional: ['optional_scope'],
    });
    const guidance = submitTool(context)['formatTokenRefreshGuidance']('submit', 'Personal Access Token');
    expect(scopes).toHaveBeenCalledWith('collection');
    expect(guidance).toContain('**Required scopes**: first_scope, second_scope');
    expect(guidance).not.toContain('optional_scope');
    expect(guidance.includes('GITHUB_TOKEN')).toBe(runtime !== 'multi');
    if (runtime === 'multi') expect(guidance).toContain('setup_github_auth');
    for (const status of [200, 403, 401]) {
      api.status = status;
      const attempt = client.fetchFromGitHub(url, status === 200);
      await expect(attempt).rejects.toThrow(runtime === 'multi' ? 'whoever runs the server' : 'GITHUB_TOKEN');
      if (runtime === 'multi') await expect(attempt).rejects.not.toThrow(/setup_github_auth|GITHUB_TOKEN/);
    }
  });
});

it('reports rejected repository reads with and without a cached index', async () => {
  const { index, api, store, validate } = fixture();
  api.status = 401;
  await expect(index.getIndex(true)).rejects.toBeInstanceOf(ElementReadError);
  api.status = 200;
  api.scopes = '';
  store.retrieveToken.mockClear();
  expect(await index.getIndex(true)).toMatchObject({ username: 'alice' });
  expect(store.retrieveToken).toHaveBeenCalledTimes(1);
  api.status = 401;
  expect(await index.getIndexReport(true)).toMatchObject({ complete: false });
  await expect(index.getIndex(true)).rejects.toBeInstanceOf(ElementReadError);
  expect(validate).not.toHaveBeenCalled();
});

function populated(handler: PortfolioHandler) {
  jest.spyOn(handler as any, 'getElementsList').mockImplementation(type =>
    Promise.resolve(type === 'personas' || type === 'skills' ? ['sample'] : []));
  return jest.spyOn(handler as any, 'loadElementByType').mockResolvedValue(element);
}

it.each([false, true])('ends a populated push on the first refusal, bound=%s', async bound => {
  process.env.NODE_ENV = 'production';
  const { handler, api, validate, fetch } = fixture(bound);
  api.scopes = 'read:user';
  const load = populated(handler);
  const visit = jest.spyOn(handler as any, 'syncPortfolioType');
  if (bound) await expect(handler.syncPortfolio(push)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  else expect((await handler.syncPortfolio(push)).content[0].text).toContain('Authentication required');
  expect(validate).toHaveBeenCalledTimes(1);
  expect(visit).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  if (bound) await expect(handler.syncPortfolio(push)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  else expect((await handler.syncPortfolio(push)).content[0].text).toContain('Too many requests');
});

it('reads without write scopes and forwards the pull credential and refresh flag', async () => {
  const { handler, pull, index, store, api, validate, repo, fetch } = fixture();
  api.scopes = 'read:user';
  const report = jest.spyOn(index, 'getIndexReport');
  expect((await handler.portfolioStatus('alice')).content[0].text).toContain('portfolio exists');
  store.retrieveToken.mockClear();
  const result = await handler.syncPortfolio({ ...push, direction: 'pull' });
  expect(result.content[0].text).toContain('Nothing to pull');
  expect(store.retrieveToken).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenCalledWith(true, personal);
  report.mockClear();
  Object.assign(pull, {
    memoryOperation: { provider: { assertOperation: jest.fn() }, operation: { manager: { isGuardedHeadUpdateEnabled: () => true } } },
    managerLookup: { managerFor: () => ({ summaryReport: async () => ({ items: [] }) }) },
    syncComparer: { compareElements: () => ({ toAdd: [], toUpdate: [], toDelete: [], toSkip: [] }) },
  });
  await pull.preflightCombinedPull({ ...push, direction: 'both' }, personal);
  expect(report).toHaveBeenCalledWith(true, personal);
  expect((await handler.syncPortfolio({ ...push, dryRun: true })).content[0].text).toContain('Dry Run');
  expect((await handler.syncPortfolio(push)).content[0].text).toContain('Sync');
  store.retrieveToken.mockClear();
  fetch.mockImplementation(async () => Response.json({ content: Buffer.from('sample').toString('base64') }));
  const empty = await new PortfolioDownloader().downloadBatch(repo, [], 'alice', 'portfolio', personal);
  expect(empty.size).toBe(0);
  const batch = await new PortfolioDownloader().downloadBatch(repo, ['skills/a.md', 'skills/b.md'], 'alice', 'portfolio', personal);
  expect(batch.size).toBe(2);
  for (const [, options] of fetch.mock.calls.slice(-2)) expect(options?.headers).toMatchObject({ Authorization: 'Bearer ' + personal });
  expect(store.retrieveToken).not.toHaveBeenCalled();
  expect(validate).not.toHaveBeenCalled();
});

it('reuses write validation from init for immediate push and repeated writes', async () => {
  jest.useFakeTimers();
  const { handler, validate, repo, fetch } = fixture();
  populated(handler);
  await handler.initPortfolio({});
  expect(validate).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(900);
  await handler.syncPortfolio(push);
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(2);
  for (let i = 0; i < 15; i++) {
    jest.advanceTimersByTime(230000);
    await repo.ensurePortfolio('alice', true);
  }
  expect(validate).toHaveBeenCalledTimes(1);
});

function submitTool({ tokens, auth, repo, cache }: ReturnType<typeof fixture>) {
  return new SubmitToPortfolioTool(cache, {
    authManager: auth, tokenManager: tokens, portfolioRepoManager: repo, portfolioIndexManager: {},
    portfolioManager: { getEffectivePortfolioDir: () => 'portfolio' },
    rateLimiter: { queueRequest: (_key: string, fn: () => unknown) => fn() },
    fileOperations: { stat: async () => ({ size: 20 }), readFile: async () => 'Sample skill content' },
  } as any);
}

it('uses one credential through submit and reuses its write validation for push', async () => {
  jest.useFakeTimers();
  const context = fixture();
  const { auth, repo, fetch, store, validate, handler } = context;
  const tool = submitTool(context);
  jest.spyOn(tool as any, 'discoverContentWithTypeDetection').mockResolvedValue({
    success: true, elementType: ElementType.SKILL, localPath: path.join('skills', 'sample.md'),
  });
  const save = jest.spyOn(repo, 'saveElement');
  expect(await auth.getAuthStatus()).not.toHaveProperty('token');
  store.retrieveToken.mockClear();
  const submit = () => tool.execute({ name: 'sample', type: ElementType.SKILL });
  expect(await submit()).toMatchObject({ success: true });
  expect(save).toHaveBeenCalledWith(expect.anything(), true, personal);
  expect(validate).toHaveBeenCalledTimes(1);
  expect(validate.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]);
  expect(store.retrieveToken).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls.every(([, options]) => new Headers(options?.headers).get('authorization') === 'Bearer ' + personal)).toBe(true);
  expect(fetch.mock.calls.filter(([input]) => String(input).includes('/contents/'))).toHaveLength(2);
  populated(handler);
  jest.advanceTimersByTime(900);
  await handler.syncPortfolio(push);
  expect(save).toHaveBeenCalledTimes(3);
  expect(validate).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(6000);
  expect(await submit()).toMatchObject({ success: true });
  expect(validate).toHaveBeenCalledTimes(2);
});

it('rechecks collection scopes after the local limit allowed a portfolio upload', async () => {
  jest.useFakeTimers();
  const context = fixture();
  const { tokens, api, fetch, validate } = context;
  await tokens.validateTokenForPortfolioWrite(server);
  api.scopes = 'gist';
  const tool = submitTool(context);
  tool.setAutoSubmitCheck(() => true);
  const issue = jest.spyOn(tool as any, 'createCollectionIssue').mockResolvedValue(null);
  jest.spyOn(tool as any, 'discoverContentWithTypeDetection').mockResolvedValue({
    success: true, elementType: ElementType.SKILL, localPath: path.join('skills', 'sample.md'),
  });
  const respond = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (input, options) => {
    if (options?.method === 'PUT') jest.advanceTimersByTime(6000);
    return respond(input, options);
  });

  const result = await tool.execute({ name: 'sample', type: ElementType.SKILL });
  expect(result.success).toBe(true);
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  await expect(validate.mock.results[1].value).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED' });
  expect(issue).not.toHaveBeenCalled();
  expect(validate.mock.calls.map(([token]) => token)).toEqual([server, personal, personal]);
  expect(result.message).toContain('Collection submission skipped');
  expect(result.message).toContain('public_repo');
});

it('validates a replacement token before the collection step', async () => {
  const context = fixture();
  const { repo, store, validate } = context;
  const tool = submitTool(context);
  jest.spyOn(tool as any, 'discoverContentWithTypeDetection').mockResolvedValue({
    success: true, elementType: ElementType.SKILL, localPath: path.join('skills', 'sample.md'),
  });
  jest.spyOn(repo, 'saveElement').mockImplementationOnce(async () => {
    await store.storeToken('alice', server);
    return repoUrl;
  });
  await tool.execute({ name: 'sample', type: ElementType.SKILL });
  expect(validate.mock.calls.map(([token]) => token)).toEqual([personal, server]);
});

it('treats a distant quota reset as a successful scope check without expiry advice', async () => {
  const context = fixture();
  context.validate.mockResolvedValueOnce({
    isValid: true, rateLimit: { remaining: 5000, resetTime: new Date(Date.now() + 86_400_000) },
  });
  await expect(submitTool(context)['validateTokenBeforeUsage'](personal)).resolves.toEqual({ isValid: true, scopesVerified: true });
});

it.each(['remove', 'clear', 'replace'])('uses current credentials after %s', async action => {
  jest.useFakeTimers();
  const { repo, tokens, auth, validate, fetch } = fixture();
  await repo.ensurePortfolio('alice', true);
  fetch.mockClear();
  if (action === 'replace') {
    await tokens.storeGitHubToken(server);
    jest.advanceTimersByTime(6000);
    await repo.ensurePortfolio('alice', true);
    expect(validate).toHaveBeenLastCalledWith(server, { required: ['public_repo'] });
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer ' + server });
  } else {
    if (action === 'clear') await auth.clearAuthentication();
    else await tokens.removeStoredToken();
    await expect(repo.ensurePortfolio('alice', true)).rejects.toMatchObject({ reason: 'missing' });
    expect(fetch).not.toHaveBeenCalled();
  }
});

it.each([
  ['repository 401', true], ['scope 403', true], ['rate limit 403', false], ['reset', true],
  ['validation 401', true], ['missing scopes', true], ['throttled', false], ['network', false],
  ['local limit', false], ['other token', false], ['store', true], ['remove', true],
] as const)('tracks confirmed write scopes after %s', async (action, cleared) => {
  jest.useFakeTimers();
  const { tokens, repo, fetch, store, validate } = fixture();
  const write = () => repo.ensurePortfolio('alice', true);
  await write();
  if (action !== 'local limit') jest.advanceTimersByTime(6000);
  if (action === 'reset') tokens.resetTokenValidationLimiter();
  else if (action === 'store') await tokens.storeGitHubToken(personal);
  else if (action === 'remove') {
    await tokens.removeStoredToken();
    await store.storeToken('alice', personal);
  } else if (action === 'other token') tokens.invalidateTokenValidation(server);
  else if (action.endsWith('403') || action === 'repository 401') {
    const message = action === 'rate limit 403' ? 'API rate limit exceeded' : 'insufficient permissions';
    fetch.mockResolvedValueOnce(Response.json({ message }, { status: action.endsWith('403') ? 403 : 401 }));
    await expect(repo.githubRequest('/user', 'GET', undefined, personal)).rejects.toMatchObject({
      code: action === 'rate limit 403' ? 'PORTFOLIO_SYNC_006' : 'PORTFOLIO_SYNC_001',
    });
  } else {
    if (action === 'network') fetch.mockRejectedValueOnce(new Error('offline'));
    if (action === 'missing scopes') fetch.mockResolvedValueOnce(Response.json({}, { headers: { 'x-oauth-scopes': 'read:user' } }));
    if (action === 'validation 401' || action === 'throttled') {
      fetch.mockResolvedValueOnce(Response.json({}, { status: action === 'throttled' ? 429 : 401 }));
    }
    const check = tokens.validateTokenScopes(personal, { required: ['public_repo'] });
    if (action === 'local limit') await expect(check).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED' });
    else expect((await check).isValid).toBe(false);
  }
  jest.advanceTimersByTime(6000);
  validate.mockClear();
  fetch.mockClear();
  await write();
  expect(validate).toHaveBeenCalledTimes(cleared ? 1 : 0);
  expect(fetch.mock.calls.filter(([input]) => String(input).endsWith('/user'))).toHaveLength(cleared ? 1 : 0);
});

it('keeps the public and user credential interfaces separate', () => {
  type Matches<A, B> = [A, B] extends [B, A] ? true : false;
  type Source<T> = T extends { tokenManager: infer S } ? S : never;
  type Lookup = Pick<UserGitHubCredentialSource, 'getUserGitHubToken'>;
  const checks: [
    Matches<ConstructorParameters<typeof GitHubClient>[2], PublicReadGitHubCredentialSource>,
    Matches<Extract<'getUserGitHubToken', keyof PublicReadGitHubCredentialSource>, never>,
    Matches<ConstructorParameters<typeof PortfolioRepoManager>[0], UserGitHubCredentialSource>,
    Matches<Source<ConstructorParameters<typeof SubmitToPortfolioTool>[1]>, UserGitHubCredentialSource>,
    Matches<Source<ConstructorParameters<typeof PortfolioSyncManager>[0]>, Lookup>,
    Matches<ConstructorParameters<typeof GitHubRateLimiter>[0], Lookup>,
    Matches<Extract<'tokenManager', keyof ConstructorParameters<typeof PortfolioPullHandler>[0]>, never>,
  ] = [true, true, true, true, true, true, true];
  expect(checks.every(Boolean)).toBe(true);
});

function syncFixture() {
  const state = fixture();
  const { tokens, index, repo, api, fetch } = state;
  api.scopes = 'read:user';
  const bulk = { upload_enabled: true, download_enabled: true, require_preview: true };
  const names = ['sample', 'another'];
  const definition = '---\nname: sample\nversion: 1.0.0\n---\nSample content';
  const owner = { findForUpdate: async () => undefined, writeDefinitionContent: jest.fn() };
  const report = jest.spyOn(index, 'getIndexReport').mockImplementation(async () => ({
    complete: true, failures: [], items: [{ totalElements: names.length, elements: new Map([[ElementType.SKILL,
      names.map(name => ({ name, path: 'skills/' + name + '.md', downloadUrl: url, lastModified: new Date() }))]]) } as any],
  }));
  const sync = new PortfolioSyncManager({
    managerLookup: { managerFor: () => owner }, tokenManager: tokens, portfolioRepoManager: repo, indexer: index,
    configManager: { getConfig: () => ({ sync: { enabled: true, bulk, individual: { require_confirmation: false },
      privacy: { scan_for_secrets: false } } }) },
    portfolioManager: { getElementPath: () => path.join(f.home, 'sample.md'), getElementDir: () => f.home },
    fileOperations: { readFile: async () => definition, listDirectory: async () => names.map(name => name + '.md') },
  } as any);
  const run = (operation: 'download' | 'upload' | 'compare' | 'list-remote', all = false, confirm = true) =>
    sync.handleSyncOperation({ operation, element_name: all ? undefined : 'sample', element_type: ElementType.SKILL, bulk: all, confirm });
  return { ...state, run, report, bulk, names, owner, fetch };
}

it.each(['list-remote', 'download', 'upload', 'compare'] as const)('reads once for %s without a scope check', async operation => {
  const { run, store, validate, fetch, report } = syncFixture();
  expect(await run(operation)).toMatchObject({ success: true });
  expect(store.retrieveToken).toHaveBeenCalledTimes(1);
  expect(validate).not.toHaveBeenCalled();
  if (operation === 'upload') expect(fetch.mock.calls.some(([, request]) => request?.method === 'PUT')).toBe(true);
  else expect(report).toHaveBeenCalledWith(false, personal);
});

it('limits logged GitHub token prefixes to four characters during an upload', async () => {
  const { run, fetch } = syncFixture();
  const logs = (['debug', 'info', 'warn', 'error'] as const).map(level =>
    jest.spyOn(logger, level).mockImplementation(() => undefined));
  expect(await run('upload')).toMatchObject({ success: true });
  const put = fetch.mock.calls.find(([, request]) => request?.method === 'PUT');
  expect(put?.[1]?.headers).toMatchObject({ Authorization: 'Bearer ' + personal });
  const entries = logs.flatMap(log => log.mock.calls);
  expect(entries.length).toBeGreaterThan(0);
  expect(JSON.stringify(entries)).not.toContain(personal.slice(0, 5));
});

it('stops a sync upload on an identity refusal', async () => {
  const { api, run, fetch, validate } = syncFixture();
  api.userStatus = 403;
  expect(await run('upload')).toMatchObject({ success: false });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('https://api.github.com/user');
  expect(validate).not.toHaveBeenCalled();
});

it.each(['download', 'upload'] as const)('reads once for executed bulk %s and observes preview and disabled paths', async operation => {
  const { run, bulk, store, names, fetch, owner } = syncFixture();
  const key = operation === 'upload' ? 'upload_enabled' : 'download_enabled';
  bulk[key] = false;
  expect((await run(operation, true)).success).toBe(false);
  expect(store.retrieveToken).not.toHaveBeenCalled();
  bulk[key] = true;
  expect(await run(operation, true, false)).toMatchObject({ data: { requiresConfirmation: true } });
  expect(store.retrieveToken).toHaveBeenCalledTimes(operation === 'upload' ? 0 : 1);
  store.retrieveToken.mockClear();
  expect(await run(operation, true)).toMatchObject({ success: true });
  expect(store.retrieveToken).toHaveBeenCalledTimes(1);
  if (operation === 'download') expect(owner.writeDefinitionContent).toHaveBeenCalledTimes(2);
  else {
    expect(fetch.mock.calls.filter(([, request]) => request?.method === 'PUT')).toHaveLength(2);
    store.retrieveToken.mockClear();
    await store.deleteToken();
    expect(await run(operation, true)).toMatchObject({ success: false, message: 'GitHub authentication required' });
    expect(store.retrieveToken).toHaveBeenCalledTimes(1);
    store.retrieveToken.mockClear();
    names.length = 0;
    expect((await run(operation, true)).success).toBe(true);
    expect(store.retrieveToken).not.toHaveBeenCalled();
  }
});

it('compares the digest after replacement through another session', async () => {
  jest.useFakeTimers();
  const { repo, store, validate, fetch } = fixture();
  await repo.ensurePortfolio('alice', true);
  const other = new TokenManager(store, () => 'alice');
  await other.storeGitHubToken(server);
  jest.advanceTimersByTime(6000);
  await repo.ensurePortfolio('alice', true);
  expect(validate).toHaveBeenCalledTimes(2);
  expect(validate).toHaveBeenLastCalledWith(server, { required: ['public_repo'] });
  expect(fetch.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ Authorization: 'Bearer ' + server });
});

it('threads the pull credential through multiple downloaded files', async () => {
  const { handler, pull, store, index, validate, fetch, api } = fixture();
  api.scopes = 'read:user';
  const actions = ['first', 'second'].map(name => ({ name, type: ElementType.SKILL, path: 'skills/' + name + '.md', action: 'add' }));
  const owner = { summaryReport: async () => ({ items: [] }), writeDefinitionContent: jest.fn() };
  Object.assign(pull, {
    managerLookup: { managerFor: () => owner },
    fixedIndex: { rebuildIndex: jest.fn() },
    syncComparer: { compareElements: () => ({ toAdd: actions, toUpdate: [], toDelete: [], toSkip: [] }) },
  });
  jest.spyOn(index, 'getIndexReport').mockResolvedValue({ complete: true, failures: [],
    items: [{ username: 'alice', repository: 'portfolio', elements: new Map(), totalElements: 2 } as any] });
  fetch.mockImplementation(async input => String(input).includes('/contents/')
    ? Response.json({ content: Buffer.from('definition').toString('base64') })
    : Response.json({ login: 'alice' }));
  const result = await handler.syncPortfolio({ ...push, direction: 'pull' });
  expect(result.content[0].text).toContain('Portfolio Pull Complete');
  expect(owner.writeDefinitionContent).toHaveBeenCalledTimes(2);
  expect(store.retrieveToken).toHaveBeenCalledTimes(2);
  expect(validate).not.toHaveBeenCalled();
  for (const [, options] of fetch.mock.calls) expect(options?.headers).toMatchObject({ Authorization: 'Bearer ' + personal });
});

it('uses a passed credential for reads and saves without consulting storage', async () => {
  const { repo, store, fetch, validate } = fixture();
  await store.deleteToken();
  await repo.saveElement(element as any, true, personal);
  await repo.checkPortfolioExists('alice', personal);
  fetch.mockResolvedValueOnce(Response.json({ content: Buffer.from('text').toString('base64') }));
  expect(await repo.getFileContent('skills/sample.md', 'alice', 'portfolio', personal)).toBe('text');
  expect(store.retrieveToken).not.toHaveBeenCalled();
  expect(validate).not.toHaveBeenCalled();
  for (const [, options] of fetch.mock.calls) expect(options?.headers).toMatchObject({ Authorization: 'Bearer ' + personal });
});

it('does not check write scopes when no listed item loads', async () => {
  const { handler, validate, fetch } = fixture();
  const load = populated(handler).mockResolvedValue(null);
  await handler.syncPortfolio(push);
  expect(load).toHaveBeenCalledTimes(2);
  expect(validate).not.toHaveBeenCalled();
  expect(fetch.mock.calls.some(([, request]) => request?.method === 'PUT')).toBe(false);
});

it('preserves validation on rate-limited responses and accepts the broader repo scope', async () => {
  jest.useFakeTimers();
  const { tokens, api, validate, repo, fetch } = fixture();
  api.scopes = 'repo';
  await repo.ensurePortfolio('alice', true);
  jest.advanceTimersByTime(6000);
  fetch.mockResolvedValueOnce(Response.json(null, { status: 403, headers: { 'retry-after': '1' } }));
  expect((await tokens.validateTokenScopes(personal, { required: ['public_repo'] })).isValid).toBe(false);
  jest.advanceTimersByTime(6000);
  await repo.ensurePortfolio('alice', true);
  expect(validate).toHaveBeenCalledTimes(2);
});

const throttles = [
  { name: '429', status: 429, headers: {}, body: null },
  { name: 'retry-after', status: 403, headers: { 'retry-after': '20' }, body: null },
  { name: 'remaining zero', status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: null },
  { name: 'mixed case', status: 403, headers: {}, body: { message: 'Secondary RATE Limit' } },
] as const;

it.each(throttles)('reports provider throttling for $name during validation', async ({ status, headers, body }) => {
  const { repo, fetch } = fixture();
  fetch.mockResolvedValueOnce(Response.json(body, { status, headers }));
  await expect(repo.ensurePortfolio('alice', true)).rejects.toMatchObject({ reason: 'rate_limited', code: 'RATE_LIMITED' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(throttles)('keeps validation on repository throttle for $name', async ({ status, headers, body }) => {
  const { repo, fetch, validate } = fixture();
  await repo.ensurePortfolio('alice', true);
  fetch.mockResolvedValueOnce(Response.json(body, { status, headers }));
  await expect(repo.githubRequest('/user', 'GET', undefined, personal)).rejects.toMatchObject({
    code: 'PORTFOLIO_SYNC_006', message: expect.stringContaining('rate limit'),
  });
  await repo.ensurePortfolio('alice', true);
  expect(validate).toHaveBeenCalledTimes(1);
});

it('reports the local limit without contacting GitHub again', async () => {
  const { repo, fetch } = fixture();
  await repo.validateWriteCredential(personal);
  fetch.mockClear();
  await expect(repo.validateWriteCredential(server)).rejects.toMatchObject({ reason: 'rate_limited', code: 'RATE_LIMITED' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([401, 403])('reports a refusal for validation status %i without throttle headers', async status => {
  const { repo, fetch, validate } = fixture();
  fetch.mockResolvedValueOnce(Response.json(null, { status }));
  await expect(repo.validateWriteCredential(personal)).rejects.toMatchObject({ reason: 'invalid', code: 'UNAUTHORIZED' });
  await expect(validate.mock.results[0].value).resolves.toMatchObject({ failure: 'refused', isValid: false });
});

it('refuses malformed credentials before any validation request', async () => {
  const { tokens, fetch } = fixture();
  expect(await tokens.validateTokenForPortfolioWrite('malformed')).toMatchObject({
    failure: 'refused', isValid: false, error: 'Invalid token format',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([503, 0, 429, 403])('stops a production push on provider failure %i', async status => {
  process.env.NODE_ENV = 'production';
  const { handler, tokens, validate, fetch } = fixture();
  const load = populated(handler);
  const check = TokenManager.prototype.validateTokenScopes.bind(tokens);
  validate.mockImplementationOnce((token, scopes) => {
    if (status === 0) fetch.mockRejectedValueOnce(new Error('offline'));
    else fetch.mockResolvedValueOnce(Response.json(null, { status, headers: { 'retry-after': '5' } }));
    return check(token, scopes);
  });
  const result = await handler.syncPortfolio(push);
  const limited = status === 429 || status === 403;
  expect(result.content[0].text).toContain(limited ? 'Too many requests' : 'GitHub could not be reached');
  expect(load).toHaveBeenCalledTimes(1);
  expect(validate).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
});

it.each([403, 503, 0])('returns false for repository lookup failure %i', async status => {
  const { repo, api } = fixture();
  api.status = status;
  expect(await repo.checkPortfolioExists('alice', personal)).toBe(false);
});

function deferValidation(fetch: ReturnType<typeof fixture>['fetch']) {
  let release!: (response: Response) => void;
  fetch.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }));
  return release;
}

it.each(['refusal', 'store', 'remove', 'reset'])('discards a late validation after %s with an empty slot', async action => {
  jest.useFakeTimers();
  const { repo, tokens, fetch, validate } = fixture();
  const release = deferValidation(fetch);
  const pending = tokens.validateTokenForPortfolioWrite(personal);
  expect(fetch).toHaveBeenCalledTimes(1);
  if (action === 'refusal') {
    fetch.mockResolvedValueOnce(Response.json(null, { status: 401 }));
    await expect(repo.checkPortfolioExists('alice', personal)).rejects.toMatchObject({ reason: 'invalid' });
  } else if (action === 'store') await tokens.storeGitHubToken(server);
  else if (action === 'remove') await tokens.removeStoredToken();
  else tokens.resetTokenValidationLimiter();
  jest.advanceTimersByTime(6000);
  fetch.mockResolvedValueOnce(Response.json(null, { status: 503 }));
  const later = tokens.validateTokenForPortfolioWrite(personal);
  release(Response.json({}, { headers: { 'x-oauth-scopes': 'public_repo' } }));
  await expect(later).resolves.toMatchObject({ failure: 'unavailable' });
  await expect(pending).resolves.toMatchObject({ isValid: true });
  jest.advanceTimersByTime(6000);
  await expect(tokens.validateTokenForPortfolioWrite(personal)).resolves.toMatchObject({ isValid: true });
  expect(validate).toHaveBeenCalledTimes(3);
});

it('uses the original credential for every save after replacement during a push', async () => {
  const { handler, store, fetch } = fixture();
  populated(handler).mockImplementation(async () => {
    await store.storeToken('alice', server);
    return element;
  });
  await handler.syncPortfolio(push);
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(2);
  for (const [, options] of fetch.mock.calls) expect(options?.headers).toMatchObject({ Authorization: 'Bearer ' + personal });
});

it.each([201, 422])('keeps the original credential after a creation response of %i', async status => {
  const { repo, store, fetch } = fixture();
  fetch.mockResolvedValueOnce(Response.json({}, { headers: { 'x-oauth-scopes': 'public_repo' } }))
    .mockResolvedValueOnce(Response.json(null, { status: 404 }))
    .mockImplementationOnce(async () => {
      await store.storeToken('alice', server);
      return Response.json({ html_url: repoUrl }, { status });
    });
  expect(await repo.ensurePortfolio('alice', true)).toEqual({ url: repoUrl, created: status === 201 });
  expect(fetch.mock.calls.length).toBeGreaterThan(3);
  for (const [, options] of fetch.mock.calls) expect(options?.headers).toMatchObject({ Authorization: 'Bearer ' + personal });
});

it.each([403, 429])('stops before upload on a throttled existing file lookup (%i)', async status => {
  const { repo, fetch } = fixture();
  fetch.mockResolvedValueOnce(Response.json({ login: 'alice' }))
    .mockResolvedValueOnce(Response.json({ message: 'API rate limit exceeded' }, { status }));
  await expect(repo.saveElement(element as any, true, personal)).rejects.toMatchObject({
    code: 'PORTFOLIO_SYNC_006',
    message: expect.stringContaining('GitHub API rate limit exceeded. Please try again later.'),
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps the repository error code for a null JSON body', async () => {
  const { repo, fetch } = fixture();
  fetch.mockResolvedValueOnce(Response.json(null, { status: 422 }));
  await expect(repo.githubRequest('/user/repos', 'POST', {}, personal)).rejects.toMatchObject({
    status: 422, code: 'PORTFOLIO_SYNC_003',
  });
});

it('does not remember a gist-only validation for portfolio writes', async () => {
  jest.useFakeTimers();
  const { tokens, validate, api } = fixture();
  api.scopes = 'gist';
  expect((await tokens.validateTokenScopes(personal, { required: ['gist'] })).isValid).toBe(true);
  jest.advanceTimersByTime(6000);
  expect(await tokens.validateTokenForPortfolioWrite(personal)).toMatchObject({ isValid: false, failure: 'refused' });
  expect(validate).toHaveBeenCalledTimes(2);
});

it('shares the first validation between overlapping writes', async () => {
  const { repo, fetch } = fixture();
  const release = deferValidation(fetch);
  const writes = Promise.all([repo.validateWriteCredential(personal), repo.validateWriteCredential(personal)]);
  release(Response.json({}, { headers: { 'x-oauth-scopes': 'public_repo' } }));
  await expect(writes).resolves.toEqual([undefined, undefined]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('shares a submit scope check with an overlapping push', async () => {
  const context = fixture();
  const { repo, fetch } = context;
  const tool = submitTool(context);
  const release = deferValidation(fetch);
  const pushCheck = repo.validateWriteCredential(personal);
  const submitCheck = tool['validateTokenBeforeUsage'](personal);
  release(Response.json({}, { headers: { 'x-oauth-scopes': 'gist' } }));
  await expect(pushCheck).rejects.toMatchObject({ reason: 'invalid' });
  await expect(submitCheck).resolves.toMatchObject({ isValid: false, error: { error: 'COLL_AUTH_002' } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('shares a failed check only while pending and releases local limit errors', async () => {
  jest.useFakeTimers();
  const { tokens, fetch } = fixture();
  const release = deferValidation(fetch);
  const check = () => tokens.validateTokenScopes(personal, tokens.getRequiredScopes('collection'));
  const pair = Promise.all([check(), check()]);
  release(Response.json(null, { status: 503 }));
  const [first, second] = await pair;
  expect(first).toMatchObject({ isValid: false, failure: 'unavailable' });
  expect(second).toEqual(first);
  await expect(check()).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED' });
  expect(fetch).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(6000);
  await expect(check()).resolves.toMatchObject({ isValid: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  await expect(check()).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED' });
});

it.each(['token', 'scopes'])('keeps overlapping checks separate for different %s', async difference => {
  const { tokens, fetch } = fixture();
  const release = deferValidation(fetch);
  const first = tokens.validateTokenForPortfolioWrite(personal);
  const other = tokens.validateTokenScopes(difference === 'token' ? server : personal, {
    required: difference === 'scopes' ? ['gist'] : ['public_repo'],
  });
  release(Response.json({}, { headers: { 'x-oauth-scopes': 'public_repo' } }));
  await expect(other).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED' });
  await expect(first).resolves.toMatchObject({ isValid: true });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('shares equivalent required scope sets regardless of order or optional scopes', async () => {
  const { tokens, fetch } = fixture();
  const release = deferValidation(fetch);
  const first = tokens.validateTokenScopes(personal, { required: ['public_repo', 'gist'] });
  const second = tokens.validateTokenScopes(personal, { required: ['gist', 'public_repo'], optional: ['user:email'] });
  release(Response.json({}, { headers: { 'x-oauth-scopes': 'public_repo,gist' } }));
  await expect(Promise.all([first, second])).resolves.toMatchObject([{ isValid: true }, { isValid: true }]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

function controlValidationTimeout() {
  jest.useFakeTimers();
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
  return function nextDeadline() {
    const controller = new AbortController();
    timeout.mockReturnValueOnce(controller.signal);
    return {
      signal: controller.signal,
      async expire() {
        expect(timeout).toHaveBeenLastCalledWith(10_000);
        await jest.advanceTimersByTimeAsync(10_000);
        controller.abort(new DOMException('Validation timed out', 'TimeoutError'));
      },
    };
  };
}

function stalledForbidden(signal: AbortSignal, headers?: HeadersInit) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { status: 403, headers });
}

it('releases all waiters at the validation deadline and retries with a new request', async () => {
  const { tokens, fetch } = fixture();
  const nextDeadline = controlValidationTimeout();
  const deadline = nextDeadline();
  fetch.mockImplementationOnce((_url, options) => new Promise<Response>((_resolve, reject) => {
    const signal = options?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const check = () => tokens.validateTokenForPortfolioWrite(personal);
  const pair = Promise.all([check(), check()]);
  expect(fetch.mock.calls[0][1]?.signal).toBe(deadline.signal);
  await deadline.expire();
  const [first, second] = await pair;
  expect(first).toMatchObject({ isValid: false, failure: 'unavailable', error: expect.stringMatching(/^Validation error: /) });
  expect(second).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(check()).resolves.toMatchObject({ isValid: true });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('reports Retry-After without reading a stalled 403 body', async () => {
  const { tokens, fetch } = fixture();
  const nextDeadline = controlValidationTimeout();
  const deadline = nextDeadline();
  const response = stalledForbidden(deadline.signal, { 'retry-after': '30' });
  fetch.mockResolvedValueOnce(response);
  const pending = tokens.validateTokenForPortfolioWrite(personal);
  await jest.advanceTimersByTimeAsync(0);
  expect(response.bodyUsed).toBe(false);
  await expect(pending).resolves.toMatchObject({ failure: 'rate_limited' });
  await response.body?.cancel();
});

it('preserves the remembered write check when a stalled 403 body reaches the validation deadline', async () => {
  const { tokens, fetch } = fixture();
  const nextDeadline = controlValidationTimeout();
  await tokens.validateTokenForPortfolioWrite(personal);
  jest.advanceTimersByTime(6000);
  const deadline = nextDeadline();
  const generation = tokens['validationGeneration'];
  const response = stalledForbidden(deadline.signal);
  fetch.mockResolvedValueOnce(response);
  const pending = tokens.validateTokenScopes(personal, tokens.getRequiredScopes('collection'));
  await jest.advanceTimersByTimeAsync(0);
  expect(response.bodyUsed).toBe(true);
  expect(fetch.mock.calls[1][1]?.signal).toBe(deadline.signal);
  await deadline.expire();
  await expect(pending).resolves.toMatchObject({
    isValid: false, failure: 'unavailable', error: expect.stringMatching(/^Validation error: /),
  });
  expect(tokens['validationGeneration']).toBe(generation);
  await expect(tokens.validateTokenForPortfolioWrite(personal)).resolves.toMatchObject({ isValid: true });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['', 'Forbidden'])('keeps a completed non-JSON 403 as a refusal (%s)', async body => {
  const { tokens, fetch } = fixture();
  fetch.mockResolvedValueOnce(new Response(body, { status: 403 }));
  await expect(tokens.validateTokenForPortfolioWrite(personal)).resolves.toMatchObject({ failure: 'refused' });
});

it('stops a bound push on a refused upload after an earlier save', async () => {
  process.env.NODE_ENV = 'production';
  const { handler, uploads } = uploadFixture(401, 2, true);
  await expect(handler.syncPortfolio(push)).rejects.toMatchObject({
    message: '[PORTFOLIO_SYNC_001] GitHub authentication failed. Please re-authenticate.: GitHub authentication failed. Please check your token.',
  });
  expect(uploads).toEqual(['/repos/alice/portfolio/contents/skills/first.md', '/repos/alice/portfolio/contents/skills/second.md']);
});

function uploadFixture(status: number, position: number, bound = false) {
  const { handler, fetch, pull } = fixture(bound);
  const list = jest.spyOn(handler as any, 'getElementsList').mockImplementation(type =>
    Promise.resolve(type === 'skills' ? ['first', 'second', 'third'] : []));
  jest.spyOn(handler as any, 'loadElementByType').mockImplementation(name =>
    Promise.resolve({ ...element, metadata: { name } }));
  const visit = jest.spyOn(handler as any, 'syncPortfolioType');
  const respond = fetch.getMockImplementation()!;
  const uploads: string[] = [];
  fetch.mockImplementation(async (input, options) => {
    if (options?.method === 'PUT') {
      uploads.push(new URL(String(input)).pathname);
      if (uploads.length === position) return Response.json(null, { status });
    }
    return respond(input, options);
  });
  return { handler, uploads, list, visit, pull };
}

it.each([
  { direction: 'push', runtime: 'stdio', configured: false, hint: '' },
  { direction: 'both', runtime: 'stdio', configured: false, hint: '' },
  { direction: 'push', runtime: 'stdio', configured: true,
    hint: '\nGITHUB_TOKEN is set in the environment and is used first. If GitHub has rejected it, replace or unset it.' },
  { direction: 'push', runtime: 'multi', configured: true, hint: '' },
])('stops $direction when upload two returns 401 in $runtime with process token=$configured', async ({ direction, runtime, configured, hint }) => {
  if (configured) process.env.GITHUB_TOKEN = server;
  mode(runtime);
  const { handler, uploads, list, visit, pull } = uploadFixture(401, 2);
  const executePull = jest.spyOn(pull, 'executePull');
  const result = await handler.syncPortfolio({ ...push, direction });
  expect(uploads.map(url => path.posix.basename(url))).toEqual(['first.md', 'second.md']);
  expect(visit).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenCalledTimes(5);
  expect(executePull).not.toHaveBeenCalled();
  expect(result.content[0].text).toBe(`🔄 **Syncing Portfolio...**

📊 **Calculating sync scope...**

🎯 **Ready to sync 3 elements:**
  ⚪ personas: 0 elements
  ✅ skills: 3 elements
  ⚪ templates: 0 elements
  ⚪ agents: 0 elements

🚀 **Starting sync process...**

⏩ **Skipping personas** (no elements found)
📁 **Processing skills** (3 elements):
  [1/3] 🔄 Syncing "first"... ✅
  [2/3] 🔄 Syncing "second"... ❌

🛑 **Sync stopped** — 1/3 elements synced.
GitHub refused the token. Run \`{ operation: "setup_github_auth" }\` to sign in again.${hint}`);
});

it('reports zero saves when the first upload returns 401', async () => {
  const { handler, uploads } = uploadFixture(401, 1);
  const result = await handler.syncPortfolio(push);
  expect(uploads.map(url => path.posix.basename(url))).toEqual(['first.md']);
  expect(result.content[0].text).toContain('0/3 elements synced');
  expect(result.content[0].text).toContain('setup_github_auth');
});

it.each([403, 429, 500])('records a %i for the second element and continues uploading', async status => {
  const { handler, uploads } = uploadFixture(status, 2);
  const result = await handler.syncPortfolio(push);
  expect(uploads.map(url => path.posix.basename(url))).toEqual(['first.md', 'second.md', 'third.md']);
  expect(result.content[0].text).toContain('Syncing "second"... ❌');
  expect(result.content[0].text).toContain('2/3 elements synced');
  if (status === 403) expect(result.content[0].text).toContain('PORTFOLIO_SYNC_001');
});

it('shows only the saved count if new files exceed the initial total before a 401', async () => {
  const { handler, uploads, list } = uploadFixture(401, 3);
  list.mockResolvedValueOnce([]).mockResolvedValueOnce(['first']);
  const result = await handler.syncPortfolio(push);
  expect(uploads.map(url => path.posix.basename(url))).toEqual(['first.md', 'second.md', 'third.md']);
  expect(result.content[0].text).toContain('**Sync stopped** — 2 elements synced.');
  expect(result.content[0].text).not.toContain('2/1 elements synced');
});
