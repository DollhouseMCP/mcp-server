import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { instrumentAuthProvider } from '../../../../src/auth/instrumentAuthProvider.js';
import type { IAuthProvider } from '../../../../src/auth/IAuthProvider.js';
import { env } from '../../../../src/config/env.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { PerformanceMonitor } from '../../../../src/utils/PerformanceMonitor.js';
import type { IngestOptions } from '../../../../src/web-console/modules/companion/CompanionIngestRouter.js';
import type { CompanionDeviceStore } from '../../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import { envelope, pushKey } from '../../../helpers/web-console/companionPush.js';
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';
import { RecentAlerts } from '../../../../src/web-console/modules/companion/RecentAlerts.js';

const base = '/api/v1/companion';
const ingest = base + '/events/ingest';
const lookup = base + '/events/push-keys';
const feed = base + '/alerts';
const tokensPath = base + '/ingest-tokens';
const token = 'dhc_ing_' + randomBytes(32).toString('base64url');
const mobile = { Authorization: 'Bearer mobile' };
const event = { event_id: 'a'.repeat(80), source: 'zulip' as const, title: 'Update', body: 'private content' };
const originalFlag = env.DOLLHOUSE_COMPANION_API_ENABLED;

function inMemoryDevices() {
  type Device = Awaited<ReturnType<CompanionDeviceStore['list']>>[number];
  const rows = new Map<string, Device[]>();
  return {
    list: jest.fn<CompanionDeviceStore['list']>(async user => rows.get(user) ?? []),
    register: jest.fn<CompanionDeviceStore['register']>(async (user, input) => {
      const active = rows.get(user) ?? [];
      const previous = active.find(row => row.bundle_id === input.bundle_id);
      const row = { ...previous, device_id: previous?.device_id ?? randomUUID(),
        apns_environment: input.apns_environment, bundle_id: input.bundle_id, device_label: null, app_version: null,
        registered_at: new Date(), last_seen_at: new Date(),
        push_encryption_key: input.push_encryption_key ?? previous?.push_encryption_key };
      rows.set(user, [...active.filter(item => item !== previous), row]);
      return row;
    }),
    revoke: jest.fn<CompanionDeviceStore['revoke']>(async (user, id) => {
      const active = rows.get(user) ?? [];
      rows.set(user, active.filter(row => row.device_id !== id));
      return active.some(row => row.device_id === id);
    }),
  };
}

async function fixture(withDevices = true) {
  const principal = { userId: randomUUID() as string, sourceScope: 'zulip' };
  const owner = principal.userId;
  const validate = jest.fn<IAuthProvider['validate']>(async sub => ({
    ok: true, claims: { sub, scopes: sub === 'other-scope' ? ['mcp'] : ['companion:mobile'],
      credentialBinding: { clientId: 'dollhouse-companion' } },
  }));
  const auth = instrumentAuthProvider({ name: 'fixture', validate, isCredentialActive: async () => true }, new PerformanceMonitor());
  const identity = {
    linkAccount: async () => {},
    resolveEnabledPrincipal: async (sub: string) => ({
      sub, userId: sub === 'mobile' ? owner : sub, disabledAt: null, authzVersion: 1,
    }),
  };
  const tokens = {
    mint: jest.fn<IngestOptions['tokens']['mint']>(), list: jest.fn<IngestOptions['tokens']['list']>(),
    revoke: jest.fn<IngestOptions['tokens']['revoke']>(),
    authenticate: jest.fn<IngestOptions['tokens']['authenticate']>(async value => value === token ? principal : null),
  };
  const dispatch = jest.fn<IngestOptions['push']['dispatch']>(async () => 1);
  const dispatchEncrypted = jest.fn<IngestOptions['push']['dispatchEncrypted']>(async () => 1);
  const devices = inMemoryDevices();
  const alerts = new RecentAlerts();
  const windows = new InMemoryRateLimitStore();
  const companionRouter = createCompanionRouter({ auth, identity, windows, devices: withDevices ? devices : undefined,
    ingest: { tokens, alerts, push: { dispatch, dispatchEncrypted } } });
  const app = createStreamableHttpApp({ host: '127.0.0.1', allowedHosts: ['127.0.0.1', 'example.test'], companionRouter });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = request(server);
  const post = () => client.post(ingest).auth(token, { type: 'bearer' });
  const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
  const keys = () => client.get(lookup).auth(token, { type: 'bearer' });
  const enroll = async (index = 1) => {
    const key = pushKey('k'.repeat(64));
    const { device_id } = await devices.register(owner, { apns_token: randomBytes(32).toString('hex'),
      apns_environment: 'sandbox', bundle_id: 'org.example.app' + index, push_encryption_key: key });
    return { key, item: envelope(device_id, key) };
  };
  return { owner, validate, principal, tokens, dispatch, dispatchEncrypted, devices, enroll, keys, alerts, server, client, post, audit };
}

