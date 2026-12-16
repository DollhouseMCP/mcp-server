import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveDataDirectory } from '../paths/resolveDataDirectory.js';

/** Standalone --web is single-user. Other transports keep their own layout rules. */
export function standaloneWebStateDir(): string | undefined {
  return process.argv.includes('--web') && process.env.DOLLHOUSE_STATE_DIR?.trim()
    ? resolveDataDirectory('state')
    : undefined;
}

export function hasExplicitWebPortfolio(): boolean {
  return process.argv.includes('--web') && !!process.env.DOLLHOUSE_PORTFOLIO_DIR?.trim();
}

export function consoleRunDirectory(home = homedir()): string {
  const legacyRoot = join(home, '.dollhouse');
  if (!process.argv.includes('--web')) return join(legacyRoot, 'run');
  return resolveDataDirectory('run', { legacyRoot: standaloneWebStateDir() ?? legacyRoot });
}

export function standaloneWebRunOverride(): string | undefined {
  if (!process.argv.includes('--web')) return undefined;
  return process.env.DOLLHOUSE_RUN_DIR?.trim() || standaloneWebStateDir() ? consoleRunDirectory() : undefined;
}

/** Set defaults before env validation and before any service captures a path. */
export function configureStandaloneWebPaths(): void {
  const state = standaloneWebStateDir();
  if (!state) return;
  const defaults = {
    DOLLHOUSE_CONFIG_DIR: state,
    DOLLHOUSE_CACHE_DIR: join(state, 'cache'),
    DOLLHOUSE_LOG_DIR: join(state, 'logs'),
    DOLLHOUSE_RUN_DIR: join(state, 'run'),
  };
  for (const [key, directory] of Object.entries(defaults)) {
    if (!process.env[key]?.trim()) process.env[key] = directory;
  }
}
