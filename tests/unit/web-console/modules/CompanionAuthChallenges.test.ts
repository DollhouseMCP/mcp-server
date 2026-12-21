import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { env, envSchema } from '../../../../src/config/env.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';
import { qrLoginRouter } from '../../../../src/web-console/modules/companion/AuthChallengeRouter.js';
import { AuthChallenges } from '../../../../src/web-console/modules/companion/AuthChallenges.js';
import { apnsPayload, type ApnsPushDispatcher } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { CompanionChallengeRetentionStore, type Challenge, type ChallengeStore } from '../../../../src/web-console/modules/companion/CompanionAuthChallengeStore.js';

const original = env.DOLLHOUSE_COMPANION_API_ENABLED;
const qr = '/api/v1/auth/qr-login/challenges';
const mobile = '/api/v1/companion/auth-challenges/';
const origin = 'https://login.example.test:8443';
const header = 'X-QR-Poll-Token';
const auth = { Authorization: 'Bearer fixture' };

function fixture() {
  const user = randomUUID();
  let principal: string = user;
  const device = randomUUID();
  const kid = randomUUID();
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const rows = new Map<string, Challenge>();
  // Deliberately return other tenants' rows to exercise the service's independent checks.
  const store: ChallengeStore = {
    async insert(row) { rows.set(row.challengeId, row); },
    async inspect(_user, id) { return rows.get(id); },
    async findQr(id) { return rows.get(id); },
    async consumePush(userId, id, host) {
      const row = rows.get(id);
      if (row?.status !== 'approved' || row.kind !== 'push_mfa' || row.origin !== host || row.userId !== userId) return false;
      row.status = 'consumed';
      return true;
    },
    async consumeQr(id, digest) {
      const row = rows.get(id);
      if (row?.status !== 'approved' || row.pollTokenHash !== digest) return undefined;
      row.status = 'consumed';
      return row.userId ?? undefined;
    },
    async decide(userId, id, fn) {
      const challenge = rows.get(id);
      return fn({
        challenge,
        async signingKey(deviceId, keyId) {
          return userId === user && deviceId === device && keyId === kid ? jwk : null;
        },
        async resolve(fields) {
          if (!challenge || challenge.status !== 'pending') return false;
          Object.assign(challenge, fields, { userId });
          return true;
        },
      });
    },
  };
  const windows = new InMemoryRateLimitStore();
  const push = { dispatch: jest.fn<ApnsPushDispatcher['dispatch']>(async () => 1) };
  const challenges = new AuthChallenges(store, 'https://LOGIN.Example.test:8443/', windows, push);
  const companionRouter = createCompanionRouter({
    windows, challenges,
    auth: {
      name: 'fixture', isCredentialActive: async () => true,
      validate: async () => ({ ok: true, claims: {
        sub: 'mobile', scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' },
      } }),
    },
    identity: {
      linkAccount: async () => {},
      resolveEnabledPrincipal: async sub => ({ sub, userId: principal, disabledAt: null, authzVersion: 1 }),
    },
  });
  const app = createStreamableHttpApp({ host: '127.0.0.1', companionRouter, qrLoginRouter: qrLoginRouter(challenges, windows) });
  const client = request(app);
  const create = () => client.post(qr).set('User-Agent', 'Macintosh Safari/123');
  const inspect = (id: string) => client.get(mobile + id).set(auth);
  const poll = (id: string) => client.get(qr + '/' + id + '/status');
  const post = (id: string, action = 'approve', key: string = randomUUID()) =>
    client.post(mobile + id + '/' + action).set(auth).set('Idempotency-Key', key);
  function proof(id: string, action = 'approve', choice?: string, host = origin) {
    const expiry = rows.get(id)!.expiresAt.toISOString();
    const bytes = Buffer.from(['dollhouse-auth-v1', id, host, action, expiry, choice ?? ''].join('\n'));
    const signature = sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return { device_id: device, key_id: kid, confirmation_method: 'biometric', signature, number_choice: choice };
  }
  const trigger = () => challenges.createPushMfaChallenge(user, 'Browser', 'US');
  return { user, rows, push, app, client, challenges, create, inspect, poll, post, proof, trigger,
    switchUser: () => { principal = randomUUID(); } };
}