describe('Companion integration alerts', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    env.DOLLHOUSE_COMPANION_API_ENABLED = true;
    f = await fixture();
  });
  afterEach(async () => {
    f.alerts.close();
    jest.restoreAllMocks();
    env.DOLLHOUSE_COMPANION_API_ENABLED = originalFlag;
    await new Promise<void>(resolve => f.server.close(() => resolve()));
  });

  it('uses producer auth without a JSON header for discovery and shares the ingest quota', async () => {
    const { key, item } = await f.enroll();
    await f.client.get(lookup).expect(401);
    await f.client.get(lookup).set(mobile).expect(401);
    await f.keys().set('Host', 'example.test').expect(400);
    expect(f.devices.list).not.toHaveBeenCalled();
    await f.keys().expect('Cache-Control', 'no-store').expect(200, { push_keys: [{ device_id: item.device_id, ...key }] });
    expect(f.devices.list).toHaveBeenCalledWith(f.owner);
    expect(f.validate).not.toHaveBeenCalled();
    for (let i = 0; i < 59; i++) await f.post().send(event).expect(200);
    await f.keys().expect('Retry-After', '60').expect(429, { code: 'ingest_rate_limited' });
    f.principal.userId = randomUUID();
    await f.keys().expect(200, { push_keys: [] });
  });

  it('fails closed on absent or failing device storage and preserves independent plaintext ingest', async () => {
    const { item } = await f.enroll();
    f.devices.list.mockRejectedValueOnce(new Error(JSON.stringify(item)));
    await f.keys().expect(503, { code: 'companion_unavailable' });
    expect(JSON.stringify(f.audit.mock.calls)).not.toContain(item.ct);
    const absent = await fixture(false);
    try {
      await absent.keys().expect('Cache-Control', 'no-store').expect(503, { code: 'companion_unavailable' });
      await absent.post().send({ source: 'zulip', event_id: 'alert', encrypted_payloads: [item] }).expect(503);
      await absent.post().send(event).expect(200);
    } finally {
      absent.alerts.close();
      await new Promise<void>(resolve => absent.server.close(() => resolve()));
    }
  });

  it('rejects plaintext mixing, duplicate IDs and malformed envelopes before reading devices', async () => {
    const { item } = await f.enroll();
    const message = { source: 'zulip', event_id: 'one', encrypted_payloads: [item] };
    for (const field of ['title', 'subtitle', 'body', 'thread_id', 'deep_link_url']) {
      await f.post().send({ ...message, [field]: 'private content' }).expect(400);
    }
    for (const patch of [{ alg: 'unknown' }, { key_id: '' }, { key_id: 'bad id' }, { key_id: 'k'.repeat(65) },
      { device_id: 'bad' }, { epk: 'A'.repeat(43) }, { epk: item.epk + '=' }, { epk: item.epk.slice(1) },
      { nonce: item.nonce + '=' }, { nonce: item.nonce.slice(1) }, { ct: 'x'.repeat(21) }, { ct: 'x'.repeat(2801) },
      { ct: 'x'.repeat(25) }, { ct: item.ct + '+' }, { title: event.title }]) {
      await f.post().send({ ...message, encrypted_payloads: [{ ...item, ...patch }] }).expect(400);
    }
    for (const patch of [{ source: 'bad' }, { event_id: 'a/b' }, { category: 'OTHER' }, { encrypted_payloads: [] },
      { encrypted_payloads: [item, { ...item, device_id: item.device_id.toUpperCase() }] },
      { encrypted_payloads: Array.from({ length: 21 }, () => ({ ...item, device_id: randomUUID() })) }]) {
      await f.post().send({ ...message, ...patch }).expect(400);
    }
    await f.post().send({ ...message, source: 'agent' }).expect(403);
    await f.post().send({ ...message, encrypted_payloads: [{ ...item, ct: 'x'.repeat(65536) }] }).expect(413);
    expect(f.devices.list).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.dispatchEncrypted).not.toHaveBeenCalled();
    expect(f.alerts.list(f.owner)).toEqual([]);
    for (const value of [item.epk, item.ct, item.nonce, event.body]) expect(JSON.stringify(f.audit.mock.calls)).not.toContain(value);
  });

  it('accepts a full 20-device batch and deduplicates across formats within each user and source', async () => {
    const registered = await Promise.all(Array.from({ length: 20 }, (_, i) => f.enroll(i)));
    const encrypted_payloads = registered.map(({ item }) => ({ ...item, ct: randomBytes(2100).toString('base64url') }));
    const message = { event_id: event.event_id, source: event.source, encrypted_payloads };
    const post = () => f.post().send(message).expect(200);
    const replies = await Promise.all([post(), post()]);
    const alert_id = replies[0].body.alert_id;
    expect(replies.map(row => row.body.deduplicated)).toEqual(expect.arrayContaining([false, true]));
    await f.post().send(event).expect(200, { accepted: true, deduplicated: true, alert_id });
    expect(f.dispatch).not.toHaveBeenCalled();
    const encrypted = { alert_id, source: event.source, created_at: expect.any(String), encrypted: true as const, encrypted_payloads };
    expect(f.dispatchEncrypted).toHaveBeenCalledTimes(1);
    expect(f.dispatchEncrypted).toHaveBeenCalledWith(f.owner, encrypted);
    f.principal.sourceScope = 'generic';
    const plain = await f.post().send({ ...event, source: 'agent' }).expect(200);
    expect(plain.body.alert_id).not.toBe(alert_id);
    const listed = await f.client.get(feed).set(mobile).expect('Cache-Control', 'no-store').expect(200);
    expect(listed.body.alerts).toEqual([expect.objectContaining({ title: event.title }), encrypted]);
  });

  it('checks actual UTF-8 APNs bytes on every envelope before retaining a batch, even with body storage enabled', async () => {
    const { item, key } = await f.enroll();
    const alerts = new RecentAlerts(true);
    const metadata = { source: event.source, event_id: 'direct', category: 'INTEGRATION_ALERT' as const };
    const keys = [{ device_id: item.device_id, ...key }];
    try {
      const oversized = { ...item, device_id: randomUUID(), ct: '界'.repeat(1400) };
      expect(alerts.accept(f.owner, { ...metadata, encrypted_payloads: [item, oversized] }, keys)).toBeNull();
      expect(alerts.list(f.owner)).toEqual([]);
      const result = alerts.accept(f.owner, { ...metadata, encrypted_payloads: [item] }, keys);
      expect(alerts.list(f.owner)).toEqual([{ alert_id: result?.alert_id, source: event.source,
        encrypted: true, encrypted_payloads: [item], created_at: expect.any(String) }]);
    } finally {
      alerts.close();
    }
  });

  it('requires mobile consent for the feed and all token operations', async () => {
    const endpoints = () => [f.client.get(feed), f.client.get(tokensPath), f.client.post(tokensPath),
      f.client.delete(tokensPath + '/' + randomUUID())];
    for (const call of endpoints()) await call.expect(401);
    for (const call of endpoints()) await call.auth('other-scope', { type: 'bearer' }).expect(403);
    expect(f.validate).toHaveBeenCalledWith('other-scope', 'companion:mobile');
    for (const op of Object.values(f.tokens)) expect(op).not.toHaveBeenCalled();
  });

  it('bounds token requests before calling the store', async () => {
    const mint = () => f.client.post(tokensPath).set(mobile);
    for (const invalid of [{ label: '' }, { label: 'x'.repeat(129) }, { label: '\u202Ex' }, { label: 'a\n' },
      { label: 'a\u2028b' }, { label: 'a\u2029b' }, { label: 'bridge ' + token },
      { source_scope: 'other' }, { source_scope: 'system' }, { expires_in_days: 0 }, { expires_in_days: 366 },
      { expires_in_days: 1.1 }, { user_id: 'x' }]) {
      await mint().send({ label: 'Test', source_scope: 'agent', ...invalid }).expect(400);
    }
    await mint().send({ label: 'x'.repeat(1024) }).expect(413);
    await mint().set('Content-Encoding', 'gzip').send({}).expect(415);
    await f.client.delete(tokensPath + '/bad').set(mobile).expect(400);
    expect(f.tokens.mint).not.toHaveBeenCalled();
    expect(f.tokens.revoke).not.toHaveBeenCalled();
  });

  it('rejects insecure transport, unknown or malformed credentials and redacts exceptions', async () => {
    await f.post().set('Host', 'example.test').send(event).expect(400);
    await f.client.post(ingest).send(event).expect(401);
    await f.client.post(ingest).set(mobile).send(event).expect(401);
    expect(f.tokens.authenticate).not.toHaveBeenCalled();
    f.tokens.authenticate.mockResolvedValueOnce(null);
    const denied = await f.post().send(event).expect(401);
    expect(denied.body).toEqual({ code: 'authentication_required' });
    f.tokens.authenticate.mockRejectedValueOnce(new Error(token + event.body));
    const failure = await f.post().send(event).expect(503);
    expect(failure.body).toEqual({ code: 'companion_unavailable' });
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.audit).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(f.audit.mock.calls)).not.toMatch(/dhc_ing_|Bearer|private content/u);
  });

  const sources = ['zulip', 'agent', 'webhook', 'dollhouse', 'generic'] as const;
  it.each(sources)('mints %s credentials and enforces the scope before key lookup or delivery', async scope => {
    const input = { label: 'Bridge', source_scope: scope };
    await f.client.post(tokensPath).set(mobile).send(input).expect(201);
    expect(f.tokens.mint).toHaveBeenCalledWith(f.owner, { ...input, expires_in_days: 30 });
    f.principal.sourceScope = scope;
    const { item } = await f.enroll();
    for (const source of sources) {
      const plain = { ...event, source };
      const encrypted = { source, event_id: 'test', encrypted_payloads: [item] };
      if (scope !== 'generic' && source !== scope) {
        for (const body of [plain, encrypted]) {
          await f.post().send(body).expect(403, { code: 'source_scope_mismatch' });
        }
        continue;
      }
      await f.post().send(plain).expect(200);
      await f.post().send(encrypted).expect(200);
      expect(f.dispatch).toHaveBeenCalledWith(f.owner, expect.objectContaining({ userInfo: expect.objectContaining({ source }) }));
      expect(f.dispatchEncrypted).toHaveBeenCalledWith(f.owner, expect.objectContaining({ source, encrypted_payloads: [item] }));
    }
    const accepted = scope === 'generic' ? sources : [scope];
    expect(f.devices.list).toHaveBeenCalledTimes(accepted.length);
    expect(f.dispatch).toHaveBeenCalledTimes(accepted.length);
    expect(f.dispatchEncrypted).toHaveBeenCalledTimes(accepted.length);
    expect(f.alerts.list(f.owner).map(alert => alert.source)).toEqual(accepted.flatMap(name => [name, name]).reverse());
  });

  it('rejects unsupported encodings, malformed, oversized and non-strict JSON', async () => {
    await f.post().type('text').send('{}').expect(415);
    await f.post().type('json').send('{"body":"private content"').expect(400);
    await f.post().set('Content-Encoding', 'gzip').send(event).expect(415);
    await f.post().send({ ...event, body: 'x'.repeat(8193) }).expect(413);
    await f.post().send({ ...event, deep_link_url: 'https://example.org/' + 'x'.repeat(2060) }).expect(413);
    for (const invalid of [{ extra: 1 }, { source: 'other' }, { event_id: '' }, { event_id: 'a/b' }, { event_id: 'x'.repeat(129) },
      { title: ' ' }, { title: 'x'.repeat(121) }, { title: 'a\nb' }, { subtitle: 'x'.repeat(121) }, { body: '' },
      { body: 'x'.repeat(501) }, { body: 'a\u202eb' }, { thread_id: 'x'.repeat(129) }, { category: 'GATEKEEPER_APPROVAL' }]) {
      await f.post().send({ ...event, ...invalid }).expect(400);
    }
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(JSON.stringify(f.audit.mock.calls)).not.toMatch(/dhc_ing_|Bearer|private content/u);
  });

  it('rejects unsafe or malformed deep links before dispatch', async () => {
    for (const url of ['javascript:alert(1)', 'data:,x', 'http://example.org', 'file:///tmp', 'tel:1', 'mailto:a@example.org',
      'https://', 'https:///example.org', 'https://u:p@example.org', 'https://@example.org', 'https://user@example.org',
      'https://example.org:65536', 'https://example.org:', 'https://example.org:0', 'https://é.example',
      'https://example..org', 'https://-bad.example', 'https://example.org\\evil', 'https://example.org/%zz']) {
      await f.post().send({ ...event, deep_link_url: url }).expect(400);
    }
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('collapses concurrent retries, scopes the feed by user and omits bodies by default', async () => {
    const url = 'https://example.org:65535/channel?a=2#message';
    const extra = { subtitle: 'Team', thread_id: 'topic', deep_link_url: url };
    const send = () => f.post().send({ ...event, ...extra, title: ' Update ' }).expect(200);
    const results = await Promise.all([send(), send()]);
    const id = results[0].body.alert_id;
    expect(results.map(r => r.body.deduplicated)).toEqual(expect.arrayContaining([false, true]));
    for (const r of results) expect(r.body).toMatchObject({ accepted: true, alert_id: id });
    const metadata = { alert_id: id, source: event.source, title: event.title, ...extra, created_at: expect.any(String) };
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.dispatch).toHaveBeenCalledWith(f.owner, {
      title: event.title, subtitle: extra.subtitle, body: event.body, collapseId: event.event_id.slice(0, 64),
      category: 'INTEGRATION_ALERT', userInfo: { ...metadata, url, body: event.body },
    });
    const next = await f.post().send({ ...event, event_id: 'second' }).expect(200);
    const recent = await f.client.get(feed).set(mobile).expect(200);
    expect(recent.body.alerts).toEqual([{ alert_id: next.body.alert_id, source: event.source, title: event.title,
      created_at: expect.any(String) }, metadata]);
    f.principal.userId = 'other';
    const empty = await f.client.get(feed).auth('other', { type: 'bearer' }).expect(200);
    expect(empty.body).toEqual({ alerts: [] });
    expect((await send()).body.alert_id).not.toBe(id);
  });

  it('limits by user independently of mobile traffic', async () => {
    for (let i = 0; i < 60; i++) await f.post().send(event).expect(200);
    const limited = await f.post().send(event).expect(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    await f.client.get(feed).set(mobile).expect(200);
    f.principal.userId = randomUUID();
    await f.post().send(event).expect(200);
    expect(f.dispatch).toHaveBeenCalledTimes(2);
  });

  it('bounds opted-in history separately from the retry window and expires both', () => {
    const alerts = new RecentAlerts(true);
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    const accept = (id: number) => alerts.accept(f.owner, { ...event, event_id: String(id), category: 'INTEGRATION_ALERT' });
    try {
      const id = accept(0)?.alert_id;
      for (let i = 1; i <= 100; i++) accept(i);
      expect(alerts.list(f.owner)).toHaveLength(100);
      expect(alerts.list(f.owner)[0].body).toBe(event.body);
      expect(accept(0)).toEqual({ alert_id: id, push: null });
      now.mockReturnValue(start + 900_000);
      expect(accept(0)?.alert_id).not.toBe(id);
      now.mockReturnValue(start + 2 * 86_400_000);
      expect(alerts.list(f.owner)).toEqual([]);
    } finally {
      alerts.close();
    }
  });
});
