import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import {
  assembleSecuredConsoleRouter, ConsoleModuleRegistry, createIntegrationModule, HmacConsoleOpaqueValueService,
  InMemoryAdminAuditWriter, InMemoryConsoleIdentityResolver, InMemoryConsoleSessionStore, InMemoryIdempotencyStore,
  InMemoryRuntimeSessionControlStore, InMemoryUserIntegrationStore,
} from '../../../../src/web-console/index.js';
import type { ConsoleTokenOptions } from '../../../../src/web-console/modules/companion/ConsoleTokenRoutes.js';
import type { ApnsPushDispatcher } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { RecentAlerts } from '../../../../src/web-console/modules/companion/RecentAlerts.js';
import { envelope, pushKey } from '../../../helpers/web-console/companionPush.js';

const path = '/api/v1/me/companion/ingest-tokens';
const origin = 'https://console.example.test';
const input = { label: ' Cafe\u0301 ', source_scope: 'zulip' };
const owner = randomUUID();
const other = randomUUID();
const token = () => 'dhc_ing_' + randomBytes(32).toString('base64url');

function headers(userId = owner) {
  return {
    Cookie: `dh_session=${userId}; dh_csrf=csrf-${userId}`, Origin: origin,
    'X-CSRF-Token': 'csrf-' + userId, 'X-Console-Request': '1', 'Idempotency-Key': randomUUID(),
  };
}

async function fixture(testPush?: ConsoleTokenOptions['testPush']) {
  const sessionStore = new InMemoryConsoleSessionStore();
  const opaqueValues = new HmacConsoleOpaqueValueService(randomBytes(32));
  const now = new Date();
  const users = [owner, other].map(userId => ({ userId, sub: 'subject-' + userId, disabledAt: null, authzVersion: 1 }));
  await Promise.all(users.map(({ userId, sub }) => sessionStore.create({
    userId, authSub: sub, idHash: opaqueValues.hashOpaqueValue(userId),
    csrfTokenHash: opaqueValues.hashOpaqueValue('csrf-' + userId), grantedCapabilities: ['console:self'],
    createdAt: now, lastUsedAt: now, idleExpiresAt: new Date(+now + 60_000), absoluteExpiresAt: new Date(+now + 120_000),
    revokedAt: null, elevation: null, lastIp: null, userAgent: null,
  })));
  // Intentionally over-return from the fake adapter to exercise the HTTP privacy boundary.
  type Row = Awaited<ReturnType<ConsoleTokenOptions['store']['mint']>> & { userId: string; status: string };
  const rows: Row[] = [];
  const store: ConsoleTokenOptions['store'] = {
    mint: async (userId, data) => {
      const row = {
        userId, token_id: randomUUID(), label: data.label, source_scope: data.source_scope,
        created_at: now, expires_at: new Date(+now + data.expires_in_days * 86_400_000),
        token: token(), status: 'active', token_hash: 'private-digest',
      };
      rows.push(row);
      return row;
    },
    listForConsole: async userId => rows.filter(row => row.userId === userId)
      .map(row => ({ ...row, last_used_at: null })),
    revoke: async (userId, id) => {
      const row = rows.find(item => item.userId === userId && item.token_id === id && item.status === 'active');
      if (!row) return false;
      row.status = 'revoked';
      return true;
    },
  };
  const registry = new ConsoleModuleRegistry();
  registry.register(createIntegrationModule({
    integrationStore: new InMemoryUserIntegrationStore(),
    companionTokens: { store, windows: new InMemoryRateLimitStore(), testPush },
  }));
  const app = express();
  app.use(express.json());
  app.use(assembleSecuredConsoleRouter(registry, {
    sessionStore, opaqueValues, identityResolver: new InMemoryConsoleIdentityResolver(users), consoleOrigin: origin,
    runtimeStore: new InMemoryRuntimeSessionControlStore(), idempotencyStore: new InMemoryIdempotencyStore(),
    adminAuditWriter: new InMemoryAdminAuditWriter(), idleTimeoutMs: 60_000, now: () => now,
  }));
  return { client: request(app), store, rows };
}

