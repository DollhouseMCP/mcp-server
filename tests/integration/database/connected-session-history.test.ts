import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { users, sessions, runtimeSessionPresence } from '../../../src/database/schema/index.js';
import { connectedSessionHistory } from '../../../src/web-console/modules/runtime-sessions/ConnectedSessionHistory.js';
import { PostgresRuntimeSessionControlStore } from '../../../src/web-console/services/runtime/PostgresRuntimeSessionControlStore.js';
import { getTestAdminDb, isDatabaseAvailable, closeTestDb } from './test-db-helpers.js';

describe('PostgreSQL Connect first-run history', () => {
  let available = false;
  const a = randomUUID(), b = randomUUID(), presenceId = randomUUID(), correlation = randomUUID();
  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL fixture unavailable');
    if (!available) return;
    await getTestAdminDb().insert(users).values([{ id: a, accountCorrelationId: correlation, username: 'wizard-' + a.slice(0, 8) }, { id: b, username: 'wizard-' + b.slice(0, 8) }]);
  });
  afterAll(async () => {
    if (available) await getTestAdminDb().delete(users).where(inArray(users.id, [a, b]));
    await closeTestDb();
  });
  it('isolates another user’s history and still sees disconnected or expired sessions', async () => {
    if (!available) return;
    const db = getTestAdminDb(), history = connectedSessionHistory(db), runtime = new PostgresRuntimeSessionControlStore(db);
    await db.insert(sessions).values({ userId: b, sessionId: randomUUID() });
    expect(await history(a)).toBe(false); expect(await history(b)).toBe(true);
    const now = new Date(), closed = new Date(now.getTime() + 1);
    await runtime.registerPresence({ sessionId: presenceId, userId: a, accountCorrelationId: correlation, replicaId: 'connect-history-fixture', transport: 'streamable-http', startedAt: now, lastActiveAt: now, leaseUntil: new Date(now.getTime() + 60_000) });
    await runtime.markPresenceClosing(presenceId, closed);
    expect(await runtime.listPresenceByUser(a, { now: closed })).toEqual([]);
    expect(await history(a)).toBe(true);
    await db.insert(sessions).values({ userId: a, sessionId: presenceId });
    await db.delete(runtimeSessionPresence).where(and(eq(runtimeSessionPresence.userId, a), eq(runtimeSessionPresence.sessionId, presenceId)));
    expect(await history(a)).toBe(true);
    await db.delete(sessions).where(eq(sessions.userId, a));
    expect(await history(a)).toBe(false);
  });
});
