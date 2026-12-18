import {BaseElementManager} from '../../../src/elements/base/BaseElementManager.js';
import {ensembleBarrier} from '../../helpers/ensembleScheduler.js';
import {TestElementCRUDHandler} from '../../helpers/TestElementCRUDHandler.js';
import {SecurityMonitor} from '../../../src/security/securityMonitor.js';
import type {ElementEventDispatcher} from '../../../src/events/ElementEventDispatcher.js';
import type {Skill} from '../../../src/elements/skills/Skill.js';
import type {Agent} from '../../../src/elements/agents/Agent.js';
import {afterAll, afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import yaml from 'js-yaml';
import {createIntegrationContainer} from '../../helpers/integration-container.js';
import {cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb} from '../database/test-db-helpers.js';
import {DatabaseStorageLayerFactory} from '../../../src/storage/DatabaseStorageLayerFactory.js';
import {ElementType} from '../../../src/portfolio/types.js';
import type {ElementManagerLookup} from '../../../src/elements/ElementManagerLookup.js';
import {Ensemble} from '../../../src/elements/ensembles/Ensemble.js';
import type {EnsembleManager} from '../../../src/elements/ensembles/EnsembleManager.js';
import type {SkillManager} from '../../../src/elements/skills/SkillManager.js';
import type {ContextTracker} from '../../../src/security/encryption/ContextTracker.js';
import type {SessionActivationRegistry} from '../../../src/state/SessionActivationState.js';
import type {PersonaManager} from '../../../src/persona/PersonaManager.js';
import type {AgentManager} from '../../../src/elements/agents/AgentManager.js';
import type {IActivationStateStore, PersistedActivation} from '../../../src/state/IActivationStateStore.js';
import {editElement} from '../../../src/handlers/element-crud/editElement.js';
import type {ElementCrudContext} from '../../../src/handlers/element-crud/types.js';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return {promise, release};
}
async function bounded<T>(work: Promise<T>, milliseconds = 500): Promise<T> {
  let timer!: NodeJS.Timeout;
  try { return await Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Operation did not return')), milliseconds);
  })]); } finally { clearTimeout(timer); }
}