afterEach(() => { jest.restoreAllMocks(); });

describe('Console encrypted test notification', () => {
  const keysPath = '/api/v1/me/companion/push-keys';
  const sendPath = '/api/v1/me/companion/test-notification';
  const alerts = new RecentAlerts(true);
  afterEach(() => alerts.close());

  async function testFixture() {
    const key = pushKey();
    const device = { device_id: randomUUID(), registered_at: new Date(), last_seen_at: new Date(),
      app_version: null, device_label: 'private', bundle_id: 'org.example.app', apns_environment: 'sandbox' as const };
    const item = envelope(device.device_id, key);
    const list = jest.fn(async (userId: string) => userId === owner ? [
      { ...device, push_encryption_key: key },
      { ...device, device_id: randomUUID(), apns_environment: 'production' as const, push_encryption_key: pushKey() },
      { ...device, device_id: randomUUID() },
    ] : []);
    const dispatchEncrypted = jest.fn<ApnsPushDispatcher['dispatchEncrypted']>(async () => 1);
    const { client, rows } = await fixture({ devices: { list }, environment: 'sandbox', push: { dispatchEncrypted }, alerts });
    const body = { encrypted_payloads: [item] };
    const send = (auth = headers()) => client.post(sendPath).set(auth).send(body);
    return { client, rows, list, dispatchEncrypted, key, item, body, send };
  }

  it('omits both routes when push delivery is unavailable', async () => {
    const { client } = await fixture();
    const keys = await client.get(keysPath).set(headers());
    expect(keys.status).toBe(404);
    const send = await client.post(sendPath).set(headers()).send({});
    expect(send.status).toBe(404);
  });

  it('requires a session, same-origin CSRF and an idempotency key before device lookup', async () => {
    const { client, list, send, dispatchEncrypted, body } = await testFixture();
    await client.get(keysPath).expect(401);
    await client.post(sendPath).auth(token(), { type: 'bearer' }).send(body).expect(401);
    await send().unset('X-CSRF-Token').expect(403);
    await send().set('Origin', 'https://other.test').expect(403);
    await send().unset('Idempotency-Key').expect(422);
    expect(list).not.toHaveBeenCalled();
    expect(dispatchEncrypted).not.toHaveBeenCalled();
  });

  it('projects only eligible owner keys, records ciphertext once and returns APNs acceptance without any token', async () => {
    const { client, rows, send, item, key, dispatchEncrypted } = await testFixture();
    const log = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    await client.get(keysPath).set(headers(other)).expect(200, { push_keys: [] });
    await client.get(keysPath).set(headers()).expect('Cache-Control', 'no-store')
      .expect(200, { push_keys: [{ device_id: item.device_id, ...key }] });
    const auth = headers();
    const first = await send(auth).expect('Cache-Control', 'no-store').expect(200);
    const { alert_id } = first.body;
    expect(first.body).toEqual({ alert_id: expect.any(String), source: 'dollhouse', apns_accepted: 1 });
    await send(auth).expect(200, first.body);
    const alert = { alert_id, created_at: expect.any(String), source: 'dollhouse' as const, encrypted: true as const, encrypted_payloads: [item] };
    expect(alerts.list(owner)).toEqual([alert]);
    expect(alerts.list(other)).toEqual([]);
    expect(dispatchEncrypted).toHaveBeenCalledTimes(1);
    expect(dispatchEncrypted).toHaveBeenCalledWith(owner, alert);
    expect(rows).toHaveLength(0);
    for (const secret of [item.ct, item.epk, item.nonce, key.public_key]) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
  });

  it.each([{ source: 'zulip' }, { body: 'private' }, { user_id: other }, { encrypted_payloads: [] }])(
    'rejects client-controlled routing, plaintext and missing envelopes %j', async patch => {
      const { client, body, list, dispatchEncrypted } = await testFixture();
      await client.post(sendPath).set(headers()).send({ ...body, ...patch }).expect(400);
      expect(list).not.toHaveBeenCalled();
      expect(dispatchEncrypted).not.toHaveBeenCalled();
    });

  it('fails closed on missing or rotated keys and redacts store errors', async () => {
    const { client, item, list, send, dispatchEncrypted } = await testFixture();
    await send(headers(other)).expect(409);
    await client.post(sendPath).set(headers()).send({ encrypted_payloads: [{ ...item, key_id: 'old' }] }).expect(409);
    list.mockRejectedValueOnce(new Error(item.ct));
    const unavailable = await send().expect(503);
    expect(unavailable.text).not.toContain(item.ct);
    expect(alerts.list(owner)).toEqual([]);
    expect(alerts.list(other)).toEqual([]);
    expect(dispatchEncrypted).not.toHaveBeenCalled();
  });

  it('reports failed APNs delivery and limits attempts separately per owner', async () => {
    const { send, dispatchEncrypted } = await testFixture();
    dispatchEncrypted.mockResolvedValue(0);
    for (let i = 0; i < 3; i++) expect((await send().expect(200)).body.apns_accepted).toBe(0);
    await send().expect(429);
    await send(headers(other)).expect(409);
    expect(dispatchEncrypted).toHaveBeenCalledTimes(3);
  });

  it('limits test sends across burst windows without consuming key discovery quota', async () => {
    const { client, send, dispatchEncrypted } = await testFixture();
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now');
    for (let i = 0; i < 10; i++) {
      clock.mockReturnValue(start + i * 60_000);
      await send().expect(200);
    }
    await send().expect(429);
    await client.get(keysPath).set(headers()).expect(200);
    expect(dispatchEncrypted).toHaveBeenCalledTimes(10);
  });
});

