import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, access, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { httpLayoutFixture } from '../../helpers/httpLayoutFixture.js';
import { logger } from '../../../src/utils/logger.js';
import { env } from '../../../src/config/env.js';
import { _resetTransportAdmissions, getSharedPortfolio, hasHttpRuntimeAdmitted } from '../../../src/config/transport.js';
import { admitHttpRuntime, FlatLayoutUnavailableError } from '../../../src/server/RuntimeAdmission.js';
import { ElementManagerServiceRegistrar } from '../../../src/di/registrars/ElementManagerServiceRegistrar.js';
import type { PortfolioManager } from '../../../src/portfolio/PortfolioManager.js';
import type { PathService } from '../../../src/paths/PathService.js';
import { PathsServiceRegistrar } from '../../../src/di/registrars/PathsServiceRegistrar.js';
import { createStreamableHttpRuntime } from '../../../src/server/StreamableHttpServer.js';
import { LegacyDetectingPathResolver, MIGRATION_MARKER_FILENAME } from '../../../src/paths/LegacyDetectingPathResolver.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { bootstrapWebContainer, startStreamableHttpServer } from '../../../src/index.js';

let f: Awaited<ReturnType<typeof httpLayoutFixture>>;
const runtimeOptions = { host: '127.0.0.1', port: 0, sessionPoolSize: 0, sessionIdleTimeoutMs: 0, rateLimitMaxRequests: 0, registerSignalHandlers: false };
beforeEach(async () => { f = await httpLayoutFixture(); });
afterEach(async () => { jest.restoreAllMocks(); await f.dispose(); });

