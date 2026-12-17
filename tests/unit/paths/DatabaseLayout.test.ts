import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { rename, mkdir, writeFile, readFile, readdir, access, symlink } from 'node:fs/promises';
import path from 'node:path';
import { httpLayoutFixture } from '../../helpers/httpLayoutFixture.js';
import { LegacyDetectingPathResolver, MIGRATION_MARKER_FILENAME, PORTFOLIO_LAYOUT_MARKER_FILENAME } from '../../../src/paths/LegacyDetectingPathResolver.js';
import { logger } from '../../../src/utils/logger.js';
import { env } from '../../../src/config/env.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { _resetTransportAdmissions } from '../../../src/config/transport.js';
import { GitHubAuthHandler } from '../../../src/handlers/GitHubAuthHandler.js';
import type { DeviceCodeResponse } from '../../../src/auth/GitHubAuthManager.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { SubmitToPortfolioTool } from '../../../src/tools/portfolio/submitToPortfolioTool.js';
import type { PortfolioManager } from '../../../src/portfolio/PortfolioManager.js';

let f: Awaited<ReturnType<typeof httpLayoutFixture>>;
beforeEach(async () => { f = await httpLayoutFixture(); });
afterEach(async () => { jest.restoreAllMocks(); await f.dispose(); });
async function put(filename: string, value = 'fixture') { await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, value); }
function normalize(portfolio: PortfolioManager, filename: string): string {
  return (SubmitToPortfolioTool.prototype as unknown as { normalizeWithinPortfolio(this: { portfolioManager: PortfolioManager }, filename: string): string }).normalizeWithinPortfolio.call({ portfolioManager: portfolio }, filename);
}

