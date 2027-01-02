import { env } from '../../../src/config/env.js';
import { activateWithNotices } from '../../../src/handlers/mcp-aql/policies/ActivationRecovery.js';
import { logger } from '../../../src/utils/logger.js';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { FileActivationStateStore } from '../../../src/state/FileActivationStateStore.js';
import { DatabaseActivationStateStore } from '../../../src/state/DatabaseActivationStateStore.js';
import { PersonaActivationStrategy } from '../../../src/handlers/strategies/PersonaActivationStrategy.js';
import { SkillActivationStrategy } from '../../../src/handlers/strategies/SkillActivationStrategy.js';
import { TemplateActivationStrategy } from '../../../src/handlers/strategies/TemplateActivationStrategy.js';
import { AgentActivationStrategy } from '../../../src/handlers/strategies/AgentActivationStrategy.js';
import { MemoryActivationStrategy } from '../../../src/handlers/strategies/MemoryActivationStrategy.js';
import { EnsembleActivationStrategy } from '../../../src/handlers/strategies/EnsembleActivationStrategy.js';
import type { PersonaIndicatorService } from '../../../src/services/PersonaIndicatorService.js';
import { createRealManagerSuite } from '../../helpers/di-mocks.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { evaluateCliToolPolicy } from '../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import { jest } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { elements } from '../../../src/database/schema/elements.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRealSkillManager, createRealEnsembleManager } from '../../helpers/di-mocks.js';
import { SkillManager } from '../../../src/elements/skills/SkillManager.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { buildSkillContent, cleanupAllTestData, closeTestDb, ensureTestUser, fixedUserId, getTestDb } from './test-db-helpers.js';

afterAll(closeTestDb);
afterEach(() => jest.restoreAllMocks());
describe.each(['skill', 'ensemble'] as const)('%s DB activation reporting', type => {
  it('observes edited, malformed and deleted definitions with a warm cache', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'activation-report-'));
    const envKey = `DOLLHOUSE_MAX_ACTIVE_${type.toUpperCase()}S`;
    const original = process.env[envKey];
    process.env[envKey] = '5';
    const user = fixedUserId(await ensureTestUser());
    const writer = new DatabaseStorageLayer(getTestDb(), user, `${type}s`);
    const manager = (type === 'skill' ? createRealSkillManager : createRealEnsembleManager)(dir,
      { storageLayerFactory: new DatabaseStorageLayerFactory(getTestDb(), user) });
    const activate = (name: string) => manager instanceof SkillManager ? manager.activateSkill(name) : manager.activateEnsemble(name, {managerFor: () => { throw new Error('No fixture members'); }});
    try {
      for (let i = 0; i < 5; i++) {
        const name = `report-${i}`;
        await writer.writeContent(`${type}s`, name, buildSkillContent(name), { author: '', version: '1.0.0', description: '', tags: [] });
      }
      for (let i = 0; i < 5; i++) expect((await activate(`report-${i}`)).success).toBe(true);
      const identity = manager['storageLayer'].getPathByName('report-0')!;
      const updateRaw = (rawContent: string) => withUserContext(getTestDb(), user(), tx =>
        tx.update(elements).set({ rawContent, updatedAt: new Date() }).where(eq(elements.id, identity)));
      await updateRaw(buildSkillContent('report-0', { description: 'Edited definition' }));
      const scan = jest.spyOn(manager['storageLayer'], 'scan');
      await activate('report-4');
      expect(scan).toHaveBeenCalledTimes(1);
      expect(manager['getCachedElementByStorageIdentity'](identity)?.metadata.description).toBe('Edited definition');
      await updateRaw('---\nname: [invalid\n---');
      expect((await activate('report-4')).message).toContain('reference "report-0" could not be loaded');
      await writer.deleteContent(`${type}s`, 'report-1');
      expect((await activate('report-4')).message).toContain('reference "report-1" could not be loaded');
    } finally {
      await manager.dispose();
      if (original === undefined) delete process.env[envKey]; else process.env[envKey] = original;
      await rm(dir, { recursive: true, force: true });
      await cleanupAllTestData();
    }
  });
});

