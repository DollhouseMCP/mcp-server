import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { hookApprovalConsumptions, hookCredentials } from '../../../../src/database/schema/hookCredentials.js';
import { agentStates, elements, sessionActivationRecords, sessions } from '../../../../src/database/schema/index.js';
import { DatabaseStorageLayer } from '../../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseAgentStateStore } from '../../../../src/storage/DatabaseAgentStateStore.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { PostgresSessionActivationStateAdapter } from '../../../../src/web-console/modules/activations/PostgresSessionActivationStateAdapter.js';
import { PostgresSessionExecutionReader } from '../../../../src/web-console/modules/executions/ExecutionStore.js';
import { CanonicalHostedHookPolicyReader, type HostedHookPolicyReader } from '../../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { hookPolicyRevision } from '../../../../src/web-console/modules/hooks/HookApprovalGrant.js';
import { createHookCredential, parseHookCredentialInput } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import { PostgresHookStore } from '../../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { hookPolicy } from '../../../helpers/hostedHookFixture.js';

describe('PostgresHookStore approval burn', () => {
  function singleConnection() {
    const { credential } = createHookCredential(randomUUID(), parseHookCredentialInput({ hostPlatform: 'codex' }), 1);
    const sessionId = randomUUID(), approvalId = randomUUID(), inputHash = 'fixture';
    const policy = hookPolicy('ask');
    const grant = { sessionId, approvalId, inputHash, policyRevision: hookPolicyRevision(policy) };
    const now = new Date().toISOString();
    const record = { policySource: 'hosted_hook', scope: 'single', requestedAt: now, approvedAt: now,
      consumed: false, toolInputHash: inputHash, requestId: approvalId };
    const locks: Array<[unknown, string]> = [];
    let inTransaction = false;
    const rows = new Map<unknown, unknown[]>([
      [hookCredentials, [credential]],
      [sessions, [{ id: randomUUID(), sessionId, cliApprovals: [[approvalId, record]] }]],
      [sessionActivationRecords, [{ elementType: 'skills', elementName: 'active', activatedAt: now }]],
      [agentStates, [{ agentName: 'running', sessionId, goals: [
        { id: 'goal', description: 'fixture', status: 'in_progress', createdAt: now, updatedAt: now },
      ] }]],
      [elements, [{ rawContent: 'owned-policy' }]],
    ]);
    const set = jest.fn((_values: unknown) => ({ where: async () => [] }));
    const returning = async () => [{ id: approvalId }];
    const tx = {
      execute: async () => [],
      select: () => ({ from: (table: unknown) => {
        const result = Promise.resolve(rows.get(table) ?? []);
        const query = {
          where: () => query,
          innerJoin: () => query,
          limit: () => result,
          orderBy: () => Object.assign(result, { for: query.for }),
          for: (mode: string) => { locks.push([table, mode]); return result; },
        };
        return query;
      } }),
      insert: jest.fn((_table: unknown) => ({ values: () => ({ onConflictDoNothing: () => ({ returning }) }) })),
      update: jest.fn((_table: unknown) => ({ set })),
    };
    const transaction = jest.fn(async (work: (transaction: typeof tx) => Promise<boolean>) => {
      if (inTransaction) throw new Error('Second checkout from a pool of one');
      inTransaction = true;
      try { return await work(tx); }
      finally { inTransaction = false; }
    });
    const database = { transaction } as unknown as DatabaseInstance;
    return { credential, grant, policy, record, locks, tx, database, transaction, set, store: new PostgresHookStore(database) };
  }

  it('reloads the live revision after the locks and before writing any receipt, consumption or audit', async () => {
    const { credential, grant, policy, record, locks, tx, store } = singleConnection();
    const { sessionId, inputHash } = grant;
    const load = jest.fn<HostedHookPolicyReader['load']>(async () =>
      locks.some(([table]) => table === elements) ? hookPolicy('deny') : policy);
    const audit = { id: randomUUID(), userId: credential.userId, credentialId: credential.id, installationId: credential.installationId,
      toolName: 'Bash', inputHash, decision: 'allow' as const, reasonCode: 'policy' as const, sessionIds: [sessionId], createdAt: new Date() };
    const check = { snapshots: new Map([[sessionId, policy]]), reader: { load } };
    expect(await store.claimApprovals(credential, [grant], check, audit)).toBe(false);
    expect(locks).toEqual([[hookCredentials, 'update'], [sessions, 'update'], [agentStates, 'share'], [elements, 'share']]);
    expect(load).toHaveBeenCalledWith(credential.userId, sessionId, undefined, expect.any(Object));
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
    expect(record.consumed).toBe(false);
  });

  it('revokes transaction access when a live policy reload times out', async () => {
    jest.useFakeTimers();
    try {
      const { credential, grant, policy, tx, store } = singleConnection();
      const load = jest.fn<HostedHookPolicyReader['load']>(() => new Promise(resolve => setTimeout(resolve, 6000, policy)));
      const check = { snapshots: new Map([[grant.sessionId, policy]]), reader: { load } };
      const claim = store.claimApprovals(credential, [grant], check);
      await jest.advanceTimersByTimeAsync(0);
      const context = load.mock.calls[0][3]!;
      expect(context.tx).toBe(tx);
      await jest.advanceTimersByTimeAsync(5000);
      expect(await claim).toBe(false);
      expect(() => context.tx).toThrow();
      expect(tx.insert).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('consumes a valid grant with one connection for live elements, activations and running agents', async () => {
    const { database, store, credential, grant, policy, tx, transaction, set } = singleConnection();
    const { userId } = credential, { sessionId } = grant;
    const portfolio = new InMemoryPortfolioElementStore();
    const skill = new DatabaseStorageLayer(database, () => userId, 'skills');
    const agents = new DatabaseAgentStateStore(database, () => userId, () => sessionId);
    const refs = [{ type: 'skills', name: 'active' }, { type: 'agents', name: 'running' }] as const;
    await Promise.all(refs.map(ref => portfolio.create({ ...ref, userId, displayName: null,
      metadata: {}, tags: [], content: 'fixture', now: new Date() })));
    const reader = new CanonicalHostedHookPolicyReader({
      storageDb: database, portfolio, activations: new PostgresSessionActivationStateAdapter(database),
      executions: new PostgresSessionExecutionReader(database), withContext: (_user, _session, work) => work(),
      livePolicy: async () => {
        const name = await skill.readContent(randomUUID());
        const state = await agents.loadState(randomUUID());
        return state?.goals.length ? [{ ...policy[0], name }] : [];
      },
    });
    const snapshot = [...policy, ...refs.map(({ type, name }) => ({
      type: type.slice(0, -1), name, metadata: { name, policyRevision: 1 },
    }))];
    const check = { snapshots: new Map([[sessionId, snapshot]]), reader };
    const prepared = { ...grant, policyRevision: hookPolicyRevision(snapshot) };
    expect(await store.claimApprovals(credential, [prepared], check)).toBe(true);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledWith(hookApprovalConsumptions);
    expect(tx.update).toHaveBeenCalledWith(sessions);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      cliApprovals: [[grant.approvalId, expect.objectContaining({ consumed: true })]],
    }));
  });

  it.each(['empty', 'uncovered'])('rejects %s snapshots before locking any sessions', async kind => {
    const { credential, grant, policy, locks, store } = singleConnection();
    const reader = { load: jest.fn(async () => policy) };
    const snapshots = new Map(kind === 'empty' ? [] : [[randomUUID(), policy] as const]);
    expect(await store.claimApprovals(credential, [grant], { snapshots, reader })).toBe(false);
    expect(locks).toEqual([[hookCredentials, 'update']]);
    expect(reader.load).not.toHaveBeenCalled();
  });
});
