import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import request from 'supertest';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { GatewayLinks } from '../../../../src/web-console/modules/supervision/SupervisionGatewayClient.js';
import { gatewayFixture } from '../../../helpers/web-console/gatewayFixture.js';
import { pushKey } from '../../../helpers/web-console/companionPush.js';
import { instrumentAuthProvider } from '../../../../src/auth/instrumentAuthProvider.js';
import { PerformanceMonitor } from '../../../../src/utils/PerformanceMonitor.js';
import { env, envSchema } from '../../../../src/config/env.js';
import type { AuthClaims, IAuthProvider } from '../../../../src/auth/IAuthProvider.js';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';
import type { CompanionDeviceStore } from '../../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import type { PostgresCompanionApprovalStore } from '../../../../src/web-console/modules/approvals/PostgresCompanionApprovalStore.js';

const path = '/api/v1/companion/me';
const devicesPath = '/api/v1/companion/devices';
const registration = {
  apns_token: randomBytes(32).toString('hex').toUpperCase(),
  bundle_id: 'org.example.app', apns_environment: 'sandbox' as const,
  device_label: 'Phone', app_version: '1.0',
};
const originalFlag = env.DOLLHOUSE_COMPANION_API_ENABLED;

function fixture(gatewayLinks?: GatewayLinks, account: string = randomUUID()) {
  let userId: string = account;
  const claims: AuthClaims = {
    sub: 'mobile', scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' },
  };
  const auth: IAuthProvider = {
    name: 'fixture',
    validate: async token => token === 'fixture' ? { ok: true, claims } : { ok: false, reason: 'invalid' },
    isCredentialActive: async () => true,
  };
  const identity = {
    linkAccount: jest.fn(async () => {}),
    resolveEnabledPrincipal: async (sub: string) => sub === 'mobile' ? { sub, userId, disabledAt: null, authzVersion: 1 } : null,
  };
  const windows = new InMemoryRateLimitStore();
  const row = {
    device_id: randomUUID(), bundle_id: registration.bundle_id, apns_environment: registration.apns_environment,
    device_label: registration.device_label, registered_at: new Date(),
  };
  const devices = {
    register: jest.fn<CompanionDeviceStore['register']>(async () => row),
    list: jest.fn<CompanionDeviceStore['list']>(async () => [
      { ...row, app_version: registration.app_version, last_seen_at: new Date() },
    ]),
    revoke: jest.fn<CompanionDeviceStore['revoke']>(async () => true),
  };
  const approvals = {
    listPendingAcrossSessions: jest.fn<PostgresCompanionApprovalStore['listPendingAcrossSessions']>(async () => []),
    find: jest.fn<PostgresCompanionApprovalStore['find']>(async () => null),
    decide: jest.fn<PostgresCompanionApprovalStore['decide']>(),
  };
  const companionRouter = createCompanionRouter({ auth: instrumentAuthProvider(auth, new PerformanceMonitor()), identity, windows, devices, approvals, gatewayLinks });
  const app = createStreamableHttpApp({ host: '127.0.0.1', allowedHosts: ['127.0.0.1', 'example.test'], companionRouter });
  const call = () => request(app).get(path).set('Authorization', 'Bearer fixture');
  return { app, auth, claims, identity, windows, userId, call, devices, approvals, row, switchUser: (id: string) => { userId = id; } };
}

