import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {
  assembleSecuredConsoleRouter, ConsoleModuleRegistry, createApprovalModule, HmacConsoleOpaqueValueService,
  InMemoryAdminAuditWriter, InMemoryConsoleAuthPolicyStore, InMemoryConsoleIdentityResolver,
  InMemoryConsoleSessionStore, InMemoryIdempotencyStore, InMemoryRuntimeSessionControlStore, InMemorySessionApprovalStore,
} from '../../../src/web-console/index.js';
import { gatewayFixture, graceStatus, observeStatus, status, unconfiguredStatus } from '../../helpers/web-console/gatewayFixture.js';

const userId = randomUUID();
const otherId = randomUUID();
const app = express();
app.disable('x-powered-by');
const base = '/api/v1/me/supervision-gateway';
const sessionPath = '/api/v1/me/sessions/s/approvals';
const cookie = 'dh_session=linked';
const key = 'Idempotency-Key';
let fixture: Awaited<ReturnType<typeof gatewayFixture>>;

beforeAll(async () => {
  fixture = await gatewayFixture(userId);
  const registry = new ConsoleModuleRegistry();
  const runtimeStore = new InMemoryRuntimeSessionControlStore();
  const approvalStore = new InMemorySessionApprovalStore();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 600000);
  await runtimeStore.registerPresence({ sessionId: 's', userId, replicaId: 'app', accountCorrelationId: randomUUID(),
    startedAt: now, lastActiveAt: now, leaseUntil: expiresAt, transport: 'streamable-http' });
  approvalStore.seed(userId, 's', {
    requestId: 'cli-' + randomUUID(), toolName: 'Read', toolInputDigest: {}, toolInputHash: 'hash',
    riskLevel: 'safe', riskScore: 0, irreversible: false, scope: 'single', consumed: false, denyReason: 'Review',
    requestedAt: now.toISOString(), ttlMs: 600000,
  });
  registry.register(createApprovalModule({ runtimeStore, approvalStore, gatewayLinks: fixture.links, now: () => now }));
  const opaqueValues = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 7));
  const sessionStore = new InMemoryConsoleSessionStore();
  const accounts = [{ sub: 'linked', userId }, { sub: 'other', userId: otherId }];
  for (const account of accounts) {
    await sessionStore.create({
      idHash: opaqueValues.hashOpaqueValue(account.sub), csrfTokenHash: opaqueValues.hashOpaqueValue('csrf'),
      userId: account.userId, authSub: account.sub, grantedCapabilities: ['console:self'], elevation: null,
      createdAt: now, lastUsedAt: now, idleExpiresAt: expiresAt, absoluteExpiresAt: expiresAt,
      revokedAt: null, lastIp: null, userAgent: null,
    });
  }
  app.use(express.json());
  app.use(assembleSecuredConsoleRouter(registry, {
    sessionStore, opaqueValues, authPolicyStore: new InMemoryConsoleAuthPolicyStore(), runtimeStore,
    identityResolver: new InMemoryConsoleIdentityResolver(accounts.map(account => ({ ...account, disabledAt: null, authzVersion: 1 }))),
    consoleOrigin: 'https://console.example.test', adminAuditWriter: new InMemoryAdminAuditWriter(),
    idempotencyStore: new InMemoryIdempotencyStore(), idleTimeoutMs: 600000, now: () => now,
  }));
});
afterAll(() => { fixture.close(); });
beforeEach(() => {
  fixture.calls.length = 0;
  fixture.options.status = status;
  fixture.options.conflict = fixture.options.unavailable = false;
});

const read = (path: string) => request(app).get(base + path).set('Cookie', cookie);
const write = (path: string) => request(app).post(path).set('Cookie', [cookie, 'dh_csrf=csrf'])
  .set('X-CSRF-Token', 'csrf').set('X-Console-Request', '1').set('Origin', 'https://console.example.test').set(key, randomUUID());
const upstream = '/api/v1/console';
const decisionPath = '/approvals/hold/decision';
const credentials = () => ({ Authorization: 'Bearer ' + fixture.token, 'X-Tenant-ID': fixture.tenant });
const signature = (message: string) => createHmac('sha256', fixture.hmacSecret).update(message).digest('hex');
const decision = { decision: 'approve', actor: userId, reason: 'Reviewed', source: 'dollhouse_console' };

