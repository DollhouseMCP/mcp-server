import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import type { DrizzleTx } from '../../../../src/database/db-utils.js';
import { hookApprovalConsumptions, hookCredentials } from '../../../../src/database/schema/hookCredentials.js';
import { agentStates, elements, runtimeSessionPresence, sessionActivationRecords, sessions } from '../../../../src/database/schema/index.js';
import { DatabaseStorageLayer } from '../../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseAgentStateStore } from '../../../../src/storage/DatabaseAgentStateStore.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { PostgresSessionActivationStateAdapter } from '../../../../src/web-console/modules/activations/PostgresSessionActivationStateAdapter.js';
import { InMemorySessionExecutionReader, PostgresSessionExecutionReader } from '../../../../src/web-console/modules/executions/ExecutionStore.js';
import { CanonicalHostedHookPolicyReader, type HostedHookPolicyReader } from '../../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { hookPolicyRevision } from '../../../../src/web-console/modules/hooks/HookApprovalGrant.js';
import { createHookCredential, parseHookCredentialInput } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import { PostgresHookStore } from '../../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { registerRuntimePresenceWithTx } from '../../../../src/web-console/services/runtime/PostgresRuntimeSessionControlStore.js';
import { hookPolicy } from '../../../helpers/hostedHookFixture.js';

const dialect = new PgDialect();
function livePresence(userId: string, sessionId: string) {
  return { sessionId, userId, clientName: 'codex-mcp-client', transport: 'streamable-http', status: 'active',
    closedAt: null as Date | null, leaseUntil: new Date(Date.now() + 60_000) };
}

