import { env as runtimeEnv } from '../../../src/config/env.js';
import { logger } from '../../../src/utils/logger.js';
import type { PolicyExportService } from '../../../src/services/PolicyExportService.js';
import { Agent } from '../../../src/elements/agents/Agent.js';
import type { AgentManager } from '../../../src/elements/agents/AgentManager.js';
import type { IAgentStateStore } from '../../../src/storage/IAgentStateStore.js';
import { createHttpSession } from '../../../src/context/HttpSession.js';
import { describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHttpTestEnvironment, connectHttpClient, create } from '../../helpers/httpTransportHelper.js';
import type { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { DangerZoneEnforcer } from '../../../src/security/DangerZoneEnforcer.js';
import type { IUserPathResolver } from '../../../src/paths/IUserPathResolver.js';
import type { SkillManager } from '../../../src/elements/skills/SkillManager.js';
import type { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import type { AutonomyContext } from '../../../src/elements/agents/types.js';
import { evaluateAutonomy } from '../../../src/elements/agents/autonomyEvaluator.js';
import { ElementEventDispatcher, type ElementEventHandler } from '../../../src/events/ElementEventDispatcher.js';
import { ElementType } from '../../../src/portfolio/types.js';

async function withSession(work: (env: Awaited<ReturnType<typeof createHttpTestEnvironment>>,
  handle: Awaited<ReturnType<typeof connectHttpClient>>) => Promise<void>) {
  const env = await createHttpTestEnvironment({ userIdSequence: ['alice'] });
  const handle = await connectHttpClient(env.runtime);
  try { await work(env, handle); }
  finally { await handle.disconnect(); await env.cleanup(); }
}

describe('Contextual work after session completion', () => {
  it('records a user block before reporting the unavailable challenge scope', async () => {
    await withSession(async (env, handle) => {
      const registry = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      const session = env.sessionContexts[0];
      const child = registry.get(session.sessionId)!;
      const owner = child.resolve<DangerZoneEnforcer>('DangerZoneEnforcer');
      const rootOwner = env.container.resolve<DangerZoneEnforcer>('DangerZoneEnforcer');
      const rootBlock = jest.spyOn(rootOwner, 'block');
      const manager = env.container.resolve<{
        _dangerZoneEnforcer: AutonomyContext['dangerZoneEnforcer'];
        _verificationStore: AutonomyContext['verificationStore'];
      }>('AgentManager');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const pending = tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
        await gate;
        return evaluateAutonomy({ agentName: 'contextual-review', stepCount: 1,
          currentStepDescription: 'Completed review', currentStepOutcome: 'success',
          nextActionHint: 'drop database production', riskScore: 100,
          sessionId: session.sessionId, sessionTransport: 'http',
          dangerZoneEnforcer: manager._dangerZoneEnforcer, verificationStore: manager._verificationStore });
      });
      await handle.disconnect();
      expect(registry.get(session.sessionId)).toBeUndefined();
      release();
      await expect(pending).rejects.toMatchObject({ code: 'SESSION_SCOPE_UNAVAILABLE' });
      expect(await owner.flush()).toBe(true);
      const paths = env.container.resolve<IUserPathResolver>('UserPathResolver');
      const file = path.join(paths.getUserSecurityDir(session.userId), 'blocked-agents.json');
      const snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(snapshot.blocks['contextual-review']).toBeDefined();
      expect(rootBlock).not.toHaveBeenCalled();
      rootBlock.mockRestore();
    });
  }, 45000);

  it('retains live validators and scopes late writes to the same user', async () => {
    await withSession(async (env, handle) => {
      const registry = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      const session = env.sessionContexts[0];
      const child = registry.get(session.sessionId)!;
      const scope = registry.getUserScope(session.userId);
      expect(child.resolve('PathValidator')).not.toBe(scope.resolve('PathValidator'));
      expect(child.resolve('PathValidator')).toBe(child.resolve('PathValidator'));
      expect(child.resolve('AgentStateStore')).not.toBe(scope.resolve('AgentStateStore'));
      expect(child.resolve('AgentStateStore')).toBe(child.resolve('AgentStateStore'));
      expect(child.resolve('DangerZoneEnforcer')).toBe(scope.resolve('DangerZoneEnforcer'));
      expect(child.resolve('BackupService')).toBe(scope.resolve('BackupService'));
      await handle.disconnect();
      const files = env.container.resolve<FileOperationsService>('FileOperationsService');
      const paths = env.container.resolve<IUserPathResolver>('UserPathResolver');
      const owned = path.join(paths.getUserPortfolioDir(session.userId), 'skills', 'late.md');
      await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
        expect(registry.getActiveContainer()).toBe(scope);
        await files.writeFile(owned, 'after completion');
        await expect(files.writeFile(path.join(paths.getUserPortfolioDir('bob'), 'foreign.md'), 'foreign')).rejects.toThrow();
      });
      expect(await fs.readFile(owned, 'utf8')).toBe('after completion');
    });
  }, 45000);

  it('backs up late overwrites and deletes under the user backup root', async () => {
    await withSession(async (env, handle) => {
      await create(handle.client, { operation: 'create_element', params: { element_type: 'skill',
        element_name: 'late-backup', description: 'Backup destination fixture', content: 'Original skill content.' } });
      const session = env.sessionContexts[0];
      const paths = env.container.resolve<IUserPathResolver>('UserPathResolver');
      const file = path.join(paths.getUserPortfolioDir(session.userId), 'skills', 'late-backup.md');
      const original = await fs.readFile(file, 'utf8');
      await handle.disconnect();
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      const manager = env.container.resolve<SkillManager>('SkillManager');
      let updated = '';
      await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
        const skill = await manager.load('late-backup.md');
        skill.content = 'Updated skill content.';
        await manager.save(skill, 'late-backup.md');
        updated = await fs.readFile(file, 'utf8');
        await manager.delete('late-backup.md');
      });
      const backupRoot = paths.getUserBackupsDir(session.userId);
      const names = await fs.readdir(backupRoot, { recursive: true });
      const backups: string[] = [];
      for (const name of names) {
        const target = path.join(backupRoot, name);
        if ((await fs.stat(target)).isFile()) backups.push(await fs.readFile(target, 'utf8'));
      }
      expect(backups).toContain(original);
      expect(backups).toContain(updated);
      await expect(fs.access(file)).rejects.toThrow();
      await expect(fs.access(path.join(env.testDir, '.backups'))).rejects.toThrow();
    });
  }, 45000);

  it('preserves first-save versions through AgentManager in live and completed contexts', async () => {
    await withSession(async (env, handle) => {
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      env.container.resolve('AgentStateStore'); // Warm the startup store outside HTTP, as stdio boot can do.
      const manager = env.container.resolve<AgentManager>('AgentManager');
      const session = env.sessionContexts[0];
      const save = async (name: string) => {
        const agent = new Agent({ name, description: 'First state save fixture' }, env.container.resolve('MetadataService'));
        expect(agent.getState().stateVersion).toBe(1);
        agent.updateContext('fixture', name);
        await manager.save(agent, `${name}.md`);
        expect(agent.getState().stateVersion).toBe(2);
        const paths = env.container.resolve<IUserPathResolver>('UserPathResolver');
        const stateDir = path.join(paths.getUserPortfolioDir(session.userId), 'agents', '.state');
        const entries = await fs.readdir(stateDir);
        const contents = await Promise.all(entries.filter(entry => entry.endsWith('.state.yaml')).map(entry => fs.readFile(path.join(stateDir, entry), 'utf8')));
        expect(contents.some(content => content.includes(name) && content.includes("stateVersion: '2'"))).toBe(true);
        await expect(fs.access(path.join(env.testDir, 'agents', '.state'))).rejects.toThrow();
      };
      await tracker.runAsync(tracker.createSessionContext('llm-request', session), () => save('live-first'));
      await handle.disconnect();
      await tracker.runAsync(tracker.createSessionContext('llm-request', session), () => save('completed-first'));
    });
  }, 45000);

  it('preserves the independent caches of two live sessions', async () => {
    await withSession(async (env) => {
      const registry = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const session = env.sessionContexts[0];
      const secondContext = createHttpSession({ userId: session.userId });
      const second = await env.container.createServerForHttpSession(secondContext);
      try {
        const firstStore = registry.get(session.sessionId)!.resolve<IAgentStateStore>('AgentStateStore');
        const secondStore = registry.get(secondContext.sessionId)!.resolve<IAgentStateStore>('AgentStateStore');
        expect(firstStore).not.toBe(secondStore);
        const key = { name: 'live-caches', agentElementId: 'live-caches' };
        const state = { goals: [], decisions: [], context: {}, lastActive: new Date(), sessionCount: 0, stateVersion: 0 };
        expect(await firstStore.save(key, state, 0)).toBe(1);
        expect((await secondStore.load(key))?.stateVersion).toBe(1);
        expect(await firstStore.save(key, { ...state, context: { writer: 'first' } }, 1)).toBe(2);
        expect(await secondStore.save(key, { ...state, context: { writer: 'second' } }, 1)).toBe(2);
        const persisted = await registry.getUserScope(session.userId).resolve<IAgentStateStore>('AgentStateStore').load(key);
        expect(persisted?.stateVersion).toBe(2);
        expect(persisted?.context).toEqual({ writer: 'second' });
      } finally { await second.dispose(); }
    });
  }, 45000);

  it('uses the child during disposal and the user scope after unregister', async () => {
    await withSession(async (env, handle) => {
      const registry = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      const session = env.sessionContexts[0];
      const child = registry.get(session.sessionId)!;
      const original = child.dispose.bind(child);
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const spy = jest.spyOn(child, 'dispose').mockImplementation(async () => { entered(); await gate; await original(); });
      const ending = handle.disconnect();
      try {
        await started;
        await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
          expect(registry.getActiveContainer()).toBe(child);
          expect(registry.getActiveContainer()!.resolve('ChallengeStore')).toBe(child.resolve('ChallengeStore'));
        });
      } finally { release(); await ending; spy.mockRestore(); }
      await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
        expect(registry.getActiveContainer()).toBe(registry.getUserScope(session.userId));
        expect(() => registry.getActiveContainer()!.resolve('ChallengeStore')).toThrow(expect.objectContaining({ code: 'SESSION_SCOPE_UNAVAILABLE' }));
      });
    });
  }, 45000);

  it('exports policy and cleans session state without lifecycle warnings', async () => {
    await withSession(async (env, handle) => {
      const exporter = env.container.resolve<PolicyExportService>('PolicyExportService');
      const directory = path.join(env.testDir, 'policy-output');
      await fs.mkdir(directory);
      Object.defineProperty(exporter, 'policyDir', { value: directory });
      const enabled = runtimeEnv.DOLLHOUSE_POLICY_EXPORT_ENABLED;
      runtimeEnv.DOLLHOUSE_POLICY_EXPORT_ENABLED = true;
      const warnings = jest.spyOn(logger, 'warn');
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      const session = env.sessionContexts[0];
      try {
        await tracker.runAsync(tracker.createSessionContext('llm-request', session), () => exporter.exportPolicies());
        await handle.disconnect();
        await tracker.runAsync(tracker.createSessionContext('llm-request', session), () => exporter.exportPolicies());
        expect(await fs.readFile(path.join(directory, 'dollhousemcp-crude-policies.json'), 'utf8')).toContain('exported_at');
        expect(warnings.mock.calls.filter(([message]) => String(message).includes('PolicyExportService') || String(message).includes('SessionContainer'))).toEqual([]);
      } finally { runtimeEnv.DOLLHOUSE_POLICY_EXPORT_ENABLED = enabled; warnings.mockRestore(); }
    });
  }, 45000);

  it('routes unregistered and completed session events only through the bus', async () => {
    await withSession(async (env, handle) => {
      const registry = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      const session = env.sessionContexts[0];
      const bus = env.container.resolve<ElementEventDispatcher>('ElementEventDispatcher');
      const child = registry.get(session.sessionId)!.resolve<ElementEventDispatcher>('SessionElementEventDispatcher');
      const busListener = jest.fn<ElementEventHandler>();
      const childListener = jest.fn<ElementEventHandler>();
      const cleanBus = bus.on('element:activate', busListener);
      const cleanChild = child.on('element:activate', childListener);
      const scope = jest.spyOn(registry, 'getUserScope');
      try {
        await handle.disconnect();
        for (const sessionId of [session.sessionId, 'never-registered']) {
          await tracker.runAsync(tracker.createSessionContext('llm-request', { ...session, sessionId }), async () => {
            bus.emit('element:activate', { correlationId: sessionId, elementType: ElementType.PERSONA, elementId: 'persona' });
          });
        }
        expect(busListener).toHaveBeenCalledTimes(2);
        expect(childListener).not.toHaveBeenCalled();
        expect(scope).not.toHaveBeenCalled();
      } finally { cleanBus(); cleanChild(); scope.mockRestore(); }
    });
  }, 45000);
});