describe('Gateway Console wire validation', () => {
  it.each(['/handoff', decisionPath])('rejects wrong signatures and missing or malformed headers on %s', async path => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID();
    const raw = JSON.stringify(path === '/handoff' ? { session_id: 's' } : decision, null, 2);
    const message = path === '/handoff' ? `${fixture.tenant}\nhandoff\n${timestamp}\n${nonce}\n${raw}` : `${fixture.tenant}\nhold\n${raw}`;
    const headers = { 'X-Console-Timestamp': timestamp, 'X-Console-Nonce': nonce, 'X-Console-Signature': signature(message) };
    const submit = () => request(fixture.origin).post(upstream + path).set(credentials()).type('json').set(headers);
    await submit().send(raw).expect(200);
    const rejected = { error: 'invalid_signature' };
    await submit().send(raw + ' ').expect(403, rejected);
    await submit().set('X-Console-Signature', signature(`${fixture.tenant}\n${timestamp}\n${nonce}\n${raw}`))
      .send(raw).expect(403, rejected);
    for (const header of Object.keys(headers)) await submit().unset(header).send(raw).expect(403, rejected);
    await submit().set('X-Console-Timestamp', '123').send(raw).expect(403, rejected);
    await submit().set('X-Console-Nonce', 'short').send(raw).expect(403, rejected);
    await submit().set('X-Console-Signature', signature(message).toUpperCase()).send(raw).expect(403, rejected);
  });

  it.each([
    { reason: undefined }, { reason: '   ' }, { reason: 'x'.repeat(513) }, { actor: ' ' },
    { source: 'other' }, { decision: 'other' }, { extra: true },
  ])('rejects a correctly signed decision with invalid fields %#', async invalid => {
    const raw = JSON.stringify({ ...decision, ...invalid });
    await request(fixture.origin).post(upstream + decisionPath).set(credentials()).type('json')
      .set('X-Console-Timestamp', String(Math.floor(Date.now() / 1000))).set('X-Console-Nonce', randomUUID())
      .set('X-Console-Signature', signature(`${fixture.tenant}\nhold\n${raw}`)).send(raw).expect(400, { error: 'invalid_request' });
  });

  it.each(['tool_name', 'timestamp'])('rejects unsupported sort %s before forwarding and at the gateway', async sort_by => {
    await read('/ledger').query({ sort_by }).expect(400);
    expect(fixture.calls).toHaveLength(0);
    await request(fixture.origin).get(upstream + '/ledger').set(credentials()).query({ sort_by }).expect(400, { error: 'invalid_request' });
  });
});

