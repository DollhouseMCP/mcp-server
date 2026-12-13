import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { isolatedServerEnv } from '../../helpers/isolated-server-env.cjs';

function runMigration(home: string, sub: 'preview' | 'execute', environment: NodeJS.ProcessEnv) {
  // Exercise the real store factories outside Jest's NODE_ENV=test override.
  const env = isolatedServerEnv(home, { NODE_ENV: 'development', ...environment });
  // Resolve tooling before switching cwd so dotenv cannot read a developer's .env.local.
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const entry = resolve('scripts', 'migrate-config-to-database.ts');
  return promisify(execFile)(process.execPath, ['--import', loader, entry, sub], {
    env, cwd: home, timeout: 30_000, encoding: 'utf8',
  });
}

describe('filesystem config migration CLI', () => {
  let home: string;
  let marker: string;
  let state: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'db-config-cli-'));
    state = join(home, 'state');
    const legacy = join(home, '.dollhouse');
    marker = join(legacy, '.migrated-to-db');
    await mkdir(legacy);
    await writeFile(join(legacy, 'config.yml'), 'version: "1"\nuser:\n  username: ada\n');
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  it('previews a default filesystem migration without writing config or marker', async () => {
    const { stdout } = await runMigration(home, 'preview', {
      DOLLHOUSE_STATE_DIR: state,
    });
    expect(stdout).toContain('Status: preview');
    expect(stdout).toContain('user sections:            user');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(state, 'operator', 'operator-config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 35_000);

  it('executes with the real file service and writes operator and per-user state', async () => {
    const { stdout } = await runMigration(home, 'execute', {
      DOLLHOUSE_STORAGE_BACKEND: 'file', DOLLHOUSE_STATE_DIR: state,
    });
    expect(stdout).toContain('Status: migrated');
    const user = join(state, 'user', 'users', '00000000-0000-0000-0000-000000000000', 'config.json');
    const operator = join(state, 'operator', 'operator-config.json');
    expect(JSON.parse(await readFile(user, 'utf8')).userIdentityConfig.username).toBe('ada');
    expect(JSON.parse(await readFile(operator, 'utf8')).defaultsConfig.version).toBe('1');
    expect(JSON.parse(await readFile(marker, 'utf8')).migratedAt).toBeDefined();
  }, 35_000);
});