describe('HTTP layout admission', () => {
  describe.each(['flat', 'override', 'per-user'])('local credentials on %s', layout => {
    beforeEach(async () => {
      if (layout === 'flat') await mkdir(f.legacy);
      if (layout === 'override') {
        await mkdir(f.legacy);
        await writeFile(path.join(f.legacy, MIGRATION_MARKER_FILENAME), '');
        process.env.DOLLHOUSE_PORTFOLIO_DIR = path.join(f.home, 'shared');
      }
      Object.assign(env, { DOLLHOUSE_AUTH_ENABLED: true, DOLLHOUSE_AUTH_PROVIDER: 'local', DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING: true });
      await f.start();
    });

    const token = 'ghp_exampleProcessCredential';
    it.each([
      { active: 'GITHUB_TOKEN', second: '' }, { active: 'TEST_GITHUB_TOKEN', second: '' },
      { active: 'GITHUB_TEST_TOKEN', second: '' },
      { active: 'GITHUB_TOKEN', second: 'TEST_GITHUB_TOKEN' },
    ])('warns once for $active with fallback $second', ({ active, second }) => {
      process.env[active] = token;
      if (second) process.env[second] = 'gho_otherCredential';
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      admitHttpRuntime();
      admitHttpRuntime();
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain(layout === 'per-user' ? 'with ' + active + ' set' : active + ' is also set');
      expect(message).not.toMatch(/ghp_|gho_|exampleProcessCredential|otherCredential/);
      expect(message).toContain('unset all three variables GITHUB_TOKEN, TEST_GITHUB_TOKEN and GITHUB_TEST_TOKEN');
      expect(message).toContain('setup_github_auth');
      if (layout === 'per-user') return;
      expect(message).toContain('Both fixes');
      const remedy = layout === 'flat' ? 'use database storage or a per-user file layout' : 'unset DOLLHOUSE_PORTFOLIO_DIR';
      expect(message).toContain(remedy);
      expect(message.indexOf(remedy)).toBeLessThan(message.indexOf('unset all'));
      expect(message.indexOf('unset all')).toBeLessThan(message.indexOf('setup_github_auth'));
    });

    it.each(['none', 'TEST_GITHUB_TOKEN', 'GITHUB_TEST_TOKEN'])('ignores malformed first value with fallback %s', alias => {
      process.env.GITHUB_TOKEN = 'malformed';
      if (alias !== 'none') process.env[alias] = token;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      admitHttpRuntime();
      expect(warn).toHaveBeenCalledTimes(layout === 'per-user' ? 0 : 1);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/GITHUB_TOKEN|GITHUB_TEST_TOKEN|setup_github_auth|malformed|ghp_/);
    });

    it('honors the local warning setting with a process token', () => {
      process.env.GITHUB_TOKEN = token;
      env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING = false;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      admitHttpRuntime();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it.each([
    { name: 'local sign-in', flat: true, enabled: true, warning: true, provider: 'local', count: 1 },
    { name: 'warning disabled', flat: true, enabled: true, warning: false, provider: 'local', count: 0 },
    { name: 'sign-in disabled', flat: true, enabled: false, warning: true, provider: 'local', count: 0 },
    { name: 'per-user layout', flat: false, enabled: true, warning: true, provider: 'local', count: 0 },
    { name: 'embedded single-user', flat: true, enabled: true, warning: true, provider: 'embedded', count: 0 },
    { name: 'refused multi-user', flat: true, enabled: true, warning: true, provider: 'oidc', count: 0 },
  ] as const)('checks the local layout warning for $name', async ({ flat, enabled, warning, provider, count }) => {
    if (flat) await mkdir(f.legacy);
    env.DOLLHOUSE_AUTH_PROVIDER = provider;
    env.DOLLHOUSE_AUTH_ENABLED = enabled;
    env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING = warning;
    env.DOLLHOUSE_AUTH_METHODS = ['trivial-consent'];
    await f.start();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    if (provider === 'oidc') {
      expect(() => admitHttpRuntime()).toThrow(FlatLayoutUnavailableError);
    } else {
      admitHttpRuntime();
      expect(hasHttpRuntimeAdmitted()).toBe(true);
      expect(warn).toHaveBeenCalledTimes(count);
      admitHttpRuntime();
    }
    expect(warn).toHaveBeenCalledTimes(count);
    if (count) expect(warn).toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING=false'));
  });

  it.each(['stdio', 'web', 'streamable-http'] as const)('checks layout and sign-in in %s mode', async mode => {
    for (const flat of [false, true]) for (const signIn of ['off', 'single', 'multi'] as const) {
      _resetTransportAdmissions();
      process.env.DOLLHOUSE_HOME_DIR = path.join(f.home, `${mode}-${flat}-${signIn}`);
      if (flat) await mkdir(path.join(process.env.DOLLHOUSE_HOME_DIR, '.dollhouse'), { recursive: true });
      process.argv = ['node', 'fixture', ...(mode === 'web' ? ['--web'] : [])];
      env.DOLLHOUSE_TRANSPORT = mode === 'web' ? 'streamable-http' : mode;
      env.DOLLHOUSE_AUTH_ENABLED = signIn !== 'off'; env.DOLLHOUSE_AUTH_METHODS = [signIn === 'single' ? 'trivial-consent' : 'github'];
      const instance = f.container();
      const starting = new PathsServiceRegistrar().bootstrapAndRegister(instance);
      if (flat && mode === 'streamable-http' && signIn === 'multi') {
        await expect(starting).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
        expect(instance.hasRegistration('PathService')).toBe(false);
        await expect(access(path.join(process.env.DOLLHOUSE_HOME_DIR, 'DollhouseMCP'))).rejects.toThrow();
      } else { await starting; expect(instance.hasRegistration('PathService')).toBe(true); }
    }
  });

  it.each([false, true])('retains a detected flat container across a second container (flat first: %s)', async flatFirst => {
    env.DOLLHOUSE_AUTH_ENABLED = true;
    const flatHome = path.join(f.home, 'flat'); await mkdir(path.join(flatHome, '.dollhouse'), { recursive: true });
    for (const home of flatFirst ? [flatHome, path.join(f.home, 'fresh')] : [path.join(f.home, 'fresh'), flatHome]) {
      process.env.DOLLHOUSE_HOME_DIR = home; await f.start();
    }
    expect(getSharedPortfolio()?.anchor).toBe(path.join(flatHome, '.dollhouse'));
    await expect(createStreamableHttpRuntime(async () => { throw new Error('No session'); }, runtimeOptions)).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
    expect(hasHttpRuntimeAdmitted()).toBe(false);
  });

  it('refuses a programmatic wrapper after a flat container prepared under stdio argv', async () => {
    await mkdir(f.legacy); env.DOLLHOUSE_AUTH_ENABLED = true; await f.start();
    await expect(startStreamableHttpServer(runtimeOptions)).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
    expect(hasHttpRuntimeAdmitted()).toBe(false);
  });

  it('refuses a wrapper without a supplied container before any listener', async () => {
    await mkdir(f.legacy); env.DOLLHOUSE_AUTH_ENABLED = true;
    await expect(startStreamableHttpServer(runtimeOptions)).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
  });

  it('refuses late flat preparation after direct HTTP admission and rechecks before the admitted return', async () => {
    await mkdir(f.legacy); env.DOLLHOUSE_AUTH_ENABLED = true;
    const attach = jest.fn<() => Promise<never>>();
    const runtime = await createStreamableHttpRuntime(attach, runtimeOptions);
    try {
      expect(hasHttpRuntimeAdmitted()).toBe(true);
      await expect(f.start()).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
      expect(() => admitHttpRuntime()).toThrow(FlatLayoutUnavailableError);
      expect(attach).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  it('reports the detected directory and distinguishes a fresh home from an empty legacy directory', async () => {
    env.DOLLHOUSE_AUTH_ENABLED = true; env.DOLLHOUSE_TRANSPORT = 'streamable-http'; await mkdir(f.legacy);
    const starting = f.start();
    await expect(starting).rejects.toMatchObject({
      code: 'FLAT_LAYOUT_UNAVAILABLE', anchor: f.legacy, message: expect.stringContaining(f.legacy),
    });
    await expect(starting).rejects.toThrow('Everyone who signs in would share one portfolio, stored GitHub token and state.');
    await expect(starting).rejects.toThrow('DOLLHOUSE_AUTH_PROVIDER=embedded, DOLLHOUSE_AUTH_METHODS=github');
    await expect(starting).rejects.not.toThrow('--web');
    await expect(starting).rejects.toThrow('Unset or repoint every DOLLHOUSE_*_DIR override that points into the old directory');
    await expect(starting).rejects.toThrow('A fresh home with old overrides cleared or a new database starts with no portfolio elements.');
    await expect(starting).rejects.toThrow('section "HTTP storage layout"');
    _resetTransportAdmissions(); process.env.DOLLHOUSE_HOME_DIR = path.join(f.home, 'new-home');
    await expect(f.start()).resolves.toBeDefined();
  });
});

it.each(['flat', 'override'])('refuses the real HTTP boot before console or transport startup (%s)', async layout => {
  await mkdir(f.legacy);
  if (layout === 'override') {
    await writeFile(path.join(f.legacy, MIGRATION_MARKER_FILENAME), '');
    process.env.DOLLHOUSE_PORTFOLIO_DIR = path.join(f.legacy, 'other');
  }
  const execute = promisify(execFile);
  const result = await execute(process.execPath, ['--import', 'tsx', path.resolve('src/index.ts'), '--http'], {
    timeout: 30000,
    env: { ...process.env, HOME: f.home, USERPROFILE: f.home, DOLLHOUSE_HOME_DIR: f.home,
      DOLLHOUSE_STORAGE_BACKEND: 'file', DOLLHOUSE_DATABASE_MEMORY_GUARDED: 'false',
      DOLLHOUSE_AUTH_ENABLED: 'true', DOLLHOUSE_AUTH_PROVIDER: 'embedded', DOLLHOUSE_AUTH_METHODS: 'github',
      DOLLHOUSE_WEB_CONSOLE_API_V1_ENABLED: 'false', DOLLHOUSE_TRANSPORT: 'streamable-http',
      DOLLHOUSE_HTTP_PORT: '0', DOLLHOUSE_HTTP_WEB_CONSOLE: 'true', TEST_MODE: 'true' },
  }).then(value => ({ ...value, code: 0 }), (error: { code: number; stdout: string; stderr: string }) => error);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(layout === 'flat'
    ? `Flat layout detected at ${f.legacy}`
    : `DOLLHOUSE_PORTFOLIO_DIR=${path.join(f.legacy, 'other')} does not match the per-user layout at ${f.legacy}`);
  expect(result.stderr).toContain('Configure DOLLHOUSE_DATABASE_URL first');
  expect(result.stderr).not.toContain('Management console at');
  expect(result.stderr).not.toContain('Streamable HTTP server listening');
}, 40000);

it('cannot prepare a session after a direct caller binds HTTP before detecting a flat container', async () => {
  await mkdir(f.legacy); env.DOLLHOUSE_AUTH_ENABLED = true;
  const attach = jest.fn(async () => { await f.start(); return { contextSessionId: 'unprepared', dispose: async () => {} }; });
  const runtime = await createStreamableHttpRuntime(attach, runtimeOptions);
  try {
    const response = await fetch(runtime.url, { method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'layout-test', version: '1' },
    } }) });
    await response.text();
    expect(response.status).toBe(500);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    expect(attach).toHaveBeenCalledTimes(1);
  } finally { await runtime.close(); }
});

function explicitWeb(state: boolean) {
  process.argv = ['node', 'fixture', '--web'];
  env.DOLLHOUSE_AUTH_ENABLED = true;
  process.env.DOLLHOUSE_HOME_DIR = path.join(f.home, 'home');
  const portfolio = path.join(f.home, 'selected');
  process.env.DOLLHOUSE_PORTFOLIO_DIR = portfolio;
  const legacy = path.join(process.env.DOLLHOUSE_HOME_DIR, '.dollhouse');
  const anchor = state ? path.join(f.home, 'state') : legacy;
  if (state) process.env.DOLLHOUSE_STATE_DIR = anchor;
  return { portfolio, legacy, anchor };
}

it.each([false, true])('records an explicit web portfolio before HTTP admission (state override: %s)', async state => {
  const selected = explicitWeb(state);
  const detect = jest.spyOn(LegacyDetectingPathResolver, 'detect');
  const { paths, portfolio } = await f.start();
  expect(detect).not.toHaveBeenCalled();
  await expect(access(selected.legacy)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(getSharedPortfolio()?.anchor).toBe(selected.anchor);
  expect(paths.getUserStateDir('alice')).toBe(state ? selected.anchor : path.join(selected.anchor, 'state'));
  expect(paths.getUserAuthDir('alice')).toBe(path.join(selected.anchor, '.auth'));
  expect(paths.getUserSecurityDir('alice')).toBe(path.join(selected.anchor, 'security'));
  expect(paths.getUserBackupsDir('alice')).toBe(path.join(selected.portfolio, '.backups'));
  await f.run('alice', async () => {
    expect(portfolio.getElementDir(ElementType.SKILL)).toBe(path.join(selected.portfolio, 'skills'));
    expect(portfolio.getEffectivePortfolioDir()).toBe(selected.portfolio);
  });
  await expect(startStreamableHttpServer(runtimeOptions)).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
  await expect(createStreamableHttpRuntime(jest.fn<() => Promise<never>>(), runtimeOptions))
    .rejects.toMatchObject({ anchor: selected.anchor, message: expect.stringContaining('without --web or its DOLLHOUSE_PORTFOLIO_DIR') });
  expect(hasHttpRuntimeAdmitted()).toBe(false);
});

it.each([false, true])('surfaces late web layout refusal after HTTP admission (explicit: %s)', async explicit => {
  process.argv = ['node', 'fixture', '--web'];
  env.DOLLHOUSE_AUTH_ENABLED = true;
  if (explicit) explicitWeb(true);
  else await mkdir(f.legacy);
  const runtime = await createStreamableHttpRuntime(jest.fn<() => Promise<never>>(), runtimeOptions);
  try {
    const instance = f.container();
    await expect(new PathsServiceRegistrar().bootstrapAndRegister(instance)).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
    expect(instance.hasRegistration('PathService')).toBe(false);
    expect(() => admitHttpRuntime()).toThrow(FlatLayoutUnavailableError);
    await expect(bootstrapWebContainer()).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
  } finally {
    await runtime.close();
  }
});

describe.each(['fresh', 'migrated'])('%s portfolio settings', layout => {
  it('keeps the approved base until the manager is resolved', async () => {
    if (layout === 'migrated') {
      await mkdir(f.legacy);
      await writeFile(path.join(f.legacy, MIGRATION_MARKER_FILENAME), '');
    }
    env.DOLLHOUSE_AUTH_ENABLED = true;
    env.DOLLHOUSE_TRANSPORT = 'streamable-http';
    const instance = f.container();
    instance.register('FileOperationsService', () => f.fileOperations);
    await new PathsServiceRegistrar().bootstrapAndRegister(instance);
    new ElementManagerServiceRegistrar().register(instance);
    process.env.DOLLHOUSE_PORTFOLIO_DIR = path.join(f.home, 'later');
    process.env.DOLLHOUSE_STATE_DIR = path.join(f.home, 'new-state');
    const manager = instance.resolve<PortfolioManager>('PortfolioManager');
    const paths = instance.resolve<PathService>('PathService');
    admitHttpRuntime();
    const skills = (user: string) => f.run(user, async () => manager.getElementDir(ElementType.SKILL));
    expect(await skills('alice')).not.toBe(await skills('bob'));
    expect(manager.getBaseDir()).toBe(paths.resolveDataDir('portfolio-root'));
    expect(paths.resolveDataDir('state')).toBe(process.env.DOLLHOUSE_STATE_DIR);
  });

  it.each([
    { setting: 'blank', value: () => '   ' },
    { setting: 'leading', value: (base: string) => `  ${base}` },
    { setting: 'padded', value: (base: string) => `  ${base}  ` },
    { setting: 'trailing', value: (base: string) => `${base}  ` },
  ])('admits a $setting override with isolated element paths', async ({ value }) => {
    const migrated = layout === 'migrated';
    if (migrated) {
      await mkdir(f.legacy);
      await writeFile(path.join(f.legacy, MIGRATION_MARKER_FILENAME), '');
    }
    const base = migrated ? path.join(f.legacy, 'portfolio') : path.join(f.home, 'DollhouseMCP');
    process.env.DOLLHOUSE_PORTFOLIO_DIR = value(base);
    env.DOLLHOUSE_AUTH_ENABLED = true;
    env.DOLLHOUSE_TRANSPORT = 'streamable-http';
    const { portfolio, paths } = await f.start();
    expect(portfolio.getBaseDir()).toBe(paths.resolveDataDir('portfolio-root'));
    expect(() => admitHttpRuntime()).not.toThrow();
    const skills = (user: string) => f.run(user, async () => portfolio.getElementDir(ElementType.SKILL));
    expect(await skills('alice')).not.toBe(await skills('bob'));
  });
});

describe('migrated file portfolios', () => {
  beforeEach(async () => {
    await mkdir(f.legacy);
    await writeFile(path.join(f.legacy, MIGRATION_MARKER_FILENAME), '');
    process.env.DOLLHOUSE_PORTFOLIO_DIR = path.join(f.home, 'selected');
    env.DOLLHOUSE_AUTH_ENABLED = true;
  });

  it('records the resolved path when refusing a padded unrelated portfolio', async () => {
    const portfolio = path.join(f.home, 'selected');
    process.env.DOLLHOUSE_PORTFOLIO_DIR = `  ${portfolio}  `;
    env.DOLLHOUSE_TRANSPORT = 'streamable-http';
    await expect(f.start()).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
    expect(getSharedPortfolio()).toEqual({ kind: 'override', anchor: f.legacy, portfolio });
  });

  it.each(['/etc/portfolio', '/sys/portfolio', '/home/user/../portfolio'])('rejects an unsafe override %s', async directory => {
    process.env.DOLLHOUSE_PORTFOLIO_DIR = directory;
    await expect(f.start()).rejects.toThrow('DOLLHOUSE_PORTFOLIO_DIR contains suspicious path segments');
  });

  it('rejects a padded relative path', async () => {
    process.env.DOLLHOUSE_PORTFOLIO_DIR = '  relative/path  ';
    env.DOLLHOUSE_TRANSPORT = 'streamable-http';
    await expect(f.start()).rejects.toThrow('DOLLHOUSE_PORTFOLIO_DIR must be an absolute path, got relative/path');
  });

  it('refuses HTTP after two sessions resolve to the same override', async () => {
    const { portfolio, paths } = await f.start();
    const directories = [];
    for (const user of ['alice', 'bob']) {
      directories.push(await f.run(user, async () => portfolio.getElementDir(ElementType.SKILL)));
    }
    expect(directories).toEqual(Array(2).fill(path.join(f.home, 'selected', 'skills')));
    expect(paths.getUserAuthDir('alice')).not.toBe(paths.getUserAuthDir('bob'));
    expect(paths.getUserStateDir('alice')).not.toBe(paths.getUserStateDir('bob'));
    expect(() => admitHttpRuntime()).toThrow(FlatLayoutUnavailableError);
    expect(hasHttpRuntimeAdmitted()).toBe(false);
  });

  it.each([false, true])('refuses late preparation of a shared override (alias: %s)', async alias => {
    if (alias) {
      const child = path.join(f.legacy, 'portfolio');
      await mkdir(child);
      await symlink(child, path.join(f.home, 'selected'), 'junction');
    }
    admitHttpRuntime();
    const instance = f.container();
    await expect(new PathsServiceRegistrar().bootstrapAndRegister(instance)).rejects.toBeInstanceOf(FlatLayoutUnavailableError);
    expect(instance.hasRegistration('PathService')).toBe(false);
    expect(() => admitHttpRuntime()).toThrow(FlatLayoutUnavailableError);
  });

  it.each([false, true])('explains the shared override on HTTP admission (web argv: %s)', async web => {
    env.DOLLHOUSE_AUTH_METHODS = ['local-password', 'unrecognized-private-value'];
    await f.start();
    if (web) process.argv = ['node', 'fixture', '--web'];
    const starting = startStreamableHttpServer(runtimeOptions);
    await expect(starting).rejects.toMatchObject({
      code: 'FLAT_LAYOUT_UNAVAILABLE', anchor: f.legacy,
      message: expect.stringContaining('Everyone who signs in would share one portfolio.'),
    });
    await expect(starting).rejects.toThrow(`DOLLHOUSE_PORTFOLIO_DIR=${path.join(f.home, 'selected')}`);
    await expect(starting).rejects.toThrow(path.join(f.legacy, 'portfolio'));
    await expect(starting).rejects.toThrow('DOLLHOUSE_AUTH_METHODS=local-password');
    await expect(starting).rejects.toThrow('A new database starts with no portfolio elements. Files stay in place.');
    await expect(starting).rejects.toThrow('This does not move or import elements. Each user will see only their own portfolio.');
    await expect(starting).rejects.toThrow('section "HTTP storage layout"');
    await expect(starting).rejects.not.toThrow(/GitHub token|unrecognized-private-value/);
    if (web) await expect(starting).rejects.toThrow('without --web');
    else await expect(starting).rejects.not.toThrow('--web');
  });

  it('retains the first shared portfolio when another container selects flat storage', async () => {
    await f.start();
    process.argv = ['node', 'fixture', '--web'];
    await f.start();
    expect(getSharedPortfolio()).toEqual({ kind: 'override', anchor: f.legacy, portfolio: path.join(f.home, 'selected') });
  });

  it('warns local users once about the portfolio alone', async () => {
    env.DOLLHOUSE_AUTH_PROVIDER = 'local';
    env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING = true;
    await f.start();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    admitHttpRuntime();
    admitHttpRuntime();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('shared DOLLHOUSE_PORTFOLIO_DIR'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unset DOLLHOUSE_PORTFOLIO_DIR'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/GitHub token|state/));
  });

  it.each(['default', 'root', 'child', 'database', 'disabled', 'single'] as const)('admits HTTP with %s configuration', async mode => {
    env.DOLLHOUSE_TRANSPORT = 'streamable-http';
    if (mode === 'default') delete process.env.DOLLHOUSE_PORTFOLIO_DIR;
    if (mode === 'root') process.env.DOLLHOUSE_PORTFOLIO_DIR = f.legacy;
    if (mode === 'child') process.env.DOLLHOUSE_PORTFOLIO_DIR = path.join(f.legacy, 'portfolio');
    if (mode === 'database') env.DOLLHOUSE_STORAGE_BACKEND = 'database';
    if (mode === 'disabled') env.DOLLHOUSE_AUTH_ENABLED = false;
    if (mode === 'single') env.DOLLHOUSE_AUTH_METHODS = ['trivial-consent'];
    await f.start();
    admitHttpRuntime();
    expect(hasHttpRuntimeAdmitted()).toBe(true);
  });
});
