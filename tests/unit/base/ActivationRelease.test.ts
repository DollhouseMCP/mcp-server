import {afterEach, describe, expect, it, jest} from '@jest/globals';
import {BaseElementManager} from '../../../src/elements/base/BaseElementManager.js';
import {AgentManager} from '../../../src/elements/agents/AgentManager.js';
import {PersonaManager} from '../../../src/persona/PersonaManager.js';
import {ActivationSet} from '../../../src/state/ActivationSet.js';

// Exercise real base transitions and subtype hooks with isolated session state.
function releaseFixture(type: 'agent' | 'persona') {
  const manager = Object.create(type === 'agent' ? AgentManager.prototype : PersonaManager.prototype) as any;
  const active = new ActivationSet();
  const names = new Map([['member', 'Member name']]);
  manager.storageLayer = {};
  manager.elementType = type === 'agent' ? 'agents' : 'personas';
  manager.pendingDeactivationFinishes = new WeakMap();
  manager.pendingDeletes = new WeakMap();
  manager.resolveActivationSet = () => active;
  manager.getActivationSet = () => active;
  manager.getActivationNameMap = () => names;
  manager.activationMetricsTracker = {forget: jest.fn()};
  manager.notifyPersonaChange = jest.fn();
  manager.cachedActivationElement = () => undefined;
  manager.finishDeactivation = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  active.add('member');
  return {manager: manager as BaseElementManager<any>, internals: manager, active, names};
}

describe('base release transaction', () => {
  it('returns a neutral failure when the activation resolver also breaks diagnostics', async () => {
    const {manager, internals} = releaseFixture('persona');
    internals.resolveActivationSet = () => { throw new Error('Resolver unavailable'); };
    await expect(manager.deactivateByActivationKey('member')).resolves.toMatchObject({outcome: 'failed', success: false,
      message: "Persona 'member' deactivation did not complete: Resolver unavailable."});
  });

  it.each(['agent', 'persona'] as const)('%s release effects precede fallible cached lookup', async type => {
    const {manager, internals, active, names} = releaseFixture(type);
    internals.cachedActivationElement = jest.fn().mockImplementationOnce(() => { throw new Error('Cache unavailable'); });
    expect((await manager.deactivateByActivationKey('member')).outcome).toBe('failed');
    expect(active.has('member')).toBe(false);
    expect(internals.pendingDeactivationFinishes.get(active).has('member')).toBe(true);
    if (type === 'agent') expect(names.has('member')).toBe(false);
    else expect(internals.notifyPersonaChange).toHaveBeenCalledWith('persona-deactivated', 'member', null);
    expect(internals.finishDeactivation).not.toHaveBeenCalled();
    expect((await manager.deactivateByActivationKey('member')).outcome).toBe('released');
    expect(internals.finishDeactivation).toHaveBeenCalledTimes(1);
  });

  it('captured deletion discards only the captured pending finish', async () => {
    const {manager, internals, active} = releaseFixture('persona');
    internals.finishDeactivation.mockRejectedValueOnce(new Error('Finisher failed'));
    await manager.deactivateByActivationKey('member');
    const clear = manager.prepareDeletedActivation('member', 'Member')!;
    expect(clear()).toBe(true);
    expect(internals.pendingDeactivationFinishes.get(active).has('member')).toBe(false);
    active.add('member');
    internals.finishDeactivation.mockRejectedValueOnce(new Error('New finisher failed'));
    await manager.deactivateByActivationKey('member');
    const next = internals.pendingDeactivationFinishes.get(active).get('member');
    clear();
    expect(internals.pendingDeactivationFinishes.get(active).get('member')).toBe(next);
  });

  it.each([false, true].flatMap(present => [false, true].map(guarded => ({present, guarded}))))('honors synchronous finishing without an activation set: %s', ({present, guarded}) => {
    const {internals} = releaseFixture('persona');
    internals.elementType = 'templates';
    const finish = jest.fn();
    const element = present ? {metadata: {name: 'template'}} : undefined;
    const result = internals.releaseThenFinish('template', element, finish, guarded ? Symbol('expected') : undefined);
    expect(result).not.toBeInstanceOf(Promise);
    expect(result.outcome).toBe(present && !guarded ? 'released' : 'absent');
    expect(finish).toHaveBeenCalledTimes(present && !guarded ? 1 : 0);
    expect(internals.finishDeactivation).not.toHaveBeenCalled();
  });

  afterEach(() => jest.restoreAllMocks());
  it.each(['agent', 'persona'] as const)('records pending before %s post-release effects throw', async type => {
    const {manager, internals, active, names} = releaseFixture(type);
    if (type === 'agent') jest.spyOn(names, 'delete').mockImplementationOnce(() => { throw new Error('Post-release failed'); });
    else internals.notifyPersonaChange.mockImplementationOnce(() => { throw new Error('Post-release failed'); });
    const result = await manager.deactivateByActivationKey('member');
    expect(result.outcome).toBe('failed');
    expect(result.message).toContain('was released but its deactivation did not complete');
    expect(result.message).not.toMatch(/retry/i);
    expect(active.has('member')).toBe(false);
    expect(internals.pendingDeactivationFinishes.get(active).has('member')).toBe(true);
    expect(internals.finishDeactivation).not.toHaveBeenCalled();
    expect((await manager.deactivateByActivationKey('member')).outcome).toBe('released');
    expect(internals.finishDeactivation).toHaveBeenCalledTimes(1);
    expect(internals.pendingDeactivationFinishes.get(active).has('member')).toBe(false);
  });

  it.each(['agent', 'persona'] as const)('raw %s release preserves effects and leaves an owed finisher alone', async type => {
    const {manager, internals, active, names} = releaseFixture(type);
    const release = manager.releaseActivationReference('member');
    expect(release.released).toBe(true);
    expect(internals.finishDeactivation).not.toHaveBeenCalled();
    if (type === 'agent') expect(names.has('member')).toBe(false);
    else expect(internals.notifyPersonaChange).toHaveBeenCalledWith('persona-deactivated', 'member', null);
    active.add('member');
    internals.finishDeactivation.mockRejectedValueOnce(new Error('Finisher failed'));
    await manager.deactivateByActivationKey('member');
    const pending = internals.pendingDeactivationFinishes.get(active).get('member');
    expect(manager.releaseActivationReference('member')).toMatchObject({released: false, outcome: 'absent'});
    expect(internals.pendingDeactivationFinishes.get(active).get('member')).toBe(pending);
    expect(internals.finishDeactivation).toHaveBeenCalledTimes(1);
    await manager.deactivateByActivationKey('member');
    expect(internals.finishDeactivation).toHaveBeenCalledTimes(2);
  });
});