describe('database layout detection', () => {
  it.each(['empty', 'elements', 'older-defaults'])('selects per-user on a legacy anchor containing %s without writing it', async content => {
    await mkdir(f.legacy);
    if (content !== 'empty') await put(path.join(f.legacy, 'portfolio', 'personas', 'default.md'), content);
    for (const databaseStorage of [false, true]) {
      const resolver = await LegacyDetectingPathResolver.detect({ legacyRoot: f.legacy, portfolioRoot: path.join(f.home, 'DollhouseMCP'), databaseStorage });
      expect(resolver.getLayout()).toBe(databaseStorage ? 'per-user' : 'flat');
      expect(resolver.getDecisionReason()).toBe(databaseStorage ? 'database' : 'legacy');
      expect(resolver.getAnchorRoot()).toBe(f.legacy);
      await resolver.persistLayoutDecision();
    }
    expect(await readdir(f.legacy)).toEqual(content === 'empty' ? [] : ['portfolio']);
  });

  it.each(['recorded', 'fresh', 'migrated', 'recovered'] as const)('preserves the %s decision on both backends', async reason => {
    const root = path.join(f.home, 'DollhouseMCP');
    if (reason !== 'fresh') await mkdir(f.legacy);
    if (reason === 'recorded') await put(path.join(root, PORTFOLIO_LAYOUT_MARKER_FILENAME));
    if (reason === 'migrated') await put(path.join(f.legacy, MIGRATION_MARKER_FILENAME));
    if (reason === 'recovered') await put(path.join(root, 'users', 'alice', 'portfolio', 'skills', 'custom.md'));
    for (const databaseStorage of [false, true]) {
      const r = await LegacyDetectingPathResolver.detect({ legacyRoot: f.legacy, portfolioRoot: root, databaseStorage });
      expect(r.getLayout()).toBe('per-user'); expect(r.getDecisionReason()).toBe(reason);
      expect(r.getAnchorRoot()).toBe(reason === 'migrated' ? f.legacy : root);
    }
  });

  it.each(['hosted', 'preview'])('keeps the %s override across two database starts', async shape => {
    await put(path.join(f.legacy, 'portfolio', 'skills', 'local.md'));
    const override = path.join(f.home, shape, 'portfolio'); process.env.DOLLHOUSE_PORTFOLIO_DIR = override;
    env.DOLLHOUSE_STORAGE_BACKEND = 'database'; env.DOLLHOUSE_TRANSPORT = 'streamable-http'; env.DOLLHOUSE_AUTH_ENABLED = true;
    for (let pass = 0; pass < 2; pass++) {
      const { portfolio, paths } = await f.start();
      await f.run('alice', async () => {
        expect(portfolio.getElementDir(ElementType.SKILL)).toBe(path.join(override, 'skills'));
        expect(portfolio.getBaseDir()).toBe(override);
      });
      expect(paths.resolveDataDir('config')).toBe(f.legacy);
    }
  });

  it.each([false, true])('uses trusted tenant directories with the legacy-default override %s', async explicit => {
    await mkdir(f.legacy); env.DOLLHOUSE_STORAGE_BACKEND = 'database';
    const base = path.join(f.legacy, 'portfolio'); if (explicit) process.env.DOLLHOUSE_PORTFOLIO_DIR = base;
    const { paths, portfolio } = await f.start();
    await f.run('alice', async () => {
      expect(portfolio.getElementDir(ElementType.MEMORY)).toBe(paths.getUserElementDir(ElementType.MEMORY));
      expect(portfolio.getEffectivePortfolioDir()).toBe(paths.getUserPortfolioDir());
      expect(portfolio.getBaseDir()).toBe(base);
      const file = path.join(paths.getUserElementDir(ElementType.SKILL), 'owned.md'); await put(file);
      expect(normalize(portfolio, file)).toBe(file);
      expect(() => normalize(portfolio, path.join(paths.getUserElementDir(ElementType.SKILL, 'bob'), 'other.md'))).toThrow('outside');
      expect(() => normalize(portfolio, path.join(f.legacy, '.auth', 'token'))).toThrow('outside');
    });
    expect(portfolio.getEffectivePortfolioDir()).toBe(base);
    expect(portfolio.getElementDir(ElementType.MEMORY)).toBe(path.join(base, 'memories'));
  });

  it('compares an override naming the default through a real-path alias', async () => {
    await mkdir(path.join(f.legacy, 'portfolio'), { recursive: true });
    const alias = path.join(f.home, 'portfolio-alias'); await symlink(path.join(f.legacy, 'portfolio'), alias, 'junction');
    process.env.DOLLHOUSE_PORTFOLIO_DIR = alias; env.DOLLHOUSE_STORAGE_BACKEND = 'database';
    const { paths, portfolio } = await f.start();
    await f.run('alice', async () => {
      const directory = paths.getUserPortfolioDir();
      const skill = path.join(portfolio.getElementDir(ElementType.SKILL), 'owned.md');
      expect(skill).toBe(path.join(directory, 'skills', 'owned.md'));
      await put(skill);
      await put(path.join(directory, 'agents'));
      expect(normalize(portfolio, skill)).toBe(skill);
      const tool: SubmitToPortfolioTool = Object.assign(Object.create(SubmitToPortfolioTool.prototype), { portfolioManager: portfolio });
      // On Windows the drive-letter colon triggers the pattern check before normalization.
      if (process.platform !== 'win32') {
        expect(tool['validatePortfolioPath'](skill)).toEqual({ isValid: true, safePath: skill });
      }
      const moved = path.join(f.home, 'moved');
      await rename(directory, moved);
      await symlink(moved, directory, 'junction');
      expect(() => normalize(portfolio, skill)).toThrow('symbolic link');

      if (process.platform !== 'win32') {
        const log = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
        expect(tool['validatePortfolioPath'](skill)).toMatchObject({ isValid: false, error: { error: 'PATH_NORMALIZATION_FAILED' } });
        expect(log).toHaveBeenCalledWith(expect.objectContaining({
          type: 'PATH_TRAVERSAL_ATTEMPT', severity: 'HIGH', details: expect.stringContaining('symbolic link'),
        }));
      }
    });
  });

  it.each(['file', 'database'] as const)('uses migrated tenant elements and conventional base containment on %s', async backend => {
    await put(path.join(f.legacy, MIGRATION_MARKER_FILENAME));
    env.DOLLHOUSE_STORAGE_BACKEND = backend;
    const { portfolio, paths, instance } = await f.start();
    expect(instance.resolve<LegacyDetectingPathResolver>('UserPathResolver').getDecisionReason()).toBe('migrated');
    await f.run('alice', async () => {
      expect(portfolio.getElementDir(ElementType.SKILL)).toBe(paths.getUserElementDir(ElementType.SKILL));
      expect(portfolio.getEffectivePortfolioDir()).toBe(path.join(f.legacy, 'portfolio'));
    });
  });

  it.each(['database', 'migrated'] as const)('uses tenant elements and operator base containment at the legacy root (%s)', async reason => {
    await mkdir(f.legacy);
    if (reason === 'migrated') await put(path.join(f.legacy, MIGRATION_MARKER_FILENAME));
    process.env.DOLLHOUSE_PORTFOLIO_DIR = f.legacy;
    env.DOLLHOUSE_STORAGE_BACKEND = 'database';
    const { portfolio, paths, instance } = await f.start();
    expect(instance.resolve<LegacyDetectingPathResolver>('UserPathResolver').getDecisionReason()).toBe(reason);
    await f.run('alice', async () => {
      expect(portfolio.getElementDir(ElementType.SKILL)).toBe(paths.getUserElementDir(ElementType.SKILL));
      expect(portfolio.getEffectivePortfolioDir()).toBe(f.legacy);
    });
  });

  it('accepts fresh per-user submissions', async () => {
    process.env.DOLLHOUSE_HOME_DIR = path.join(f.home, 'fresh'); _resetTransportAdmissions();
    const fresh = await f.start();
    await f.run('alice', async () => {
      const file = path.join(fresh.paths.getUserElementDir(ElementType.SKILL), 'owned.md'); await put(file);
      expect(fresh.portfolio.getEffectivePortfolioDir()).toBe(fresh.portfolio.getBaseDir());
      expect(normalize(fresh.portfolio, file)).toBe(file);
    });
  });

  it('keeps the base for recorded per-user database containment', async () => {
    const root = path.join(f.home, 'DollhouseMCP'); await put(path.join(root, PORTFOLIO_LAYOUT_MARKER_FILENAME));
    env.DOLLHOUSE_STORAGE_BACKEND = 'database';
    const { portfolio } = await f.start();
    await f.run('alice', async () => expect(portfolio.getEffectivePortfolioDir()).toBe(portfolio.getBaseDir()));
  });

  it.each(['stdio', 'streamable-http'] as const)('preserves local files and isolates tenant views in a database %s process', async mode => {
    const flat = path.join(f.legacy, 'portfolio', 'skills', 'personal.md'); await put(flat);
    const helpers = ['pending_token.txt', 'oauth-helper-token-flow.enc'];
    for (const name of helpers) await put(path.join(f.legacy, '.auth', name), 'preserved');
    env.DOLLHOUSE_STORAGE_BACKEND = 'database'; env.DOLLHOUSE_TRANSPORT = mode;
    env.DOLLHOUSE_AUTH_ENABLED = true; env.DOLLHOUSE_AUTH_METHODS = ['trivial-consent'];
    const transport = mode === 'stdio' ? 'stdio' : 'http';
    const database = await f.start();
    for (const user of ['alice', 'bob']) await put(path.join(database.paths.getUserElementDir(ElementType.SKILL, user), `${user}.md`));
    const ownedAuth = database.paths.getUserAuthDir('alice');
    for (const name of helpers) await put(path.join(ownedAuth, name), 'stale');
    const handler = Object.assign(Object.create(GitHubAuthHandler.prototype), {
      pathService: database.paths, fileOperations: f.fileOperations,
      findOAuthHelperPath: async () => path.join(f.home, 'helper.mjs'),
      spawnHelperProcess: jest.fn(() => ({ unref() {} })), monitorOAuthHelperLifecycle: jest.fn(),
    }) as GitHubAuthHandler;
    await f.run('alice', async () => {
      expect(f.tracker.getSessionContext()?.transport).toBe(transport);
      const result = await (handler as unknown as { startOAuthHelper(response: DeviceCodeResponse, clientId: string): Promise<unknown> }).startOAuthHelper({
        device_code: 'device-fixture', user_code: 'USER', verification_uri: 'https://example.test', expires_in: 600, interval: 5,
      }, 'fixture-client');
      expect(result).toBeNull();
    }, transport);
    for (const name of helpers) await expect(access(path.join(ownedAuth, name))).rejects.toThrow();
    expect(JSON.parse(await readFile(path.join(ownedAuth, 'oauth-helper-state.json'), 'utf8')).userCode).toBe('USER');
    for (const user of ['alice', 'bob']) await f.run(user, async () => expect(await database.portfolio.listElements(ElementType.SKILL)).toEqual([`${user}.md`]), transport);
    for (const name of helpers) expect(await readFile(path.join(f.legacy, '.auth', name), 'utf8')).toBe('preserved');
    expect(await readFile(flat, 'utf8')).toBe('fixture');
    _resetTransportAdmissions(); env.DOLLHOUSE_STORAGE_BACKEND = 'file'; env.DOLLHOUSE_TRANSPORT = 'stdio';
    const local = await f.start();
    await f.run('alice', async () => expect(await local.portfolio.listElements(ElementType.SKILL)).toEqual(['personal.md']), 'stdio');
    await expect(access(flat)).resolves.toBeUndefined();
  });
});

