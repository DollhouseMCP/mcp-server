import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigManager } from '../../../src/config/ConfigManager.js';
import { env } from '../../../src/config/env.js';
import { DEFAULT_SOURCE_PRIORITY, getSourcePriorityConfig, saveSourcePriorityConfig } from '../../../src/config/sourcePriority.js';
import { createStdioSession } from '../../../src/context/StdioSession.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { FilesystemOperatorConfigStore } from '../../../src/storage/operatorConfig/FilesystemOperatorConfigStore.js';
import { DEFAULT_OPERATOR_CONFIG } from '../../../src/storage/operatorConfig/IOperatorConfigStore.js';
import { FilesystemUserConfigStore } from '../../../src/storage/userConfig/FilesystemUserConfigStore.js';

const legacyFlag = 'elements: { enhanced_index: { resources: { advertise_resources: true } } }';

describe('ConfigManager filesystem startup', () => {
  let dir: string;
  let yamlPath: string;
  const originalEnv = process.env;
  const fileOperations = new FileOperationsService(new FileLockManager());

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'config-upgrade-'));
    yamlPath = path.join(dir, 'config.yml');
    process.env = { ...originalEnv, TEST_CONFIG_DIR: dir, DOLLHOUSE_USER: 'local-user' };
  });

  afterEach(async () => {
    process.env = originalEnv;
    await rm(dir, { recursive: true, force: true });
  });

  it('migrates the legacy file once to the stdio owner and restores scalar types before saving', async () => {
    const legacy = [
      'version: 1.3.0',
      'user: { username: "00123", display_name: Alex }',
      'github: { auth: { client_id: Ov23liABCDEFGHIJKLMN, use_oauth: false } }',
      'autoLoad: { enabled: false, maxTokenBudget: "123", memories: [baseline] }',
      'retentionPolicy: { enabled: true, defaults: { ttl_days: 90 } }',
      'display: { verbose_logging: true, show_progress: false }',
      'console: { port: 41000 }',
      'license: { tier: free-commercial }',
      legacyFlag,
    ].join('\n');
    await writeFile(yamlPath, legacy);
    const tracker = new ContextTracker();
    const operator = new FilesystemOperatorConfigStore({ rootDir: dir });
    const user = new FilesystemUserConfigStore({ rootDir: dir, fileOperations });
    const manager = new ConfigManager(fileOperations, os, operator, user, tracker);
    await manager.initialize();
    expect(await readFile(yamlPath, 'utf8')).toBe(legacy);
    expect(await user.load('local-user')).toMatchObject({
      userIdentityConfig: { username: '00123', display_name: 'Alex' },
      githubConfig: { auth: { client_id: 'Ov23liABCDEFGHIJKLMN', use_oauth: false } },
      autoloadConfig: { enabled: false, maxTokenBudget: 123, memories: ['baseline'] },
      retentionConfig: { enabled: true, defaults: { ttl_days: 90 } },
      displayConfig: { verbose_logging: true, show_progress: false },
    });
    const saved = await operator.load();
    expect(saved).toMatchObject({
      defaultsConfig: { version: '1.3.0' },
      consoleConfig: { port: 41000 },
      licenseConfig: { tier: 'free-commercial' },
      enhancedIndexConfig: { resources: { advertise_resources: true } },
    });
    await writeFile(yamlPath, 'user: { display_name: Ignored }\nconsole: { port: 42000 }');
    const restarted = new ConfigManager(fileOperations, os, operator, user, tracker);
    const context = tracker.createSessionContext('background-task', createStdioSession());
    await tracker.runAsync(context, async () => {
      await restarted.initialize();
      expect(restarted.getConfig().user.display_name).toBe('Alex');
      expect(restarted.getConfig().console.port).toBe(41000);
    });
    expect(await operator.load()).toEqual(saved);
  });

  it('retries a failed user migration only for the original owner without rewriting operator state', async () => {
    await writeFile(yamlPath, 'user: { display_name: Owner }\nconsole: { port: 41000 }\nautoLoad: { enabled: false }');
    const operator = new FilesystemOperatorConfigStore({ rootDir: dir });
    const user = new FilesystemUserConfigStore({ rootDir: dir, fileOperations });
    jest.spyOn(user, 'save').mockRejectedValueOnce(new Error('User directory is read-only'));
    await new ConfigManager(fileOperations, os, operator, user, null).initialize();
    expect((await operator.load()).consoleConfig.port).toBe(41000);
    expect((await user.load('local-user')).updatedAt).toBe(0);

    process.env.DOLLHOUSE_USER = 'another-owner';
    const other = new ConfigManager(fileOperations, os, operator, user, null);
    await other.initialize();
    expect(other.getConfig().user.display_name).toBeNull();
    await other.updateSetting('console.port', 42000);
    const beforeRetry = await operator.load();

    process.env.DOLLHOUSE_USER = 'local-user';
    const retry = new ConfigManager(fileOperations, os, operator, user, null);
    await retry.initialize();
    expect(retry.getConfig().console.port).toBe(42000);
    expect(retry.getConfig().autoLoad.enabled).toBe(false);
    expect((await user.load('local-user')).userIdentityConfig.display_name).toBe('Owner');
    expect(await operator.load()).toEqual(beforeRetry);
  });

  it('creates production filesystem stores for standalone callers and saves source priority', async () => {
    const previous = process.env;
    // The factories use the schema snapshot captured when env.ts was imported.
    const mode = jest.replaceProperty(env, 'NODE_ENV', 'production');
    const backend = jest.replaceProperty(env, 'DOLLHOUSE_STORAGE_BACKEND', 'file');
    try {
      process.env = { ...previous, NODE_ENV: 'production', DOLLHOUSE_STORAGE_BACKEND: 'file' };
      const manager = await ConfigManager.createStandalone(fileOperations, os);
      await manager.initialize();
      await manager.updateSetting('user.display_name', 'Standalone');
      await manager.updateSetting('elements.enhanced_index.resources.advertise_resources', true);
      expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(true);
      const priority = { ...DEFAULT_SOURCE_PRIORITY, stopOnFirst: false };
      await saveSourcePriorityConfig(priority);
      const fresh = await ConfigManager.createStandalone(fileOperations, os);
      await fresh.initialize();
      expect(fresh.getConfig().user.display_name).toBe('Standalone');
      expect(getSourcePriorityConfig(fresh)).toEqual(priority);
    } finally {
      process.env = previous;
      mode.restore();
      backend.restore();
    }
  });

  it('checks the operator state directory used by the DI factory', async () => {
    delete process.env.TEST_CONFIG_DIR;
    process.env.DOLLHOUSE_CONFIG_DIR = dir;
    process.env.DOLLHOUSE_STATE_DIR = path.join(dir, 'state');
    const operator = new FilesystemOperatorConfigStore({ rootDir: path.join(dir, 'state', 'operator') });
    await operator.save({
      ...DEFAULT_OPERATOR_CONFIG,
      enhancedIndexConfig: { resources: { advertise_resources: true } },
    });
    expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(true);
  });

  it.each([true, false])('uses operator JSON (%s) ahead of legacy YAML', async advertise => {
    await writeFile(yamlPath, legacyFlag);
    const operator = new FilesystemOperatorConfigStore({ rootDir: dir });
    await operator.save({
      ...DEFAULT_OPERATOR_CONFIG,
      enhancedIndexConfig: { resources: { advertise_resources: advertise } },
    });
    expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(advertise);
  });

  it('recognizes a failsafe YAML string boolean only when operator JSON is absent', async () => {
    expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(false);
    await writeFile(yamlPath, 'broken: [');
    expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(false);
    await writeFile(yamlPath, legacyFlag);
    expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(true);
    await writeFile(path.join(dir, 'operator-config.json'), '{');
    expect(ConfigManager.peekResourcesAdvertiseFlag()).toBe(false);
  });
});
