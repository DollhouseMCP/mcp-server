import { describe, expect, it } from '@jest/globals';
import { InMemoryRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import type {
  RuntimeSessionAdmissionContext,
  RuntimeSessionPresenceInput,
} from '../../../../src/web-console/services/runtime/IRuntimeSessionControlStore.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const OTHER_USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb2';
const ACCOUNT_CORRELATION_ID = '7e5355c1-bc0d-4bb8-a806-53bd05e44727';
const NOW = new Date('2030-01-15T00:00:00Z');
const LEASE = new Date('2030-01-15T00:10:00Z');

function presence(sessionId: string, userId = USER_ID): RuntimeSessionPresenceInput {
  return {
    sessionId,
    userId,
    accountCorrelationId: ACCOUNT_CORRELATION_ID,
    replicaId: 'replica-1',
    transport: 'streamable-http',
    clientInfo: null,
    startedAt: NOW,
    lastActiveAt: NOW,
    requestCount: 0,
    errorCount: 0,
    leaseUntil: LEASE,
  };
}

describe('session registration admission (in-memory store)', () => {
  it('hands the admission the active session count and whether the session is already active', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const seen: RuntimeSessionAdmissionContext[] = [];
    const admission = { now: NOW, admit: async (context: RuntimeSessionAdmissionContext) => { seen.push(context); } };

    await store.registerPresence(presence('session-a'), admission);
    await store.registerPresence(presence('session-b'), admission);
    await store.registerPresence(presence('session-b'), admission);
    await store.registerPresence(presence('session-c', OTHER_USER_ID), admission);

    expect(seen).toEqual([
      { activeSessions: 0, sessionAlreadyActive: false },
      { activeSessions: 1, sessionAlreadyActive: false },
      { activeSessions: 2, sessionAlreadyActive: true },
      { activeSessions: 0, sessionAlreadyActive: false },
    ]);
  });

  it('writes nothing when the admission refuses', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const refusal = new Error('refused');

    await expect(store.registerPresence(presence('session-a'), {
      now: NOW,
      admit: async () => { throw refusal; },
    })).rejects.toBe(refusal);

    expect(await store.findPresence('session-a', NOW)).toBeNull();
    expect(await store.countActivePresenceByUser(USER_ID, NOW)).toBe(0);
  });

  it('serializes concurrent admissions for one user so the limit cannot be overshot', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const limit = 1;
    const admission = {
      now: NOW,
      admit: async (context: RuntimeSessionAdmissionContext) => {
        // Yield between measuring and deciding, as a real entitlement lookup would.
        await new Promise(resolve => setTimeout(resolve, 5));
        if (!context.sessionAlreadyActive && context.activeSessions >= limit) throw new Error('limit');
      },
    };

    const results = await Promise.allSettled(
      ['s1', 's2', 's3'].map(id => store.registerPresence(presence(id), admission)),
    );

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await store.countActivePresenceByUser(USER_ID, NOW)).toBe(1);
  });

  it('does not serialize different users against each other', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const order: string[] = [];
    const slow = store.registerPresence(presence('slow'), {
      now: NOW,
      admit: async () => { await new Promise(resolve => setTimeout(resolve, 20)); order.push('slow'); },
    });
    const fast = store.registerPresence(presence('fast', OTHER_USER_ID), {
      now: NOW,
      admit: async () => { order.push('fast'); },
    });

    await Promise.all([slow, fast]);

    expect(order).toEqual(['fast', 'slow']);
  });

  it('registers without admission exactly as before', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    await store.registerPresence(presence('plain'));
    expect(await store.countActivePresenceByUser(USER_ID, NOW)).toBe(1);
  });
});