it.each(['file', 'database'] as const)('reports content in both roots without predicting the %s layout', async backend => {
  const root = path.join(f.home, 'DollhouseMCP');
  await put(path.join(f.legacy, 'portfolio', 'skills', 'old.md'));
  await put(path.join(root, 'users', 'alice', 'portfolio', 'skills', 'custom.md'));
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  const resolver = await LegacyDetectingPathResolver.detect({
    legacyRoot: f.legacy, portfolioRoot: root, databaseStorage: backend === 'database',
  });
  expect(resolver.getLayout()).toBe(backend === 'file' ? 'flat' : 'per-user');
  expect(warn).toHaveBeenCalledWith(`Element content exists at both ${path.join(f.legacy, 'portfolio')} and ${root}. No files were moved or merged.`);
});

it.each(['fresh', 'recorded', 'recovered'])('starts multi-user HTTP on a %s portfolio override', async reason => {
  const root = path.join(f.home, 'selected');
  process.env.DOLLHOUSE_PORTFOLIO_DIR = root;
  env.DOLLHOUSE_TRANSPORT = 'streamable-http';
  env.DOLLHOUSE_AUTH_ENABLED = true;
  if (reason !== 'fresh') await mkdir(f.legacy);
  if (reason === 'recorded') await put(path.join(root, PORTFOLIO_LAYOUT_MARKER_FILENAME));
  if (reason === 'recovered') await put(path.join(root, 'users', 'alice', 'portfolio', 'skills', 'custom.md'));
  const { instance, portfolio } = await f.start();
  expect(instance.resolve<LegacyDetectingPathResolver>('UserPathResolver').getDecisionReason()).toBe(reason);
  expect(portfolio.getBaseDir()).toBe(root);
  const skills = (user: string) => f.run(user, async () => portfolio.getElementDir(ElementType.SKILL));
  expect(await skills('alice')).not.toBe(await skills('bob'));
});
