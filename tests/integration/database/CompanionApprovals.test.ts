import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { eq, inArray } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { instrumentAuthProvider } from '../../../src/auth/instrumentAuthProvider.js';
import { PerformanceMonitor } from '../../../src/utils/PerformanceMonitor.js';
import { approvalAuditEvents, runtimeSessionPresence, sessionActivityEvents, sessions } from '../../../src/database/schema/index.js';
import type { CliApprovalRecord } from '../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { GatekeeperSession } from '../../../src/handlers/mcp-aql/GatekeeperSession.js';
import { StaticAuditHmacKeyResolver } from '../../../src/security/auditHmacKey.js';
import { DatabaseConfirmationStore } from '../../../src/state/DatabaseConfirmationStore.js';
import { createApprovalNotifier } from '../../../src/web-console/modules/companion/ApprovalNotifier.js';
import type { ApnsPushDispatcher } from '../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { PostgresCompanionApprovalStore } from '../../../src/web-console/modules/approvals/PostgresCompanionApprovalStore.js';
import { createCompanionRouter } from '../../../src/web-console/modules/companion/CompanionRouter.js';
import { closeTestDb, ensureTestUser, ensureTestUserB, getTestAdminDb, getTestDb } from './test-db-helpers.js';

const describePg = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
const path = '/api/v1/companion';
const own = { Authorization: 'Bearer owner' };
const foreign = { Authorization: 'Bearer other' };

function approval(overrides: Partial<CliApprovalRecord> = {}): CliApprovalRecord {
  return { requestId: 'cli-' + randomUUID(), requestedAt: new Date().toISOString(), toolName: 'Bash',
    toolInputDigest: {}, toolInputHash: randomUUID(), consumed: false, scope: 'single', riskLevel: 'high',
    riskScore: 100, irreversible: false, denyReason: 'Review', ...overrides };
}

