import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { dump } from 'js-yaml';
import { ConfigManager, DEFAULT_SYSTEM_USER_ID } from '../../../src/config/ConfigManager.js';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { FilesystemOperatorConfigStore } from '../../../src/storage/operatorConfig/FilesystemOperatorConfigStore.js';
import { FilesystemUserConfigStore } from '../../../src/storage/userConfig/FilesystemUserConfigStore.js';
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
  const originalEnv = process.env;
  const legacyConfig = {
    version: '1',
    user: { username: 'ada' },
    github: { portfolio: { repository_name: 'ada-portfolio' } },
    sync: { individual: { keep_history: 17 } },
    autoLoad: { memories: ['baseline'] },
    retentionPolicy: { enforcement_mode: 'manual' },
    wizard: { lastSeenVersion: '1.3.0' },
    display: { verbose_logging: true },
    collection: { add_attribution: false },
    elements: { auto_activate: { skills: ['writing'] } },
    source_priority: { order: ['github', 'local', 'collection'] },
  };
  let home: string;
  let marker: string;
  let state: string;

  beforeEach(async () => {
    home = await mkdtemp(join(os.tmpdir(), 'db-config-cli-'));
    state = join(home, 'state');
    const legacy = join(home, '.dollhouse');
    marker = join(legacy, '.migrated-to-db');
    await mkdir(legacy);
    await writeFile(join(legacy, 'config.yml'), dump(legacyConfig));
  });
  afterEach(async () => {
    process.env = originalEnv;
    await rm(home, { recursive: true, force: true });
  });

  it('previews a default filesystem migration without writing config or marker', async () => {
    const { stdout } = await runMigration(home, 'preview', {
      DOLLHOUSE_STATE_DIR: state,
    });
    expect(stdout).toContain('Status: preview');
    expect(stdout).toContain('user sections:            user');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(state, 'operator', 'operator-config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 35_000);

  it('preserves edits made after ConfigManager imported config.yml without a marker', async () => {
    const owner = 'local-user';
    const environment = { DOLLHOUSE_STATE_DIR: state, DOLLHOUSE_USER: owner };
    process.env = { ...originalEnv, ...environment, TEST_CONFIG_DIR: join(home, '.dollhouse') };
    const fileOperations = new FileOperationsService(new FileLockManager());
    const operator = new FilesystemOperatorConfigStore({ rootDir: join(state, 'operator') });
    const users = new FilesystemUserConfigStore({ rootDir: join(state, 'user'), fileOperations });
    const manager = new ConfigManager(fileOperations, os, operator, users, null);
    await manager.initialize();
    expect(manager.getConfig().user.username).toBe('ada');
    await manager.updateSetting('console.port', 42000);
    await manager.updateSetting('user.username', 'grace');
    const savedOperator = await operator.load();
    const savedUser = await users.load(owner);
    expect(savedOperator.consoleConfig.port).toBe(42000);
    expect(savedUser.userIdentityConfig.username).toBe('grace');

    for (const sub of ['preview', 'execute'] as const) {
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      const { stdout } = await runMigration(home, sub, environment);
      expect(stdout).toContain('Status: skipped-already-migrated');
      expect(stdout).not.toContain('operator sections:');
      expect(stdout).not.toContain('user sections:');
      expect(await operator.load()).toEqual(savedOperator);
      expect(await users.load(owner)).toEqual(savedUser);
    }
  }, 65_000);

  it.each([
    { user: undefined, owner: 'local-user' },
    { user: 'cli-owner', owner: 'cli-owner' },
  ])('migrates settings before first stdio startup for $owner', async ({ user, owner }) => {
    const { stdout } = await runMigration(home, 'execute', {
      DOLLHOUSE_STORAGE_BACKEND: 'file', DOLLHOUSE_STATE_DIR: state, DOLLHOUSE_USER: user,
    });
    expect(stdout).toContain('Status: migrated');
    expect(JSON.parse(await readFile(marker, 'utf8')).migratedAt).toBeDefined();

    const fileOperations = new FileOperationsService(new FileLockManager());
    const operator = new FilesystemOperatorConfigStore({ rootDir: join(state, 'operator') });
    const users = new FilesystemUserConfigStore({ rootDir: join(state, 'user'), fileOperations });
    expect((await operator.load()).defaultsConfig.version).toBe('1');
    expect((await users.load(owner)).userIdentityConfig.username).toBe('ada');
    const sentinel = join(state, 'user', 'users', DEFAULT_SYSTEM_USER_ID, 'config.json');
    await expect(readFile(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });

    process.env = { ...originalEnv, TEST_CONFIG_DIR: join(home, '.dollhouse'), DOLLHOUSE_USER: user };
    const manager = new ConfigManager(fileOperations, os, operator, users, null);
    await manager.initialize();
    expect(manager.getConfig()).toMatchObject(legacyConfig);
  }, 35_000);
});
