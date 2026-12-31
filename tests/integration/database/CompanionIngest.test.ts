import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { withUserContext } from '../../../src/database/rls.js';
import { companionAlertReplies as replies, companionIngestTokens as tokens } from '../../../src/database/schema/companion.js';
import { users } from '../../../src/database/schema/users.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import type { ApnsPushDispatcher } from '../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { CompanionDeviceStore } from '../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import { envelope, pushKey } from '../../helpers/web-console/companionPush.js';
import { CompanionIngestTokenStore } from '../../../src/web-console/modules/companion/CompanionIngestTokenStore.js';
import { PostgresCompanionReplyStore } from '../../../src/web-console/modules/companion/CompanionReplyStore.js';
import { createCompanionRouter } from '../../../src/web-console/modules/companion/CompanionRouter.js';
import { RecentAlerts } from '../../../src/web-console/modules/companion/RecentAlerts.js';
import { closeTestDb, ensureTestUserB, getTestAdminDb, getTestDb } from './test-db-helpers.js';

const describePg = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;

describePg('Companion producer credentials under PostgreSQL RLS', () => {
  const owner = randomUUID();
  const alerts = new RecentAlerts();
  const app = express();
  const path = '/api/v1/companion/ingest-tokens';
  const mobile = { Authorization: 'Bearer owner' };
  const foreign = { Authorization: 'Bearer other' };
  const dispatch = jest.fn<ApnsPushDispatcher['dispatch']>(async () => 1);
  const dispatchEncrypted = jest.fn<ApnsPushDispatcher['dispatchEncrypted']>(async () => 1);
  const post = (token: string, source = 'agent') => request(app).post('/api/v1/companion/events/ingest')
    .auth(token, { type: 'bearer' }).send({ source, event_id: 'task', title: 'Task', body: 'private content' });
  const mint = (source_scope = 'agent') => request(app).post(path).set(mobile).send({ label: ' Cafe\u0301 ', source_scope }).expect(201);
  let other: string;

  beforeAll(async () => {
    other = await ensureTestUserB();
    app.use('/api/v1/companion', createCompanionRouter({
      devices: new CompanionDeviceStore(getTestDb()),
      ingest: {
        alerts, tokens: new CompanionIngestTokenStore(getTestDb(), getTestAdminDb()), push: { dispatch, dispatchEncrypted },
        replies: new PostgresCompanionReplyStore(getTestDb()),
      },
      windows: new InMemoryRateLimitStore(),
      auth: {
        name: 'fixture', isCredentialActive: async () => true,
        validate: async sub => ({ ok: true, claims: {
          sub, scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' },
        } }),
      },
      identity: {
        linkAccount: async () => {},
        resolveEnabledPrincipal: async sub => ({ sub, userId: sub === 'owner' ? owner : other, disabledAt: null, authzVersion: 1 }),
      },
    }));
  });
  beforeEach(async () => {
    await getTestAdminDb().insert(users).values({ id: owner, username: owner });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    alerts.close();
    await getTestAdminDb().delete(users).where(eq(users.id, owner));
  });
  afterAll(closeTestDb);

  it('keeps Dollhouse and Zulip credentials isolated through storage, authentication and dispatch', async () => {
    const dollhouse = (await mint('dollhouse')).body;
    const zulip = (await mint('zulip')).body;
    const mismatch = { code: 'source_scope_mismatch' };
    await post(zulip.token, 'dollhouse').expect(403, mismatch);
    await post(dollhouse.token, 'zulip').expect(403, mismatch);
    expect(dispatch).not.toHaveBeenCalled();
    for (const { token, source_scope } of [zulip, dollhouse]) {
      await post(token, source_scope).expect(200);
    }
    expect(alerts.list(owner).map(alert => alert.source)).toEqual(['dollhouse', 'zulip']);
    const list = await request(app).get(path).set(mobile).expect(200);
    expect(list.body.tokens).toContainEqual(expect.objectContaining({ token_id: dollhouse.token_id, source_scope: 'dollhouse' }));
  });

  it.each(['agent', 'dollhouse'])('delivers a %s reply only to an authorized producer and keeps the receipt after revocation', async source => {
    const client = request(app);
    const alertId = randomUUID();
    const alert = '/api/v1/companion/alerts/' + alertId;
    const poll = '/api/v1/companion/events/replies';
    const { device_id: reply_id, ...encrypted } = envelope(randomUUID(), pushKey());
    const input = { ...encrypted, reply_id, source };
    const { token, token_id } = (await mint(source)).body;
    const scoped = await mint('zulip');
    const ack = (bearer: string) => client.post(poll + '/' + reply_id + '/ack').auth(bearer, { type: 'bearer' });
    const pending = (bearer: string) => client.get(poll).auth(bearer, { type: 'bearer' }).expect('Cache-Control', 'no-store');
    const submitted = await client.post(alert + '/reply').set(mobile).send(input).expect(202);
    const metadata = { reply_id, alert_id: alertId, created_at: submitted.body.created_at };
    expect(submitted.body).toEqual({ ...metadata, accepted: true, deduplicated: false, status: 'queued', acked_at: null });
    await client.get(alert + '/replies').set(foreign).expect(200, { replies: [] });
    await pending(scoped.body.token).expect(200, { replies: [] });
    await ack(scoped.body.token).expect(404, { code: 'reply_not_found' });
    await pending(token).expect(200, { replies: [{ ...input, ...metadata }] });
    const result = await ack(token).expect(200);
    expect(result.body).toEqual({ acked: true, already_acked: false, reply_id, acked_at: expect.any(String) });
    await ack(token).send({}).expect(200, { ...result.body, already_acked: true });
    await pending(token).expect(200, { replies: [] });
    await client.delete(path + '/' + token_id).set(mobile).expect(200);
    await pending(token).expect(401);
    await ack(token).expect(401);
    await client.get(alert + '/replies').set(mobile)
      .expect(200, { replies: [{ ...metadata, status: 'acked', acked_at: result.body.acked_at }] });
  });

  it('accepts the same reply ID independently for two mobile users', async () => {
    const client = request(app);
    const alertId = randomUUID();
    const alert = '/api/v1/companion/alerts/' + alertId;
    const { device_id: reply_id, ...encrypted } = envelope(randomUUID(), pushKey());
    const input = { ...encrypted, reply_id, source: 'agent' };
    const first = await client.post(alert + '/reply').set(mobile).send(input).expect(202);
    try {
      const second = await client.post(alert + '/reply').set(foreign).send(input).expect(202);
      expect(second.body).toMatchObject({ accepted: true, deduplicated: false, reply_id, status: 'queued' });
      await client.post(alert + '/reply').set(mobile).send(input).expect(202, { ...first.body, deduplicated: true });
    } finally {
      await withUserContext(getTestDb(), other, tx => tx.delete(replies).where(eq(replies.replyId, reply_id)));
    }
  });

  it.each(['agent', 'dollhouse'] as const)('filters foreign, legacy, rotated and revoked recipients for encrypted %s events', async source => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const client = request(app);
    const api = '/api/v1/companion';
    const devices = api + '/devices';
    const { token } = (await mint(source)).body;
    const lookup = () => client.get(api + '/events/push-keys').auth(token, { type: 'bearer' }).expect('Cache-Control', 'no-store');
    const send = (encrypted_payloads: ReturnType<typeof envelope>[]) => client.post(api + '/events/ingest')
      .auth(token, { type: 'bearer' }).send({ event_id: 'one', source, encrypted_payloads });
    const registration = { bundle_id: 'org.example.app', apns_environment: 'sandbox', apns_token: randomBytes(32).toString('hex') };
    const key = pushKey();
    const current = pushKey();
    const register = (push_encryption_key?: typeof key) => client.post(devices).set(mobile)
      .send({ ...registration, push_encryption_key }).expect(200);
    const { device_id } = (await register(key)).body;
    const guest = await client.post(devices).set(foreign).send({ ...registration, push_encryption_key: key }).expect(200);
    const guestId = guest.body.device_id;
    try {
      const legacy = await client.post(devices).set(mobile)
        .send({ ...registration, apns_token: randomBytes(32).toString('hex') }).expect(200);
      await register();
      await lookup().expect(200, { push_keys: [{ device_id, ...key }] });
      expect((await register(current)).body.device_id).toBe(device_id);
      await lookup().expect(200, { push_keys: [{ device_id, ...current }] });
      const listed = await client.get(devices).set(mobile).expect(200);
      expect(listed.body.devices).toContainEqual(expect.objectContaining({ device_id, push_encryption_key: current }));
      const excluded = [envelope(guestId, key), envelope(legacy.body.device_id, key), envelope(randomUUID(), key)];
      await send([...excluded, envelope(device_id, key)]).expect(400, { code: 'invalid_event' });
      expect(dispatchEncrypted).not.toHaveBeenCalled();
      const item = envelope(device_id, current);
      const result = await send([...excluded, item]).expect(200);
      const alert = { alert_id: result.body.alert_id, created_at: expect.any(String), source,
        encrypted: true as const, encrypted_payloads: [item] };
      expect(dispatchEncrypted).toHaveBeenCalledWith(owner, alert);
      expect(dispatch).not.toHaveBeenCalled();
      expect((await client.get(api + '/alerts').set(mobile).expect(200)).body).toEqual({ alerts: [alert] });
      await client.get(api + '/alerts').set(foreign).expect(200, { alerts: [] });
      await client.delete(devices + '/' + device_id).set(mobile).expect(200);
      await lookup().expect(200, { push_keys: [] });
      await register();
      await lookup().expect(200, { push_keys: [] });
      await send([item]).expect(200, { accepted: true, deduplicated: true, alert_id: result.body.alert_id });
      expect(dispatchEncrypted).toHaveBeenCalledTimes(1);
      for (const secret of [item.epk, item.nonce, item.ct, current.public_key, registration.apns_token, token]) {
        expect(JSON.stringify(audit.mock.calls)).not.toContain(secret);
      }
      for (const details of ['Companion push key enrolled', 'Companion push key rotated']) {
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ details, metadata: { user_id: owner, device_id } }));
      }
    } finally {
      await client.delete(devices + '/' + guestId).set(foreign).expect(200);
    }
  });

  it('keeps active, expired and revoked console history private to its owner', async () => {
    const store = new CompanionIngestTokenStore(getTestDb(), getTestAdminDb());
    const create = (label: string) => store.mint(owner, { label, source_scope: 'webhook', expires_in_days: 1 });
    const active = await create('live');
    const expired = await create('old');
    const revoked = await create('stopped');
    await getTestAdminDb().update(tokens).set({
      createdAt: sql`now() - interval '2 days'`, expiresAt: sql`now() - interval '1 day'`,
    }).where(eq(tokens.id, expired.token_id));
    expect(await store.revoke(other, active.token_id)).toBe(false);
    expect(await store.revoke(owner, revoked.token_id)).toBe(true);
    await store.authenticate(active.token);
    const history = await store.listForConsole(owner);
    expect(history).toHaveLength(3);
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ token_id: active.token_id, status: 'active', last_used_at: expect.any(Date) }),
      expect.objectContaining({ token_id: expired.token_id, status: 'expired' }),
      expect.objectContaining({ token_id: revoked.token_id, status: 'revoked' }),
    ]));
    expect(JSON.stringify(history)).not.toMatch(/dhc_ing_|tokenHash|token_hash/u);
    expect(await store.listForConsole(other)).toEqual([]);
  });

  it('returns the secret once, stores only a digest and revokes immediately for the owner', async () => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const created = await mint();
    const { token, ...metadata } = created.body;
    expect(/^dhc_ing_[\w-]{43}$/u.test(token)).toBe(true);
    expect(metadata).toEqual({ token_id: expect.any(String), label: 'Café', source_scope: 'agent',
      created_at: expect.any(String), expires_at: expect.any(String) });
    expect(Date.parse(metadata.expires_at) - Date.parse(metadata.created_at)).toBe(30 * 86_400_000);
    const read = (userId: string) => withUserContext(getTestDb(), userId, tx =>
      tx.select().from(tokens).where(eq(tokens.id, metadata.token_id)));
    expect(await read(other)).toEqual([]);
    const [stored] = await read(owner);
    expect(stored.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(stored).includes(token)).toBe(false);
    expect(stored.lastUsedAt).toBeNull();
    const client = request(app);
    const url = path + '/' + metadata.token_id;
    const denied = await client.delete(url).set(foreign).expect(404);
    const missing = await client.delete(path + '/' + randomUUID()).set(foreign).expect(404);
    expect(denied.body).toEqual(missing.body);
    expect((await client.get(path).set(foreign).expect(200)).body.tokens).toEqual([]);
    await post(token).expect(200);
    expect(dispatch).toHaveBeenCalledWith(owner, expect.objectContaining({ category: 'INTEGRATION_ALERT' }));
    const list = await client.get(path).set(mobile).expect(200);
    expect(list.body.tokens).toEqual([{ ...metadata, last_used_at: expect.any(String) }]);
    expect(list.text.includes(token) || list.text.includes(stored.tokenHash)).toBe(false);
    const revoked = await client.delete(url).set(mobile).expect(200);
    expect(revoked.body).toEqual({ revoked: true, token_id: metadata.token_id });
    expect((await read(owner))[0].revokedAt).toBeInstanceOf(Date);
    expect((await client.get(path).set(mobile).expect(200)).body.tokens).toEqual([]);
    expect((await post(token).expect(401)).body).toEqual({ code: 'authentication_required' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ details: 'Companion ingest token minted' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ details: 'Companion ingest token revoked' }));
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/dhc_ing_|Bearer|private content/u);
  });

  it('rejects expired credentials and inactive owners without updating last use', async () => {
    const { token, token_id } = (await mint()).body;
    await withUserContext(getTestDb(), owner, tx => tx.update(tokens).set({
      createdAt: sql`now() - interval '2 days'`, expiresAt: sql`now() - interval '1 day'`,
    }).where(eq(tokens.id, token_id)));
    const expired = await post(token).expect(401);
    const current = (await mint()).body.token;
    for (const state of [{ activationState: 'pending_activation' as const }, { activationState: 'active' as const, disabledAt: new Date() },
      { disabledAt: null, deletedAt: new Date() }]) {
      await getTestAdminDb().update(users).set(state).where(eq(users.id, owner));
      expect((await post(current).expect(401)).body).toEqual(expired.body);
    }
    const rows = await getTestAdminDb().select().from(tokens).where(eq(tokens.userId, owner));
    expect(rows.filter(row => !row.revokedAt).every(row => row.lastUsedAt === null)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
