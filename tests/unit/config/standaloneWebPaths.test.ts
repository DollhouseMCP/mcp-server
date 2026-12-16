import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  configureStandaloneWebPaths, consoleRunDirectory, hasExplicitWebPortfolio, standaloneWebStateDir,
} from '../../../src/config/standaloneWebPaths.js';

describe('standalone console roots', () => {
  const state = join(homedir(), 'state');
  const portfolio = join(homedir(), 'portfolio');

  function setup(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    jest.replaceProperty(process, 'argv', [process.execPath, 'index.js', ...args]);
    jest.replaceProperty(process, 'env', {
      DOLLHOUSE_STATE_DIR: state, DOLLHOUSE_PORTFOLIO_DIR: portfolio, ...overrides,
    });
    configureStandaloneWebPaths();
  }

  afterEach(() => { jest.restoreAllMocks(); });

  it('derives runtime directories without changing HOME or the portfolio', () => {
    setup(['--web'], { HOME: homedir(), DOLLHOUSE_RUN_DIR: ' ' });
    expect(hasExplicitWebPortfolio()).toBe(true);
    expect(standaloneWebStateDir()).toBe(state);
    expect(consoleRunDirectory()).toBe(join(state, 'run'));
    expect(process.env).toMatchObject({
      HOME: homedir(), DOLLHOUSE_PORTFOLIO_DIR: portfolio, DOLLHOUSE_CONFIG_DIR: state,
      DOLLHOUSE_LOG_DIR: join(state, 'logs'), DOLLHOUSE_CACHE_DIR: join(state, 'cache'),
    });
  });

  it('retains more specific operator overrides', () => {
    const run = join(state, 'custom-run');
    const logs = join(state, 'custom-logs');
    setup(['--web'], { DOLLHOUSE_RUN_DIR: run, DOLLHOUSE_LOG_DIR: logs });
    expect(consoleRunDirectory()).toBe(run);
    expect(process.env.DOLLHOUSE_LOG_DIR).toBe(logs);
  });

  it('rejects invalid state roots before the console opens', () => {
    expect(() => setup(['--web'], { DOLLHOUSE_STATE_DIR: 'relative' })).toThrow('must be an absolute path');
  });

  it.each(['', '--http'])('leaves other transports alone (%s)', flag => {
    setup(flag ? [flag] : []);
    expect(hasExplicitWebPortfolio()).toBe(false);
    expect(standaloneWebStateDir()).toBeUndefined();
    expect(process.env.DOLLHOUSE_RUN_DIR).toBeUndefined();
    expect(consoleRunDirectory()).toBe(join(homedir(), '.dollhouse', 'run'));
  });
});
