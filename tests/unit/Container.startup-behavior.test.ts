/**
 * Container Startup Behavior Tests (Non-Flaky)
 *
 * These tests verify BEHAVIOR without timing assertions.
 * Split from Container.startup.test.ts to isolate timing-sensitive tests.
 *
 * Behavior tests verify:
 * - Both checks are called
 * - Checks run in parallel (via call order tracking, not timing)
 * - Error handling works correctly
 * - Migration flows work
 *
 * Timing tests are in Container.startup-timing.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { ConfigManager } from '../../src/config/ConfigManager.js';
import type { MemoryManager } from '../../src/elements/memories/MemoryManager.js';
import type { BackgroundValidator } from '../../src/security/validation/BackgroundValidator.js';
import { createStdioSession } from '../../src/context/StdioSession.js';
import { DEFAULT_USER_CONFIG, type IUserConfigStore } from '../../src/storage/userConfig/IUserConfigStore.js';
import { DollhouseContainer } from '../../src/di/Container.js';
import type { IActivationStateStore } from '../../src/state/IActivationStateStore.js';
import { createIsolatedContainer, type IsolatedContainer } from '../helpers/integration-container.js';

describe('Container Startup - Behavior (Non-Flaky)', () => {
  let container: DollhouseContainer;
  let env: IsolatedContainer;

  beforeEach(async () => {
    env = await createIsolatedContainer();
    container = env.container;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    await env.dispose();
  });

  it('loads the stdio user after out-of-session portfolio setup and before both warmups', async () => {
    const userId = '00000000-0000-0000-0000-000000000123';
    container.replace('StdioSession', () => ({ ...createStdioSession(), userId }));
    await container.preparePortfolio();
    const manager = container.resolve<ConfigManager>('ConfigManager');
    const users = container.resolve<IUserConfigStore>('UserConfigStore');
    await users.save(userId, { ...DEFAULT_USER_CONFIG, autoloadConfig: { maxTokenBudget: 1234 } });
    expect(manager.getConfig().autoLoad.maxTokenBudget).not.toBe(1234);

    const warmups = container as unknown as {
      deferredMemoryAutoload(): Promise<void>;
      deferredActivationRestore(): Promise<void>;
    };
    const budgets: number[] = [];
    const readBudget = async () => { budgets.push(manager.getConfig().autoLoad.maxTokenBudget); };
    jest.spyOn(warmups, 'deferredMemoryAutoload').mockImplementation(readBudget);
    jest.spyOn(warmups, 'deferredActivationRestore').mockImplementation(readBudget);
    await container.completeSinkSetup();
    expect(budgets).toEqual([1234, 1234]);
  });

  it('keeps stdio memory auto-load out of shared HTTP startup', async () => {
    await container.preparePortfolio();
    await container.bootstrapHttpHandlers();
    const autoload = jest.spyOn(container.resolve<MemoryManager>('MemoryManager'), 'loadAndActivateAutoLoadMemories');
    const restore = jest.spyOn(container.resolve<IActivationStateStore>('ActivationStore'), 'initialize');
    const validate = jest.spyOn(container.resolve<BackgroundValidator>('BackgroundValidator'), 'start');

    await container.completeSinkSetup();

    expect(autoload).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  describe('Parallel Check Behavior', () => {
    it('sets up handlers without reading caller-owned persona definitions', async () => {
      await container.preparePortfolio();
      const manager = container.resolve<any>('PersonaManager');
      const storage = manager.storageLayer;
      const collection = jest.spyOn(storage, 'readCollection');
      const indexed = jest.spyOn(storage, 'readIndexedPath');
      const load = jest.spyOn(manager, 'load');
      const reload = jest.spyOn(manager, 'reload');
      await container.bootstrapHandlers();
      expect(collection).not.toHaveBeenCalled();
      expect(indexed).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    });

    it('should call both migration and portfolio checks', async () => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');

      const needsMigrationSpy = jest.spyOn(migrationManager, 'needsMigration')
        .mockResolvedValue(false);
      const existsSpy = jest.spyOn(portfolioManager, 'exists')
        .mockResolvedValue(true);

      await container.preparePortfolio();

      expect(needsMigrationSpy).toHaveBeenCalledTimes(1);
      expect(existsSpy).toHaveBeenCalledTimes(1);
    });

    it('should start both checks before either completes (parallel verification)', async () => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');

      function deferred() {
        let resolve!: () => void;
        const promise = new Promise<void>(complete => { resolve = complete; });
        return { promise, resolve };
      }

      const callOrder: string[] = [];
      const migrationStarted = deferred();
      const portfolioStarted = deferred();
      const releaseChecks = deferred();

      jest.spyOn(migrationManager, 'needsMigration').mockImplementation(async () => {
        callOrder.push('migration-start');
        migrationStarted.resolve();
        await releaseChecks.promise;
        callOrder.push('migration-end');
        return false;
      });

      jest.spyOn(portfolioManager, 'exists').mockImplementation(async () => {
        callOrder.push('portfolio-start');
        portfolioStarted.resolve();
        await releaseChecks.promise;
        callOrder.push('portfolio-end');
        return true;
      });

      const preparePromise = container.preparePortfolio();
      try {
        await Promise.race([
          Promise.all([migrationStarted.promise, portfolioStarted.promise]),
          preparePromise.then(() => { throw new Error('Bootstrap finished before both checks started'); }),
        ]);
        expect(callOrder).toContain('migration-start');
        expect(callOrder).toContain('portfolio-start');
        expect(callOrder).not.toContain('migration-end');
        expect(callOrder).not.toContain('portfolio-end');
      } finally {
        releaseChecks.resolve();
        await preparePromise;
      }

      // Both should have completed
      expect(callOrder).toContain('migration-end');
      expect(callOrder).toContain('portfolio-end');
    });
  });

  describe('Migration Flow', () => {
    it.each([true, false])('handles unreadable legacy personas with portfolio present: %s', async present => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');
      jest.spyOn(portfolioManager, 'exists').mockResolvedValue(present);
      const legacy = jest.spyOn(portfolioManager, 'hasLegacyPersonas')
        .mockRejectedValue(Object.assign(new Error('Cannot inspect legacy personas directory (EACCES)'), { code: 'EACCES' }));
      const migrate = jest.spyOn(migrationManager, 'migrate');
      const initialize = jest.spyOn(portfolioManager, 'initialize');

      if (present) {
        await container.preparePortfolio();
        expect(legacy).not.toHaveBeenCalled();
      } else {
        await expect(container.preparePortfolio()).rejects.toThrow('EACCES');
        expect(legacy).toHaveBeenCalled();
      }
      expect(migrate).not.toHaveBeenCalled();
      expect(initialize).not.toHaveBeenCalled();
    });

    it('should proceed with migration when needed', async () => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');

      jest.spyOn(migrationManager, 'needsMigration').mockResolvedValue(true);
      jest.spyOn(portfolioManager, 'exists').mockResolvedValue(false);

      const migrateSpy = jest.spyOn(migrationManager, 'migrate').mockResolvedValue({
        success: true,
        migratedCount: 5,
        errors: [],
        backedUp: true,
        backupPath: '/test/backup'
      });

      const initializeSpy = jest.spyOn(portfolioManager, 'initialize').mockResolvedValue();

      await container.preparePortfolio();

      expect(migrateSpy).toHaveBeenCalledWith({ backup: true });
      expect(initializeSpy).toHaveBeenCalled();
    });

    it('should skip migration when not needed', async () => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');

      jest.spyOn(migrationManager, 'needsMigration').mockResolvedValue(false);
      jest.spyOn(portfolioManager, 'exists').mockResolvedValue(true);

      const migrateSpy = jest.spyOn(migrationManager, 'migrate');

      await container.preparePortfolio();

      expect(migrateSpy).not.toHaveBeenCalled();
    });
  });

  describe('Error Handling', () => {
    it.each(['migration', 'portfolio', 'both'])('stops before writes when %s checks fail', async failed => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');
      const migrationError = new Error('Migration check failed');
      const portfolioError = new Error('Portfolio check failed');
      const migrationCheck = jest.spyOn(migrationManager, 'needsMigration');
      const portfolioCheck = jest.spyOn(portfolioManager, 'exists');
      if (failed === 'portfolio') migrationCheck.mockResolvedValue(true);
      else migrationCheck.mockRejectedValue(migrationError);
      if (failed === 'migration') portfolioCheck.mockResolvedValue(false);
      else portfolioCheck.mockRejectedValue(portfolioError);
      const migrate = jest.spyOn(migrationManager, 'migrate');
      const initialize = jest.spyOn(portfolioManager, 'initialize');

      await expect(container.preparePortfolio()).rejects.toMatchObject({
        cause: failed === 'portfolio' ? portfolioError : migrationError,
        message: failed === 'both'
          ? expect.stringMatching(/migration:.*portfolio:/)
          : expect.stringContaining(`${failed}:`),
      });
      expect(migrationCheck).toHaveBeenCalledTimes(1);
      expect(portfolioCheck).toHaveBeenCalledTimes(1);
      expect(migrate).not.toHaveBeenCalled();
      expect(initialize).not.toHaveBeenCalled();
    });

    it.each([[false, false], [false, true], [true, false], [true, true]])(
      'preserves successful checks (migration: %s, portfolio: %s)', async (needsMigration, portfolioExists) => {
        const migrationManager = container.resolve<any>('MigrationManager');
        const portfolioManager = container.resolve<any>('PortfolioManager');
        jest.spyOn(migrationManager, 'needsMigration').mockResolvedValue(needsMigration);
        jest.spyOn(portfolioManager, 'exists').mockResolvedValue(portfolioExists);
        const migrate = jest.spyOn(migrationManager, 'migrate').mockResolvedValue({
          success: true, migratedCount: 0, errors: [], backedUp: false,
        });
        const initialize = jest.spyOn(portfolioManager, 'initialize').mockResolvedValue(undefined);

        await container.preparePortfolio();
        expect(migrate).toHaveBeenCalledTimes(needsMigration ? 1 : 0);
        expect(initialize).toHaveBeenCalledTimes(portfolioExists ? 0 : 1);
      },
    );

    it('should handle partial migration success', async () => {
      const migrationManager = container.resolve<any>('MigrationManager');
      const portfolioManager = container.resolve<any>('PortfolioManager');

      jest.spyOn(migrationManager, 'needsMigration').mockResolvedValue(true);
      jest.spyOn(portfolioManager, 'exists').mockResolvedValue(false);

      jest.spyOn(migrationManager, 'migrate').mockResolvedValue({
        success: false,
        migratedCount: 3,
        errors: ['Failed to migrate persona4.md'],
        backedUp: true,
        backupPath: '/test/backup'
      });

      const initializeSpy = jest.spyOn(portfolioManager, 'initialize').mockResolvedValue();

      await container.preparePortfolio();

      // Should still initialize portfolio after partial migration
      expect(initializeSpy).toHaveBeenCalled();
    });
  });

  // ============================================
  // STALE ACTIVATION RETENTION
  // Regression tests for the 37x skill loading bug (Fix 3)
  // ============================================

  describe('Stale Activation Retention', () => {
    // Issue #706: Activation restore logic moved to completeDeferredSetup()
    // These tests now call both preparePortfolio() + completeDeferredSetup()

    it('should retain stale skill activations when activateSkill returns failure', async () => {
      // Resolve managers and activation store
      const skillManager = container.resolve<any>('SkillManager');
      const activationStore = container.resolve<IActivationStateStore>('ActivationStore');

      // Setup: ActivationStore has stale skill entries
      const mockActivations = [
        { name: 'real-skill', activatedAt: new Date().toISOString() },
        { name: 'stale-test-artifact', activatedAt: new Date().toISOString() },
        { name: 'another-stale', activatedAt: new Date().toISOString() },
      ];

      jest.spyOn(activationStore, 'isEnabled').mockReturnValue(true);
      jest.spyOn(activationStore, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(activationStore, 'getActivations').mockImplementation((type: string) => {
        if (type === 'skill') return [...mockActivations];
        return [];
      });
      const removeStaleSpy = jest.spyOn(activationStore, 'removeStaleActivation')
        .mockImplementation(() => {});

      // Mock activateSkill: real-skill succeeds, others fail
      jest.spyOn(skillManager, 'activateSkill').mockImplementation(async (name: string) => {
        if (name === 'real-skill') {
          return { success: true, message: 'Activated' };
        }
        return { success: false, message: `Skill '${name}' not found` };
      });

      await container.preparePortfolio();
      await container.completeDeferredSetup();

      expect(removeStaleSpy).not.toHaveBeenCalled();
      expect(activationStore.getActivations('skill')).toEqual(mockActivations);
    });

    it('should retain filename-backed stale agent activations by stable identity', async () => {
      const agentManager = container.resolve<any>('AgentManager');
      const activationStore = container.resolve<IActivationStateStore>('ActivationStore');

      jest.spyOn(activationStore, 'isEnabled').mockReturnValue(true);
      jest.spyOn(activationStore, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(activationStore, 'getActivations').mockImplementation((type: string) => {
        if (type === 'agent') {
          return [{
            name: 'Colliding Agent',
            filename: 'missing-agent.md',
            activatedAt: new Date().toISOString(),
          }];
        }
        return [];
      });
      const removeStaleSpy = jest.spyOn(activationStore, 'removeStaleActivation')
        .mockImplementation(() => {});

      const activateAgentSpy = jest.spyOn(agentManager, 'activateAgentByStorageIdentity').mockResolvedValue({
        success: false,
        message: 'Agent not found'
      });

      await container.preparePortfolio();
      await container.completeDeferredSetup();

      expect(activateAgentSpy).toHaveBeenCalledWith(
        { kind: 'file', value: 'missing-agent.md' },
        'Colliding Agent',
      );
      expect(removeStaleSpy).not.toHaveBeenCalled();
      expect(activationStore.getActivations('agent')).toHaveLength(1);
    });

    it('should restore renamed agents by stable filename', async () => {
      const agentManager = container.resolve<any>('AgentManager');
      const activationStore = container.resolve<any>('ActivationStore');

      jest.spyOn(activationStore, 'isEnabled').mockReturnValue(true);
      jest.spyOn(activationStore, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(activationStore, 'getActivations').mockImplementation((type: string) => {
        if (type === 'agent') {
          return [{
            name: 'Pre-Rename Agent',
            filename: 'stable-agent.md',
            activatedAt: new Date().toISOString(),
          }];
        }
        return [];
      });
      const activateAgentSpy = jest.spyOn(agentManager, 'activateAgentByStorageIdentity').mockResolvedValue({
        success: true,
        message: 'Activated renamed agent',
      });
      const removeStaleSpy = jest.spyOn(activationStore, 'removeStaleActivation')
        .mockImplementation(() => {});

      await container.preparePortfolio();
      await container.completeDeferredSetup();

      expect(activateAgentSpy).toHaveBeenCalledWith(
        { kind: 'file', value: 'stable-agent.md' },
        'Pre-Rename Agent',
      );
      expect(removeStaleSpy).not.toHaveBeenCalledWith('agent', 'Pre-Rename Agent');
    });

    it('should upgrade a successfully restored legacy agent record with durable identity', async () => {
      const agentManager = container.resolve<any>('AgentManager');
      const activationStore = container.resolve<IActivationStateStore>('ActivationStore');
      const identity = { kind: 'file' as const, value: 'stable-agent.md' };

      jest.spyOn(activationStore, 'isEnabled').mockReturnValue(true);
      jest.spyOn(activationStore, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(activationStore, 'getActivations').mockImplementation((type: string) => {
        if (type === 'agent') return [{ name: 'Legacy Agent', activatedAt: new Date().toISOString() }];
        return [];
      });
      const recordSpy = jest.spyOn(activationStore, 'recordActivation').mockImplementation(() => {});
      jest.spyOn(agentManager, 'activateAgent').mockResolvedValue({
        success: true,
        message: 'Activated',
        agent: { metadata: { name: 'Current Agent' } },
        identity,
      });

      await container.preparePortfolio();
      await container.completeDeferredSetup();

      expect(recordSpy).toHaveBeenCalledWith('agent', 'Current Agent', undefined, identity);
    });

    it('should retain stale persona activations when activatePersona returns failure', async () => {
      const personaManager = container.resolve<any>('PersonaManager');
      const activationStore = container.resolve<IActivationStateStore>('ActivationStore');

      jest.spyOn(activationStore, 'isEnabled').mockReturnValue(true);
      jest.spyOn(activationStore, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(activationStore, 'getActivations').mockImplementation((type: string) => {
        if (type === 'persona') return [{ name: 'deleted-persona', activatedAt: new Date().toISOString() }];
        return [];
      });
      const removeStaleSpy = jest.spyOn(activationStore, 'removeStaleActivation')
        .mockImplementation(() => {});

      jest.spyOn(personaManager, 'activatePersona').mockReturnValue({
        success: false,
        message: 'Persona not found'
      });

      await container.preparePortfolio();
      await container.completeDeferredSetup();

      expect(removeStaleSpy).not.toHaveBeenCalled();
      expect(activationStore.getActivations('persona')).toHaveLength(1);
    });

    it('should preserve persisted activations on thrown restore exceptions', async () => {
      const skillManager = container.resolve<any>('SkillManager');
      const activationStore = container.resolve<IActivationStateStore>('ActivationStore');

      jest.spyOn(activationStore, 'isEnabled').mockReturnValue(true);
      jest.spyOn(activationStore, 'initialize').mockResolvedValue(undefined);
      jest.spyOn(activationStore, 'getActivations').mockImplementation((type: string) => {
        if (type === 'skill') return [{ name: 'crash-skill', activatedAt: new Date().toISOString() }];
        return [];
      });
      const removeStaleSpy = jest.spyOn(activationStore, 'removeStaleActivation')
        .mockImplementation(() => {});

      // Simulate an unexpected throw (not normal, but defensive)
      jest.spyOn(skillManager, 'activateSkill').mockRejectedValue(
        new Error('Unexpected internal error')
      );

      // Should not crash startup
      await container.preparePortfolio();
      await container.completeDeferredSetup();

      // A storage failure is not authoritative evidence that the entry is stale.
      expect(removeStaleSpy).not.toHaveBeenCalled();
    });
  });
});
