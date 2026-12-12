import type { DangerZoneBlockStoreFactory } from '../../../src/state/IDangerZoneBlockStore.js';
import { FileDangerZoneBlockStore } from '../../../src/state/FileDangerZoneBlockStore.js';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DollhouseContainer } from '../../../src/di/Container.js';
import { FileAgentStateStore, AGENT_STATE_MAX_YAML_SIZE } from '../../../src/storage/FileAgentStateStore.js';
import { SessionContainer } from '../../../src/di/SessionContainer.js';
import { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { PerUserPathResolver } from '../../../src/paths/PerUserPathResolver.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { FilesystemUserConfigStore } from '../../../src/storage/userConfig/FilesystemUserConfigStore.js';
import { DEFAULT_USER_CONFIG } from '../../../src/storage/userConfig/IUserConfigStore.js';
import type { IAgentStateStore } from '../../../src/storage/IAgentStateStore.js';
import type { AgentState } from '../../../src/elements/agents/types.js';
import type { DangerZoneEnforcer } from '../../../src/security/DangerZoneEnforcer.js';
import { ConfigManager } from '../../../src/config/ConfigManager.js';
import { FilesystemOperatorConfigStore } from '../../../src/storage/operatorConfig/FilesystemOperatorConfigStore.js';
import { SelfServiceSettingsService } from '../../../src/web-console/modules/self-service/SelfServiceSettingsService.js';
import type { ConsoleRequest } from '../../../src/web-console/platform/ConsolePlatformTypes.js';
import { PathValidator } from '../../../src/security/pathValidator.js';
import { env } from '../../../src/config/env.js';
import type { BuildInfoService } from '../../../src/services/BuildInfoService.js';
import type { SessionContext } from '../../../src/context/SessionContext.js';

const user = 'a7194cd8-8a64-4c43-a10b-b3d04834bcf3';
const other = 'b7194cd8-8a64-4c43-a10b-b3d04834bcf3';
const key = { name: 'Scoped Agent', agentElementId: 'scoped-agent' };
function state(version = 0): AgentState {
  return { goals: [], decisions: [], context: {}, lastActive: new Date(), sessionCount: 0, stateVersion: version };
}

describe('User-owned contextual services', () => {
  let root: DollhouseContainer;
  let registry: SessionContainerRegistry;
  let tracker: ContextTracker;
  let paths: PerUserPathResolver;
  let files: FileOperationsService;
  let directory: string;
  let config: FilesystemUserConfigStore;

  function context(userId = user, transport: 'http' | 'stdio' = 'http'): SessionContext {
    return { userId, sessionId: `session-${userId}`, transport, tenantId: null, createdAt: Date.now() };
  }
  function run<T>(fn: () => Promise<T>, userId = user): Promise<T> {
    return tracker.runAsync(tracker.createSessionContext('llm-request', context(userId)), fn);
  }
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'user-scope-'));
    root = new DollhouseContainer();
    tracker = root.resolve('ContextTracker');
    registry = root.resolve('SessionContainerRegistry');
    paths = new PerUserPathResolver(directory);
    root.register('UserPathResolver', () => paths);
    files = root.resolve('FileOperationsService');
    config = new FilesystemUserConfigStore({ rootDir: path.join(directory, 'custom-settings'), fileOperations: files });
    root.register('UserConfigStore', () => config);
  });
  afterEach(async () => {
    await registry.shutdownUserScopes?.();
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it.each(['loaded', 'rejected', 'unreadable'] as const)('settles a first-use block while the initial read is %s', async outcome => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const store = new FileDangerZoneBlockStore(files, paths.getUserSecurityDir(user));
    const load = store.load.bind(store);
    jest.spyOn(store, 'load').mockImplementationOnce(async () => {
      entered();
      await held;
      if (outcome === 'rejected') throw new Error('Fixture initial read failed');
      if (outcome === 'unreadable') return { status: 'unreadable' as const, cause: new Error('Fixture unreadable state') };
      return load();
    });
    // Keep this fixture unavailable after a failed initial read until its assertions finish.
    jest.spyOn(store, 'watchForRecovery').mockReturnValue(() => {});
    const factory = jest.fn<DangerZoneBlockStoreFactory>(() => store);
    root.replace('DangerZoneBlockStoreFactory', () => factory);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await run(async () => {
        expect(registry.getRegisteredSession()).toBeUndefined();
        const owner = registry.getActiveContainer()!.resolve<DangerZoneEnforcer>('DangerZoneEnforcer');
        await reading;
        expect(owner.getBlockStateStatus()).toBe('loading');
        const receipt = owner.block('first-use', 'Fixture review', ['fixture'], 'first-challenge');
        release();
        expect(await receipt).toBe(outcome === 'loaded');
        expect(owner.getBlockStateStatus()).toBe(outcome === 'loaded' ? 'ready' : 'unavailable');
        expect((await owner.check('first-use')).blocked).toBe(true);
        if (outcome === 'loaded') {
          const persisted = await load();
          expect(persisted.status).toBe('loaded');
          if (persisted.status === 'loaded') expect(persisted.value['first-use']).toMatchObject({ verificationId: 'first-challenge' });
        } else {
          await expect(fs.access(path.join(paths.getUserSecurityDir(user), 'blocked-agents.json'))).rejects.toThrow();
        }
        expect(factory).toHaveBeenCalledWith(user, paths.getUserSecurityDir(user));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      });
    } finally { release(); process.off('unhandledRejection', onUnhandled); }
  });

  it('selects the registered session, then the same user scope after unregister', async () => {
    const scope = registry.getUserScope(user);
    const child = new SessionContainer(scope, context().sessionId);
    registry.register(child.sessionId, child);
    await run(async () => {
      expect(registry.getActiveContainer()).toBe(child);
      expect(registry.getRegisteredSession()).toBe(child);
      registry.unregister(child.sessionId);
      expect(registry.getRegisteredSession()).toBeUndefined();
      expect(registry.getActiveContainer()).toBe(scope);
      expect(() => scope.resolve('ChallengeStore')).toThrow(expect.objectContaining({ code: 'SESSION_SCOPE_UNAVAILABLE' }));
    });
    expect(registry.getUserScope(other)).not.toBe(scope);
    expect(registry.getUserScope(user)).toBe(scope);
    expect(registry.getActiveContainer()).toBeUndefined();
    tracker.run(tracker.createSessionContext('llm-request', context(user, 'stdio')), () => {
      expect(registry.getActiveContainer()).toBeUndefined();
    });
  });

  it('keeps diagnostic lookup independent of user-scope construction and invalid keys', async () => {
    const createScope = jest.spyOn(registry, 'getUserScope');
    await run(async () => {
      expect(registry.getRegisteredSession()).toBeUndefined();
      expect(createScope).not.toHaveBeenCalled();
      expect(() => registry.getActiveContainer()).toThrow(expect.objectContaining({ code: 'INVALID_USER_ID' }));
    }, 'provider|123');
  });

  it.each(['PathValidator', 'BackupService', 'DangerZoneEnforcer', 'AgentStateStore',
    'ActivationStore', 'ConfirmationStore', 'ChallengeStore', 'VerificationStore', 'SessionElementEventDispatcher'])('refuses root resolution of %s both before and after construction', async name => {
    const tag = root.scopeOf(name);
    expect(tag).toBeDefined();
    const value = {};
    root.replace(name, () => value, { scope: tag });
    await run(async () => { expect(() => root.resolve(name)).toThrow(expect.objectContaining({ code: 'SESSION_SCOPE_UNAVAILABLE' })); });
    expect(root.resolve(name)).toBe(value);
    await run(async () => { expect(() => root.resolve(name)).toThrow(expect.objectContaining({ code: 'SESSION_SCOPE_UNAVAILABLE' })); });
    tracker.run(tracker.createSessionContext('llm-request', context(user, 'stdio')), () => {
      expect(root.resolve(name)).toBe(value);
    });
  });

  it('uses a replacement registration tag for a per-call state backend', async () => {
    const backend = {};
    root.replace('AgentStateStore', () => backend);
    await run(async () => {
      expect(root.scopeOf('AgentStateStore')).toBeUndefined();
      expect(registry.getActiveContainer()!.resolve('AgentStateStore')).toBe(backend);
    });
  });

  it('checks each contextual write against the user directories', async () => {
    await run(async () => {
      const owned = path.join(paths.getUserPortfolioDir(user), 'skills', 'owned.md');
      await files.writeFile(owned, 'user data');
      expect(await fs.readFile(owned, 'utf8')).toBe('user data');
      await expect(files.writeFile(path.join(paths.getUserPortfolioDir(other), 'foreign.md'), 'wrong')).rejects.toThrow();
      await expect(files.writeFile(path.join(directory, 'root.md'), 'wrong')).rejects.toThrow();
    });
  });

  it('allows only the canonical config directory reported by the store', async () => {
    await config.save(other, DEFAULT_USER_CONFIG);
    const otherFile = path.join(directory, 'custom-settings', 'users', other, 'config.json');
    const before = await fs.readFile(otherFile, 'utf8');
    await run(async () => {
      await config.save(user, { ...DEFAULT_USER_CONFIG, displayConfig: { verbose: true } });
      expect((await config.load(user)).displayConfig).toEqual({ verbose: true });
      await expect(config.save(other, DEFAULT_USER_CONFIG)).rejects.toThrow();
    });
    expect(await fs.readFile(otherFile, 'utf8')).toBe(before);
    expect(config.getUserConfigDirectory('alice')).toBe(path.resolve(directory, 'custom-settings', 'users', 'alice'));
    expect(config.getUserConfigDirectory('../alice')).toBeUndefined();
  });

  it('keeps self-service and ConfigManager display updates in the current user store', async () => {
    await config.save(user, DEFAULT_USER_CONFIG);
    await config.save(other, DEFAULT_USER_CONFIG);
    const otherPath = path.join(directory, 'custom-settings', 'users', other, 'config.json');
    const otherBefore = await fs.readFile(otherPath, 'utf8');
    const operatorDir = path.join(directory, 'operator');
    const operator = new FilesystemOperatorConfigStore({ rootDir: operatorDir });
    const settings = new SelfServiceSettingsService(config);
    const req = { consoleAuthentication: { userId: user }, headers: {}, body: { value: 'dark' } } as ConsoleRequest;
    await run(async () => {
      const initial = await settings.getSettings(req);
      req.headers['if-match'] = (initial.body as { etag: string }).etag;
      expect((await settings.putSetting(req, 'display_config.theme')).status).toBe(200);
      await expect(fs.access(path.join(operatorDir, 'operator-config.json'))).rejects.toThrow();
      const manager = new ConfigManager(files, os, operator, config, tracker, user);
      expect((await manager.updateSetting('display.verbose_logging', true)).success).toBe(true);
      expect((await config.load(user)).displayConfig.verbose_logging).toBe(true);
      expect((await config.load(user)).displayConfig.theme).toBe('dark');
      await expect(fs.access(path.join(operatorDir, 'operator-config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
    expect(await fs.readFile(otherPath, 'utf8')).toBe(otherBefore);
  });

  it('preserves the live session config-directory refusal', async () => {
    await config.save(user, DEFAULT_USER_CONFIG);
    const scope = registry.getUserScope(user);
    const child = new SessionContainer(scope, context().sessionId);
    child.register('PathValidator', () => new PathValidator({ writeDirs: [
      paths.getUserPortfolioDir(user), paths.getUserStateDir(user), paths.getUserAuthDir(user),
      paths.getUserBackupsDir(user), paths.getUserSecurityDir(user),
    ] }));
    registry.register(child.sessionId, child);
    await run(async () => {
      const operator = new FilesystemOperatorConfigStore({ rootDir: path.join(directory, 'operator') });
      const manager = new ConfigManager(files, os, operator, config, tracker, user);
      await expect(manager.updateSetting('display.verbose_logging', true)).rejects.toThrow('Path access denied');
    });
  });

  it('constructs fresh validators and state stores while sharing backups and the enforcer', async () => {
    await run(async () => {
      const scope = registry.getActiveContainer()!;
      const resolve = jest.spyOn(root, 'resolve');
      const validator = scope.resolve('PathValidator');
      expect(scope.resolve('PathValidator')).not.toBe(validator);
      expect(scope.resolve('AgentStateStore')).not.toBe(scope.resolve('AgentStateStore'));
      expect(scope.resolve('BackupService')).toBe(scope.resolve('BackupService'));
      expect(scope.resolve('DangerZoneEnforcer')).toBe(scope.resolve('DangerZoneEnforcer'));
      for (const [name] of resolve.mock.calls) expect(root.scopeOf(name)).toBeUndefined();
    });
  });

  it('recovers on the next write after directory resolution fails', async () => {
    const realpath = fs.realpath.bind(fs);
    const ownedDir = paths.getUserPortfolioDir(user);
    const fault = jest.spyOn(fs, 'realpath').mockImplementation(async file => {
      if (String(file) === ownedDir) throw Object.assign(new Error('Temporary directory error'), { code: 'EACCES' });
      return realpath(file);
    });
    await run(async () => {
      const target = path.join(ownedDir, 'retry.md');
      await expect(files.writeFile(target, 'first')).rejects.toThrow();
      fault.mockRestore();
      await files.writeFile(target, 'second');
      expect(await fs.readFile(target, 'utf8')).toBe('second');
    });
  });

  it('keeps diagnostics optional for HTTP contexts even in a stdio process', async () => {
    const transport = env.DOLLHOUSE_TRANSPORT;
    env.DOLLHOUSE_TRANSPORT = 'stdio';
    const status = { status: 'ready' };
    root.replace('DangerZoneEnforcer', () => ({ getBlockStateStatus: () => status }), { scope: 'user' });
    const build = root.resolve<BuildInfoService>('BuildInfoService');
    try {
      expect((await build.getBuildInfo()).blockedAgentState).toBe(status);
      await run(async () => {
        expect((await build.getBuildInfo()).blockedAgentState).toBeUndefined();
      }, 'provider|123');
    } finally { env.DOLLHOUSE_TRANSPORT = transport; }
  });

  it('resolves a retargeted filesystem link afresh on the next write', async () => {
    const ownedDir = paths.getUserPortfolioDir(user);
    const first = path.join(directory, 'first-target');
    const second = path.join(directory, 'second-target');
    await fs.mkdir(path.dirname(ownedDir), { recursive: true });
    await fs.mkdir(first);
    await fs.mkdir(second);
    await fs.symlink(first, ownedDir, 'junction');
    await run(async () => {
      await files.writeFile(path.join(ownedDir, 'linked.md'), 'first');
      await fs.unlink(ownedDir);
      await fs.symlink(second, ownedDir, 'junction');
      await files.writeFile(path.join(ownedDir, 'linked.md'), 'second');
      await expect(files.writeFile(path.join(first, 'outside.md'), 'outside')).rejects.toThrow();
    });
    expect(await fs.readFile(path.join(first, 'linked.md'), 'utf8')).toBe('first');
    expect(await fs.readFile(path.join(second, 'linked.md'), 'utf8')).toBe('second');
  });

  it('resolves directory changes afresh on the next write', async () => {
    await run(async () => {
      const initial = path.join(paths.getUserPortfolioDir(user), 'first.md');
      await files.writeFile(initial, 'initial');
      const moved = path.join(directory, 'moved-portfolio');
      jest.spyOn(paths, 'getUserPortfolioDir').mockReturnValue(moved);
      await files.writeFile(path.join(moved, 'next.md'), 'next');
      await expect(files.writeFile(initial, 'obsolete')).rejects.toThrow();
    });
  });

  it('checks the current durable agent-state version after another writer advances it', async () => {
    const scope = registry.getUserScope(user);
    const live = new FileAgentStateStore({ stateDir: path.join(paths.getUserPortfolioDir(user), 'agents', '.state'),
      fileLockManager: root.resolve('FileLockManager'), fileOperations: files,
      serializationService: root.resolve('SerializationService'), stateCache: new Map(), maxYamlSize: AGENT_STATE_MAX_YAML_SIZE });
    await run(async () => {
      expect(await live.save(key, state(), 0)).toBe(1);
      expect((await scope.resolve<IAgentStateStore>('AgentStateStore').load(key))?.stateVersion).toBe(1);
      expect(await live.save(key, { ...state(1), context: { writer: 'live' } }, 1)).toBe(2);
      await expect(scope.resolve<IAgentStateStore>('AgentStateStore').save(key, state(1), 1)).rejects.toThrow();
      expect((await scope.resolve<IAgentStateStore>('AgentStateStore').load(key))?.context).toEqual({ writer: 'live' });
      expect(await scope.resolve<IAgentStateStore>('AgentStateStore').save(key, { ...state(2), context: { writer: 'context' } }, 2)).toBe(3);
      expect((await scope.resolve<IAgentStateStore>('AgentStateStore').load(key))?.context).toEqual({ writer: 'context' });
      const stored = path.join(paths.getUserPortfolioDir(user), 'agents', '.state', 'scoped-agent.state.yaml');
      expect(await fs.readFile(stored, 'utf8')).toContain("stateVersion: '3'");
    });
  });

  it.each([false, true])('drains a scope admitted during shutdown (initialized: %s)', async initialized => {
    const first = registry.getUserScope(user);
    await first.initializeEnforcer();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const shutdown = first.shutdown.bind(first);
    const firstShutdown = jest.spyOn(first, 'shutdown').mockImplementation(async () => { await held; return shutdown(); });
    const draining = registry.shutdownUserScopes();
    const second = await run(async () => registry.getActiveContainer()!, other);
    if (initialized) await registry.getUserScope(other).initializeEnforcer();
    const secondShutdown = jest.spyOn(registry.getUserScope(other), 'shutdown');
    expect(second).toBe(registry.getUserScope(other));
    release();
    expect(await draining).toEqual([true, true]);
    expect(firstShutdown).toHaveBeenCalledTimes(1);
    expect(secondShutdown).toHaveBeenCalledTimes(1);
    expect(await registry.shutdownUserScopes()).toEqual([]);
  });

  it('drains each initialized user enforcer once and collects receipts', async () => {
    const first = registry.getUserScope(user);
    const second = registry.getUserScope(other);
    await Promise.all([first.initializeEnforcer(), second.initializeEnforcer()]);
    const one = jest.spyOn(first.resolve<DangerZoneEnforcer>('DangerZoneEnforcer'), 'shutdown');
    const two = jest.spyOn(second.resolve<DangerZoneEnforcer>('DangerZoneEnforcer'), 'shutdown');
    expect(await registry.shutdownUserScopes()).toEqual([true, true]);
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(1);
    expect(await registry.shutdownUserScopes()).toEqual([]);
    const third = registry.getUserScope(user);
    await third.initializeEnforcer();
    const shutdown = jest.spyOn(third.resolve<DangerZoneEnforcer>('DangerZoneEnforcer'), 'shutdown');
    const drain = jest.spyOn(registry, 'shutdownUserScopes');
    await root.dispose();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(await drain.mock.results[0].value).toEqual([true]);

  });
});