describe('Companion token self-service', () => {
  it('mints and lists a dedicated Dollhouse token', async () => {
    const { client } = await fixture();
    const created = await client.post(path).set(headers()).send({ ...input, source_scope: 'dollhouse' }).expect(201);
    expect(created.body.source_scope).toBe('dollhouse');
    const listed = await client.get(path).set(headers()).expect(200);
    expect(listed.body.tokens).toEqual([expect.objectContaining({ source_scope: 'dollhouse', token_id: created.body.token_id })]);
  });

  it('requires a session on all routes and same-origin session-bound CSRF on both writes', async () => {
    const { client, rows } = await fixture();
    const target = path + '/' + randomUUID();
    for (const attempt of [client.get(path), client.post(path).send(input), client.delete(target)]) {
      await attempt.expect(401).expect('Cache-Control', 'no-store');
    }
    for (const attempt of [client.post(path).send(input), client.delete(target)]) {
      await attempt.set(headers()).unset('X-CSRF-Token').expect(403).expect('Cache-Control', 'no-store');
    }
    await client.post(path).set(headers()).set('Origin', 'https://other.test').send(input).expect(403);
    await client.post(path).set(headers()).set('Cookie', `dh_session=${owner}; dh_csrf=x`)
      .set('X-CSRF-Token', 'x').send(input).expect(403);
    expect(rows).toHaveLength(0);
  });

  it('never replays a secret, strips private fields, isolates users and audits only safe metadata', async () => {
    const { client, rows } = await fixture();
    const log = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const auth = headers();
    const created = await client.post(path).set(auth).send(input).expect(201).expect('Cache-Control', 'no-store');
    const { token: secret, token_id: id, created_at, expires_at } = created.body;
    expect(created.body).toEqual({ token: expect.stringMatching(/^dhc_ing_[\w-]{43}$/u), token_id: id,
      label: 'Café', source_scope: 'zulip', created_at, expires_at });
    expect(Date.parse(expires_at) - Date.parse(created_at)).toBe(30 * 86_400_000);
    const second = await client.post(path).set(auth).send(input).expect(201);
    expect(second.body.token).not.toBe(secret);
    expect(rows[0].label).toBe('Café');
    rows[1].label = 'Cafe\u0301 ' + secret;
    const list = await client.get(path).set(auth).expect(200).expect('Cache-Control', 'no-store');
    expect(list.body.tokens[1].label).toBe('Café [redacted]');
    expect(list.body.tokens[0]).toEqual({ token_id: id, label: 'Café', source_scope: 'zulip',
      created_at, expires_at, status: 'active', last_used_at: null });
    expect(list.text).not.toMatch(/dhc_ing_|private-digest/u);
    await client.get(path).set(headers(other)).expect(200, { tokens: [] });
    const target = path + '/' + id;
    await client.delete(target).set(headers(other)).expect(404);
    await client.delete(target).set(headers()).expect(200, { revoked: true, token_id: id }).expect('Cache-Control', 'no-store');
    expect((await client.get(path).set(auth)).body.tokens[0].status).toBe('revoked');
    for (const [action, status, user_id] of [['mint', 201, owner], ['list', 200, owner], ['revoke', 404, other], ['revoke', 200, owner]]) {
      expect(log).toHaveBeenCalledWith(expect.objectContaining({
        type: 'INTEGRATION_SECURITY_DECISION', metadata: expect.objectContaining({ action, status, user_id }),
      }));
    }
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/dhc_ing_|private-digest|Café|dh_session/u);
  });

  it('replays a successful DELETE only for the original idempotency key', async () => {
    const { client, store } = await fixture();
    const revoke = jest.spyOn(store, 'revoke');
    const created = await client.post(path).set(headers()).send(input).expect(201);
    const target = path + '/' + created.body.token_id;
    const auth = headers();
    const result = { revoked: true, token_id: created.body.token_id };
    await client.delete(target).set(auth).expect(200, result);
    await client.delete(target).set(auth).expect(200, result);
    expect(revoke).toHaveBeenCalledTimes(1);

    const missing = await client.delete(target).set(headers()).expect(404);
    expect(missing.body.code).toBe('token_not_found');
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it('shares the per-user rate limit across list and mint and blocks the write before storage', async () => {
    const { client, rows } = await fixture();
    for (let i = 0; i < 60; i++) await client.get(path).set(headers()).expect(200);
    const limited = await client.post(path).set(headers()).send(input).expect(429);
    expect(limited.body.code).toBe('companion_rate_limited');
    expect(rows).toHaveLength(0);
    await client.post(path).set(headers(other)).send(input).expect(201);
  });

  it('rejects invalid or tenant-selecting input, accepts the boundaries and hides adapter errors', async () => {
    const { client, store, rows } = await fixture();
    for (const bad of [{ label: ' ' }, { label: 'x'.repeat(129) }, { label: 'a\u202eb' }, { source_scope: 'all' },
      { label: 'a\u2028b' }, { label: 'a\u2029b' }, { label: '\u2028a' }, { label: 'b\u2029' },
      { expires_in_days: 0 }, { expires_in_days: 366 }, { expires_in_days: 1.5 }, { user_id: other }, { label: token() }]) {
      await client.post(path).set(headers()).send({ ...input, ...bad }).expect(400);
    }
    await client.delete(path + '/invalid').set(headers()).expect(400);
    expect(rows).toHaveLength(0);
    await client.post(path).set(headers()).send({ ...input, label: 'x'.repeat(128), expires_in_days: 365 }).expect(201);
    jest.spyOn(store, 'mint').mockRejectedValue(new Error(token()));
    const failure = await client.post(path).set(headers()).send(input).expect(503);
    expect(failure.text).not.toContain('dhc_ing_');
  });
});