afterAll(closeTestDb);
describe.each(['file', 'database'])('%s ensemble activation receipts', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let lookup: ElementManagerLookup;
  let ensembles: EnsembleManager;
  let skills: SkillManager;
  let tracker: ContextTracker;
  let registry: SessionActivationRegistry;
  const member = (name: string, type = 'skill') => ({element_name: name, element_type: type, role: 'primary', priority: 50, activation: 'always'});
  const inSession = <T>(id: string, work: () => Promise<T>) => tracker.runAsync(tracker.createSessionContext('test', {
    userId: 'local-user', sessionId: id, tenantId: null, transport: 'stdio', createdAt: 0,
  }), work);
  beforeEach(async () => {
    env = await createIntegrationContainer();
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
    }
    lookup = env.container.resolve('ElementManagerLookup');
    ensembles = lookup.managerFor(ElementType.ENSEMBLE) as EnsembleManager;
    skills = lookup.managerFor(ElementType.SKILL) as SkillManager;
    tracker = env.container.resolve('ContextTracker');
    registry = env.container.resolve('SessionActivationRegistry');
    await skills.writeDefinitionContent('---\nname: member-x\ndescription: Member fixture\ninstructions: Follow the steps\n---\nReference material\n',
      {kind: 'create', path: 'member-x.md'});
    await skills.writeDefinitionContent('---\nname: member-y\ndescription: Member fixture\ninstructions: Follow the steps\n---\nReference material\n',
      {kind: 'create', path: 'member-y.md'});
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); await cleanupAllTestData(); });
  async function create(name: string, members: ReturnType<typeof member>[], activationStrategy = 'sequential') {
    await ensembles.writeDefinitionContent(`---\n${yaml.dump({name, description: 'Receipt fixture', activationStrategy, elements: members})}---\nReference material\n`,
      {kind: 'create', path: `${name}.md`});
  }
  async function edit(name: string, members: ReturnType<typeof member>[]) {
    const context = {ensureInitialized: async () => {}, getManagerForType: type => lookup.managerFor(type),
      memoryManager: lookup.managerFor(ElementType.MEMORY), portfolioManager: env.portfolioManager} as ElementCrudContext;
    const current = await ensembles.findByName(name);
    const removed = current!.metadata.elements.filter(item => !members.some(next => next.element_name === item.element_name))
      .map(item => ({element_name: item.element_name, _remove: true}));
    const result = await editElement(context, {name, type: ElementType.ENSEMBLE, input: {elements: [...members, ...removed]}});
    expect(result.content[0].text).toContain('✅');
  }
  async function activeNames() { return (await skills.getActiveSkills()).map(item => item.metadata.name); }

  it.each(['manager', 'handler'])('deleted member finish cannot affect a recreated definition: %s', async route => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      const finish = jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValueOnce(new Error('Finisher unavailable'));
      expect((await ensembles.deactivateEnsemble('outer', lookup)).incomplete).toBe(true);
      if (route === 'manager') await skills.delete('member-x');
      else await makeHandler().deleteElement({name: 'member-x', type: 'skills'});
      expect(await skills.findByName('member-x')).toBeUndefined();
      await skills.writeDefinitionContent('---\nname: member-x\ndescription: Recreated member\ninstructions: New instructions\n---\nNew content\n', {kind: 'create', path: 'member-x.md'});
      const fresh = (await skills.findByName('member-x'))!;
      const deactivate = jest.spyOn(fresh, 'deactivate');
      const dispatcher = env.container.resolve<ElementEventDispatcher>('ElementEventDispatcher');
      const event = jest.spyOn(dispatcher, 'emit');
      const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      const result = await skills.deactivateByActivationKey('member-x');
      expect(result.outcome).toBe('absent');
      expect(result.message).toContain('No active');
      expect(deactivate).not.toHaveBeenCalled();
      expect(finish).toHaveBeenCalledTimes(1);
      expect(event).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });
  });

  it('nested member failure notice appears once through two ancestors', async () => {
    await create('inner', [member('member-x')]); await create('middle', [member('inner', 'ensemble')]);
    await create('outer', [member('middle', 'ensemble')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValueOnce(new Error('Finisher unavailable'));
      const result = await ensembles.deactivateEnsemble('outer', lookup);
      expect(result.incomplete).toBe(true);
      expect(result.notices).toEqual(["Skill 'member-x' was released but its deactivation did not complete: Finisher unavailable."]);
      expect(result.message.match(/Finisher unavailable/g)).toHaveLength(1);
      expect(result.notices?.join(' ')).not.toMatch(/Ensemble.*deactivated/);
    });
  });

  it.each([false, true])('no-receipt nested absence versus failed lookup: %s', async lookupFailed => {
    await create('outer', [member('missing', 'ensemble')]);
    await inSession('one', async () => {
      registry.getOrCreate('one').ensembles.add('outer');
      if (lookupFailed) {
        const find = ensembles['findForDeactivation'].bind(ensembles);
        jest.spyOn(ensembles as any, 'findForDeactivation').mockImplementation((name: string) => name === 'missing'
          ? Promise.resolve({lookupFailed: true}) : find(name));
      }
      const result = await ensembles.deactivateEnsemble('outer', lookup);
      expect(result.success).toBe(true);
      expect(result.incomplete).toBe(lookupFailed);
      expect(result.notices?.join(' ')).not.toContain('not found');
      if (lookupFailed) expect(result.notices?.join(' ')).toContain('could not be loaded');
    });
  });

  it('resolver failure does not interrupt rollback of the remaining members', async () => {
    await create('outer', [member('member-x'), member('member-y')]);
    await inSession('one', async () => {
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementationOnce(async function(this: Ensemble, ...args) {
        await run.apply(this, args);
        jest.spyOn(skills as any, 'resolveActivationSet')
          .mockImplementationOnce(() => { throw new Error('Resolver unavailable'); })
          .mockImplementationOnce(() => { throw new Error('Resolver unavailable'); });
        throw new Error('Root failed');
      });
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.success).toBe(false);
      expect(result.notices).toContain("Skill 'member-x' deactivation did not complete: Resolver unavailable.");
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(registry.get('one')!.ensembles.has('outer')).toBe(false);
      expect(skills.isActivationKeyActive('member-y')).toBe(false);
      expect(skills.isActivationKeyActive('member-x')).toBe(true);
    });
  });

  it.each(['release-first', 'republish-first', 'third-sibling'])('sibling publication: %s', async order => {
    const names = order === 'third-sibling' ? ['left', 'right', 'third'] : ['left', 'right'];
    for (const name of names) await create(name, [member('member-x')]);
    await create('outer', names.map(name => member(name, 'ensemble')));
    await inSession('one', async () => {
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        const result = await run.apply(this, args);
        if (this.metadata.name === 'outer' || (order !== 'republish-first' && names.includes(this.metadata.name))) throw new Error('Activation failed');
        return result;
      });
      const finish = jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValue(new Error('Finisher unavailable'));
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.success).toBe(false);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(registry.get('one')!.ensembles.size).toBe(0);
      expect(skills.isActivationKeyActive('member-x')).toBe(false);
      expect(finish).toHaveBeenCalledTimes(order === 'republish-first' ? 1 : names.length);
      expect(result.notices?.join(' ')).toContain("Skill 'member-x' was released but its deactivation did not complete");
      expect(result.notices?.join(' ')).not.toMatch(/retry/i);
    });
  });

  it.each(['left', 'right'])('diamond failed finisher in %s branch', async failing => {
    await create('inner', []);
    await create('left', [member('inner', 'ensemble')]); await create('right', [member('inner', 'ensemble')]);
    // Put the failing producer last so its prior is another publication in this invocation.
    const first = failing === 'right' ? 'left' : 'right';
    await create('outer', [member(first, 'ensemble'), member(failing, 'ensemble')]);
    await inSession('one', async () => {
      let innerCalls = 0;
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        if (this.metadata.name === 'inner' && ++innerCalls === 2) {
          this.metadata.elements = [member('member-x')] as any; this.syncElementsFromMetadata();
        }
        const result = await run.apply(this, args);
        if (this.metadata.name === 'outer' || this.metadata.name === failing || (this.metadata.name === 'inner' && innerCalls === 2)) throw new Error('Branch failed');
        return result;
      });
      jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValueOnce(new Error('Finisher unavailable'));
      await ensembles.activateEnsemble('outer', lookup);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(registry.get('one')!.ensembles.size).toBe(0);
      expect(skills.isActivationKeyActive('member-x')).toBe(false);
    });
  });

  it.each(['direct-inner', 'original-root'])('restores prior receipt after inner itself fails: %s', async ownership => {
    await create('inner', [member('member-y')]);
    await create('original', [member('inner', 'ensemble')]); await create('failed', [member('inner', 'ensemble')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble(ownership === 'direct-inner' ? 'inner' : 'original', lookup);
      const state = registry.get('one')!;
      const prior = [...state.ensembleReceipts.values()].find(r => r.name === 'inner')!;
      await edit('inner', [member('member-y'), member('member-x')]);
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        const result = await run.apply(this, args);
        if (['inner', 'failed'].includes(this.metadata.name)) throw new Error('Inner or root failed');
        return result;
      });
      const finish = jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValueOnce(new Error('Finisher unavailable'));
      const failed = await ensembles.activateEnsemble('failed', lookup);
      expect(finish).toHaveBeenCalledTimes(1);
      await expect(finish.mock.results[0].value).rejects.toThrow('Finisher unavailable');
      expect(state.ensembleReceipts.get(prior.reference)).toBe(prior);
      await ensembles.deactivateEnsemble('failed', lookup);
      expect(state.ensembleReceipts.get(prior.reference)).toBe(prior);
      expect(state.ensembles.has('inner')).toBe(true);
      expect(skills.isActivationKeyActive('member-y')).toBe(true);
      expect(failed.notices?.join(' ')).toContain('Finisher unavailable');
      await ensembles.deactivateEnsemble(ownership === 'direct-inner' ? 'inner' : 'original', lookup);
      expect(state.ensembles.has('inner')).toBe(false);
      expect(skills.isActivationKeyActive('member-y')).toBe(false);
      expect(state.ensembleReceipts.size).toBe(0);
    });
  });

  it('two failed inner changes leave no receipt debt', async () => {
    await create('inner', [member('member-x')]);
    await create('left', [member('inner', 'ensemble')]); await create('right', [member('inner', 'ensemble')]);
    await create('outer', [member('left', 'ensemble'), member('right', 'ensemble')]);
    await inSession('one', async () => {
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        await run.apply(this, args); throw new Error('Activation failed');
      });
      const finish = jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValue(new Error('Finisher unavailable'));
      await ensembles.activateEnsemble('outer', lookup);
      expect(finish).toHaveBeenCalledTimes(2);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(skills.isActivationKeyActive('member-x')).toBe(false);
    });
  });

  it.each(['again', 'republish', 'ensemble-deleted', 'member-deleted', 'raw-clear'])('pending member finish: %s', async mode => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      const finish = jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValueOnce(new Error('Finisher unavailable'));
      const result = await ensembles.deactivateEnsemble('outer', lookup);
      expect(result.incomplete).toBe(true);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(registry.get('one')!.ensembles.has('outer')).toBe(false);
      const pending = () => (skills as any).pendingDeactivationFinishes.get(registry.get('one')!.skills)?.has('member-x') ?? false;
      expect(pending()).toBe(true);
      if (mode === 'again') {
        finish.mockRejectedValueOnce(new Error('Still unavailable'));
        await expect(skills.deactivateSkill('member-x')).rejects.toThrow('Still unavailable');
        expect(pending()).toBe(true);
      }
      if (mode === 'republish') { await skills.activateSkill('member-x'); expect(pending()).toBe(false); }
      if (mode === 'ensemble-deleted') await ensembles.delete('outer');
      if (mode === 'member-deleted') {
        await skills.delete('member-x');
        expect(pending()).toBe(false);
        expect((await skills.deactivateSkill('member-x')).success).toBe(false);
        expect(finish).toHaveBeenCalledTimes(1);
        return;
      }
      if (mode === 'raw-clear') {
        expect(skills.releaseActivationReference('member-x')).toMatchObject({released: false, outcome: 'absent'});
        expect(finish).toHaveBeenCalledTimes(1); expect(pending()).toBe(true);
      }
      expect((await skills.deactivateSkill('member-x')).success).toBe(true);
      expect(finish).toHaveBeenCalledTimes(mode === 'again' ? 3 : 2);
      expect(pending()).toBe(false);
    });
  });

  it('explicit deactivation persists root off and reports only member failure', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      const handler = makeHandler();
      await handler.activateElement('outer', 'ensembles');
      const store = (handler as any).getSessionActivationStore() as IActivationStateStore;
      expect(store.getActivations('ensembles')).toHaveLength(1);
      jest.spyOn(skills as any, 'finishDeactivation').mockRejectedValueOnce(new Error('Finisher unavailable'));
      const result = await handler.deactivateElement('outer', 'ensembles');
      expect(result.content[0].text).toContain('⚠️');
      expect(result.content[0].text).toContain("Skill 'member-x' was released but its deactivation did not complete");
      expect(result.content[0].text).not.toMatch(/retry|not found/i);
      expect(store.getActivations('ensembles')).toHaveLength(0);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(registry.get('one')!.ensembles.has('outer')).toBe(false);
    });
  });

  it.each(['throw','cancel','success'])('auto-load prepares before publication: %s', async mode => {
    const {manager, name} = await lifecycleFixture(ElementType.MEMORY);
    await inSession('one', async () => {
      const memory = (await manager.resolveForEnsemble(name))!;
      const original = memory.activate!.bind(memory); let cancelled = false; let publishedDuringPreparation = false;
      jest.spyOn(memory, 'activate').mockImplementationOnce(async () => {
        publishedDuringPreparation = manager.isActivationKeyActive(manager.activationKeyOf(memory));
        if (mode === 'throw') throw new Error('Preparation failed');
        await original(); cancelled = mode === 'cancel';
      });
      const counts = {loaded: 0, skipped: 0, totalTokens: 0}; const errors: string[] = [];
      const fence = mode === 'cancel' ? () => { if (cancelled) throw new Error('Operation cancelled'); } : undefined;
      const work = (manager as any).activateAutoLoadMemory(memory, errors, counts, fence);
      if (mode === 'cancel') await expect(work).rejects.toThrow('Operation cancelled');
      else await work;
      expect(publishedDuringPreparation).toBe(false);
      expect(manager.isActivationKeyActive(manager.activationKeyOf(memory))).toBe(mode === 'success');
      expect(counts.loaded).toBe(mode === 'success' ? 1 : 0);
      if (mode === 'throw') { expect(counts.skipped).toBe(1); expect(errors.join(' ')).toContain('Preparation failed'); }
    });
  });

  it.each([false, true])('nested diamond resolves rolled-back prior receipts (preactive=%s)', async preactive => {
    await create('inner', [member('member-x')]);
    await create('left', [member('inner', 'ensemble')]);
    await create('right', [member('inner', 'ensemble')]);
    await create('outer', [member('left', 'ensemble'), member('right', 'ensemble')], 'all');
    await inSession('one', async () => {
      if (preactive) await ensembles.activateEnsemble('inner', lookup);
      const reference = ensembles.storageReferenceOf((await ensembles.findByName('inner'))!);
      const originalReceipt = registry.get('one')?.ensembleReceipts.get(reference);
      const leftReady = ensembleBarrier(); const rightReady = ensembleBarrier();
      const leftDone = ensembleBarrier(); const finishLeft = ensembleBarrier(); const finishRight = ensembleBarrier();
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        if (this.metadata.name === 'right') await leftReady.promise;
        const result = await run.apply(this, args);
        if (this.metadata.name === 'left') { leftReady.release(); await finishLeft.promise; throw new Error('Left failed'); }
        if (this.metadata.name === 'right') { rightReady.release(); await finishRight.promise; throw new Error('Right failed'); }
        return result;
      });
      const deactivate = Ensemble.prototype.deactivate;
      jest.spyOn(Ensemble.prototype, 'deactivate').mockImplementation(async function(this: Ensemble) {
        await deactivate.call(this); if (this.metadata.name === 'left') leftDone.release();
      });
      const work = ensembles.activateEnsemble('outer', lookup);
      await rightReady.promise; finishLeft.release(); await leftDone.promise; finishRight.release();
      expect((await work).success).toBe(true);
      expect(registry.get('one')!.ensembles.has('outer')).toBe(true);
      expect(registry.get('one')!.ensembles.has('inner')).toBe(preactive);
      expect(registry.get('one')!.ensembleReceipts.get(reference)).toBe(originalReceipt);
    });
  });

  it('synchronous persona cleanup never returns a running promise', async () => {
    const {manager, name} = await lifecycleFixture(ElementType.PERSONA);
    const personas = manager as PersonaManager;
    await inSession('one', async () => {
      await personas.activatePersona(name);
      const persona = (await personas.resolveForEnsemble(name))!;
      jest.spyOn(personas, 'findPersona').mockReturnValue(persona as any);
      const release = personas.deactivateByActivationKey(persona.filename);
      const direct = personas.deactivatePersona(name);
      await release;
      expect(direct.success).toBe(true);
      expect(direct.message).not.toContain('already inactive');
    });
  });

  it.each(['introducer-first', 'toucher-first', 'toucher-then-introducer', 'both-fail', 'root-fails', 'outside-chain', 'reintroduced'])('sibling lifetime ownership: %s', async mode => {
    await create('left', [member('member-x')]);
    await create('right', [member('member-x')]);
    await create('outer', [member('left', 'ensemble'), member('right', 'ensemble')], 'all');
    await inSession('one', async () => {
      const leftPublished = ensembleBarrier(); const rightPublished = ensembleBarrier();
      const releaseLeft = ensembleBarrier(); const releaseRight = ensembleBarrier(); const leftRetired = ensembleBarrier(); const rightRetired = ensembleBarrier();
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        if (this.metadata.name === 'right') await leftPublished.promise;
        const result = await run.apply(this, args);
        if (this.metadata.name === 'left') { leftPublished.release(); await releaseLeft.promise; }
        if (this.metadata.name === 'right') { rightPublished.release(); await releaseRight.promise; }
        if (this.metadata.name === 'left' && mode !== 'toucher-first') throw new Error('Left failed');
        if (this.metadata.name === 'right' && ['toucher-first', 'toucher-then-introducer', 'both-fail'].includes(mode)) throw new Error('Right failed');
        if (this.metadata.name === 'outer' && ['root-fails', 'outside-chain', 'reintroduced'].includes(mode)) throw new Error('Root failed');
        return result;
      });
      const deactivate = Ensemble.prototype.deactivate;
      jest.spyOn(Ensemble.prototype, 'deactivate').mockImplementation(async function(this: Ensemble) {
        await deactivate.call(this);
        if (this.metadata.name === 'left') leftRetired.release();
        if (this.metadata.name === 'right') rightRetired.release();
      });
      // Order an outside operation between sibling publications.
      const resolve = skills.resolveForEnsemble.bind(skills); let resolves = 0;
      jest.spyOn(skills, 'resolveForEnsemble').mockImplementation(async name => {
        if (++resolves === 2) {
          if (mode === 'outside-chain') await skills.activateSkill(name);
          if (mode === 'reintroduced') await skills.deactivateSkill(name);
        }
        return resolve(name);
      });
      const work = ensembles.activateEnsemble('outer', lookup);
      await rightPublished.promise;
      let activeAfterFirstRollback: boolean;
      if (['toucher-first', 'toucher-then-introducer'].includes(mode)) {
        releaseRight.release(); await rightRetired.promise;
        activeAfterFirstRollback = skills.isActivationKeyActive('member-x'); releaseLeft.release();
      }
      else {
        releaseLeft.release(); await leftRetired.promise;
        activeAfterFirstRollback = skills.isActivationKeyActive('member-x');
        releaseRight.release();
      }
      const result = await work;
      expect(activeAfterFirstRollback).toBe(true);
      expect(skills.isActivationKeyActive('member-x')).toBe(['introducer-first','toucher-first','outside-chain'].includes(mode));
      if (mode === 'outside-chain') expect(result.notices?.join(' ')).toContain('left active: re-activated');
      if (['root-fails','both-fail','reintroduced'].includes(mode)) expect(registry.get('one')!.skills.size).toBe(0);
    });
  });

  it.each(['direct', 'other-root', 'absent'])('outside publication/deactivation: %s', async mode => {
    await create('outer', [member('member-x')]); await create('other', [member('member-x')]);
    await inSession('one', async () => {
      const published = ensembleBarrier(); const finish = ensembleBarrier();
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        const result = await run.apply(this, args);
        if (this.metadata.name === 'outer') { published.release(); await finish.promise; throw new Error('Root failed'); }
        return result;
      });
      const work = ensembles.activateEnsemble('outer', lookup); await published.promise;
      const cleanup = jest.spyOn(skills as any, 'finishDeactivation');
      if (mode === 'direct') await skills.activateSkill('member-x');
      if (mode === 'other-root') await ensembles.activateEnsemble('other', lookup);
      if (mode === 'absent') await skills.deactivateSkill('member-x');
      cleanup.mockClear(); finish.release(); const result = await work;
      expect(skills.isActivationKeyActive('member-x')).toBe(mode !== 'absent');
      expect(cleanup).not.toHaveBeenCalled();
      if (mode === 'absent') expect(result.notices?.join(' ')).not.toContain('left active');
      else expect(result.notices?.join(' ')).toContain('left active: re-activated after this ensemble published it');
    });
  });

  it('delayed rollback finisher cannot damage a newer publication', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      const shared = (await skills.resolveForEnsemble('member-x'))!;
      jest.spyOn(skills, 'resolveForEnsemble').mockResolvedValue(shared);
      jest.spyOn(skills, 'findByName').mockResolvedValue(shared);
      const entered = ensembleBarrier(); const finish = ensembleBarrier();
      const original = (skills as any).finishDeactivation.bind(skills);
      jest.spyOn(skills as any, 'finishDeactivation').mockImplementationOnce(async (...args: unknown[]) => {
        entered.release(); await finish.promise; return original(...args);
      });
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementationOnce(async function(this: Ensemble, ...args) {
        await run.apply(this, args); throw new Error('Root failed');
      });
      const work = ensembles.activateEnsemble('outer', lookup); await entered.promise;
      const activated = await skills.activateSkill('member-x');
      activated.skill!.metadata.parameters = [{name: 'secret', type: 'string', description: 'Lifetime marker', required: false}];
      activated.skill!.setParameter('secret', 'new-lifetime');
      finish.release(); await work;
      expect(skills.isActivationKeyActive('member-x')).toBe(true);
      expect(activated.skill!.getStatus()).toBe('active');
      expect(activated.skill!.getParameter('secret')).toBe('new-lifetime');
    });
  });

  it('shared template survives a failing branch', async () => {
    const {manager, name} = await lifecycleFixture(ElementType.TEMPLATE);
    const template = (await manager.resolveForEnsemble(name))!;
    jest.spyOn(manager, 'resolveForEnsemble').mockResolvedValue(template);
    await create('left', [member(name, 'template')]); await create('right', [member(name, 'template')]);
    await create('outer', [member('left','ensemble'),member('right','ensemble')], 'all');
    await inSession('one', async () => {
      const ready = ensembleBarrier(); const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble,...args) {
        const result = await run.apply(this,args);
        if (this.metadata.name === 'right') ready.release();
        if (this.metadata.name === 'left') { await ready.promise; throw new Error('Left failed'); }
        return result;
      });
      await ensembles.activateEnsemble('outer', lookup);
      expect((await manager.resolveForEnsemble(name))!.getStatus()).toBe('active');
    });
  });

  it.each([false, true])('persona delete restore matches rollback lifetime (outside=%s)', async outside => {
    const {manager, name} = await lifecycleFixture(ElementType.PERSONA);
    const personas = manager as PersonaManager;
    await inSession('one', async () => {
      await personas.activatePersona(name);
      const persona = (await personas.resolveForEnsemble(name))!;
      const expected = registry.get('one')!.personas.lifetimeOf(persona.filename)!;
      if (outside) await personas.activatePersona(name);
      const target = await personas.resolveDeletionTarget(persona.filename);
      const entered = ensembleBarrier(); const finish = ensembleBarrier();
      jest.spyOn(BaseElementManager.prototype, 'deleteResolved').mockImplementationOnce(async () => {
        entered.release(); await finish.promise; throw new Error('Delete unavailable');
      });
      const deleting = personas.deleteResolved(target!);
      const observed = expect(deleting).rejects.toThrow('Delete unavailable');
      await entered.promise;
      await personas.deactivateByActivationKey(persona.filename, expected);
      finish.release(); await observed;
      expect(registry.get('one')!.personas.has(persona.filename)).toBe(outside);
    });
  });

  it('failed nested activation does not enroll its old active receipt', async () => {
    await create('inner', [member('member-x')]); await create('outer', [member('inner','ensemble')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('inner', lookup);
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble,...args) {
        if (this.metadata.name === 'inner') throw new Error('Nested failed');
        return run.apply(this,args);
      });
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.receipt!.members.size).toBe(0);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(registry.get('one')!.ensembles.has('inner')).toBe(true);
    });
  });

  function makeHandler() {
    const c = env.container;
    const handler = new TestElementCRUDHandler(skills, c.resolve('TemplateManager'), c.resolve('TemplateRenderer'),
      c.resolve('AgentManager'), c.resolve('MemoryManager'), ensembles, c.resolve('PersonaManager'), env.portfolioManager,
      c.resolve('InitializationService'), c.resolve('PersonaIndicatorService'), c.resolve('FileOperationsService'),
      c.resolve('ElementQueryService'), c.resolve('ValidationRegistry'), c.resolve('ActivationMetricsTracker'),
      {managerLookup: lookup, activationStore: c.resolve('ActivationStore'), activationRegistry: registry, contextTracker: tracker});
    jest.spyOn(handler as any, 'ensureInitialized').mockResolvedValue(undefined);
    return handler;
  }

  it.each(['direct', 'refused', 'nested', 'shared', 'template'])('treats absent cleanup as complete: %s', async mode => {
    let name = 'member-x';
    let type = 'skill';
    if (mode === 'nested') { await create('inner', [member(name)]); name = 'inner'; type = 'ensemble'; }
    if (mode === 'template') { const fixture = await lifecycleFixture(ElementType.TEMPLATE); name = fixture.name; type = 'template'; }
    await create('outer', [member(name, type)]);
    await create('other', [member(name, type)]);
    await inSession('one', async () => {
      if (mode === 'refused') jest.spyOn(skills, 'activateForEnsemble').mockResolvedValueOnce({success: false, message: 'Refused'});
      await ensembles.activateEnsemble('outer', lookup);
      if (mode === 'direct') await skills.deactivateSkill(name);
      if (mode === 'nested') await ensembles.deactivateEnsemble(name, lookup);
      if (mode === 'shared') { await ensembles.activateEnsemble('other', lookup); await ensembles.deactivateEnsemble('other', lookup); }
      if (mode === 'template') jest.spyOn(lookup.managerFor(ElementType.TEMPLATE) as any, 'getCachedElementsForCurrentNamespace').mockReturnValue([]);
      expect((await ensembles.deactivateEnsemble('outer', lookup)).success).toBe(true);
      expect((await ensembles.deactivateEnsemble('outer', lookup)).success).toBe(true);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
    });
  });

  it.each(['direct', 'roots', 'siblings'])('attributes publication after the awaited hook: %s', async mode => {
    await create('failed', [member('member-x')]);
    await create('survivor', [member('member-x')]);
    await create('outer', [member('failed', 'ensemble'), member('survivor', 'ensemble')], 'all');
    await inSession('one', async () => {
      const entered = barrier(); const published = barrier();
      const hook = skills.activateForEnsemble.bind(skills);
      let attempts = 0;
      jest.spyOn(skills, 'activateForEnsemble').mockImplementation(async (element, fence) => {
        if (++attempts === 1) { entered.release(); await published.promise; }
        else { const result = await hook(element, fence); published.release(); return result; }
        return hook(element, fence);
      });
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
        if (this.metadata.name === 'survivor') await entered.promise;
        const result = await run.apply(this, args);
        if (this.metadata.name === 'failed') throw new Error('Commit failed');
        return result;
      });
      const work = ensembles.activateEnsemble(mode === 'siblings' ? 'outer' : 'failed', lookup);
      await entered.promise;
      if (mode === 'direct') { await skills.activateSkill('member-x'); published.release(); }
      if (mode === 'roots') await ensembles.activateEnsemble('survivor', lookup);
      await work;
      expect(skills.isActivationKeyActive('member-x')).toBe(true);
      if (mode !== 'direct') expect(registry.get('one')!.ensembles.has('survivor')).toBe(true);
    });
  });

  it('cancelled template preparation does not undo the shared definition', async () => {
    const {manager, name} = await lifecycleFixture(ElementType.TEMPLATE);
    const element = (await manager.resolveForEnsemble(name))!;
    const deactivate = jest.spyOn(element, 'deactivate');
    let checks = 0;
    await expect(manager.activateForEnsemble(element, {assertCurrent() {
      if (++checks === 2) throw new Error('Cancelled');
    }})).rejects.toThrow('Cancelled');
    expect(deactivate).not.toHaveBeenCalled();
  });


  it.each(['direct-timeout', 'other-root', 'edited-in'])('preserves prior member ownership on rollback: %s', async mode => {
    await create('outer', mode === 'edited-in' ? [member('member-y')] : [member('member-x'), member('member-y')]);
    await create('owner', [member('member-x')]);
    await inSession('one', async () => {
      if (mode === 'other-root') await ensembles.activateEnsemble('owner', lookup);
      else await skills.activateSkill('member-x');
      if (mode === 'edited-in') {
        const initial = await ensembles.activateEnsemble('outer', lookup);
        expect([...initial.receipt!.members.values()].map(item => item.name)).toEqual(['member-y']);
        await edit('outer', [member('member-x'), member('member-y')]);
      }
      const blocked = barrier();
      if (mode === 'direct-timeout') {
        const activate = skills.activateForEnsemble.bind(skills);
        jest.spyOn(skills, 'activateForEnsemble').mockImplementation(async (element, fence) => {
          if (element.metadata.name === 'member-y') await blocked.promise;
          return activate(element, fence);
        });
        const limits = Ensemble.prototype['getEffectiveLimits'];
        jest.spyOn(Ensemble.prototype as any, 'getEffectiveLimits').mockImplementation(function(this: Ensemble) {
          return {...limits.call(this), MAX_ACTIVATION_TIME: 100};
        });
      } else {
        const run = Ensemble.prototype.runActivation;
        jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementationOnce(async function(this: Ensemble, ...args) {
          await run.apply(this, args);
          throw new Error('Commit failed');
        });
      }
      try {
        const result = await ensembles.activateEnsemble('outer', lookup);
        expect(result.success).toBe(false);
        expect(skills.isActivationKeyActive('member-x')).toBe(true);
        if (mode === 'other-root') expect(registry.get('one')!.ensembles.has('owner')).toBe(true);
      } finally { blocked.release(); }
    });
  });

  it('rolls back a newly revived member even when an older receipt lists it', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      await skills.deactivateSkill('member-x');
      const run = Ensemble.prototype.runActivation;
      jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementationOnce(async function(this: Ensemble, ...args) {
        await run.apply(this, args);
        throw new Error('Commit failed');
      });
      expect((await ensembles.activateEnsemble('outer', lookup)).success).toBe(false);
      expect(skills.isActivationKeyActive('member-x')).toBe(false);
      expect(registry.get('one')!.ensembles.has('outer')).toBe(true);
    });
  });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.PERSONA])(
    'activates the resolved %s identity when a second name lookup would collide', async type => {
      const {manager, name} = await lifecycleFixture(type);
      await create('outer', [member(name, type)]);
      await inSession('one', async () => {
        const selected = (await manager.resolveForEnsemble(name))!;
        const wrong = Object.create(selected);
        wrong.metadata = {...selected.metadata, name: 'colliding-definition'};
        if (type === ElementType.PERSONA) wrong.filename = 'colliding.md';
        jest.spyOn(manager, 'resolveForEnsemble').mockResolvedValue(selected);
        jest.spyOn(manager, 'findByName').mockResolvedValue(wrong);
        if (type === ElementType.PERSONA) jest.spyOn(manager as PersonaManager, 'findPersonaAsync').mockResolvedValue(wrong);
        const result = await ensembles.activateEnsemble('outer', lookup);
        expect(result.activation?.success).toBe(true);
        expect(manager.isActivationKeyActive(manager.activationKeyOf(selected))).toBe(true);
        expect(manager.isActivationKeyActive(manager.activationKeyOf(wrong))).toBe(false);
        expect([...result.receipt!.members.values()][0].activationReference).toBe(manager.activationKeyOf(selected));
      });
    });

  it('keeps nested partial activation active with notices and scans once', async () => {
    await create('inner', [member('member-x'), member('missing')]);
    await create('outer', [member('inner', 'ensemble')]);
    await inSession('one', async () => {
      const refresh = jest.spyOn(ensembles as any, 'scanAndEvict');
      const pressure = jest.spyOn(ensembles as any, 'reportActiveSetPressure');
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.activation?.success).toBe(true);
      expect(result.notices?.join(' ')).toContain('missing');
      expect([...registry.get('one')!.ensembles].sort()).toEqual(['inner', 'outer']);
      expect(skills.isActivationKeyActive('member-x')).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(pressure).toHaveBeenCalledTimes(1);
    });
  });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.AGENT, ElementType.PERSONA, ElementType.TEMPLATE])(
    'reports no release for an unknown %s activation key', async type => {
      expect((await lookup.managerFor(type).deactivateByActivationKey('unknown-key')).success).toBe(false);
    });

  async function lifecycleFixture(type: ElementType) {
    const manager = lookup.managerFor(type);
    const name = 'lifecycle-member';
    const content = type === ElementType.MEMORY ? `metadata:\n  name: ${name}\n  description: Lifecycle fixture\nentries: []\n`
      : `---\n${yaml.dump({name, description: 'Lifecycle fixture', instructions: 'Follow the fixture',
        ...(type === ElementType.SKILL ? {parameters: [{name: 'secret', type: 'string', required: false}]} : {}),
        ...(type === ElementType.AGENT ? {goal: {template: 'Complete the fixture'}} : {})})}---\nFixture\n`;
    await manager.writeDefinitionContent(content, {kind: 'create', path: type === ElementType.MEMORY ? 'lifecycle-member.yaml' : 'lifecycle-member.md'});
    return {manager, name};
  }

  it('preserves a directly active skill when reactivation throws', async () => {
    const {name} = await lifecycleFixture(ElementType.SKILL);
    await inSession('one', async () => {
      const first = await skills.activateSkill(name);
      const skill = first.skill!;
      skill.setParameter('secret', 'keep-me');
      // Keep this check on the same definition instance across both storage backends.
      jest.spyOn(skills, 'findByName').mockResolvedValue(skill);
      jest.spyOn(skill, 'activate').mockRejectedValueOnce(new Error('Reactivation failed'));
      await expect(skills.activateSkill(name)).rejects.toThrow('Reactivation failed');
      expect(skill.getStatus()).toBe('active');
      expect(skills.isActivationKeyActive(skills.activationKeyOf(skill))).toBe(true);
      expect(skill.getParameter('secret')).toBe('keep-me');
    });
  });

  it.each([ElementType.SKILL, ElementType.AGENT].flatMap(type => ['failure', 'cancellation'].map(mode => ({type, mode}))))(
    'preserves session A shared $type state on session B $mode', async ({type, mode}) => {
      const {manager, name} = await lifecycleFixture(type);
      const element = await inSession('A', async () => type === ElementType.SKILL
        ? (await skills.activateSkill(name)).skill!
        : (await (manager as AgentManager).activateAgent(name)).agent!);
      // Exercise the shared definition explicitly even when a DB freshness read would rehydrate it.
      jest.spyOn(manager, 'findByName').mockResolvedValue(element);
      if (type === ElementType.SKILL) (element as Skill).setParameter('secret', 'session-A-secret');
      const state = type === ElementType.AGENT ? structuredClone((element as Agent).getState()) : undefined;
      const original = element.activate.bind(element);
      const deactivate = jest.spyOn(element, 'deactivate');
      const security = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      let cancelled = false;
      const activate = jest.spyOn(element, 'activate').mockImplementationOnce(async () => {
        if (mode === 'failure') throw new Error('Activation failed');
        await original();
        cancelled = true;
      });
      await inSession('B', async () => {
        await expect(manager.activateForEnsemble(element, {assertCurrent() {
          if (cancelled) throw new Error('Fence fired');
        }})).rejects.toThrow(mode === 'failure' ? 'Activation failed' : 'Fence fired');
        expect(manager.isActivationKeyActive(manager.activationKeyOf(element))).toBe(false);
      });
      await inSession('A', async () => {
        expect(manager.isActivationKeyActive(manager.activationKeyOf(element))).toBe(true);
        expect(element.getStatus()).toBe('active');
        if (type === ElementType.SKILL) expect((element as Skill).getParameter('secret')).toBe('session-A-secret');
        else expect((element as Agent).getState()).toEqual(state);
      });
      expect(deactivate).not.toHaveBeenCalled();
      expect(security.mock.calls.filter(([event]) => event.type === 'AGENT_DEACTIVATED')).toHaveLength(0);
      activate.mockRestore();
    });


  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.AGENT])(
    'does not finish deactivation for an unpublished %s key', async type => {
      const {manager, name} = await lifecycleFixture(type);
      await inSession('one', async () => {
        const element = (await manager.resolveForEnsemble(name))!;
        const finish = jest.spyOn(manager as any, 'finishDeactivation');
        const deactivate = jest.spyOn(element, 'deactivate');
        await manager.deactivateByActivationKey(manager.activationKeyOf(element));
        expect(finish).not.toHaveBeenCalled();
        expect(deactivate).not.toHaveBeenCalled();
      });
    });

  it('does not count agent sessions on list or active-status refresh', async () => {
    const {manager, name} = await lifecycleFixture(ElementType.AGENT);
    await inSession('one', async () => {
      const agents = manager as AgentManager;
      const element = (await agents.resolveForEnsemble(name))!;
      const record = jest.spyOn(Object.getPrototypeOf(element), 'recordSession');
      await agents.activateAgent(name);
      expect(record).toHaveBeenCalledTimes(1);
      const active = (await agents.getActiveAgents())[0];
      const count = active.getState().sessionCount;
      await active.deactivate();
      record.mockClear();
      const listed = (await agents.list()).find(item => item.metadata.name === name)!;
      expect(listed.getStatus()).toBe('active');
      expect(listed.getState().sessionCount).toBe(count);
      await listed.deactivate();
      const refreshed = await agents.getActiveAgents();
      expect(refreshed[0].getState().sessionCount).toBe(count);
      expect(record).not.toHaveBeenCalled();
    });
  });

  it.each(['deactivation', 'rollback'])('keeps template preparation only on ensemble rollback: %s', async mode => {
    const {manager, name} = await lifecycleFixture(ElementType.TEMPLATE);
    await create('outer', [member(name, ElementType.TEMPLATE)]);
    if (mode === 'rollback') jest.spyOn(Ensemble.prototype, 'activate').mockRejectedValueOnce(new Error('Orchestration failed'));
    await inSession('one', async () => {
      const element = (await manager.resolveForEnsemble(name))!;
      const prepared: typeof element[] = [];
      const prototype = Object.getPrototypeOf(element);
      const activate = prototype.activate;
      jest.spyOn(prototype, 'activate').mockImplementationOnce(async function(this: typeof element) {
        prepared.push(this);
        await activate.call(this);
        (this as any).getSections();
        expect((this as any).compiledTemplate).toBeDefined();
        expect((this as any).parsedSections).toBeDefined();
      });
      const result = await ensembles.activateEnsemble('outer', lookup);
      if (mode === 'deactivation') {
        expect(result.activation?.success).toBe(true);
        const read = jest.spyOn(manager, 'findByName');
        await ensembles.deactivateEnsemble('outer', lookup);
        expect(read).not.toHaveBeenCalled();
      } else expect(result.success).toBe(false);
      expect(prepared).toHaveLength(1);
      expect(prepared[0].getStatus()).toBe(mode === 'rollback' ? 'active' : 'inactive');
      if (mode === 'rollback') {
        expect((prepared[0] as any).compiledTemplate).toBeDefined();
        expect((prepared[0] as any).parsedSections).toBeDefined();
      } else {
        expect((prepared[0] as any).compiledTemplate).toBeUndefined();
        expect((prepared[0] as any).parsedSections).toBeUndefined();
      }
    });
  });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.AGENT, ElementType.PERSONA])(
    'preserves %s deactivation lifecycle parity between ensemble and direct paths', async type => {
      const {manager, name} = await lifecycleFixture(type);
      await create('outer', [member(name, type)]);
      await inSession('one', async () => {
        const security = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
        const dispatcher = env.container.resolve<ElementEventDispatcher>('ElementEventDispatcher');
        const events = jest.spyOn(dispatcher, 'emit');
        for (const mode of ['ensemble', 'direct']) {
          expect((await ensembles.activateEnsemble('outer', lookup)).activation?.success).toBe(true);
          const element = (await manager.resolveForEnsemble(name))!;
          if (type === ElementType.SKILL) (element as Skill).setParameter('secret', 'sensitive-value');
          const deactivated: typeof element[] = [];
          const prototype = Object.getPrototypeOf(element);
          const deactivate = prototype.deactivate;
          const lifecycle = type === ElementType.PERSONA ? undefined : jest.spyOn(prototype, 'deactivate').mockImplementationOnce(async function(this: typeof element) {
            deactivated.push(this);
            await deactivate.call(this);
          });
          security.mockClear(); events.mockClear();
          if (mode === 'ensemble') await ensembles.deactivateEnsemble('outer', lookup);
          else {
            const method = {skills: 'deactivateSkill', memories: 'deactivateMemory', agents: 'deactivateAgent', personas: 'deactivatePersona'}[type];
            expect((await (manager as any)[method!](name)).success).toBe(true);
          }
          expect(manager.isActivationKeyActive(manager.activationKeyOf(element))).toBe(false);
          if (type !== ElementType.PERSONA) expect(deactivated[0]?.getStatus()).toBe('inactive');
          if (type === ElementType.SKILL) {
            expect((deactivated[0] as Skill).getParameter('secret')).toBeUndefined();
            if (mode === 'ensemble') expect((element as Skill).getParameter('secret')).toBeUndefined();
          }
          lifecycle?.mockRestore();
          if (type === ElementType.AGENT) expect(security.mock.calls.filter(([event]) => event.type === 'AGENT_DEACTIVATED')).toHaveLength(1);
          if (type === ElementType.PERSONA) expect(events.mock.calls.filter(([event]) => event === 'element:deactivate')).toHaveLength(1);
        }
      });
    });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.AGENT, ElementType.TEMPLATE])(
    'keeps %s state untouched when the fence fires during preflight', async type => {
      const {manager, name} = await lifecycleFixture(type);
      await inSession('one', async () => {
        const element = (await manager.resolveForEnsemble(name))!;
        if (type === ElementType.SKILL) (element as Skill).setParameter('secret', 'original-value');
        const status = element.getStatus();
        const activate = jest.spyOn(element, 'activate');
        const state = type === ElementType.AGENT ? structuredClone((element as Agent).getState()) : undefined;
        const entered = barrier(), blocked = barrier();
        // Agent/template hooks receive an already-resolved element; their preflight is complete at entry.
        const controller = new AbortController();
        if (type === ElementType.SKILL) {
          jest.spyOn(manager as any, 'reportActiveSetPressure').mockImplementationOnce(async () => { entered.release(); await blocked.promise; return []; });
        } else controller.abort();
        const work = manager.activateForEnsemble(element, {assertCurrent() { if (controller.signal.aborted) throw new Error('Fence fired'); }});
        const rejected = expect(work).rejects.toThrow('Fence fired');
        if (!controller.signal.aborted) { await entered.promise; controller.abort(); blocked.release(); }
        await rejected;
        expect(activate).not.toHaveBeenCalled();
        expect(element.getStatus()).toBe(status);
        if (type === ElementType.SKILL) expect((element as Skill).getParameter('secret')).toBe('original-value');
        if (type === ElementType.AGENT) {
          expect((element as Agent).getState()).toEqual(state);
          expect((element as Agent).needsStatePersistence()).toBe(false);
        }
      });
    });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.AGENT, ElementType.TEMPLATE])(
    'publishes no %s live key when the fence fires during element activation', async type => {
      const {manager, name} = await lifecycleFixture(type);
      await inSession('one', async () => {
        const element = (await manager.resolveForEnsemble(name))!;
        if (type === ElementType.SKILL) (element as Skill).setParameter('secret', 'sensitive-value');
        const state = type === ElementType.AGENT ? structuredClone((element as Agent).getState()) : undefined;
        const entered = barrier(), blocked = barrier();
        const security = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
        const forget = jest.spyOn((skills as any).activationMetricsTracker, 'forget');
        const prepared: typeof element[] = [];
        const prototype = Object.getPrototypeOf(element);
        const original = prototype.activate;
        jest.spyOn(prototype, 'activate').mockImplementationOnce(async function(this: typeof element) {
          prepared.push(this);
          if (type === ElementType.SKILL) (this as Skill).setParameter('secret', 'sensitive-value');
          await original.call(this); entered.release(); await blocked.promise;
        });
        const controller = new AbortController();
        const work = manager.activateForEnsemble(element, {assertCurrent() { if (controller.signal.aborted) throw new Error('Fence fired'); }});
        await bounded(Promise.race([entered.promise, work.then(() => { throw new Error('Preparation was not intercepted'); })]));
        controller.abort(); blocked.release();
        await expect(work).rejects.toThrow('Fence fired');
        expect(security.mock.calls.filter(([event]) => event.type === 'AGENT_DEACTIVATED')).toHaveLength(0);
        expect(forget).not.toHaveBeenCalled();
        const actual = prepared[0];
        expect(actual.getStatus()).toBe('active');
        expect(manager.isActivationKeyActive(manager.activationKeyOf(actual))).toBe(false);
        if (type === ElementType.SKILL) expect((actual as Skill).getParameter('secret')).toBe('sensitive-value');
        if (type === ElementType.AGENT) {
          expect((actual as Agent).getState()).toEqual(state);
          expect((actual as Agent).needsStatePersistence()).toBe(false);
        }
      });
    });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.AGENT])(
    'does not publish a direct %s activation when element activation throws', async type => {
      const {manager, name} = await lifecycleFixture(type);
      await inSession('one', async () => {
        const element = (await manager.resolveForEnsemble(name))!;
        const security = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
        const forget = jest.spyOn((skills as any).activationMetricsTracker, 'forget');
        const prepared: typeof element[] = [];
        const prototype = Object.getPrototypeOf(element);
        const original = prototype.activate;
        jest.spyOn(prototype, 'activate').mockImplementationOnce(async function(this: typeof element) { prepared.push(this); await original.call(this); throw new Error('Activation failed'); });
        const method = {skills: 'activateSkill', memories: 'activateMemory', agents: 'activateAgent'}[type];
        await expect((manager as any)[method!](name)).rejects.toThrow('Activation failed');
        expect(security.mock.calls.filter(([event]) => event.type === 'AGENT_DEACTIVATED')).toHaveLength(0);
        expect(forget).not.toHaveBeenCalled();
        const actual = prepared[0];
        expect(manager.isActivationKeyActive(manager.activationKeyOf(actual))).toBe(false);
        expect(actual.getStatus()).toBe('active');
        if (type === ElementType.AGENT) expect((actual as Agent).needsStatePersistence()).toBe(false);
      });
    });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.PERSONA, ElementType.AGENT, ElementType.TEMPLATE])(
    'fences late %s activation before publishing live state', async type => {
      const manager = lookup.managerFor(type);
      const name = 'fenced-member';
      const content = type === ElementType.MEMORY ? `metadata:\n  name: ${name}\n  description: Fence fixture\nentries: []\n`
        : `---\n${yaml.dump({name, description: 'Fence fixture', instructions: 'Follow the fixture',
          ...(type === ElementType.AGENT ? {goal: {template: 'Complete the fixture'}} : {})})}---\nFixture\n`;
      await manager.writeDefinitionContent(content, {kind: 'create', path: type === ElementType.MEMORY ? 'fenced-member.yaml' : 'fenced-member.md'});
      await inSession('one', async () => {
        const element = (await manager.resolveForEnsemble(name))!;
        const entered = barrier(), blocked = barrier();
        const method = 'reportActiveSetPressure';
        if (type !== ElementType.PERSONA) {
          const activate = element.activate!.bind(element);
          jest.spyOn(element, 'activate').mockImplementationOnce(async () => { entered.release(); await blocked.promise; await activate(); });
        } else {
          jest.spyOn(manager as any, method).mockImplementationOnce(async () => { entered.release(); await blocked.promise; return []; });
        }
        const controller = new AbortController();
        const work = manager.activateForEnsemble(element, {assertCurrent() { if (controller.signal.aborted) throw new Error('Fence fired'); }});
        await entered.promise;
        controller.abort();
        blocked.release();
        await expect(work).rejects.toThrow('Fence fired');
        expect(manager.isActivationKeyActive(manager.activationKeyOf(element))).toBe(false);
      });
    });

  it.each([ElementType.SKILL, ElementType.MEMORY, ElementType.PERSONA, ElementType.AGENT])(
    'removes an exact %s live key without reading storage', async type => {
      await inSession('one', async () => {
        const state = registry.getOrCreate('one');
        state[type].add('exact-key');
        const manager = lookup.managerFor(type);
        jest.spyOn(manager, 'findByName').mockImplementation(() => new Promise(() => {}));
        if (type === ElementType.PERSONA) jest.spyOn(manager as PersonaManager, 'findPersonaAsync').mockImplementation(() => new Promise(() => {}));
        expect((await bounded(manager.deactivateByActivationKey('exact-key'))).success).toBe(true);
        expect(state[type].has('exact-key')).toBe(false);
      });
    });

  it('undoes a parallel diamond in commit order without false remains-active notices', async () => {
    await create('inner', [member('member-x')]);
    await create('left', [member('inner', 'ensemble')]);
    await create('right', [member('inner', 'ensemble')]);
    await create('outer', [member('left', 'ensemble'), member('right', 'ensemble')], 'all');
    const leftEntered = barrier(), rightInnerFinished = barrier();
    const find = ensembles.findByName.bind(ensembles);
    jest.spyOn(ensembles, 'findByName').mockImplementation(async name => {
      if (name === 'right') await leftEntered.promise;
      return find(name);
    });
    const run = Ensemble.prototype.runActivation;
    jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
      if (this.metadata.name === 'left') { leftEntered.release(); await rightInnerFinished.promise; }
      const result = await run.apply(this, args);
      if (this.metadata.name === 'inner') rightInnerFinished.release();
      if (this.metadata.name === 'outer') throw new Error('outer failed');
      return result;
    });
    await inSession('one', async () => {
      const result = await bounded(ensembles.activateEnsemble('outer', lookup), 2000);
      expect(result.orchestrationError).toEqual(new Error('outer failed'));
      expect([...registry.get('one')!.ensembles]).toEqual([]);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
      expect(await activeNames()).toEqual([]);
      expect(result.notices?.filter(notice => notice.includes('remains active'))).toEqual([]);
    });
  });

  it('does not report a temporary shared diamond activation as remaining active', async () => {
    await create('inner', [member('member-x')]);
    await create('left', [member('inner', 'ensemble')]);
    await create('right', [member('inner', 'ensemble')]);
    await create('outer', [member('left', 'ensemble'), member('right', 'ensemble')]);
    const run = Ensemble.prototype.runActivation;
    jest.spyOn(Ensemble.prototype, 'runActivation').mockImplementation(async function(this: Ensemble, ...args) {
      const result = await run.apply(this, args);
      if (this.metadata.name === 'outer') throw new Error('outer failed');
      return result;
    });
    await inSession('one', async () => {
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.notices?.filter(notice => notice.includes('remains active'))).toEqual([]);
      expect([...registry.get('one')!.ensembles]).toEqual([]);
      expect(await activeNames()).toEqual([]);
    });
  });

  it.each(['queued', 'running'])('returns when a parent aborts its %s nested activation', async mode => {
    await create('inner', [member('member-x')]);
    await create('outer', [member('inner', 'ensemble')]);
    const limits = Ensemble.prototype['getEffectiveLimits'];
    jest.spyOn(Ensemble.prototype as any, 'getEffectiveLimits').mockImplementation(function(this: Ensemble) {
      return {...limits.call(this), MAX_ACTIVATION_TIME: this.metadata.name === 'outer' ? 50 : 10000};
    });
    await inSession('one', async () => {
      const entered = barrier(), blocked = barrier();
      let holder: Promise<void> | undefined;
      const state = registry.getOrCreate('one');
      if (mode === 'queued') {
        const reference = ensembles.storageReferenceOf((await ensembles.findByName('inner'))!);
        holder = state.ensembleOperations.run(reference, undefined, async () => { entered.release(); await blocked.promise; });
        await entered.promise;
      } else jest.spyOn(skills, 'activateForEnsemble').mockImplementationOnce(() => new Promise(() => {}));
      try {
        const result = await bounded(ensembles.activateEnsemble('outer', lookup));
        expect(result.orchestrationError).toEqual(new Error('Ensemble activation timeout after 50ms'));
        expect([...state.ensembles]).toEqual([]);
        expect(state.ensembleReceipts.size).toBe(0);
        expect((await bounded(ensembles.deactivateEnsemble('outer', lookup))).success).toBe(true);
      } finally { blocked.release(); await holder; }
    });
  });

  it('drops committed deletion receipts without deactivating retained members', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      const activated = await ensembles.activateEnsemble('outer', lookup);
      const reference = activated.receipt!.reference;
      const commit = ensembles.prepareDeletedActivation(reference, 'outer');
      expect(registry.get('one')!.ensembleReceipts.has(reference)).toBe(true);
      await ensembles.delete(reference, () => { expect(commit?.()).toBe(true); });
      expect(registry.get('one')!.ensembleReceipts.has(reference)).toBe(false);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual(['member-x']);
      await create('outer', [member('member-y')]);
      await ensembles.activateEnsemble('outer', lookup);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual(['member-x']);
    });
  });

  it('does not seed a new activation from an inactive root receipt', async () => {
    await create('outer', [member('member-y')]);
    await inSession('one', async () => {
      await skills.activateSkill('member-x');
      const root = (await ensembles.findByName('outer'))!;
      const reference = ensembles.storageReferenceOf(root);
      const stale = {type: ElementType.SKILL, name: 'member-x', reference: 'stale.md', activationReference: 'member-x'};
      registry.get('one')!.ensembleReceipts.set(reference, {reference, name: 'outer', members: new Map([['stale', stale]])});
      expect(registry.get('one')!.ensembles.has('outer')).toBe(false);
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect([...result.receipt!.members.values()].map(item => item.name)).toEqual(['member-y']);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual(['member-x']);
    });
  });

  it('surfaces nested member notices in the outer result', async () => {
    await create('inner', [member('member-x')]);
    await create('outer', [member('inner', 'ensemble')]);
    const activate = skills.activateForEnsemble.bind(skills);
    jest.spyOn(skills, 'activateForEnsemble').mockImplementation(async (element, fence) => ({
      ...await activate(element, fence), notices: ['Nested owner notice'],
    }));
    await inSession('one', async () => {
      expect((await ensembles.activateEnsemble('outer', lookup)).notices).toContain('Nested owner notice');
    });
  });

  it('uses the actual agent activation key when the resolved agent has no filePath', async () => {
    const agents = lookup.managerFor(ElementType.AGENT) as AgentManager;
    await agents.writeDefinitionContent('---\nname: fallback-agent\ndescription: Agent fixture\ngoal:\n  template: Complete the fixture\n---\nInstructions\n', {kind: 'create', path: 'fallback-agent.md'});
    const agent = (await agents.findByName('fallback-agent'))!;
    agent.filePath = undefined;
    jest.spyOn(agents, 'resolveForEnsemble').mockResolvedValue(agent);
    await create('outer', [member('fallback-agent', 'agent')]);
    await inSession('one', async () => {
      expect((await ensembles.activateEnsemble('outer', lookup)).activation?.success).toBe(true);
      const key = agents.activationKeyOf(agent);
      expect(key).toBe('fallback-agent');
      expect([...registry.get('one')!.agents]).toEqual([key]);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(registry.get('one')!.agents.size).toBe(0);
    });
  });

  it.each(['before removal', 'between members', 'nested'])('serializes reactivation with cleanup paused %s', async ordering => {
    await create('inner', [member('member-x'), member('member-y')]);
    await create('outer', ordering === 'nested' ? [member('inner', 'ensemble')] : [member('member-x'), member('member-y')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      let release!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { started = resolve; });
      const remove = skills.deactivateByActivationKey.bind(skills);
      jest.spyOn(skills, 'deactivateByActivationKey').mockImplementationOnce(async name => {
        if (ordering === 'between members') await remove(name);
        started(); await blocked;
        return ordering === 'between members' ? {success: true, message: 'Removed'} : remove(name);
      });
      const cleanup = ensembles.deactivateEnsemble(ordering === 'nested' ? 'inner' : 'outer', lookup);
      await entered;
      const activation = ensembles.activateEnsemble('outer', lookup);
      // Give the competing operation time to reach the locked mutation boundary.
      try {
        expect(await Promise.race([activation.then(() => 'completed'),
          new Promise<string>(resolve => setTimeout(() => resolve('queued'), 50))])).toBe('queued');
      } finally { release(); await cleanup; await activation; }

      await cleanup;
      expect((await activation).activation?.success).toBe(true);
      expect((await activeNames()).sort()).toEqual(['member-x', 'member-y']);
      expect(registry.get('one')!.ensembles.has('outer')).toBe(true);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
    });
  });

  it('does not consume a newer nested receipt during an older outer cleanup', async () => {
    await create('inner', [member('member-y')]);
    await create('outer', [member('member-x'), member('inner', 'ensemble')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      let release!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { started = resolve; });
      const remove = skills.deactivateByActivationKey.bind(skills);
      jest.spyOn(skills, 'deactivateByActivationKey').mockImplementationOnce(async name => {
        started(); await blocked; return remove(name);
      });
      const cleanup = ensembles.deactivateEnsemble('outer', lookup);
      await entered;
      const newer = await ensembles.activateEnsemble('inner', lookup);
      release();
      await cleanup;
      const state = registry.get('one')!;
      expect(state.ensembleReceipts.get(newer.receipt!.reference)).toBe(newer.receipt);
      expect([...state.ensembles]).toEqual(['inner']);
      expect(await activeNames()).toEqual(['member-y']);
      await ensembles.deactivateEnsemble('inner', lookup);
      expect(await activeNames()).toEqual([]);
    });
  });

  it('resolves persona slugs storage-first and cleans filename live keys', async () => {
    const personas = lookup.managerFor(ElementType.PERSONA) as PersonaManager;
    const agents = lookup.managerFor(ElementType.AGENT) as AgentManager;
    await personas.writeDefinitionContent('---\nname: Alpha Display\ndescription: Persona fixture\n---\nFollow the fixture\n', {kind: 'create', path: 'alpha.md'});
    await agents.writeDefinitionContent('---\nname: named-agent\ndescription: Agent fixture\ngoal:\n  template: Complete the fixture\n---\nInstructions\n', {kind: 'create', path: 'agent-storage.md'});
    const persona = (await personas.findPersonaAsync('Alpha Display'))!;
    await create('outer', [member('alpha-display', 'persona'), member('named-agent', 'agent')]);
    await inSession('one', async () => {
      const resolvePersona = jest.spyOn(personas, 'findPersonaAsync');
      const storageLookup = jest.spyOn(personas, 'findByStorageIdentity');
      const nameLookup = jest.spyOn(personas, 'findByName');
      const cleanupPersona = jest.spyOn(personas, 'deactivateByActivationKey');
      const activateAgent = jest.spyOn(agents, 'activateForEnsemble');
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.activation?.failedElements).toEqual([]);
      expect(resolvePersona).toHaveBeenCalledWith('alpha-display');
      expect(storageLookup).toHaveBeenCalledWith('alpha-display');
      expect(nameLookup).toHaveBeenCalledWith('alpha-display', {});
      expect(storageLookup.mock.invocationCallOrder[0]).toBeLessThan(nameLookup.mock.invocationCallOrder[0]);
      expect(activateAgent).toHaveBeenCalledWith(expect.objectContaining({metadata: expect.objectContaining({name: 'named-agent'})}), expect.objectContaining({assertCurrent: expect.any(Function)}));
      const state = registry.get('one')!;
      expect([...state.personas]).toEqual([persona.filename]);
      expect(state.agents.size).toBe(1);
      state.ensembleReceipts.clear();
      await ensembles.rebuildRestoredReceipts(lookup);
      expect([...state.ensembleReceipts.values()][0].members.size).toBe(2);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(cleanupPersona).toHaveBeenCalledWith(persona.filename);
      expect(state.personas.size).toBe(0);
      expect(state.agents.size).toBe(0);
    });
  });

  it.each(['chain', 'shared', 'late'])('rolls back additions inside prior nested members after an outer timeout (%s)', async topology => {
    const shared = topology === 'shared';
    await create('inner', [member('member-x')]);
    await create('left', [member('inner', 'ensemble')]);
    await create('right', [member('inner', 'ensemble')]);
    const nested = shared ? [member('left', 'ensemble'), member('right', 'ensemble')] : [member('inner', 'ensemble')];
    await create('outer', nested);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      await edit('inner', [member('member-x'), member('member-y')]);
      await skills.writeDefinitionContent('---\nname: slow\ndescription: Slow fixture\ninstructions: Follow steps\n---\nReference\n', {kind: 'create', path: 'slow.md'});
      await edit('outer', topology === 'late' ? [member('slow'), ...nested.map(item => ({...item, dependencies: ['slow']}))] : [...nested, member('slow')]);
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const activate = skills.activateForEnsemble.bind(skills);
      jest.spyOn(skills, 'activateForEnsemble').mockImplementation(async (element, fence) => {
        const name = element.metadata.name;
        if (name === 'slow') await blocked;
        return activate(element, fence);
      });
      const limits = Ensemble.prototype['getEffectiveLimits'];
      jest.spyOn(Ensemble.prototype as any, 'getEffectiveLimits').mockImplementation(function(this: Ensemble) {
        return {...limits.call(this), MAX_ACTIVATION_TIME: 150};
      });
      let background!: Promise<unknown>;
      const started = barrier();
      const perform = Ensemble.prototype['performActivation'];
      jest.spyOn(Ensemble.prototype as any, 'performActivation').mockImplementation(function(this: Ensemble, ...args: any[]) {
        const running = (perform as any).apply(this, args);
        if (this.metadata.name === 'outer') {
          background = running;
          started.release();
        }
        return running;
      });
      const activating = ensembles.activateEnsemble('outer', lookup);
      try {
        // The 150 ms deadline starts after policy preflight. Measure the fixture's
        // release delay from the same point so a slow index read cannot race it.
        await started.promise;
        await new Promise(resolve => setTimeout(resolve, 200));
        release();
        const result = await activating;
        expect(result.orchestrationError).toEqual(new Error('Ensemble activation timeout after 150ms'));
        expect(await activeNames()).toEqual(['member-x']);
        const state = registry.get('one')!;
        expect([...state.ensembles].sort()).toEqual(shared ? ['inner', 'left', 'outer', 'right'] : ['inner', 'outer']);
      } finally { release(); await background.catch(() => undefined); }
      expect(await activeNames()).toEqual(['member-x']);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
    });
  });

  it('cleans removed members, leaving newly added but never activated members untouched', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      expect((await ensembles.activateEnsemble('outer', lookup)).activation?.success).toBe(true);
      await edit('outer', [member('member-y')]);
      const cleanup = jest.spyOn(skills, 'deactivateByActivationKey');
      expect((await ensembles.deactivateEnsemble('outer', lookup)).success).toBe(true);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledWith('member-x');
      expect(await activeNames()).toEqual([]);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
    });
  });

  it('leaves independent members active on repeated and never-activated cleanup', async () => {
    await create('outer', [member('member-x')]);
    await create('unused', [member('member-y')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      await edit('outer', [member('member-y')]);
      await skills.activateSkill('member-y');
      await ensembles.deactivateEnsemble('outer', lookup);
      const repeated = await ensembles.deactivateEnsemble('outer', lookup);
      const unused = await ensembles.deactivateEnsemble('unused', lookup);
      expect(repeated.notices).toEqual([]);
      expect(unused.notices).toEqual([]);
      expect(await activeNames()).toEqual(['member-y']);
    });
  });

  it('keeps a reactivated ensemble live when the previous cleanup finishes', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      const first = await ensembles.activateEnsemble('outer', lookup);
      let finish!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>(resolve => { finish = resolve; });
      const entered = new Promise<void>(resolve => { started = resolve; });
      const original = skills.deactivateByActivationKey.bind(skills);
      jest.spyOn(skills, 'deactivateByActivationKey').mockImplementationOnce(async name => {
        const result = await original(name);
        started(); await blocked; return result;
      });
      const cleanup = ensembles.deactivateEnsemble('outer', lookup);
      await entered;
      const pending = ensembles.activateEnsemble('outer', lookup);
      finish();
      expect((await cleanup).success).toBe(true);
      const newer = await pending;
      expect(newer.activation?.success).toBe(true);
      const state = registry.get('one')!;
      expect(state.ensembles.has('outer')).toBe(true);
      expect(state.ensembleReceipts.get(newer.receipt!.reference)).toBe(newer.receipt);
      expect(newer.receipt).not.toBe(first.receipt);
      expect(newer.ensemble!.getStatus()).toBe('active');
      expect(await activeNames()).toEqual(['member-x']);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
      expect(state.ensembles.size).toBe(0);
      expect(state.ensembleReceipts.size).toBe(0);
    });
  });

  it('recursively cleans nested members and sees an edited inner definition on reactivation', async () => {
    await create('inner', [member('member-x')]);
    await create('outer', [member('inner', 'ensembles')]);
    await inSession('one', async () => {
      expect((await ensembles.activateEnsemble('outer', lookup)).activation?.success).toBe(true);
      await edit('inner', [member('member-y')]);
      expect((await ensembles.activateEnsemble('outer', lookup)).activation?.success).toBe(true);
      expect(await activeNames()).toEqual(expect.arrayContaining(['member-x', 'member-y']));
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
      expect(await ensembles.getActiveEnsembles()).toEqual([]);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
    });
  });

  it('refuses an ancestry cycle without hanging', async () => {
    await create('outer', [member('inner', 'ensemble')]);
    await create('inner', [member('outer', 'ensemble')]);
    await inSession('one', async () => {
      const result = await ensembles.activateEnsemble('outer', lookup);
      expect(result.notices?.join(' ')).toContain('Ensemble activation cycle: outer -> inner -> outer');
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
    });
  });

  it('refuses depth beyond the hard ceiling without enforcing per-definition nesting limits', async () => {
    for (let depth = 11; depth >= 0; depth--) {
      await create(`depth-${depth}`, depth === 11 ? [] : [member(`depth-${depth + 1}`, 'ensemble')]);
    }
    await inSession('one', async () => {
      const result = await ensembles.activateEnsemble('depth-0', lookup);
      expect(result.notices?.join(' ')).toContain('nesting depth cannot exceed 10');
      await ensembles.deactivateEnsemble('depth-0', lookup);
      expect(registry.get('one')!.ensembleReceipts.size).toBe(0);
    });
  });

  it('isolates concurrent activations and cleanup in two sessions, including plural types', async () => {
    await create('outer', [member('member-x', 'skills')]);
    const results = await Promise.all(['one', 'two'].map(id => inSession(id, () => ensembles.activateEnsemble('outer', lookup))));
    expect(results.map(result => result.activation?.success)).toEqual([true, true]);
    const first = [...registry.get('one')!.ensembleReceipts.values()][0];
    const second = [...registry.get('two')!.ensembleReceipts.values()][0];
    expect(first).not.toBe(second);
    expect([...first.members.keys()][0]).toContain(JSON.stringify(ElementType.SKILL));
    await inSession('one', async () => { await ensembles.deactivateEnsemble('outer', lookup); expect(await activeNames()).toEqual([]); });
    await inSession('two', async () => {
      expect(await activeNames()).toEqual(['member-x']);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
    });
  });

  it('falls back to the current definition with a notice after receipts are lost', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      await ensembles.activateEnsemble('outer', lookup);
      registry.get('one')!.ensembleReceipts.clear();
      const result = await ensembles.deactivateEnsemble('outer', lookup);
      expect(result.notices).toEqual([expect.stringContaining('No activation receipt')]);
      expect(await activeNames()).toEqual([]);
    });
  });

  it('retains no cached member handles and uses only type-manager cleanup', async () => {
    await create('outer', [member('member-x')]);
    await inSession('one', async () => {
      const result = await ensembles.activateEnsemble('outer', lookup);
      const cached = (await skills.findByName('member-x'))!;
      expect(Object.hasOwn(result.ensemble!, 'elementInstances')).toBe(false);
      expect(Object.hasOwn(result.ensemble!, 'instanceAccessTimes')).toBe(false);
      const directCleanup = jest.spyOn(cached, 'deactivate');
      const cleanup = jest.spyOn(skills, 'deactivateByActivationKey').mockResolvedValue({outcome: 'released', success: true, message: 'Handled by manager'});
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(cleanup).toHaveBeenCalledWith('member-x');
      expect(directCleanup).not.toHaveBeenCalled();
    });
  });

  it.each([ElementType.PERSONA, ElementType.AGENT, ElementType.MEMORY, ElementType.TEMPLATE])(
    'cleans %s by its activation identity without storage reads', async type => {
      const manager = lookup.managerFor(type);
      const name = 'parity-member';
      const content = type === ElementType.MEMORY
        ? 'metadata:\n  name: parity-member\n  description: Memory fixture\nentries: []\n'
        : `---\n${yaml.dump({name, description: 'Parity fixture', instructions: 'Follow the fixture instructions',
          ...(type === ElementType.AGENT ? {goal: {template: 'Complete the fixture'}} : {})})}---\nFixture content\n`;
      await manager.writeDefinitionContent(content, {kind: 'create', path: type === ElementType.MEMORY ? 'live-memory.yaml' : 'live-member.md'});
      await create('outer', [member(name, type)]);
      await inSession('one', async () => {
        const result = await ensembles.activateEnsemble('outer', lookup);
        expect(result.activation?.failedElements).toEqual([]);
        const receipt = [...result.receipt!.members.values()][0];
        const state = registry.get('one')!;
        if (type === ElementType.TEMPLATE) {
          const template = (await manager.findByName(name))!;
          const direct = jest.spyOn(template, 'deactivate');
          const memberLookup = jest.spyOn(manager, 'findByName');
          await ensembles.deactivateEnsemble('outer', lookup);
          expect(direct).toHaveBeenCalledTimes(1);
          expect(memberLookup).not.toHaveBeenCalled();
          return;
        }
        const key = type === ElementType.PERSONA ? receipt.activationReference! : type === ElementType.AGENT ? receipt.reference : name;
        expect(state[type].has(key)).toBe(true);
        if (type === ElementType.PERSONA) expect(key).not.toBe(name);
        if (type === ElementType.AGENT) {
          const agent = (await manager.findByName(name))!;
          agent.metadata.name = 'renamed-agent';
          await manager.save(agent, receipt.reference);
        }
        const cleanupMethod = 'deactivateByActivationKey';
        const cleanup = jest.spyOn(manager as any, cleanupMethod);
        await ensembles.deactivateEnsemble('outer', lookup);
        expect(cleanup).toHaveBeenCalledWith(key);
        expect(state[type].has(key)).toBe(false);
      });
    });

  it.each([ElementType.PERSONA, ElementType.AGENT])('restores a directly-activated %s and rebuilds its cleanup identity', async type => {
    const manager = lookup.managerFor(type);
    const name = 'direct-member';
    await manager.writeDefinitionContent(`---\n${yaml.dump({name, description: 'Direct activation fixture', instructions: 'Follow the instructions',
      ...(type === ElementType.AGENT ? {goal: {template: 'Complete the fixture'}} : {})})}---\nFixture content\n`,
      {kind: 'create', path: 'direct-live-key.md'});
    await create('outer', [member(name, type)]);
    const instance = (await manager.findByName(name))!;
    const reference = manager.storageReferenceOf(instance);
    const persisted: PersistedActivation = {name, activatedAt: new Date().toISOString()};
    const elementType = type === ElementType.PERSONA ? 'persona' : 'agent';
    let liveKey: string;
    await inSession('before-restart', async () => {
      if (type === ElementType.PERSONA) {
        persisted.filename = (instance as import('../../../src/persona/PersonaElement.js').PersonaElement).filename;
        expect((await (manager as PersonaManager).activatePersona(persisted.filename)).success).toBe(true);
        liveKey = persisted.filename;
      } else {
        const activated = await (manager as AgentManager).activateAgent(name);
        expect(activated.success).toBe(true);
        persisted.identity = activated.identity;
        expect(persisted.identity).toBeDefined();
        liveKey = reference;
      }
    });
    const store = {getSessionId: () => 'restored', recordActivation: jest.fn(), removeStaleActivation: jest.fn(),
      getActivations: (kind: string) => kind === elementType ? [persisted] : kind === 'ensemble'
        ? [{name: 'outer', activatedAt: new Date().toISOString()}] : []} as unknown as IActivationStateStore;
    await inSession('restored', async () => {
      const orchestrate = jest.spyOn(ensembles, 'activateEnsemble');
      await (env.container as unknown as {restoreActivations(store: IActivationStateStore): Promise<void>}).restoreActivations(store);
      expect(orchestrate).not.toHaveBeenCalled();
      const state = registry.get('restored')!;
      expect(state[type].has(liveKey)).toBe(true);
      const receipt = [...state.ensembleReceipts.values()][0];
      expect([...receipt.members.values()]).toEqual([expect.objectContaining({type, name, reference, activationReference: liveKey})]);
      await edit('outer', []);
      const cleanup = jest.spyOn(manager as any, 'deactivateByActivationKey');
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(cleanup).toHaveBeenCalledWith(liveKey);
      expect(state[type].size).toBe(0);
      expect(state.ensembleReceipts.size).toBe(0);
    });
  });

  it.each([true, false])('timeout fences late completion and preserves prior activation only when already active (%s)', async alreadyActive => {
    await create('outer', [member('member-x')], 'all');
    await inSession('one', async () => {
      if (alreadyActive) {
        expect((await ensembles.activateEnsemble('outer', lookup)).activation?.success).toBe(true);
      }
      await edit('outer', [member('member-x'), member('member-y')]);
      const definition = (await ensembles.findByName('outer'))!;
      jest.spyOn(Ensemble.prototype as any, 'getEffectiveLimits').mockReturnValue({...definition['getEffectiveLimits'](), MAX_ACTIVATION_TIME: 500});
      let background!: Promise<unknown>;
      const perform = Ensemble.prototype['performActivation'];
      jest.spyOn(Ensemble.prototype as any, 'performActivation').mockImplementation(function(this: Ensemble, ...args: any[]) {
        background = (perform as any).apply(this, args);
        return background;
      });
      let finish!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>(resolve => { finish = resolve; });
      const entered = new Promise<void>(resolve => { started = resolve; });
      const pending = new Set<string>();
      const activate = skills.activateForEnsemble.bind(skills);
      jest.spyOn(skills, 'activateForEnsemble').mockImplementation(async (element, fence) => {
        const name = element.metadata.name;
        pending.add(name);
        if (pending.size === 2) started();
        await blocked;
        return activate(element, fence);
      });
      const cleanup = jest.spyOn(skills, 'deactivateByActivationKey');
      const forget = jest.spyOn(ensembles['activationMetricsTracker'], 'forget');
      let settled = false;
      const activating = ensembles.activateEnsemble('outer', lookup).then(result => { settled = true; return result; });
      await entered;
      try {
        await new Promise(resolve => setTimeout(resolve, 550));
        expect(settled).toBe(true);
        expect(cleanup).not.toHaveBeenCalled();
      } finally { finish(); }
      const result = await activating;
      expect(result.success).toBe(false);
      expect(result.orchestrationError).toEqual(new Error('Ensemble activation timeout after 500ms'));
      const state = registry.get('one')!;
      expect(state.ensembles.has('outer')).toBe(alreadyActive);
      expect(await activeNames()).toEqual(alreadyActive ? ['member-x'] : []);
      if (alreadyActive) {
        expect(result.notices).toContain("Existing activation for ensemble 'outer' remains active.");
        expect(result.ensemble!.getStatus()).toBe('active');
        expect(cleanup.mock.calls.map(([key]) => key)).not.toContain('member-x');
        expect(forget.mock.calls.filter(([type]) => type === 'ensemble')).toEqual([]);
        expect([...state.ensembleReceipts.values()][0].members.size).toBe(1);
      } else {
        expect(state.ensembleReceipts.size).toBe(0);
        expect(result.notices).not.toContain("Existing activation for ensemble 'outer' remains active.");
      }
      finish();
      await background.catch(() => undefined);
      expect(await activeNames()).toEqual(alreadyActive ? ['member-x'] : []);
      expect(state.ensembles.has('outer')).toBe(alreadyActive);
      if (alreadyActive) {
        const receipt = [...state.ensembleReceipts.values()][0];
        expect([...receipt.members.values()].map(item => item.name)).toEqual(['member-x']);
        expect(cleanup.mock.calls.map(([key]) => key)).not.toContain('member-x');
        expect(cleanup.mock.calls.map(([key]) => key)).not.toContain('member-y');
        await ensembles.deactivateEnsemble('outer', lookup);
        expect(cleanup).toHaveBeenCalledWith('member-x');
      }
      expect(await activeNames()).toEqual([]);
      expect(state.ensembles.size).toBe(0);
      expect(state.ensembleReceipts.size).toBe(0);
    });
  });

  it.each(['top-level', 'diamond'])('refuses an ensemble deleted while its activation waits: %s', async topology => {
    await create('inner', [member('member-x')]);
    await create('left', [member('inner', 'ensemble')]);
    await create('right', [member('inner', 'ensemble')]);
    await create('outer', [member('left', 'ensemble'), member('right', 'ensemble')], 'all');
    await inSession('one', async () => {
      const handler = makeHandler();
      const entered = barrier(), queued = barrier(), resume = barrier();
      const state = registry.getOrCreate('one');
      const reference = ensembles.storageReferenceOf((await ensembles.findByName('inner'))!);
      const run = state.ensembleOperations.run.bind(state.ensembleOperations);
      let attempts = 0;
      jest.spyOn(state.ensembleOperations as any, 'run').mockImplementation((key: string, parent: string | undefined, work: () => Promise<unknown>, signal?: AbortSignal) => {
        const result = run(key, parent, work, signal);
        if (key === reference && ++attempts === 2) queued.release();
        return result;
      });
      const activate = skills.activateForEnsemble.bind(skills);
      const memberActivation = jest.spyOn(skills, 'activateForEnsemble').mockImplementationOnce(async (...args) => {
        const result = await activate(...args);
        entered.release(); await resume.promise;
        return result;
      });
      const first = handler.activateElement(topology === 'diamond' ? 'outer' : 'inner', 'ensembles');
      await entered.promise;
      const second = topology === 'top-level' ? handler.activateElement('inner', 'ensembles') : undefined;
      try {
        await queued.promise;
        await handler.deleteElement({name: 'inner', type: 'ensembles'});
      } finally { resume.release(); }
      const firstResult = await first;
      if (second) {
        expect(firstResult.content[0].text).toContain('Ensemble was deleted during activation');
        expect((await second).content[0].text).toContain("Ensemble 'inner' not found");
      } else {
        expect(firstResult.content[0].text).toContain('Ensemble was deleted during activation');
        expect(firstResult.content[0].text).toContain("ensemble 'inner' not found");
      }
      expect(memberActivation).toHaveBeenCalledTimes(1);
      expect(state.ensembles.has('inner')).toBe(false);
      expect(state.ensembleReceipts.has(reference)).toBe(false);
      const store = (handler as any).getSessionActivationStore() as IActivationStateStore;
      expect(store.getActivations('ensembles').some(record => record.name === 'inner')).toBe(false);
      expect(await activeNames()).toEqual([]);
    });
  });

  it('does not rebuild a receipt after deactivation during restore', async () => {
    await create('outer', [member('member-x'), member('member-y')]);
    await inSession('restored', async () => {
      const state = registry.getOrCreate('restored');
      state.ensembles.add('outer');
      await skills.activateSkill('member-x'); await skills.activateSkill('member-y');
      const entered = barrier(), resume = barrier();
      const resolve = skills.resolveForEnsemble.bind(skills);
      let blocked = false;
      jest.spyOn(skills, 'resolveForEnsemble').mockImplementation(async name => {
        if (name === 'member-y' && !blocked) {
          blocked = true; entered.release(); await resume.promise;
        }
        return resolve(name);
      });
      const rebuilding = ensembles.rebuildRestoredReceipts(lookup);
      await entered.promise;
      try {
        expect((await ensembles.deactivateEnsemble('outer', lookup)).success).toBe(true);
        await skills.activateSkill('member-x');
      } finally { resume.release(); }
      await rebuilding;
      expect(state.ensembles.has('outer')).toBe(false);
      expect(state.ensembleReceipts.size).toBe(0);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual(['member-x']);
    });
  });

  it.each([false, true])('preserves a live receipt published during rebuild (lookup fails=%s)', async fails => {
    await create('outer', [member('member-x')]);
    await inSession('restored', async () => {
      const state = registry.getOrCreate('restored');
      state.ensembles.add('outer');
      await skills.activateSkill('member-x');
      const entered = barrier(); const resume = barrier();
      const original = skills.resolveForEnsemble.bind(skills);
      jest.spyOn(skills, 'resolveForEnsemble').mockImplementationOnce(async name => {
        entered.release(); await resume.promise;
        if (fails) throw new Error('Member storage unavailable');
        return original(name);
      });
      const rebuilding = ensembles.rebuildRestoredReceipts(lookup);
      await entered.promise;
      let live;
      try {
        expect((await ensembles.activateEnsemble('outer', lookup)).success).toBe(true);
        live = [...state.ensembleReceipts.values()][0];
        expect(live).toBeDefined();
      } finally { resume.release(); }
      await rebuilding;
      expect([...state.ensembleReceipts.values()]).toEqual([live]);
      expect([...state.ensembleReceipts.values()][0]).toBe(live);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
    });
  });

  it.each([false, true])('rolls back members when deleted during activation (nested=%s)', async nested => {
    await create('inner', [member('member-x')]);
    await create('outer', nested ? [member('inner', 'ensemble')] : [member('member-x')]);
    await inSession('one', async () => {
      const handler = makeHandler();
      const entered = barrier(); const resume = barrier();
      const original = skills.activateForEnsemble.bind(skills);
      jest.spyOn(skills, 'activateForEnsemble').mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        entered.release(); await resume.promise;
        return result;
      });
      const activating = handler.activateElement('outer', 'ensembles');
      await entered.promise;
      const deleted = nested ? 'inner' : 'outer';
      try { await handler.deleteElement({name: deleted, type: 'ensembles'}); }
      finally { resume.release(); }
      const result = await activating;
      expect(result.content[0].text).toContain('Ensemble was deleted during activation');
      expect(await ensembles.findByName(deleted)).toBeUndefined();
      const state = registry.get('one')!;
      expect(state.ensembles.has(deleted)).toBe(false);
      expect([...state.ensembleReceipts.values()].some(receipt => receipt.name === deleted)).toBe(false);
      const store = (handler as any).getSessionActivationStore() as IActivationStateStore;
      expect(store.getActivations('ensembles').some(record => record.name === deleted)).toBe(false);
      expect(await activeNames()).toEqual([]);
    });
  });

  it.each(['flat', 'nested'].flatMap(topology => [false, true].map(fails => ({topology, fails}))))(
    'rebuilds receipts completely or uses definition fallback after lookup failure: %s', async ({topology, fails}) => {
      await create('inner', [member('member-x'), member('member-y'), member('missing')]);
      await create('outer', topology === 'nested' ? [member('inner', 'ensemble')] : [member('member-x'), member('member-y'), member('missing')]);
      await inSession('restored', async () => {
        const state = registry.getOrCreate('restored');
        state.ensembles.add('outer');
        if (topology === 'nested') state.ensembles.add('inner');
        await skills.activateSkill('member-x'); await skills.activateSkill('member-y');
        const original = skills.resolveForEnsemble.bind(skills);
        const read = jest.spyOn(skills, 'resolveForEnsemble').mockImplementation(async name => {
          if (fails && name === 'member-y') throw new Error('Member storage unavailable');
          return original(name);
        });
        await ensembles.rebuildRestoredReceipts(lookup);
        expect(state.ensembleReceipts.size).toBe(fails ? 0 : topology === 'nested' ? 2 : 1);
        if (fails) expect(read.mock.calls.filter(([name]) => name === 'member-y')).toHaveLength(1);
        else {
          const receipts = [...state.ensembleReceipts.values()];
          expect(receipts.flatMap(receipt => [...receipt.members.values()]).some(item => item.name === 'member-y')).toBe(true);
          expect(receipts.flatMap(receipt => [...receipt.members.values()]).some(item => item.name === 'missing')).toBe(false);
        }
        read.mockRestore(); // Storage recovers before deactivation.
        const result = await ensembles.deactivateEnsemble('outer', lookup);
        expect(result.success).toBe(true);
        expect(result.notices?.some(notice => notice.includes('No activation receipt')) ?? false).toBe(fails);
        expect(await activeNames()).toEqual([]);
        expect(state.ensembleReceipts.size).toBe(0);
      });
    });

  it('rebuilds nested restore receipts from live identities with a cycle guard', async () => {
    await create('outer', [member('inner', 'ensemble')]);
    await create('inner', [member('outer', 'ensemble'), member('member-x'), member('member-y')]);
    const store = {getSessionId: () => 'restored', getActivations: (type: string) =>
      (type === 'ensemble' ? ['outer', 'inner'] : type === 'skill' ? ['member-x'] : [])
        .map(name => ({name, activatedAt: new Date().toISOString()}))} as unknown as IActivationStateStore;
    await inSession('restored', async () => {
      const activate = jest.spyOn(ensembles, 'activateEnsemble');
      await (env.container as unknown as {restoreActivations(store: IActivationStateStore): Promise<void>}).restoreActivations(store);
      expect(activate).not.toHaveBeenCalled();
      expect(await activeNames()).toEqual(['member-x']);
      await edit('inner', [member('member-y')]);
      await ensembles.deactivateEnsemble('outer', lookup);
      expect(await activeNames()).toEqual([]);
      expect(registry.get('restored')!.ensembleReceipts.size).toBe(0);
    });
  });

  it('restores only persisted active members without resurrecting an individually deactivated member', async () => {
    await create('outer', [member('member-x'), member('member-y')]);
    const store = {getSessionId: () => 'restored', getActivations: (type: string) => type === 'ensemble' ? [{name: 'outer', activatedAt: new Date().toISOString()}] : type === 'skill' ? [{name: 'member-x', activatedAt: new Date().toISOString()}] : []} as unknown as IActivationStateStore;
    await inSession('restored', async () => {
      const activate = jest.spyOn(ensembles, 'activateEnsemble');
      const pending = jest.spyOn(ensembles, 'recordPendingActivation');
      await (env.container as unknown as {restoreActivations(store: IActivationStateStore): Promise<void>}).restoreActivations(store);
      expect(activate).not.toHaveBeenCalled();
      expect(pending).not.toHaveBeenCalled();
      expect(registry.get('restored')!.ensembleReceipts.size).toBe(1);
      expect(await activeNames()).toEqual(['member-x']);
      await edit('outer', [member('member-y')]);
      const cleanup = jest.spyOn(skills, 'deactivateByActivationKey');
      const result = await ensembles.deactivateEnsemble('outer', lookup);
      expect(result.notices).toEqual([]);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledWith('member-x');
      expect(await activeNames()).toEqual([]);
    });
  });
});
