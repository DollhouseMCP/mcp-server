/**
 * Regression: ConfigManager.updateSetting must admin-gate per-host
 * (operator_settings) writes.
 *
 * Without this gate, any authenticated MCP user — admin or not — could
 * mutate per-host operator config: console.port, license.*,
 * elements.enhanced_index.*, elements.default_element_dir. That's a
 * privilege-escalation surface in any multi-tenant deployment. Per-user
 * writes stay open since they're RLS-scoped to the caller's sub.
 *
 * The check reads the caller's `roles` from ContextTracker.getSessionContext().
 * Stdio sessions implicitly carry 'admin' (operator IS machine owner in
 * local single-user mode). HTTP sessions carry roles populated from the
 * JWT `roles` claim — typically empty unless the operator was pre-claimed
 * via `dollhousemcp admin bootstrap`.
 *
 * Found during Phase 4.5 PoC verification on 2026-05-12.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { createStdioSession } from '../../../src/context/StdioSession.js';
import { OperatorConfigConflictError } from '../../../src/storage/operatorConfig/IOperatorConfigStore.js';
import { ConfigManager } from '../../../src/config/ConfigManager.js';

const CONSOLE_PORT_PATH = 'console.port';
const SYNC_ENABLED_PATH = 'sync.enabled';
import { InMemoryOperatorConfigStore } from '../../../src/storage/operatorConfig/InMemoryOperatorConfigStore.js';
import { InMemoryUserConfigStore } from '../../../src/storage/userConfig/InMemoryUserConfigStore.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { IFileOperationsService } from '../../../src/services/FileOperationsService.js';
import type { SessionContext } from '../../../src/context/SessionContext.js';

function makeSession(overrides: Partial<SessionContext>): SessionContext {
  return Object.freeze({
    // The in-memory store models database UUIDs.
    userId: '00000000-0000-0000-0000-000000000123',
    sessionId: 'test-session-id',
    tenantId: null,
    transport: 'http' as const,
    createdAt: Date.now(),
    ...overrides,
  });
}

/**
 * Helper: run `fn` inside a ContextTracker execution context that has
 * `session` attached. Mirrors what the HTTP transport does per-request.
 */
async function runWithSession<T>(
  contextTracker: ContextTracker,
  session: SessionContext,
  fn: () => Promise<T>,
): Promise<T> {
  const execContext = contextTracker.createSessionContext('llm-request', session);
  return contextTracker.runAsync(execContext, fn);
}

function fakeFileOps(): IFileOperationsService {
  // Minimal stub — ConfigManager façade routes through stores, not files,
  // for the paths this test exercises.
  return {} as IFileOperationsService;
}

function fakeOs() {
  return { homedir: () => '/home/testuser' } as unknown as typeof import('os');
}