type Cleanup = () => Promise<void>;
async function withFixture(run: (defer: (cleanup: Cleanup) => void) => Promise<void>) {
  const cleanups: Cleanup[] = [];
  const errors: unknown[] = [];
  try {
    await run(cleanup => cleanups.push(cleanup));
  } catch (error) {
    errors.push(error);
  } finally {
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Fixture and cleanup failures');
}

function ownSuite(suite: ReturnType<typeof createRealManagerSuite>, defer: (cleanup: Cleanup) => void) {
  const managers = {
    personas: suite.personaManager, skills: suite.skillManager, templates: suite.templateManager,
    agents: suite.agentManager, memories: suite.memoryManager, ensembles: suite.ensembleManager,
  };
  for (const manager of Object.values(managers)) defer(() => manager.dispose());
  return managers;
}

async function drain(store: FileActivationStateStore | DatabaseActivationStateStore) {
  if (store instanceof DatabaseActivationStateStore) await store.awaitPendingWrites();
  else await store['persist']();
}

describe.each(['file', 'database'])('stored external restrictions on %s', backend => {
  it('replicates a legacy policy missing its restriction description', () => withFixture(async defer => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'activation-guard-'));
    defer(cleanupAllTestData);
    defer(() => rm(dir, { recursive: true, force: true }));
    const user = fixedUserId(await ensureTestUser());
    const suite = createRealManagerSuite(dir, backend === 'file' ? {} : {
      storageLayerFactory: new DatabaseStorageLayerFactory(getTestDb(), user),
    });
    const managers = ownSuite(suite, defer);
    const store = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: user });
    const name = 'legacy-policy';
    const gatekeeper = { externalRestrictions: { denyPatterns: ['delete_element'] } };
    await store.create({ userId: user(), type: 'skills', name, displayName: name, writeIntent: 'replication', tags: [],
      metadata: { description: 'Legacy skill', gatekeeper }, content: 'Legacy instructions', now: new Date() });
    expect((await managers.skills.findForUpdate(name))?.element.metadata.name).toBe(name);
  }));

  it('shows the stored restriction summary for every interactive activation', () => withFixture(async defer => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'activation-guard-'));
    defer(cleanupAllTestData);
    defer(() => rm(dir, { recursive: true, force: true }));
    const user = fixedUserId(await ensureTestUser());
    const suite = createRealManagerSuite(dir, backend === 'file' ? {} : {
      storageLayerFactory: new DatabaseStorageLayerFactory(getTestDb(), user),
    });
    const managers = ownSuite(suite, defer);
    const store = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: user });
    const log = jest.spyOn(logger, 'warn');
    const publish = jest.spyOn(managers.skills as unknown as { publishActivation(key: string): unknown }, 'publishActivation');
    const strategies = {
      skills: new SkillActivationStrategy(managers.skills),
      personas: new PersonaActivationStrategy(managers.personas, { getPersonaIndicator: () => '' } as PersonaIndicatorService),
      templates: new TemplateActivationStrategy(managers.templates),
      agents: new AgentActivationStrategy(managers.agents),
      memories: new MemoryActivationStrategy(managers.memories),
      ensembles: new EnsembleActivationStrategy(managers.ensembles, { managerFor: type => managers[type] }),
    };
    const externalRestrictions = { description: 'Guard', denyPatterns: ['mcp__dollhousemcp__delete_element'] };
    for (const type of ['skills', 'personas', 'templates', 'agents', 'memories', 'ensembles'] as const) {
      const name = 'guard-' + type;
      await store.create({ userId: user(), type, name, displayName: name, writeIntent: 'replication', tags: [],
        metadata: { description: 'Guarded definition', gatekeeper: { externalRestrictions },
          ...(type === 'ensembles' ? { elements: [{ element_name: 'guard-skills', element_type: 'skills' }] } : {}),
          ...(type === 'agents' ? { goal: 'Assist carefully' } : {}) },
        content: type === 'ensembles' ? '' : 'Guarded instructions', now: new Date() });
      log.mockClear();
      const response = await activateWithNotices(() => strategies[type].activate(name));
      const text = response.content.map(part => part.text).join('\n');
      expect(text).toContain(type === 'agents' ? 'Agent activated successfully' : name);
      const expected = type === 'templates' ? 0 : type === 'ensembles' ? 2 : 1;
      expect(text.split('delete_element via mcp_aql_delete').length - 1).toBe(expected);
      expect(log.mock.calls.filter(([message]) => message === '[Activation] Stored policy')).toHaveLength(expected);
      if (type === 'skills') {
        const index = log.mock.calls.findIndex(([message]) => message === '[Activation] Stored policy');
        expect(log.mock.invocationCallOrder[index]).toBeLessThan(publish.mock.invocationCallOrder[0]);
      }
      if (type === 'ensembles') expect(text).toContain('guard-skills — denyPatterns');
    }

    const member = jest.spyOn(managers.skills, 'activateForEnsemble').mockRejectedValueOnce(new Error('Member refused'));
    const partial = await activateWithNotices(() => strategies.ensembles.activate('guard-ensembles'));
    expect(member).toHaveBeenCalledTimes(1);
    expect(partial.activationRecord?.name).toBe('guard-ensembles');
    expect(partial.content[0].text).toContain('Member refused');
    expect(partial.content[0].text).toContain('guard-skills — denyPatterns');
  }));

  it.each(['crude', 'single'] as const)('restores recoverable policies and retains refused records in %s', mode => withFixture(async defer => {
    const previous = env.MCP_AQL_ENDPOINT_MODE;
    defer(async () => { env.MCP_AQL_ENDPOINT_MODE = previous; });
    env.MCP_AQL_ENDPOINT_MODE = mode;
    const endpoint = mode === 'single' ? 'mcp__dollhousemcp__mcp_aql' : 'mcp__dollhousemcp__mcp_aql_read';
    const dir = await mkdtemp(path.join(os.tmpdir(), 'restore-guard-'));
    defer(cleanupAllTestData);
    defer(() => rm(dir, { recursive: true, force: true }));
    const user = fixedUserId(await ensureTestUser());
    const open = () => createRealManagerSuite(dir, backend === 'file' ? {} : {
      storageLayerFactory: new DatabaseStorageLayerFactory(getTestDb(), user),
    });
    const session = 'guard-session';
    const state = (suite: ReturnType<typeof open>) => backend === 'file'
      ? new FileActivationStateStore(suite.fileOperationsService, dir, session)
      : new DatabaseActivationStateStore(getTestDb(), user(), session);
    const writer = open();
    const managers = ownSuite(writer, defer);
    const active = state(writer);
    const scope = await createIntegrationContainer({ portfolioDir: dir, homeDir: dir, initializePortfolio: false, willRunProductionBootstrap: true });
    defer(scope.dispose);
    const { container } = scope;
    const store = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: user });
    const patterns = ['mcp__dollhousemcp__delete_element', 'Bash'];
    const restoredLog = jest.spyOn(logger, 'warn');
    const types = ['skill', 'persona', 'agent', 'memory', 'ensemble'] as const;
    await active.initialize();
    defer(() => drain(active));
    for (const kind of types) {
      const type = kind === 'memory' ? 'memories' : `${kind}s` as const;
      const name = 'guard-' + kind;
      await store.create({ userId: user(), type, name, displayName: name, writeIntent: 'replication', tags: [],
        metadata: { description: 'Guarded definition', gatekeeper: { externalRestrictions: {
          description: 'Guard', denyPatterns: kind === 'skill' ? patterns : [patterns[0]],
        } }, ...(kind === 'ensemble' ? { elements: [{ element_name: 'guard-skill', element_type: 'skills' }] } : {}),
        ...(kind === 'agent' ? { goal: 'Assist carefully' } : {}) },
        content: kind === 'ensemble' ? '' : 'Guarded instructions', now: new Date() });
      active.recordActivation(kind, name);
    }
    const limited = 'limited-skill';
    await store.create({ userId: user(), type: 'skills', name: limited, displayName: limited, writeIntent: 'replication',
      tags: [], content: 'Limited instructions', now: new Date(), metadata: { description: 'Limited definition',
        gatekeeper: { externalRestrictions: { description: 'Limited', allowPatterns: ['Read'] } } } });
    active.recordActivation('skill', limited);
    const blocked = 'blocked-skill';
    await store.create({ userId: user(), type: 'skills', name: blocked, displayName: blocked, writeIntent: 'replication',
      tags: [], content: 'Blocked instructions', now: new Date(), metadata: { description: 'Blocked definition',
        gatekeeper: { externalRestrictions: { description: 'Blocked', denyPatterns: [endpoint] } } } });
    await expect(managers.skills.activateSkill(blocked)).rejects.toThrow('deactivate_element');
    active.recordActivation('skill', blocked);
    await drain(active);

    const cold = open();
    const transferred = new Set<unknown>();
    const coldManagers = [cold.personaManager, cold.skillManager, cold.templateManager,
      cold.agentManager, cold.memoryManager, cold.ensembleManager];
    for (const manager of coldManagers) defer(async () => {
      if (!transferred.has(manager)) await manager.dispose();
    });
    const restored = state(cold);
    await restored.initialize();
    defer(() => drain(restored));
    for (const kind of types) expect(restored.getActivations(kind)[0]?.name).toBe('guard-' + kind);
    await container.preparePortfolio();
    const replace = async (name: string, value: unknown) => {
      const previous = container['services'].get(name)?.instance as {
        dispose?(): Promise<void>; awaitPendingWrites?(): Promise<void>;
      } | undefined;
      await previous?.awaitPendingWrites?.();
      await previous?.dispose?.();
      container.replace(name, () => value);
      expect(container.resolve(name)).toBe(value);
      transferred.add(value);
    };
    for (const [name, value] of Object.entries(cold)) {
      if (name.endsWith('Manager') && name !== 'portfolioManager' && name !== 'fileLockManager') {
        await replace(name[0].toUpperCase() + name.slice(1), value);
      }
    }
    await replace('ActivationStore', restored);
    const activate = jest.spyOn(cold.skillManager, 'activateSkill');
    await container['restoreActivations'](restored);
    expect(activate).toHaveBeenCalledWith(blocked);
    expect(restored.getActivations('skill').map(item => item.name)).toContain(blocked);
    const activeSkills = await cold.skillManager.getActiveSkills();
    expect(activeSkills.map(item => item.metadata.name)).not.toContain(blocked);
    const recovered = activeSkills.find(item => item.metadata.name === limited)!;
    expect(recovered.metadata.gatekeeper?.externalRestrictions?.allowPatterns).toEqual(['Read']);
    const removal = { operation: 'deactivate_element', element_type: 'skill', params: { element_name: limited } };
    expect(evaluateCliToolPolicy(endpoint, removal, [{ name: limited, type: 'skill', metadata: { name: limited, gatekeeper: recovered.metadata.gatekeeper } }]).behavior)
      .toBe('evaluate');
    expect(restoredLog).toHaveBeenCalledWith(expect.stringContaining('Retained stale activation reference'),
      expect.objectContaining({ elementType: 'skill', reference: blocked }));

    const flagged = restoredLog.mock.calls.filter(([message]) => message === '[Activation] Stored policy');
    expect(flagged).toHaveLength(types.length);
    for (const kind of types) {
      expect(flagged).toContainEqual(['[Activation] Stored policy', expect.objectContaining({ name: 'guard-' + kind })]);
    }
    expect(restoredLog).toHaveBeenCalledWith('[Activation] Stored policy', expect.objectContaining({
      elementType: 'skill', guidance: expect.arrayContaining([expect.stringContaining('delete_element via mcp_aql_delete')]),
    }));
    const skill = activeSkills.find(item => item.metadata.name === 'guard-skill')!;
    expect(skill.metadata.gatekeeper?.externalRestrictions?.denyPatterns).toEqual(patterns);
    const policy = [{ name: skill.metadata.name, type: 'skill', metadata: { name: skill.metadata.name, gatekeeper: skill.metadata.gatekeeper } }];
    expect(evaluateCliToolPolicy('Bash', {}, policy).behavior).toBe('deny');
    expect(evaluateCliToolPolicy('Read', {}, policy).behavior).toBe('evaluate');
    expect(evaluateCliToolPolicy('mcp__dollhousemcp__mcp_aql_delete', {}, policy).behavior).toBe('deny');
  }));
});
