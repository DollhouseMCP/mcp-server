import { afterEach, expect, it, jest } from '@jest/globals';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createAuthProvider } from '../../../src/auth/AuthProviderFactory.js';
import { resolveDataDirectory } from '../../../src/paths/resolveDataDirectory.js';

const run = promisify(execFile);
const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

it.each([false, true])('issues a usable MCP token with a run directory override of %s', async override => {
  const home = await mkdtemp(path.join(tmpdir(), 'local-auth-cli-'));
  try {
    process.env = { ...originalEnv, DOLLHOUSE_HOME_DIR: home, XDG_STATE_HOME: path.join(home, 'state') };
    delete process.env.DOLLHOUSE_AUTH_LOCAL_KEY_FILE;
    delete process.env.DOLLHOUSE_RUN_DIR;
    if (override) process.env.DOLLHOUSE_RUN_DIR = path.join(home, 'custom-run');
    const { stdout } = await run(process.execPath, [
      '--import', 'tsx', 'scripts/generate-auth-token.ts', '--sub', 'cli-user',
    ], { env: process.env });
    const key = await stat(path.join(resolveDataDirectory('run'), 'auth-keypair.json'));
    expect(key.isFile()).toBe(true);

    // Keep the factory's startup token out of the test logs.
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const provider = await createAuthProvider({ provider: 'local', enabled: true });
    expect(await provider?.validate(stdout.trim())).toMatchObject({
      ok: true, claims: { sub: 'cli-user', scopes: ['mcp'] },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