// Exercise the actual Drizzle predicates. Omitting a filter must make its
// corresponding invalid row visible to the claim.
function filterPresence(rows: ReturnType<typeof livePresence>[], where: SQL) {
  const { sql, params } = dialect.sqlToQuery(where);
  const now = new Date(params.at(-1) as string);
  return rows.filter(row =>
    params.includes(row.userId) && (sql.includes(' not in ') !== params.includes(row.sessionId)) &&
    (!sql.includes('"transport" =') || params.includes(row.transport)) &&
    (!sql.includes('"status" =') || params.includes(row.status)) &&
    (!sql.includes('"closed_at" is null') || row.closedAt === null) &&
    (!sql.includes('"lease_until" >') || row.leaseUntil > now) &&
    (!sql.includes('"lease_until" <=') || row.leaseUntil <= now));
}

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
    const advisory: bigint[] = [];
    const presence = [livePresence(credential.userId, sessionId)];
    const definitions = ['owned-policy', 'active', 'running'].map(name => ({
      id: randomUUID(), type: name === 'running' ? 'agents' : 'skills', name, rawContent: name, storageRevision: 1n,
    }));
    const rejected: Error[] = [];
    let inTransaction = false;
    const rows = new Map<unknown, unknown[]>([
      [hookCredentials, [credential]],
      [sessions, [{ id: randomUUID(), sessionId, cliApprovals: [[approvalId, record]] }]],
      [runtimeSessionPresence, presence],
      [sessionActivationRecords, [{ elementType: 'skills', elementName: 'active', activatedAt: now }]],
      [agentStates, [{ agentName: 'running', sessionId, goals: [
        { id: 'goal', description: 'fixture', status: 'in_progress', createdAt: now, updatedAt: now },
      ] }]],
      [elements, definitions],
    ]);
    const set = jest.fn((_values: unknown) => ({ where: async () => [] }));
    const returning = async () => [{ id: approvalId }];
    const tx = {
      execute: jest.fn(async (statement: SQL) => {
        const query = dialect.sqlToQuery(statement);
        if (query.sql.includes('pg_advisory_xact_lock')) advisory.push(BigInt(query.params[0] as string));
        return [{ canBypassRls: true }];
      }),
      select: () => ({ from: (table: unknown) => {
        let result = Promise.resolve(rows.get(table) ?? []);
        const query = {
          where: (where: SQL) => {
            if (table === runtimeSessionPresence) result = Promise.resolve(filterPresence(presence, where));
            return query;
          },
          innerJoin: () => query,
          limit: () => result,
          orderBy: () => Object.assign(result, { for: query.for }),
          for: (mode: string) => { locks.push([table, mode]); return Object.assign(result, { limit: query.limit }); },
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
      catch (error) { rejected.push(error as Error); throw error; }
      finally { inTransaction = false; }
    });
    const database = { transaction } as unknown as DatabaseInstance;
    return { credential, grant, policy, record, locks, advisory, rows, presence, definitions, rejected,
      tx, database, transaction, set, store: new PostgresHookStore(database) };
  }

  it.each(['closing', 'closed', 'expired', 'deadline', 'missing', 'wrong host', 'partial'])(
    'rolls back a %s presence set before locking activations', async kind => {
      const { credential, grant, policy, locks, presence, rows, tx, store, rejected } = singleConnection();
      const snapshots = new Map([[grant.sessionId, policy]]);
      if (kind === 'closing') presence[0].status = 'closing';
      if (kind === 'closed') presence[0].closedAt = new Date();
      if (kind === 'expired') presence[0].leaseUntil = new Date(Date.now() - 1);
      if (kind === 'deadline') presence[0].leaseUntil = new Date();
      if (kind === 'missing') presence.length = 0;
      if (kind === 'wrong host') presence[0].clientName = 'gemini-cli';
      if (kind === 'partial') {
        const peer = randomUUID();
        snapshots.set(peer, []);
        rows.get(sessions)!.push({ id: randomUUID(), sessionId: peer, cliApprovals: [] });
      }
      const reader = { load: jest.fn(async () => policy) };
      expect(await store.claimApprovals(credential, [grant], { snapshots, reader })).toBe(false);
      expect(rejected[0].constructor.name).toBe('GrantUnavailable');
      expect(locks.at(-1)).toEqual([runtimeSessionPresence, 'update']);
      expect(reader.load).not.toHaveBeenCalled();
      expect(tx.insert).not.toHaveBeenCalled();
      expect(tx.update).not.toHaveBeenCalled();
    });

  it.each(['backdated', 'future', 'unparseable'])('rejects a %s approvedAt before recording consumption', async kind => {
    const { credential, grant, policy, record, tx, store } = singleConnection();
    const requested = Date.parse(record.requestedAt);
    record.approvedAt = kind === 'unparseable' ? 'not a timestamp'
      : new Date(requested + (kind === 'future' ? 60_000 : -1)).toISOString();
    const reader = { load: jest.fn(async () => policy) };
    expect(await store.claimApprovals(credential, [grant], { snapshots: new Map([[grant.sessionId, policy]]), reader })).toBe(false);
    expect(reader.load).toHaveBeenCalledTimes(1);
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('rejects a lease that expires during the policy reload', async () => {
    jest.useFakeTimers();
    try {
      const { credential, grant, policy, tx, store } = singleConnection();
      const reader = { load: async () => { jest.setSystemTime(Date.now() + 60_000); return policy; } };
      expect(await store.claimApprovals(credential, [grant], { snapshots: new Map([[grant.sessionId, policy]]), reader })).toBe(false);
      expect(tx.insert).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('takes the same signed keys as agent inserts and host registration in ascending order for either union order', async () => {
    const { credential, grant, policy, presence, rows, advisory, tx, database, store } = singleConnection();
    const { userId } = credential;
    const peer = randomUUID();
    rows.set(agentStates, []);
    const save = (sessionId: string) => new DatabaseAgentStateStore(database, () => userId, () => sessionId)
      .saveState(randomUUID(), { goals: [], decisions: [], context: {}, stateVersion: 0 }, 0);
    await save(grant.sessionId);
    await save(peer);
    expect(tx.insert).toHaveBeenCalledWith(agentStates);
    expect(advisory).toHaveLength(2);
    const registration = { ...tx, insert: () => ({ values: () => ({ onConflictDoUpdate: () => ({
      returning: async () => [{ ...presence[0], startedAt: new Date(), lastActiveAt: new Date() }],
    }) }) }) };
    const now = new Date();
    await registerRuntimePresenceWithTx(registration as unknown as DrizzleTx, {
      userId, sessionId: peer, transport: 'streamable-http', clientInfo: { name: 'codex-mcp-client' },
      replicaId: 'replica-a', accountCorrelationId: randomUUID(), startedAt: now, lastActiveAt: now, leaseUntil: presence[0].leaseUntil,
    });
    expect(new Set(advisory).size).toBe(3);
    const expected = advisory.splice(0).sort((a, b) => a < b ? -1 : 1);
    rows.get(sessions)!.push({ id: randomUUID(), sessionId: peer, cliApprovals: [] });
    presence.push(livePresence(userId, peer));
    const reader = { load: async () => policy };
    const snapshots = new Map([[grant.sessionId, policy], [peer, policy]]);
    expect(await store.claimApprovals(credential, [grant], { snapshots, reader })).toBe(true);
    expect(advisory.splice(0)).toEqual(expected);
    expect(await store.claimApprovals(credential, [grant], { snapshots: new Map([...snapshots].reverse()), reader })).toBe(true);
    expect(advisory).toEqual(expected);
  });

  it.each(['host-strictest-union', 'strict-single'] as const)('rejects a peer that joins while %s waits for locks', async bindingMode => {
    const { credential, grant, policy, presence, advisory, tx, store, rejected } = singleConnection();
    credential.bindingMode = bindingMode;
    const execute = tx.execute.getMockImplementation()!;
    tx.execute.mockImplementation(async statement => {
      const result = await execute(statement);
      if (advisory.length === 2) presence.push(livePresence(credential.userId, randomUUID()));
      return result;
    });
    const reader = { load: jest.fn(async () => policy) };
    expect(await store.claimApprovals(credential, [grant], { snapshots: new Map([[grant.sessionId, policy]]), reader })).toBe(false);
    expect(rejected[0].constructor.name).toBe('GrantUnavailable');
    expect(reader.load).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('ignores unrelated, closing and expired peers and uses the verified host aliases', async () => {
    const { credential, grant, policy, presence, store } = singleConnection();
    const peer = () => livePresence(credential.userId, randomUUID());
    presence.push({ ...peer(), clientName: 'gemini-cli' }, { ...peer(), clientName: 'codex-cli' },
      { ...peer(), status: 'closing' }, { ...peer(), leaseUntil: new Date(0) }, livePresence(randomUUID(), randomUUID()));
    const reader = { load: async () => policy };
    expect(await store.claimApprovals(credential, [grant], { snapshots: new Map([[grant.sessionId, policy]]), reader })).toBe(true);
  });

  it('keeps a pinned approval scoped to the pin even with another active peer', async () => {
    const { credential, grant, policy, presence, store, advisory } = singleConnection();
    credential.bindingMode = 'pinned';
    credential.pinnedSessionId = grant.sessionId;
    presence.push(livePresence(credential.userId, randomUUID()));
    const reader = { load: async () => policy };
    expect(await store.claimApprovals(credential, [grant], { snapshots: new Map([[grant.sessionId, policy]]), reader })).toBe(true);
    expect(advisory).toHaveLength(1);
  });

  it('reloads the live revision after the locks and before writing any receipt, consumption or audit', async () => {
    const { credential, grant, policy, record, locks, tx, store } = singleConnection();
    const { sessionId, inputHash } = grant;
    const load = jest.fn<HostedHookPolicyReader['load']>(async () =>
      locks.some(([table]) => table === elements) ? hookPolicy('deny') : policy);
    const audit = { id: randomUUID(), userId: credential.userId, credentialId: credential.id, installationId: credential.installationId,
      toolName: 'Bash', inputHash, decision: 'allow' as const, reasonCode: 'policy' as const, sessionIds: [sessionId], createdAt: new Date() };
    const check = { snapshots: new Map([[sessionId, policy]]), reader: { load } };
    expect(await store.claimApprovals(credential, [grant], check, audit)).toBe(false);
    expect(locks).toEqual([[hookCredentials, 'update'], [sessions, 'update'], [runtimeSessionPresence, 'share'], [runtimeSessionPresence, 'update'],
      [sessionActivationRecords, 'share'], [agentStates, 'share'], [elements, 'share']]);
    expect(load).toHaveBeenCalledWith(credential.userId, sessionId, undefined, expect.any(Object));
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
    expect(record.consumed).toBe(false);
  });

  it('rejects a version-only change under the consumption locks even with identical content', async () => {
    const { store, credential, grant, locks, tx, record, database } = singleConnection();
    const { userId } = credential, { sessionId } = grant;
    const portfolio = new InMemoryPortfolioElementStore();
    const member = await portfolio.create({ type: 'skills', name: 'active', userId,
      displayName: null, metadata: {}, tags: [], content: 'fixture', now: new Date() });
    jest.spyOn(portfolio, 'findByName').mockImplementation(async () => ({
      ...member, contentHash: 'a'.repeat(64), version: locks.some(([table]) => table === elements) ? 2 : 1,
    }));
    const reader = new CanonicalHostedHookPolicyReader({
      portfolio, activations: new PostgresSessionActivationStateAdapter(database),
      executions: new InMemorySessionExecutionReader(), withContext: (_user, _session, work) => work(),
    });
    const snapshot = await reader.load(userId, sessionId);
    const prepared = { ...grant, policyRevision: hookPolicyRevision(snapshot) };
    const check = { snapshots: new Map([[sessionId, snapshot]]), reader };
    expect(await store.claimApprovals(credential, [prepared], check)).toBe(false);
    expect(portfolio.findByName).toHaveBeenCalledTimes(2);
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
    expect(record.consumed).toBe(false);
  });

  it('rejects A → B → A under the element lock even with identical content hash and manager version 1', async () => {
    const { store, credential, grant, tx, database, definitions, record } = singleConnection();
    const { userId } = credential, { sessionId } = grant;
    const portfolio = new InMemoryPortfolioElementStore();
    const member = await portfolio.create({ type: 'skills', name: 'active', userId,
      displayName: null, metadata: {}, tags: [], content: 'A', now: new Date() });
    const contentHash = 'a'.repeat(64);
    jest.spyOn(portfolio, 'findByName').mockResolvedValue({ ...member, version: 1, contentHash });
    const reader = new CanonicalHostedHookPolicyReader({
      storageDb: database, portfolio, activations: new PostgresSessionActivationStateAdapter(database),
      executions: new InMemorySessionExecutionReader(), withContext: (_user, _session, work) => work(),
    });
    const snapshot = await reader.load(userId, sessionId);
    const prepared = { ...grant, policyRevision: hookPolicyRevision(snapshot) };
    expect(snapshot[0].metadata).toMatchObject({ policyRevision: { version: 1, contentHash }, policyStorage: { storageRevision: '1' } });
    const row = definitions.find(d => d.name === 'active')!;
    row.storageRevision = 3n;
    const restored = await reader.load(userId, sessionId);
    expect(restored[0].metadata).toMatchObject({ policyRevision: { version: 1, contentHash }, policyStorage: { storageRevision: '3' } });
    expect(hookPolicyRevision(restored)).not.toBe(prepared.policyRevision);
    expect(await store.claimApprovals(credential, [prepared], { snapshots: new Map([[sessionId, snapshot]]), reader })).toBe(false);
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
    const snapshot = await reader.load(userId, sessionId);
    transaction.mockClear();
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
