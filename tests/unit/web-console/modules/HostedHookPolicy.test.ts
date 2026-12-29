import { describe, expect, it, jest } from '@jest/globals';
import { CanonicalHostedHookPolicyReader, evaluateHostedHookPolicy } from '../../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { hookPolicy } from '../../../helpers/hostedHookFixture.js';
import { hookPolicyRevision } from '../../../../src/web-console/modules/hooks/HookApprovalGrant.js';

describe('current canonical hosted policy collection', () => {
  function fixture(live: ReturnType<typeof hookPolicy> | null) {
    const records = new Map<string, any>();
    const findByName = jest.fn(async (user: string, type: string, name: string) => {
      if (user !== 'owner') throw new Error('Wrong tenant'); return records.get(type + ':' + name);
    });
    const bindForOperation = jest.fn(async (user: string) => { if (user !== 'owner') throw new Error('Wrong tenant'); return { findByName }; });
    const activations = { list: jest.fn(async () => [{ type: 'ensembles', name: 'ensemble' }]) };
    const executions = { list: jest.fn(async () => [{ status: 'running', agent_name: 'executing' }]) };
    const reader = new CanonicalHostedHookPolicyReader({ portfolio: { bindForOperation } as any, activations: activations as any, executions: executions as any,
      livePolicy: async () => live, withContext: async (user, _sid, work) => { if (user !== 'owner') throw new Error('Wrong context'); return work(); } });
    records.set('ensembles:ensemble', { name: 'ensemble', validationStatus: 'valid', metadata: { elements: [{ element_type: 'skills', element_name: 'member' }] } });
    records.set('skills:member', { name: 'member', validationStatus: 'valid', metadata: {} });
    records.set('agents:executing', { name: 'executing', validationStatus: 'valid', metadata: {} });
    return { reader, records, activations, executions, findByName };
  }
  it('combines originating live policy, canonical Console activations, ensemble members and executing agents', async () => {
    const f = fixture(hookPolicy('deny')), policy = await f.reader.load('owner', 'verified-session');
    expect(policy.map(p => p.name)).toEqual(expect.arrayContaining(['owned-policy', 'ensemble', 'member', 'executing']));
    expect(await evaluateHostedHookPolicy({ tool_name: 'Bash', input: { command: 'make deploy' } }, policy)).toMatchObject({ decision: 'deny' });
    expect(f.findByName).toHaveBeenCalledWith('owner', 'skills', 'member');
  });
  it('includes a changed member version in the revision and ignores collection order', async () => {
    const { reader, records } = fixture(hookPolicy('ask'));
    const member = records.get('skills:member');
    member.version = 1;
    const original = await reader.load('owner', 'verified-session');
    const revision = hookPolicyRevision(original);
    expect(hookPolicyRevision([...original].reverse())).toBe(revision);
    member.version++;
    expect(hookPolicyRevision(await reader.load('owner', 'verified-session'))).not.toBe(revision);
  });
  it('does not authorize from stored Console activations when the originating collector is unavailable', async () => {
    const f = fixture(null); await expect(f.reader.load('owner', 'other-replica')).rejects.toThrow('Originating');
    expect(f.activations.list).not.toHaveBeenCalled();
  });
  it('fails closed on missing/invalid policy members; an explicit baseline does not require a session collector', async () => {
    const f = fixture(null);
    const baseline = [{ type: 'skills' as const, name: 'member' }];
    expect(await f.reader.load('owner', 'baseline', baseline)).toHaveLength(1);
    f.records.get('skills:member').validationStatus = 'invalid';
    await expect(f.reader.load('owner', 'baseline', baseline)).rejects.toThrow('unavailable');
    f.records.delete('skills:member'); await expect(f.reader.load('owner', 'baseline', baseline)).rejects.toThrow('unavailable');
  });
});