describe('Companion signed authentication challenges', () => {
  beforeEach(() => { env.DOLLHOUSE_COMPANION_API_ENABLED = true; });
  afterEach(() => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = original;
    jest.restoreAllMocks();
  });

  it('exchanges a browser-bound QR approval exactly once, even for racing polls', async () => {
    const f = fixture();
    const response = await f.create().expect(200).expect('Cache-Control', 'no-store');
    const { challenge_id: id, poll_token: token, expires_at: expiresAt } = response.body;
    expect(response.body.qr_url).toBe(origin + '/qr-login?challenge=' + id + '&v=1');
    const row = f.rows.get(id)!;
    expect(row.userId).toBeNull();
    expect(row.pollTokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(90_000);
    await f.poll(id).expect(403);
    const poll = () => f.poll(id).set(header, token);
    await poll().expect(200, { challenge_id: id, status: 'pending', expires_at: expiresAt });
    await f.client.get(mobile + id).expect(401);
    await f.client.post(mobile + id + '/approve').expect(401);
    await f.inspect(id).expect(200, {
      challenge_id: id, status: 'pending', kind: 'qr_login', origin, requester_summary: 'Safari on macOS',
      approximate_location: 'Unknown', created_at: row.createdAt.toISOString(), expires_at: expiresAt,
    });
    const proof = f.proof(id);
    expect(proof.signature).toHaveLength(86);
    const key = randomUUID();
    const approve = () => f.post(id, 'approve', key).send(proof);
    await approve().expect(200, { challenge_id: id, status: 'approved' });
    await f.poll(id).set(header, randomBytes(32).toString('base64url')).expect(403);
    const results = await Promise.all([poll(), poll()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(results.find(r => r.status === 200)?.body).toEqual({
      challenge_id: id, status: 'consumed', user_id: f.user, expires_at: expiresAt,
    });
    await poll().expect(409);
    expect((await f.inspect(id).expect(200)).body.status).toBe('approved');
    await approve().expect(200, { challenge_id: id, status: 'approved' });
    f.switchUser();
    await f.inspect(id).expect(404);
  });

  it('accepts country metadata only from an opted-in trusted peer', async () => {
    const f = fixture();
    const optIn = jest.replaceProperty(env, 'DOLLHOUSE_COMPANION_TRUST_CF_IPCOUNTRY', false);
    const location = async (value: string) => {
      const { body } = await f.create().set('CF-IPCountry', value).expect(200);
      return (await f.inspect(body.challenge_id).expect(200)).body.approximate_location;
    };
    f.app.set('trust proxy', 'loopback');
    expect(await location('GB')).toBe('Unknown');
    optIn.replaceValue(true);
    f.app.set('trust proxy', '10.0.0.0/8');
    expect(await location('GB')).toBe('Unknown');
    f.app.set('trust proxy', 'loopback');
    expect(await location('gb')).toBe('GB');
    for (const value of ['XX', 'T1', 'CA, US', '192.0.2.5', '2001:db8::1', 'ÜS']) {
      expect(await location(value)).toBe('Unknown');
    }
  });

  it('never persists free-form locations or IP addresses on push challenges', async () => {
    const f = fixture();
    for (const value of ['192.0.2.5', '2001:db8::1', 'U\u200bS']) {
      const result = await f.challenges.createPushMfaChallenge(f.user, 'Browser', value);
      expect(f.rows.get(result!.challenge_id)?.approximateLocation).toBe('Unknown');
    }
  });

  it('checks exact canonical fields, unpadded raw P1363 bytes, device binding and idempotency', async () => {
    const f = fixture();
    const { body: { challenge_id: id } } = await f.create();
    const proof = f.proof(id);
    await f.post(id, 'approve', '').send(proof).expect(400);
    await f.post(id).send({ ...proof, signature: proof.signature + '\u200b' }).expect(400, { code: 'invalid_request' });
    await f.post(id).send({ ...proof, number_choice: '00' }).expect(400);
    await f.post(id).send({ ...proof, device_id: randomUUID() }).expect(403, { code: 'device_not_enrolled' });
    await f.post(id).send({ ...proof, key_id: randomUUID() }).expect(403, { code: 'device_not_enrolled' });
    for (const signature of [proof.signature + '=', '!', f.proof(id, 'deny').signature,
      f.proof(id, 'approve', undefined, 'https://other.test').signature, randomBytes(64).toString('base64url')]) {
      await f.post(id).send({ ...proof, signature }).expect(403, { code: 'invalid_signature' });
    }
    const row = f.rows.get(id)!;
    row.expiresAt = new Date(row.expiresAt.getTime() - 1);
    await f.post(id).send(proof).expect(403);
    expect(row.status).toBe('pending');
  });

  it('dispatches generic time-sensitive MFA, verifies the selected number and replays only the original decision', async () => {
    const f = fixture();
    const { challenge_id: id, expected_number: answer } = (await f.trigger())!;
    const [recipient, alert] = f.push.dispatch.mock.calls[0];
    expect(recipient).toBe(f.user);
    expect(JSON.parse(apnsPayload(alert))).toEqual({
      challenge_id: id, url: 'com.dollhouse.companion:/auth-challenge/' + id,
      aps: { category: 'AUTH_MFA_CHALLENGE', 'interruption-level': 'time-sensitive',
        alert: { title: 'Dollhouse', body: 'Sign-in verification requested' } },
    });
    const { body } = await f.inspect(id).expect(200);
    expect(body.approximate_location).toBe('US');
    expect(body).not.toHaveProperty('expected_number');
    expect(body).not.toHaveProperty('poll_token');
    const choices: string[] = body.number_choices;
    expect(choices).toHaveLength(3);
    expect(new Set(choices).size).toBe(3);
    expect(choices).toContain(answer);
    for (const choice of choices) expect(choice).toMatch(/^\d{2}$/u);
    const wrong = choices.find(n => n !== answer);
    const proof = f.proof(id, 'approve', answer);
    await f.post(id).send({ ...proof, number_choice: wrong }).expect(403, { code: 'invalid_signature' });
    expect((await f.inspect(id).expect(200)).body.status).toBe('pending');
    const key = randomUUID();
    const send = () => f.post(id, 'approve', key).send(proof);
    const first = await send().expect(200);
    await send().expect(200, first.body);
    await f.post(id).send(proof).expect(409, { code: 'already_resolved' });
    await f.post(id, 'deny', key).send(f.proof(id, 'deny')).expect(409);
    expect(await f.challenges.consumePushMfaChallenge(randomUUID(), id)).toBe(false);
    expect(await f.challenges.consumePushMfaChallenge(f.user, id)).toBe(true);
    expect(await f.challenges.consumePushMfaChallenge(f.user, id)).toBe(false);
    expect((await f.inspect(id).expect(200)).body.status).toBe('approved');
    await send().expect(200, first.body);
  });

  it('denies a signed wrong choice exactly once and audits each failed proof without logging the proof', async () => {
    const f = fixture();
    const { challenge_id: id, expected_number: answer } = (await f.trigger())!;
    const wrong = f.rows.get(id)!.numberChoices!.find(n => n !== answer)!;
    const key = randomUUID();
    const input = f.proof(id, 'approve', wrong);
    const correct = f.proof(id, 'approve', answer);
    await f.post(id).send({ ...input, device_id: randomUUID() }).expect(403, { code: 'device_not_enrolled' });
    await f.post(id).send({ ...input, signature: correct.signature }).expect(403, { code: 'invalid_signature' });
    await f.post(id, 'approve', key).send(input).expect(400, { code: 'invalid_number_choice' });
    expect((await f.inspect(id).expect(200)).body.status).toBe('denied');
    await f.post(id).send(correct).expect(409, { code: 'already_resolved' });
    await f.post(id, 'approve', key).send(input).expect(409, { code: 'already_resolved' });
    await f.post(id, 'deny', key).send(f.proof(id, 'deny')).expect(409, { code: 'already_resolved' });
    expect(await f.challenges.consumePushMfaChallenge(f.user, id)).toBe(false);
    const failures = SecurityMonitor.getEventsByType('VERIFICATION_FAILED')
      .filter(event => event.metadata?.challenge_id === id);
    expect(failures.map(event => event.metadata)).toEqual(
      ['device_not_enrolled', 'invalid_signature', 'invalid_number_choice'].map(code =>
        ({ user_id: f.user, challenge_id: id, code })),
    );
    expect(JSON.stringify(failures)).not.toContain(input.signature);
  });

  it('rejects a signed push approval without a number', async () => {
    const f = fixture();
    const { challenge_id: id } = (await f.trigger())!;
    await f.post(id).send(f.proof(id)).expect(400, { code: 'invalid_number_choice' });
    expect((await f.inspect(id).expect(200)).body.status).toBe('denied');
  });

  it('requires a signed denial, audits reports once and hides push requests from other users', async () => {
    const f = fixture();
    const { challenge_id: id } = (await f.trigger())!;
    const key = randomUUID();
    const deny = () => f.post(id, 'deny', key);
    await deny().send(f.proof(id)).expect(403);
    const input = { ...f.proof(id, 'deny'), report_unrecognized: true };
    await deny().send(input).expect(200, { challenge_id: id, status: 'denied' });
    await deny().send(input).expect(200);
    const denials = SecurityMonitor.getEventsByType('OPERATION_COMPLETED')
      .filter(event => event.metadata?.challenge_id === id && event.details === 'Companion challenge denied');
    expect(denials).toMatchObject([{
      source: 'CompanionAuthChallenges', severity: 'HIGH', metadata: { user_id: f.user, report_unrecognized: true },
    }]);
    expect(f.rows.get(id)?.reportUnrecognized).toBe(true);
    const next = (await f.trigger())!;
    f.switchUser();
    await f.inspect(next.challenge_id).expect(404, { code: 'challenge_not_found' });
    await f.post(next.challenge_id).send(f.proof(next.challenge_id, 'approve', next.expected_number)).expect(404);
    await deny().send(input).expect(404);
  });

  it('selects only rows past the one-hour expiry grace period in a bounded, nonblocking batch', async () => {
    const execute = jest.fn<(query: SQL) => Promise<unknown>>()
      .mockResolvedValueOnce([{ canBypassRls: true }]).mockResolvedValueOnce([]).mockResolvedValueOnce({ count: 2 });
    const db = { transaction: async (work: (tx: unknown) => Promise<unknown>) => work({ execute }) } as unknown as DatabaseInstance;
    const store = new CompanionChallengeRetentionStore(db);
    expect(await store.sweepExpired(new Date('2026-01-01T01:00:00Z'))).toBe(2);
    const query = new PgDialect().sqlToQuery(execute.mock.calls[2][0]);
    expect(query.params).toEqual(['2026-01-01T00:00:00.000Z', 500]);
    expect(query.sql).toContain('WHERE expires_at < $1');
    expect(query.sql).toContain('LIMIT $2');
    expect(query.sql).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('expires outstanding signatures and unredeemed approvals', async () => {
    const f = fixture();
    const { challenge_id: id, expected_number: answer } = (await f.trigger())!;
    const { body } = await f.create().expect(200);
    await f.post(body.challenge_id).send(f.proof(body.challenge_id)).expect(200);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 91_000);
    await f.post(id).send(f.proof(id, 'approve', answer)).expect(410, { code: 'challenge_expired' });
    await f.post(id, 'deny').send(f.proof(id, 'deny')).expect(410);
    const result = await f.poll(body.challenge_id).set(header, body.poll_token).expect(200);
    expect(result.body.status).toBe('expired');
    expect(result.body).not.toHaveProperty('user_id');
  });

  it('defaults to ten pushes per hour and rejects invalid ceilings', () => {
    const limit = envSchema.shape.DOLLHOUSE_COMPANION_PUSH_MFA_PER_HOUR;
    expect(limit.parse(undefined)).toBe(10);
    expect(limit.parse('2')).toBe(2);
    for (const raw of ['0', '-1', '1.5', '61', 'unlimited']) expect(limit.safeParse(raw).success).toBe(false);
  });

  it('enforces a rolling hourly push limit per user across bursts and concurrent requests', async () => {
    jest.replaceProperty(env, 'DOLLHOUSE_COMPANION_PUSH_MFA_PER_HOUR', 4);
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const f = fixture();
    expect(await f.trigger()).not.toBeNull();
    now.mockReturnValue(start + 60_000);
    for (let i = 0; i < 3; i++) expect(await f.trigger()).not.toBeNull();
    now.mockReturnValue(start + 3_599_999);
    expect(await f.trigger()).toBeNull();
    expect(f.rows.size).toBe(4);
    expect(f.push.dispatch).toHaveBeenCalledTimes(4);
    expect(await f.challenges.createPushMfaChallenge(randomUUID(), 'Browser')).not.toBeNull();
    now.mockReturnValue(start + 3_600_000);
    const attempts = await Promise.all([f.trigger(), f.trigger()]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    expect(f.push.dispatch).toHaveBeenCalledTimes(6);
  });

  it('rejects foreign browser origins and limits both QR creation and push delivery', async () => {
    const f = fixture();
    await f.create().set('Origin', 'https://other.test').expect(403);
    for (let i = 0; i < 10; i++) await f.create().expect(200);
    await f.create().expect(429);
    for (let i = 0; i < 3; i++) await f.trigger();
    expect(await f.trigger()).toBeNull();
    expect(f.push.dispatch).toHaveBeenCalledTimes(3);
  });
});