describe('Native Companion API', () => {
  beforeEach(() => { env.DOLLHOUSE_COMPANION_API_ENABLED = true; });
  afterEach(() => {
    jest.restoreAllMocks();
    env.DOLLHOUSE_COMPANION_API_ENABLED = originalFlag;
  });

  const listPath = '/api/v1/companion/approvals';
  const detail = '/api/v1/companion/sessions/s/approvals/a';
  const mobile = { Authorization: 'Bearer fixture' };

  it('routes scoped mobile decisions only to the linked gateway and preserves conflicts', async () => {
    const account = randomUUID();
    const gateway = await gatewayFixture(account);
    try {
      const { app, approvals, switchUser } = fixture(gateway.links, account);
      const client = request(app);
      const path = '/api/v1/companion/sessions/s/approvals/gateway-hold';
      const queue = await client.get(listPath).set(mobile).expect(200);
      expect(queue.body.approvals).toMatchObject([{ source: 'supervision_gateway', approval_id: 'gateway-hold',
        tool_name: 'Inspect, Publish' }]);
      await client.get(path).set(mobile).expect(200);
      const submit = (action: string) => client.post(path + '/' + action).set(mobile).set('Idempotency-Key', randomUUID());
      await submit('approve').send({ scope: 'session' }).expect(400);
      await submit('deny').send({}).expect(200);
      expect(JSON.parse(gateway.calls.at(-1)!.body)).toEqual({
        decision: 'deny', actor: account, source: 'companion', reason: 'Denied via Companion',
      });
      expect(gateway.calls.at(-1)!.headers['x-console-signature']).toMatch(/^[a-f0-9]{64}$/u);
      await submit('approve').send({ scope: 'once', reason: '  ' }).expect(200);
      expect(JSON.parse(gateway.calls.at(-1)!.body)).toEqual({
        decision: 'approve', actor: account, source: 'companion', reason: 'Approved via Companion',
      });
      await submit('deny').send({ reason: '  Missing evidence  ' }).expect(200);
      expect(JSON.parse(gateway.calls.at(-1)!.body)).toEqual({
        decision: 'deny', actor: account, source: 'companion', reason: 'Missing evidence',
      });
      await submit('approve').send({ reason: '確'.repeat(513) }).expect(200);
      expect(JSON.parse(gateway.calls.at(-1)!.body).reason).toBe('確'.repeat(512));
      gateway.options.conflict = true;
      await submit('approve').send({ scope: 'once' }).expect(409, { code: 'confirmation_not_pending' });
      switchUser(randomUUID());
      const count = gateway.calls.length;
      await submit('deny').send({}).expect(404);
      expect(gateway.calls).toHaveLength(count);
      expect(approvals.decide).not.toHaveBeenCalled();
    } finally {
      gateway.close();
    }
  });

  it('requires instrumented mobile consent for every approval route', async () => {
    const { app, auth, claims, approvals } = fixture();
    const validate = jest.spyOn(auth, 'validate');
    const client = request(app);
    Object.assign(claims, { scopes: ['mcp'] });
    const endpoints = () => [client.get(listPath), client.get(detail), client.post(detail + '/approve'), client.post(detail + '/deny')];
    for (const req of endpoints()) await req.expect(401);
    for (const req of endpoints()) await req.set(mobile).expect(403);
    expect(validate).toHaveBeenCalledWith('fixture', 'companion:mobile');
    for (const operation of Object.values(approvals)) expect(operation).not.toHaveBeenCalled();
  });

  it('rejects invalid filters and passes bounded limits with the authenticated principal', async () => {
    const { app, approvals, userId } = fixture();
    const list = () => request(app).get(listPath).set(mobile);
    for (const query of ['status=approved', 'status=', 'limit=0', 'limit=-1', 'limit=1.5', 'limit=101', 'limit=1&limit=2']) {
      await list().query(query).expect(400);
    }
    expect(approvals.listPendingAcrossSessions).not.toHaveBeenCalled();
    await list().expect(200);
    await list().query('limit=100').expect(200);
    expect(approvals.listPendingAcrossSessions.mock.calls).toEqual([[userId, 50], [userId, 100]]);
  });

  it('rejects invalid keys, extra fields, unsupported encodings and oversized decisions', async () => {
    const { app, approvals } = fixture();
    const send = (action = 'approve', key = 'key') =>
      request(app).post(detail + '/' + action).set(mobile).set('Idempotency-Key', key);
    for (const action of ['approve', 'deny']) {
      for (const key of ['', 'two words', 'x'.repeat(129)]) await send(action, key).send({}).expect(400);
      await send(action).send({ user_id: 'foreign' }).expect(400);
      await send(action).send({ data: 'x'.repeat(1050) }).expect(413);
      await send(action).set('Content-Encoding', 'gzip').send({}).expect(415);
      await send(action).type('text').send('{}').expect(400);
    }
    await send().send({ scope: 'tool_session' }).expect(400);
    await send().send({ confirmation_method: 'other' }).expect(400);
    await send('deny').send({ scope: 'once' }).expect(400);
    expect(approvals.decide).not.toHaveBeenCalled();
  });

  it('accepts an empty denial and passcode approval without echoing errors', async () => {
    const { app, approvals } = fixture();
    approvals.decide.mockRejectedValue(new Error('private'));
    for (const action of ['approve', 'deny']) {
      const post = request(app).post(detail + '/' + action).set(mobile).set('Idempotency-Key', 'key');
      if (action === 'approve') post.send({ confirmation_method: 'passcode' });
      const response = await post.expect(503);
      expect(response.body).toEqual({ code: 'companion_unavailable' });
    }
    expect(approvals.decide).toHaveBeenCalledTimes(2);
  });

  it('requires instrumented mobile consent on all device routes before parsing or touching storage', async () => {
    const { app, auth, claims, devices, row } = fixture();
    const validate = jest.spyOn(auth, 'validate');
    const client = request(app);
    await client.get(devicesPath).expect(401);
    Object.assign(claims, { scopes: ['mcp'] });
    for (const req of [client.get(devicesPath), client.post(devicesPath), client.delete(devicesPath + '/' + row.device_id)]) {
      await req.set('Authorization', 'Bearer fixture').expect(403);
    }
    expect(validate).toHaveBeenCalledWith('fixture', 'companion:mobile');
    for (const operation of Object.values(devices)) expect(operation).not.toHaveBeenCalled();
  });

  it('normalizes hex, returns metadata and scopes every device operation to the principal', async () => {
    const { app, devices, userId, row } = fixture();
    const client = request(app);
    const auth = { Authorization: 'Bearer fixture' };
    const post = await client.post(devicesPath).set(auth).send(registration).expect(200);
    expect(devices.register).toHaveBeenCalledWith(userId, { ...registration, apns_token: registration.apns_token.toLowerCase() });
    expect(post.body).toEqual({ ...row, registered_at: row.registered_at.toISOString() });
    const list = await client.get(devicesPath).set(auth).expect(200);
    expect(devices.list).toHaveBeenCalledWith(userId);
    expect(list.body.devices).toEqual([{ ...post.body, app_version: '1.0', last_seen_at: expect.any(String) }]);
    const url = devicesPath + '/' + row.device_id;
    const removed = await client.delete(url).set(auth).expect(200);
    expect(removed.body).toEqual({ revoked: true, device_id: row.device_id });
    expect(devices.revoke).toHaveBeenCalledWith(userId, row.device_id);
    devices.revoke.mockResolvedValueOnce(false);
    const missing = await client.delete(url).set(auth).expect(404);
    expect(missing.body).toEqual({ code: 'device_not_found' });
  });

  it.each([
    { apns_token: 'a'.repeat(63) }, { apns_token: 'f'.repeat(201) }, { apns_token: 'z'.repeat(64) },
    { device_label: 'left\u202eright' }, { app_version: '1\u0000' },
    { apns_environment: 'dev' }, { bundle_id: undefined }, { bundle_id: 'app' }, { bundle_id: 'org..app' },
    { bundle_id: 'app.' + 'x'.repeat(252) }, { device_label: 'x'.repeat(129) }, { app_version: 'x'.repeat(65) },
    { user_id: randomUUID() },
  ])('rejects invalid registration case %#', async invalid => {
    const { app, devices } = fixture();
    const res = await request(app).post(devicesPath).set('Authorization', 'Bearer fixture')
      .send({ ...registration, ...invalid }).expect(400);
    expect(res.body).toEqual({ code: 'invalid_device' });
    expect(devices.register).not.toHaveBeenCalled();
  });

  it('accepts a strict public push key independently of the signing credential', async () => {
    const { app, devices, userId } = fixture();
    const key = pushKey('key-1.v2_mobile');
    const send = (push_encryption_key: unknown) => request(app).post(devicesPath).set(mobile)
      .send({ ...registration, push_encryption_key });
    for (const patch of [{ alg: 'other' }, { key_id: '' }, { key_id: 'a/b' }, { key_id: 'k'.repeat(65) },
      { public_key: 'A'.repeat(43) }, { public_key: 'x'.repeat(42) }, { public_key: 'x'.repeat(43) },
      { public_key: key.public_key + '=' }, { public_key: undefined }, { secret: 'private' }]) {
      await send({ ...key, ...patch }).expect(400, { code: 'invalid_device' });
    }
    await send(null).expect(400);
    expect(devices.register).not.toHaveBeenCalled();
    await send(key).expect(200);
    expect(devices.register).toHaveBeenCalledWith(userId, expect.objectContaining({ push_encryption_key: key }));
  });

  it('returns a non-cacheable unavailable response when ingest is disabled', async () => {
    await request(fixture().app).get('/api/v1/companion/events/push-keys')
      .expect('Cache-Control', 'no-store').expect(503, { code: 'companion_unavailable' });
  });

  it('accepts only complete P-256 public signing credentials and rejects private key material', async () => {
    const { app, devices, userId } = fixture();
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    const keyId = randomUUID();
    const register = (id?: string, key?: unknown) => request(app).post(devicesPath).set(mobile)
      .send({ ...registration, device_signing_key_id: id, device_signing_public_key: key });
    await register(keyId, jwk).expect(200);
    expect(devices.register).toHaveBeenCalledWith(userId, expect.objectContaining({
      device_signing_key_id: keyId, device_signing_public_key: jwk,
    }));
    await register(undefined, jwk).expect(400);
    await register('short', jwk).expect(400);
    for (const key of [undefined, pair.privateKey.export({ format: 'jwk' }), { ...jwk, kty: 'RSA' },
      { ...jwk, crv: 'P-384' }, { ...jwk, x: 'A'.repeat(43) }, { ...jwk, y: jwk.y + '=' }]) {
      await register(keyId, key).expect(400);
    }
    expect(devices.register).toHaveBeenCalledTimes(1);
  });

  it('normalizes display metadata and accepts the upper token bound', async () => {
    const { app, devices, userId } = fixture();
    await request(app).post(devicesPath).set('Authorization', 'Bearer fixture')
      .send({ ...registration, apns_token: 'A'.repeat(200), device_label: 'Cafe\u0301' }).expect(200);
    expect(devices.register).toHaveBeenCalledWith(userId, {
      ...registration, apns_token: 'a'.repeat(200), device_label: 'Café',
    });
  });

  it('rejects malformed IDs, malformed JSON and oversized bodies without disclosing request data', async () => {
    const { app, devices } = fixture();
    const client = request(app);
    const auth = { Authorization: 'Bearer fixture' };
    await client.delete(devicesPath + '/invalid').set(auth).expect(400);
    const bad = await client.post(devicesPath).set(auth).type('json').send('{' + registration.apns_token).expect(400);
    expect(bad.body).toEqual({ code: 'invalid_request' });
    await client.post(devicesPath).set(auth).send({ device_label: 'x'.repeat(5000) }).expect(413);
    expect(devices.register).not.toHaveBeenCalled();
    expect(devices.revoke).not.toHaveBeenCalled();
  });

  it('redacts storage failures', async () => {
    const { app, devices } = fixture();
    devices.register.mockRejectedValueOnce(new Error(registration.apns_token));
    const res = await request(app).post(devicesPath).set('Authorization', 'Bearer fixture').send(registration).expect(503);
    expect(res.body).toEqual({ code: 'companion_unavailable' });
  });

  it.each([undefined, 'false', '1', 'TRUE'])('leaves the route unmounted for %s', async value => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = envSchema.parse({ DOLLHOUSE_COMPANION_API_ENABLED: value }).DOLLHOUSE_COMPANION_API_ENABLED;
    const res = await fixture().call();
    expect(res.status).toBe(404);
  });

  it('returns only the canonical user and native grant metadata on loopback', async () => {
    const f = fixture();
    const res = await f.call().query({ user_id: 'ignored' }).expect('Cache-Control', 'no-store').expect(200);
    expect(res.body).toEqual({
      user_id: f.userId, client_id: 'dollhouse-companion', scope: 'companion:mobile', companion_api_version: 'v1',
    });
  });

  it('requires HTTPS outside loopback and respects the configured proxy boundary', async () => {
    const f = fixture();
    const res = await f.call().set('Host', 'example.test').set('X-Forwarded-Proto', 'https').expect(400);
    expect(res.body).toEqual({ code: 'https_required' });
    f.app.set('trust proxy', 'loopback');
    await f.call().set('X-Forwarded-For', '192.0.2.1').expect(400);
    await f.call().set('Host', 'example.test').set('X-Forwarded-Proto', 'https').expect(200);
  });

  it('refuses cookie-only, malformed and invalid credentials', async () => {
    const { app } = fixture();
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    await request(app).get(path).set('Cookie', 'dh_session=fixture').expect(401);
    for (const header of ['Basic fixture', 'Bearer invalid', 'Bearer fixture extra']) {
      await request(app).get(path).set('Authorization', header).expect('Cache-Control', 'no-store').expect(401);
    }
    expect(audit).toHaveBeenCalledTimes(4);
    expect(audit).toHaveBeenCalledWith({
      type: 'OPERATION_FAILED', severity: 'LOW', source: 'CompanionAuthMiddleware', details: 'authentication_required',
    });
  });

  it.each([
    { scopes: ['mcp'] }, { scopes: undefined }, { credentialBinding: undefined },
    { credentialBinding: { clientId: 'another-client' } },
    { credentialBinding: { authorizedParty: 'dollhouse-companion' } },
    { credentialBinding: { clientId: 'dollhouse-companion', authorizedParty: 'other' } },
  ])('rejects invalid consent or binding %j', async overrides => {
    const f = fixture();
    Object.assign(f.claims, overrides);
    await f.call().expect(403);
    expect(f.identity.linkAccount).not.toHaveBeenCalled();
  });

  it('requires live credential verification and an enabled account', async () => {
    const f = fixture();
    f.auth.isCredentialActive = async () => false;
    await f.call().expect(403);
    delete f.auth.isCredentialActive;
    await f.call().expect(403);
    expect(f.identity.linkAccount).not.toHaveBeenCalled();
    f.auth.isCredentialActive = async () => true;
    f.claims.sub = 'disabled';
    await f.call().expect(403);
  });

  it('shares a rolling window per canonical user and frees capacity after a minute', async () => {
    const f = fixture();
    const server = f.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const call = () => request(server).get(path).set(mobile);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    try {
      for (let i = 0; i < 60; i++) await call().expect(200);
      const res = await call().expect(429);
      expect(res.body).toEqual({ code: 'companion_rate_limited' });
      expect(audit).toHaveBeenCalledWith({
        type: 'RATE_LIMIT_EXCEEDED', severity: 'LOW', source: 'CompanionAuthMiddleware', details: 'companion_rate_limited',
      });
      f.switchUser(randomUUID());
      await call().expect(200);
      f.switchUser(f.userId);
      await call().expect(429);
      now.mockReturnValue(Date.now() + 60_000);
      await call().expect(200);
    } finally {
      now.mockRestore();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('fails closed on store errors without reflecting details', async () => {
    const f = fixture();
    jest.spyOn(f.windows, 'update').mockRejectedValue(new Error('internal detail'));
    const res = await f.call().expect(503);
    expect(res.body).toEqual({ code: 'companion_unavailable' });
  });
});
