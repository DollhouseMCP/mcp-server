import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { connectedSessionHistory } from '../../../../src/web-console/modules/runtime-sessions/ConnectedSessionHistory.js';
import { projectRuntimeSessionSelfList } from '../../../../src/web-console/modules/runtime-sessions/RuntimeSessionPrivacyProjectors.js';
const user = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
describe('persisted connection history', () => {
  it.each([false, true])('uses a bounded, parameterized per-user query and returns %s', async connected => {
    const execute = jest.fn<(query: SQL) => Promise<unknown[]>>().mockResolvedValueOnce([{ currentUser: 'fixture-admin', canBypassRls: true }]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ connected }]);
    const db = { transaction: async (work: (tx: unknown) => Promise<unknown>) => work({ execute }) } as unknown as DatabaseInstance;
    expect(await connectedSessionHistory(db)(user)).toBe(connected);
    const query = new PgDialect().sqlToQuery(execute.mock.calls[2][0]);
    expect(query.params).toEqual([user, user]); expect(query.sql).toContain('FROM sessions'); expect(query.sql).toContain('FROM runtime_session_presence');
    expect(query.sql).not.toContain('console_sessions'); expect(query.sql).not.toContain('lease_until'); expect(query.sql).not.toContain(user);
  });
  it('refuses unbound identity or unknown query output rather than inventing a new account', async () => {
    const execute = jest.fn<(query: SQL) => Promise<unknown[]>>().mockResolvedValueOnce([{ currentUser: 'fixture-admin', canBypassRls: true }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const db = { transaction: async (work: (tx: unknown) => Promise<unknown>) => work({ execute }) } as unknown as DatabaseInstance;
    await expect(connectedSessionHistory(db)('injected-user')).rejects.toThrow(); expect(execute).not.toHaveBeenCalled();
    await expect(connectedSessionHistory(db)(user)).rejects.toThrow('unavailable');
  });
  it('projects only the public onboarding fields and validates the default before returning it', () => {
    expect(projectRuntimeSessionSelfList({ sessions: [], connect: { first_run: true, default_connection_name: '<script>', secret: 'removed' } })).toEqual({ sessions: [], connect: { first_run: true, default_connection_name: 'dollhouse' } });
    expect(projectRuntimeSessionSelfList({ sessions: [] })).toEqual({ sessions: [] });
  });
});