describe('ConfigManager admin-role gate on per-host writes', () => {
  let operatorStore: InMemoryOperatorConfigStore;
  let userStore: InMemoryUserConfigStore;
  let contextTracker: ContextTracker;
  let manager: ConfigManager;
  const readFile = jest.fn<IFileOperationsService['readFile']>();

  beforeEach(async () => {
    operatorStore = new InMemoryOperatorConfigStore();
    userStore = new InMemoryUserConfigStore();
    contextTracker = new ContextTracker();
    manager = new ConfigManager(
      { ...fakeFileOps(), readFile },
      fakeOs(),
      operatorStore,
      userStore,
      contextTracker,
    );
    await manager.initialize();
  });

  describe('isPerHostPath classifier', () => {
    it.each([
      'version',
      CONSOLE_PORT_PATH,
      'console',
      'license.tier',
      'license',
      'elements.enhanced_index.limits.maxKeywordsToCheck',
      'elements.enhanced_index',
      'elements.default_element_dir',
    ])('classifies %s as per-host', (path) => {
      expect(ConfigManager.isPerHostPath(path)).toBe(true);
    });

    it.each([
      'user.username',
      'github.auth.use_oauth',
      SYNC_ENABLED_PATH,
      'autoLoad.token_budget',
      'retentionPolicy.defaults.ttl_days',
      'wizard.completed',
      'display.show_persona_indicator',
      'collection.auto_submit',
      'elements.auto_activate.personas',
      'source_priority.preferred_source',
    ])('classifies %s as per-user (not per-host)', (path) => {
      expect(ConfigManager.isPerHostPath(path)).toBe(false);
    });
  });

  describe('non-admin caller', () => {
    it('rejects per-host write with a clear message naming the path', async () => {
      const session = makeSession({ roles: [] });
      const result = await runWithSession(contextTracker, session, () =>
        manager.updateSetting(CONSOLE_PORT_PATH, 41716),
      );
      expect(result.success).toBe(false);
      expect(result.message).toContain(CONSOLE_PORT_PATH);
      expect(result.message).toContain("'admin' role");
      // operator_settings was NOT mutated
      const operator = await operatorStore.load();
      expect((operator.consoleConfig as { port?: number }).port).not.toBe(41716);
    });

    it('rejects writes to every per-host path category', async () => {
      const session = makeSession({ roles: ['regular-user'] }); // not admin
      const perHostPaths = [
        'license.tier',
        'elements.enhanced_index.limits.maxKeywordsToCheck',
        'elements.default_element_dir',
      ];
      for (const path of perHostPaths) {
        const result = await runWithSession(contextTracker, session, () =>
          manager.updateSetting(path, 'whatever'),
        );
        expect(result.success).toBe(false);
        expect(result.message).toContain(path);
      }
    });

    it('still allows per-user writes (RLS-scoped, no admin needed)', async () => {
      const session = makeSession({ roles: [] });
      const result = await runWithSession(contextTracker, session, () =>
        manager.updateSetting(SYNC_ENABLED_PATH, true),
      );
      expect(result.success).toBe(true);
    });
  });

  describe('reset and import authorization', () => {
    it.each([undefined, 'elements', 'console', 'license', 'version', 'elements.default_element_dir',
      'elements.enhanced_index', 'elements.enhanced_index.resources.advertise_resources',
    ])('rejects a non-admin reset of %s before modifying either store', async section => {
      const saveOperator = jest.spyOn(operatorStore, 'save');
      const saveUser = jest.spyOn(userStore, 'save');
      await runWithSession(contextTracker, makeSession({ roles: [] }), async () => {
        await manager.initialize();
        const before = structuredClone(manager.getConfig());
        const result = await manager.resetConfig(section);
        expect(result.success).toBe(false);
        expect(result.message).toContain("'admin' role");
        expect(manager.getConfig()).toEqual(before);
      });
      expect(saveOperator).not.toHaveBeenCalled();
      expect(saveUser).not.toHaveBeenCalled();
    });

    it.each([
      'console: { port: 40210 }', 'license: {}', 'version: 2',
      'elements: { enhanced_index: {} }', 'elements: { default_element_dir: /tmp }',
    ])('rejects mixed imports containing %s without modifying the cache', async yaml => {
      const saveOperator = jest.spyOn(operatorStore, 'save');
      const saveUser = jest.spyOn(userStore, 'save');
      readFile.mockResolvedValueOnce(`user: { display_name: changed }\n${yaml}`);
      await runWithSession(contextTracker, makeSession({}), async () => {
        await manager.initialize();
        const result = await manager.importConfig('config.yml');
        expect(result.success).toBe(false);
        expect(result.message).toContain("'admin' role");
        expect(manager.getConfig().user.display_name).toBeNull();
      });
      expect(saveOperator).not.toHaveBeenCalled();
      expect(saveUser).not.toHaveBeenCalled();
    });

    it('rejects full reset and operator import when a wired tracker has no session', async () => {
      readFile.mockResolvedValueOnce('console: { port: 40300 }');
      expect((await manager.resetConfig()).success).toBe(false);
      expect((await manager.importConfig('config.yml')).success).toBe(false);
    });

    it('allows an admin to import and reset operator settings without a user write', async () => {
      const saveUser = jest.spyOn(userStore, 'save');
      readFile.mockResolvedValueOnce('console: { port: 40300 }');
      await runWithSession(contextTracker, makeSession({ roles: ['admin'] }), async () => {
        expect((await manager.importConfig('config.yml')).success).toBe(true);
        expect((await operatorStore.load()).consoleConfig.port).toBe(40300);
        expect((await manager.resetConfig('console')).success).toBe(true);
        expect((await operatorStore.load()).consoleConfig.port).toBe(41715);
      });
      expect(saveUser).not.toHaveBeenCalled();
    });

    it('allows the stdio owner to import and reset both scopes', async () => {
      const owner = makeSession({ ...createStdioSession(), userId: makeSession({}).userId });
      readFile.mockResolvedValueOnce('console: { port: 40300 }\nuser: { display_name: Owner }');
      await runWithSession(contextTracker, owner, async () => {
        expect((await manager.importConfig('config.yml')).success).toBe(true);
        expect(manager.getConfig().user.display_name).toBe('Owner');
        expect(manager.getConfig().console.port).toBe(40300);
        expect((await manager.resetConfig()).success).toBe(true);
        expect(manager.getConfig().user.display_name).toBeNull();
        expect(manager.getConfig().console.port).toBe(41715);
      });
    });
  });

  describe('scope and concurrency', () => {
    it('never saves operator settings for user-only actions, including first touch', async () => {
      const fresh = new InMemoryOperatorConfigStore();
      const save = jest.spyOn(fresh, 'save');
      const cm = new ConfigManager({ ...fakeFileOps(), readFile }, fakeOs(), fresh, userStore, contextTracker);
      readFile.mockResolvedValueOnce('elements: { auto_activate: { skills: [test] } }');
      await runWithSession(contextTracker, makeSession({ roles: [] }), async () => {
        await cm.initialize();
        expect((await cm.updateSetting('user.display_name', 'Alice')).success).toBe(true);
        expect((await cm.deleteSetting('user.display_name')).success).toBe(true);
        await cm.setGitHubClientId('Ov23liABCDEFGHIJKLMN');
        expect((await cm.resetConfig('github')).success).toBe(true);
        expect((await cm.importConfig('config.yml')).success).toBe(true);
        expect(cm.getConfig().elements.auto_activate.skills).toEqual(['test']);
      });
      expect(save).not.toHaveBeenCalled();
    });

    it('rejects a stale admin snapshot and leaves a newer operator edit intact on user save', async () => {
      const admin = makeSession({ roles: ['admin'] });
      const stale = makeSession({ roles: ['admin'], userId: '00000000-0000-0000-0000-000000000456' });
      await manager.ensureUserConfigLoaded(stale.userId);
      await runWithSession(contextTracker, admin, () => manager.updateSetting(CONSOLE_PORT_PATH, 41000));
      const save = jest.spyOn(operatorStore, 'save');
      await runWithSession(contextTracker, stale, async () => {
        await expect(manager.updateSetting(CONSOLE_PORT_PATH, 42000)).rejects.toThrow(OperatorConfigConflictError);
        expect(manager.getConfig().console.port).toBe(41715);
        save.mockClear();
        expect((await manager.updateSetting('user.display_name', 'Other')).success).toBe(true);
        expect(save).not.toHaveBeenCalled();
      });
      expect((await operatorStore.load()).consoleConfig.port).toBe(41000);
    });
  });

  describe('admin caller', () => {
    it('allows per-host writes', async () => {
      const session = makeSession({ roles: ['admin'] });
      const result = await runWithSession(contextTracker, session, () =>
        manager.updateSetting(CONSOLE_PORT_PATH, 41717),
      );
      expect(result.success).toBe(true);
      const operator = await operatorStore.load();
      expect((operator.consoleConfig as { port?: number }).port).toBe(41717);
    });

    it('allows per-host writes alongside per-user writes (no surprise blocking)', async () => {
      const session = makeSession({ roles: ['admin'] });
      await runWithSession(contextTracker, session, async () => {
        const a = await manager.updateSetting('license.tier', 'paid-commercial');
        const b = await manager.updateSetting(SYNC_ENABLED_PATH, true);
        expect(a.success).toBe(true);
        expect(b.success).toBe(true);
      });
    });
  });

  describe('deleteSetting leaf safety', () => {
    it('rejects deleting an entire config section', async () => {
      const session = makeSession({ roles: ['admin'] });
      const result = await runWithSession(contextTracker, session, () =>
        manager.deleteSetting('sync'),
      );
      expect(result.success).toBe(false);
      expect(result.message).toContain('section');
      expect(manager.getSetting(SYNC_ENABLED_PATH)).toBe(false);
    });

    it('allows deleting a specific leaf setting', async () => {
      const session = makeSession({ roles: [] });
      await runWithSession(contextTracker, session, () =>
        manager.updateSetting(SYNC_ENABLED_PATH, true),
      );
      const result = await runWithSession(contextTracker, session, () =>
        manager.deleteSetting(SYNC_ENABLED_PATH),
      );
      expect(result.success).toBe(true);
      expect(result.previousValue).toBe(true);
      expect(manager.getSetting(SYNC_ENABLED_PATH)).toBe(false);
    });
  });

  describe('no-context fallback', () => {
    it('rejects per-host writes when ContextTracker is injected but no session is active', async () => {
      // Calling updateSetting OUTSIDE any contextTracker.runAsync scope —
      // common pattern for buggy callers or background tasks. The gate
      // defaults to "no roles" so privilege escalation via forgetting to
      // scope is not possible.
      const result = await manager.updateSetting(CONSOLE_PORT_PATH, 41718);
      expect(result.success).toBe(false);
      expect(result.message).toContain("'admin' role");
    });

    it('does NOT enforce the gate when ContextTracker is null (standalone / pre-DI mode)', async () => {
      // ConfigManager.createStandalone() and CapabilityIndexResourcesConfig-style
      // tests construct ConfigManager with contextTracker=null. In those modes,
      // the caller is trusted by being in-process — no session identity exists
      // to enforce a role against. This matches the policy implemented by
      // resolveUserId, which falls back to a sentinel userId in the same case.
      const standaloneStores = {
        operatorStore: new InMemoryOperatorConfigStore(),
        userStore: new InMemoryUserConfigStore(),
      };
      const standaloneManager = new ConfigManager(
        fakeFileOps(),
        fakeOs(),
        standaloneStores.operatorStore,
        standaloneStores.userStore,
        null, // no ContextTracker
      );
      await standaloneManager.initialize();
      const result = await standaloneManager.updateSetting(CONSOLE_PORT_PATH, 41719);
      expect(result.success).toBe(true);
    });
  });
});