describePg('Companion Gatekeeper decisions under PostgreSQL', () => {
  const app = express();
  const ids: string[] = [];
  let owner: string, other: string, store: PostgresCompanionApprovalStore;

  async function seed(userId: string, records: CliApprovalRecord[], status: 'active' | 'closing' = 'active') {
    const sessionId = randomUUID();
    ids.push(sessionId);
    const now = new Date();
    await getTestAdminDb().insert(runtimeSessionPresence).values({ sessionId, userId, status,
      startedAt: now, lastActiveAt: now, leaseUntil: new Date(now.getTime() + 60_000),
      accountCorrelationId: randomUUID(), replicaId: 'fixture', transport: 'streamable-http' });
    await getTestAdminDb().insert(sessions).values({ userId, sessionId, cliApprovals: records.map(r => [r.requestId, r]) });
    return sessionId;
  }

  beforeAll(async () => {
    owner = await ensureTestUser();
    other = await ensureTestUserB();
    store = new PostgresCompanionApprovalStore(getTestDb(), getTestAdminDb());
    app.use(path, createCompanionRouter({
      approvals: store, windows: new InMemoryRateLimitStore(),
      auth: instrumentAuthProvider({
        name: 'fixture',
        validate: async sub => ({ ok: true, claims: {
          sub, scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' },
        } }),
        isCredentialActive: async () => true,
      }, new PerformanceMonitor()),
      identity: {
        linkAccount: async () => {},
        resolveEnabledPrincipal: async sub => ({ sub, userId: sub === 'owner' ? owner : other, disabledAt: null, authzVersion: 1 }),
      },
    }));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const table of [approvalAuditEvents, sessionActivityEvents, sessions, runtimeSessionPresence]) {
      await getTestAdminDb().delete(table).where(inArray(table.sessionId, ids));
    }
    ids.length = 0;
  });
  afterAll(closeTestDb);

  it('filters before limiting across all active owned sessions and serves identical detail DTOs', async () => {
    const older = approval({ requestedAt: new Date(Date.now() - 5000).toISOString() });
    const latest = approval({ toolName: 'integration_request' });
    const a = await seed(owner, [older, approval({ approvedAt: new Date().toISOString() }), approval({ consumed: true })]);
    const b = await seed(owner, [latest, approval({ requestedAt: older.requestedAt, ttlMs: 1000 })]);
    await seed(other, [approval()]);
    await seed(owner, [approval()], 'closing');
    const list = await request(app).get(path + '/approvals?status=pending').set(own).expect(200);
    expect(list.body.approvals).toMatchObject([
      { approval_id: latest.requestId, session_id: b, scope: 'once', allowed_scopes: ['once', 'input_session'] },
      { approval_id: older.requestId, session_id: a, scope: 'once', allowed_scopes: ['once', 'session'] },
    ]);
    const detail = await request(app).get(`${path}/sessions/${b}/approvals/${latest.requestId}`).set(own).expect(200);
    expect(detail.body).toEqual(list.body.approvals[0]);
    const limited = await request(app).get(path + '/approvals?limit=1').set(own).expect(200);
    expect(limited.body.approvals).toEqual([detail.body]);
  });

  it('delivers a durable deep link and restores a mobile session grant through Gatekeeper', async () => {
    const sessionId = await seed(owner, []);
    const resolver = new StaticAuditHmacKeyResolver('77'.repeat(32));
    const dispatch = jest.fn<ApnsPushDispatcher['dispatch']>(async () => 1);
    const create = () => new GatekeeperSession(undefined, 100, 100,
      new DatabaseConfirmationStore(getTestDb(), owner, sessionId, resolver), sessionId, resolver,
      createApprovalNotifier({ dispatch })(owner));
    const gatekeeper = create();
    await gatekeeper.initialize();
    const id = await gatekeeper.createCliApprovalRequest({ toolName: 'Bash', toolInput: { command: 'private-command' },
      riskLevel: 'dangerous', riskScore: 90, irreversible: false, denyReason: 'Review', persistBeforeReturning: true });
    await nextTurn();
    expect(dispatch).toHaveBeenCalledWith(owner, expect.objectContaining({
      category: 'GATEKEEPER_APPROVAL', collapseId: id,
      userInfo: expect.objectContaining({ approval_id: id, session_id: sessionId }),
    }));
    expect(JSON.stringify(dispatch.mock.calls)).not.toContain('private-command');
    const detail = `${path}/sessions/${sessionId}/approvals/${id}`;
    const before = await request(app).get(detail).set(own).expect(200);
    expect(before.body.status).toBe('pending');
    const result = await request(app).post(detail + '/approve').set(own).set('Idempotency-Key', randomUUID())
      .send({ scope: 'session', confirmation_method: 'passcode' }).expect(200);
    expect(result.body.scope).toBe('session');
    expect((await gatekeeper.checkCliApprovalForInput('Bash', {}))?.requestId).toBe(id);
    const restored = create();
    await restored.initialize();
    expect(restored.checkCliApproval('Bash', {})?.requestId).toBe(id);
    expect(await store.listPendingAcrossSessions(owner)).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  async function approveMobileGrant() {
    const sessionId = await seed(owner, []);
    const resolver = new StaticAuditHmacKeyResolver('77'.repeat(32));
    const gatekeeper = new GatekeeperSession(undefined, 100, 100,
      new DatabaseConfirmationStore(getTestDb(), owner, sessionId, resolver), sessionId, resolver);
    await gatekeeper.initialize();
    const input = { command: 'fixture' };
    const ttlMs = 60_000;
    const id = await gatekeeper.createCliApprovalRequest({ toolName: 'Bash', toolInput: input, ttlMs,
      riskLevel: 'high', riskScore: 100, irreversible: false, denyReason: 'Review', persistBeforeReturning: true });
    const url = `${path}/sessions/${sessionId}/approvals/${id}/approve`;
    const key = randomUUID();
    const send = () => request(app).post(url).set(own).set('Idempotency-Key', key).send({}).expect(200);
    const first = await send();
    const deadline = Date.parse(first.body.requested_at) + ttlMs;
    expect(Date.parse(first.body.expires_at)).toBe(deadline);
    return { gatekeeper, input, id, deadline, send, first };
  }

  describe.each([false, true])('mobile grant lifetime (prior sweep %s)', priorSweep => {
    it('honors a matching input only once before the request deadline', async () => {
      const { gatekeeper, input, id, deadline, send, first } = await approveMobileGrant();
      jest.spyOn(Date, 'now').mockReturnValue(deadline - 1);
      if (priorSweep) expect(gatekeeper.getPendingCliApprovals().map(r => r.requestId)).toEqual([id]);
      expect(await gatekeeper.checkCliApprovalForInput('Bash', {})).toBeUndefined();
      const retry = () => gatekeeper.checkCliApprovalForInput('Bash', input);
      expect((await retry())?.requestId).toBe(id);
      expect((await send()).body).toEqual(first.body);
      expect(await retry()).toBeUndefined();
    });

    it.each([0, 1])('rejects an unused grant %i ms past the request deadline', async offsetMs => {
      const { gatekeeper, input, deadline } = await approveMobileGrant();
      jest.spyOn(Date, 'now').mockReturnValue(deadline + offsetMs);
      if (priorSweep) expect(gatekeeper.getPendingCliApprovals()).toEqual([]);
      expect(await gatekeeper.checkCliApprovalForInput('Bash', input)).toBeUndefined();
    });
  });

  it('caps the store limit independently of HTTP validation', async () => {
    await seed(owner, Array.from({ length: 102 }, () => approval()));
    expect(await store.listPendingAcrossSessions(owner)).toHaveLength(50);
    expect(await store.listPendingAcrossSessions(owner, 999)).toHaveLength(100);
  });

  it.each(['approve', 'deny'])('commits one %s decision and one receipt across concurrent retries', async action => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const record = approval({ allowedScopes: ['single', 'input_session'] });
    const sessionId = await seed(owner, [record]);
    const detail = `${path}/sessions/${sessionId}/approvals/${record.requestId}`;
    const url = detail + '/' + action;
    const key = randomUUID();
    const headers = { ...own, 'Idempotency-Key': key };
    const body = action === 'approve' ? { scope: 'input_session', confirmation_method: 'biometric' } : {};
    const decision = action === 'approve' ? 'approved' : 'denied';
    const client = request(app);
    const absent = await client.get(detail + 'x').set(own).expect(404);
    const hidden = await client.get(detail).set(foreign).expect(404);
    const forbidden = await client.post(url).set({ ...headers, ...foreign }).send(body).expect(404);
    expect(hidden.body).toEqual(absent.body);
    expect(forbidden.body).toEqual(absent.body);
    await client.post(url).set(own).send(body).expect(400);
    if (action === 'approve') await client.post(url).set(headers).send({ scope: 'session' }).expect(400);
    const send = () => client.post(url).set(headers).send(body).expect(200);
    const [first, second] = await Promise.all([send(), send()]);
    expect(first.body).toMatchObject({ status: decision, scope: body.scope ?? 'once', decided_at: expect.any(String) });
    expect(second.body).toEqual(first.body);
    expect((await send()).body).toEqual(first.body);
    await client.post(url).set({ ...headers, 'Idempotency-Key': randomUUID() }).send(body).expect(409);
    await client.post(detail + (action === 'approve' ? '/deny' : '/approve')).set(headers).send({}).expect(409);
    const metadata = { decisionSource: 'companion_mobile', confirmationMethod: body.confirmation_method ?? null };
    const receipts = await getTestAdminDb().select().from(approvalAuditEvents).where(eq(approvalAuditEvents.sessionId, sessionId));
    expect(receipts).toMatchObject([{ ...metadata, result: decision, idempotencyKeyHash: expect.stringMatching(/^[a-f0-9]{64}$/u) }]);
    const activity = await getTestAdminDb().select().from(sessionActivityEvents).where(eq(sessionActivityEvents.sessionId, sessionId));
    expect(activity).toMatchObject([metadata]);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(key);
  });

  it('rejects expired requests and rolls back the decision when audit insertion fails', async () => {
    const expired = approval({ requestedAt: new Date(0).toISOString() });
    const invalid = approval({ toolName: 'x'.repeat(201) });
    const sessionId = await seed(owner, [expired, invalid]);
    const url = `${path}/sessions/${sessionId}/approvals/`;
    const send = (id: string) => request(app).post(url + id + '/approve').set(own).set('Idempotency-Key', randomUUID()).send({});
    await send(expired.requestId).expect(409);
    const failure = await send(invalid.requestId).expect(503);
    expect(failure.body).toEqual({ code: 'companion_unavailable' });
    const detail = await request(app).get(url + invalid.requestId).set(own).expect(200);
    expect(detail.body.status).toBe('pending');
    expect(await getTestAdminDb().select().from(sessionActivityEvents).where(eq(sessionActivityEvents.sessionId, sessionId))).toEqual([]);
  });
});