describe('AI Supervision Gateway through the secured console', () => {
  it('never contacts the gateway for anonymous, unlinked or CSRF-rejected requests', async () => {
    await request(app).get(base + '/status').expect(401);
    for (const path of ['/link', '/status', '/ledger']) {
      await request(app).get(base + path).set('Cookie', 'dh_session=other').expect(200, { linked: false });
    }
    await request(app).post(base + '/handoff').set('Cookie', cookie).send({ session_id: 's' }).expect(403);
    await write(base + '/handoff').send({ session_id: 's', tenant: 'untrusted' }).expect(400);
    expect(fixture.calls).toHaveLength(0);
  });

  it('projects only status fields and keeps session and account queues usable on outage', async () => {
    await read('/link').expect(200, { linked: true });
    await read('/status').expect(200, { linked: true, ...status, entitlement: { ...status.entitlement,
      issued_at: '2026-12-22T00:40:00.000Z', expires_at: '2027-01-21T02:53:20.000Z' } });
    for (const path of [sessionPath, base + '/approvals']) {
      const queue = await request(app).get(path).set('Cookie', cookie).expect(200);
      expect(queue.body.approvals.map((item: { source: string }) => item.source).sort()).toEqual(['mcp_aql', 'supervision_gateway']);
      expect(queue.body.approvals).toContainEqual(expect.objectContaining({ tool_name: 'Inspect, Publish', tool_input_detail: null }));
    }
    fixture.options.unavailable = true;
    await read('/status').expect('Cache-Control', 'no-store').expect(502, { code: 'gateway_unavailable' });
    const local = await read('/approvals').expect(200);
    expect(local.body).toMatchObject({ gateway_unavailable: true, approvals: [{ source: 'mcp_aql' }] });
  });

  it.each([observeStatus, { ...observeStatus, mode: 'off' }])('preserves null I/O readiness in $mode mode', async snapshot => {
    fixture.options.status = snapshot;
    const response = await read('/status').expect(200);
    expect(response.body).toMatchObject({ linked: true, mode: snapshot.mode, io: { ready: null } });
  });

  it('projects grace dates in ISO format and preserves unavailable snapshots', async () => {
    fixture.options.status = graceStatus;
    const grace = await read('/status').expect(200);
    expect(grace.body.entitlement).toMatchObject({ module_gateway: 'grace_read_only',
      grace_started_at: '2027-01-21T02:53:20.000Z', grace_expires_at: '2027-02-20T02:53:20.000Z' });
    fixture.options.status = unconfiguredStatus;
    await read('/status').expect(200, { linked: true, ...unconfiguredStatus });
  });

  it.each([
    { action: 'approve', reason: undefined, expected: 'Approved via Dollhouse Console' },
    { action: 'deny', reason: '   ', expected: 'Denied via Dollhouse Console' },
    { action: 'deny', reason: '  Manual review  ', expected: 'Manual review' },
    { action: 'approve', reason: '  Ve\u0301rifie\u0301  ', expected: 'Vérifié' },
    { action: 'approve', reason: '  ' + 'x'.repeat(513), expected: 'x'.repeat(512) },
    { action: 'approve', reason: 'x'.repeat(511) + '😀', expected: 'x'.repeat(511) },
  ])('sends a bounded Web Console and Session Detail reason for $action (#$#)', async ({ action, reason, expected }) => {
    await write(base + decisionPath).send({ session_id: 's', decision: action, reason }).expect(200);
    await write(sessionPath + '/gateway-hold/' + action).send({ reason }).expect(200);
    const bodies = fixture.calls.filter(req => req.method === 'POST').map(req => JSON.parse(req.body));
    const expectedBody = { decision: action, actor: userId, reason: expected, source: 'dollhouse_console' };
    expect(bodies).toEqual([expectedBody, expectedBody]);
  });

  it('binds decisions to the actor, tenant, session and exact bytes, and handles conflicts', async () => {
    const path = base + decisionPath;
    await write(path).send({ session_id: 'foreign', decision: 'approve' }).expect(409);
    expect(fixture.calls.some(call => call.method === 'POST')).toBe(false);
    await write(path).send({ session_id: 's', decision: 'approve', reason: 'Reviewed' }).expect(200);
    const req = fixture.calls.at(-1)!;
    expect(JSON.parse(req.body)).toEqual(decision);
    expect(req.headers['x-console-signature']).toBe(signature(fixture.tenant + '\nhold\n' + req.body));
    fixture.options.conflict = true;
    await write(sessionPath + '/gateway-hold/deny').send({}).expect(409, { code: 'confirmation_not_pending' });
  });

  it('forwards only validated ledger filters and strips credentials from detail', async () => {
    await read('/ledger?page_size=101').expect(400);
    await read('/ledger?tenant=other').expect(400);
    expect(fixture.calls).toHaveLength(0);
    const query = { page: '2', page_size: '10', q: 'a & b', session_id: 's', correlation_id: 'corr',
      sort_by: 'status', sort_dir: 'asc', decision: 'ask', status: 'held', mode: 'enforce', since: '2026-01-01T00:00:00Z' };
    await read('/ledger').query(query).expect(200);
    expect(fixture.calls[0].query).toEqual(query);
    const detail = await read('/ledger/effect').expect(200);
    expect(detail.body).toMatchObject({ chain_verified: true, trace: [{ step: 'checked' }] });
    expect(detail.text).not.toContain(fixture.token);
    for (const name of ['leak', 'large', 'redirect']) {
      await read('/ledger/' + name).expect(502, { code: 'gateway_unavailable' });
    }
    expect(fixture.calls).toHaveLength(5);
  });

  it('mints fresh same-origin fragment links without caching or accepting an upstream redirect', async () => {
    const id = randomUUID();
    for (let i = 0; i < 2; i++) {
      const response = await write(base + '/handoff').set(key, id).send({ effect_id: 'effect' }).expect(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({ url: fixture.origin + fixture.options.handoff });
    }
    const [first, second] = fixture.calls;
    const timestamp = first.headers['x-console-timestamp'];
    const nonce = first.headers['x-console-nonce'];
    expect(second.headers['x-console-nonce']).not.toBe(nonce);
    expect(timestamp).toMatch(/^\d{10}$/u);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{22,128}$/u);
    expect(first.headers['x-console-signature']).toBe(signature([fixture.tenant, 'handoff', timestamp, nonce, first.body].join('\n')));
    fixture.options.handoff = 'https://other.example.test' + fixture.options.handoff;
    await write(base + '/handoff').send({ session_id: 's' }).expect(502);
  });
});
