import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { PostgresAdminAuditWriter } from '../../../src/web-console/audit/PostgresAdminAuditWriter.js';
import { parseListQuery, type AuditFeed } from '../../../src/web-console/modules/audit/AuditBrowse.js';
import { approvalAuditDetail } from '../../../src/web-console/modules/audit/PostgresAuditBrowse.js';
import {
  PostgresAdminAuditQuery, PostgresApprovalAuditQuery, PostgresAuthenticationAuditQuery,
} from '../../../src/web-console/modules/audit/index.js';
import { closeTestDb, ensureTestUser, getTestAdminDb } from './test-db-helpers.js';

const required = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
const query = (feed: AuditFeed, params: Record<string, string>) => parseListQuery({ query: params } as never, feed);
const occurredAt = new Date('2026-12-16T12:00:00.000Z');

required('Audit browsing on PostgreSQL', () => {
  afterAll(closeTestDb);

  it('checks real chain edges for nonadjacent matches and holds position across new reads', async () => {
    const db = getTestAdminDb();
    const actorUserId = await ensureTestUser();
    const key = { keyId: randomUUID(), key: randomBytes(32) };
    const keys = { resolve: () => Promise.resolve(key) };
    const writer = new PostgresAdminAuditWriter(db, keys);
    const reader = new PostgresAdminAuditQuery(db, keys);
    const actorSub = randomUUID();
    const write = (operation: string, summary: string) => writer.write({
      occurredAt, actorUserId, actorSub, actorRole: null, actorCapabilityRole: 'auditor',
      actorConsoleSessionHash: randomBytes(32), capability: 'console:admin:audit',
      elevationAcr: null, elevationAmr: [], elevationAuthTime: null,
      correlationId: randomUUID(), endpoint: 'GET /api/v1/admin/audit/admin', operation,
      resourceKind: 'session', resourceId: 'target', targetUserId: null,
      argsRedacted: { summary }, result: 'approved', errorCode: null, resultDetailRedacted: null,
      clientIp: null, userAgent: null,
    });
    await write('audit.first', '100%_match');
    await write('audit.second', '100Xamatch');
    await write('audit.third', '100%_match');
    const params = { sortBy: 'operation', sortDir: 'desc', actor: actorSub, q: '%_MATCH', limit: '1' };
    const first = await reader.listAdminAudit(query('admin', params));
    expect(first.items).toMatchObject([{ operation: 'audit.third', integrity: { status: 'verified' } }]);
    const event = first.items[0];
    expect(await reader.getAdminAudit(event.id)).toEqual(event);
    expect(await reader.getAdminAudit(randomUUID())).toBeNull();
    await write('audit.z', '100%_match');
    const second = await reader.listAdminAudit(query('admin', { ...params, cursor: first.page.next_cursor! }));
    expect(second.items).toMatchObject([{ operation: 'audit.first', integrity: { status: 'verified' } }]);
    expect(second.page.next_cursor).toBeNull();
    const refreshed = await reader.listAdminAudit(query('admin', { ...params, limit: '5', sortBy: 'occurred_at' }));
    expect(refreshed.items.map(item => item.operation)).toEqual(['audit.z', 'audit.third', 'audit.first']);
    expect(refreshed.items.every(item => item.integrity.status === 'verified')).toBe(true);

    // Exercise broken edges on a transaction-local copy. The target event's
    // own signature stays valid and its predecessor is outside the filter.
    await db.transaction(async tx => {
      await tx.execute(sql`CREATE TEMP TABLE admin_audit_events ON COMMIT DROP AS
        SELECT * FROM public.admin_audit_events WHERE actor_sub = ${actorSub} AND sequence_id <= ${event.sequence_id}`);
      const isolated = new PostgresAdminAuditQuery(tx as unknown as typeof db, keys);
      const checkBoth = async (reason: string) => {
        const list = await isolated.listAdminAudit(query('admin', { ...params, operation: event.operation }));
        expect(list.items).toMatchObject([{ id: event.id, integrity: { status: 'failed', reason } }]);
        expect(await isolated.getAdminAudit(event.id)).toEqual(list.items[0]);
      };
      await tx.execute(sql`UPDATE pg_temp.admin_audit_events SET sequence_id = sequence_id + 1
        WHERE id = ${event.id}`);
      await checkBoth('sequence_gap');
      await tx.execute(sql`UPDATE pg_temp.admin_audit_events SET sequence_id = ${event.sequence_id}
        WHERE id = ${event.id}`);
      await tx.execute(sql`UPDATE pg_temp.admin_audit_events SET chain_hmac = ${randomBytes(32)}
        WHERE operation = 'audit.second'`);
      await checkBoth('chain_prev_mismatch');
    });
  });

  it('can use separate indexes for hook details and the deployment-wide Approvals watermark', async () => {
    await getTestAdminDb().transaction(async tx => {
      // Check index eligibility even when the test tables are small enough for a sequential scan.
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const detail = await tx.execute(sql`EXPLAIN (COSTS OFF) ${approvalAuditDetail('hook-' + randomUUID())}`);
      const watermark = await tx.execute(sql`EXPLAIN (COSTS OFF) SELECT max(created_at) FROM hook_decisions`);
      expect(detail.map(row => row['QUERY PLAN']).join('\n')).toContain('hook_decisions_pkey');
      expect(watermark.map(row => row['QUERY PLAN']).join('\n')).toContain('hook_decisions_created_idx');
    });
  });

  it('filters approval metadata before paging and accepts a direct jump on the original snapshot', async () => {
    const db = getTestAdminDb();
    const userId = await ensureTestUser();
    const session = randomUUID();
    const correlation = randomUUID();
    await db.execute(sql`INSERT INTO approval_audit_events
      (id, occurred_at, user_id, account_correlation_id, correlation_id, session_id, tool_name, result, decision_source)
      SELECT gen_random_uuid(), ${occurredAt.toISOString()}::timestamptz, ${userId}, gen_random_uuid(),
        ${correlation}, ${session}, name, 'denied', 'owner' FROM unnest(ARRAY['Write', 'Read', 'Edit']) names(name)`);
    const reader = new PostgresApprovalAuditQuery(db);
    const params = { q: session, decision_source: 'owner', result: 'denied', from: occurredAt.toISOString(),
      limit: '1', sortBy: 'tool_name', sortDir: 'asc' };
    const byId = (id: string) => reader.listApprovalAudit(query('approvals', { session_id: session, correlation_id: id }));
    expect((await byId(correlation)).items).toHaveLength(3);
    expect((await byId('external-correlation')).items).toHaveLength(0);
    const first = await reader.listApprovalAudit(query('approvals', params));
    expect(first.items[0].tool_name).toBe('Edit');
    expect(await reader.getApprovalAudit(first.items[0].id)).toEqual(first.items[0]);
    const last = await reader.listApprovalAudit(query('approvals', { ...params, page: '3', cursor: first.page.next_cursor! }));
    expect(last.items[0].tool_name).toBe('Write');
    expect(last.page.next_cursor).toBeNull();
    expect(last.items[0]).not.toHaveProperty('user_id');
  });

  it('queries only projected identity strings and treats search punctuation literally', async () => {
    const db = getTestAdminDb();
    const actor = randomUUID();
    const privateProof = randomUUID();
    const details = { error_code: "a'b%_", token: privateProof, client_ip: { hidden: privateProof } };
    await db.execute(sql`INSERT INTO auth_identity_events (type, sub, timestamp, details)
      VALUES ('auth.test', ${actor}, ${occurredAt.getTime()}, ${JSON.stringify(details)}::jsonb)`);
    const reader = new PostgresAuthenticationAuditQuery(db);
    const search = (q: string) => reader.listAuthenticationAudit(query('authentication', {
      actor, q, sortBy: 'error_code', event: 'auth.test', result: 'recorded', to: occurredAt.toISOString(),
    }));
    expect((await search("A'B%_")).items).toMatchObject([{ actor_sub: actor, result: 'recorded', client_ip: null }]);
    expect((await search(privateProof)).items).toEqual([]);
  });
});
