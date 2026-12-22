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
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';
import { RecentAlerts } from '../../../../src/web-console/modules/companion/RecentAlerts.js';

const base = '/api/v1/companion';
const ingest = base + '/events/ingest';
const feed = base + '/alerts';
const tokensPath = base + '/ingest-tokens';
const token = 'dhc_ing_' + randomBytes(32).toString('base64url');
const mobile = { Authorization: 'Bearer mobile' };
const event = { event_id: 'a'.repeat(80), source: 'zulip' as const, title: 'Update', body: 'private content' };
const originalFlag = env.DOLLHOUSE_COMPANION_API_ENABLED;

async function fixture() {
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
  const alerts = new RecentAlerts();
  const windows = new InMemoryRateLimitStore();
  const companionRouter = createCompanionRouter({ auth, identity, windows, ingest: { tokens, alerts, push: { dispatch } } });
  const app = createStreamableHttpApp({ host: '127.0.0.1', allowedHosts: ['127.0.0.1', 'example.test'], companionRouter });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = request(server);
  const post = () => client.post(ingest).auth(token, { type: 'bearer' });
  const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
  return { owner, validate, principal, tokens, dispatch, alerts, server, client, post, audit };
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
      { source_scope: 'other' }, { expires_in_days: 0 }, { expires_in_days: 366 }, { expires_in_days: 1.1 }, { user_id: 'x' }]) {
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

  it('enforces source scope and accepts every allowed source with generic credentials', async () => {
    await f.post().send({ ...event, source: 'generic' }).expect(403);
    expect(f.dispatch).not.toHaveBeenCalled();
    f.principal.sourceScope = 'generic';
    for (const source of ['agent', 'webhook', 'zulip', 'generic']) {
      await f.post().send({ ...event, source, event_id: source }).expect(200);
    }
    expect(f.dispatch).toHaveBeenCalledTimes(4);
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
    expect(results.map(r => r.body.deduplicated).sort()).toEqual([false, true]);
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
