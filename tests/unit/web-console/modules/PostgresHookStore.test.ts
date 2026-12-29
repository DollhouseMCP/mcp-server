import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { hookCredentials } from '../../../../src/database/schema/hookCredentials.js';
import { sessions } from '../../../../src/database/schema/sessions.js';
import { elements } from '../../../../src/database/schema/elements.js';
import { agentStates } from '../../../../src/database/schema/agents.js';
import { hookPolicyRevision } from '../../../../src/web-console/modules/hooks/HookApprovalGrant.js';
import { createHookCredential, parseHookCredentialInput } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import { PostgresHookStore } from '../../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { hookPolicy } from '../../../helpers/hostedHookFixture.js';

describe('PostgresHookStore approval burn', () => {
  it('reloads the live revision after the locks and before writing any receipt, consumption or audit', async () => {
    const { credential } = createHookCredential(randomUUID(), parseHookCredentialInput({ hostPlatform: 'codex' }), 1);
    const sessionId = randomUUID(), approvalId = randomUUID(), inputHash = 'fixture';
    const policy = hookPolicy('ask');
    const grant = { sessionId, approvalId, inputHash, policyRevision: hookPolicyRevision(policy) };
    const now = new Date().toISOString();
    const record = { policySource: 'hosted_hook', scope: 'single', requestedAt: now, approvedAt: now,
      consumed: false, toolInputHash: inputHash, requestId: approvalId };
    const locks: Array<[unknown, string]> = [];
    let inTransaction = false;
    let live = policy;
    const tx = {
      execute: async () => [],
      select: () => ({ from: (table: unknown) => {
        const query = {
          where: () => query,
          orderBy: () => query,
          for: async (mode: string) => {
            locks.push([table, mode]);
            if (table === hookCredentials) return [credential];
            if (table === sessions) return [{ sessionId, cliApprovals: [[approvalId, record]] }];
            if (table === elements) live = hookPolicy('deny');
            return [];
          },
        };
        return query;
      } }),
      insert: jest.fn(),
      update: jest.fn(),
    };
    const database = { transaction: async (work: (transaction: typeof tx) => Promise<boolean>) => {
      inTransaction = true;
      try { return await work(tx); }
      finally { inTransaction = false; }
    } } as unknown as DatabaseInstance;
    const reader = { load: jest.fn(async (user: string, session: string) => {
      expect(inTransaction).toBe(true);
      expect(locks).toEqual([[hookCredentials, 'update'], [sessions, 'update'], [agentStates, 'share'], [elements, 'share']]);
      expect([user, session]).toEqual([credential.userId, sessionId]);
      return live;
    }) };
    const audit = { id: randomUUID(), userId: credential.userId, credentialId: credential.id, installationId: credential.installationId,
      toolName: 'Bash', inputHash, decision: 'allow' as const, reasonCode: 'policy' as const, sessionIds: [sessionId], createdAt: new Date() };
    const check = { snapshots: new Map([[sessionId, policy]]), reader };
    const store = new PostgresHookStore(database);
    expect(await store.claimApprovals(credential, [grant], check, audit)).toBe(false);
    expect(reader.load).toHaveBeenCalledTimes(1);
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
    expect(record.consumed).toBe(false);
  });
});
