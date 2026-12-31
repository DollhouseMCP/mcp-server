import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ClientHttp2Session, OutgoingHttpHeaders } from 'node:http2';
import express from 'express';
import { exportPKCS8, generateKeyPair } from 'jose';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { ApnsPushDispatcher, apnsPayload, encryptedApnsPayload } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import type { IngestOptions } from '../../../../src/web-console/modules/companion/CompanionIngestRouter.js';
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';
import { RecentAlerts } from '../../../../src/web-console/modules/companion/RecentAlerts.js';
import { sendExpressRequest } from '../../../helpers/sendExpressRequest.js';
import { envelope, pushKey } from '../../../helpers/web-console/companionPush.js';

const token = 'dhc_ing_' + randomBytes(32).toString('base64url');
const context = { session_label: 'private-session', reason: 'Bearer sensitive', workspace: 'private-repo' };
const event = { source: 'agent' as const, event_id: 'private-event', title: 'private-title', body: 'private-body' };

function fixture() {
  const alerts = new RecentAlerts();
  const dispatch = jest.fn<IngestOptions['push']['dispatch']>(async () => 1);
  const dispatchEncrypted = jest.fn<IngestOptions['push']['dispatchEncrypted']>();
  const tokens: IngestOptions['tokens'] = {
    mint: jest.fn<IngestOptions['tokens']['mint']>(), list: jest.fn<IngestOptions['tokens']['list']>(),
    revoke: jest.fn<IngestOptions['tokens']['revoke']>(),
    authenticate: async value => value === token ? { userId: 'owner', sourceScope: 'agent' } : null,
  };
  const app = express();
  app.use(createCompanionRouter({
    auth: { name: 'mobile', isCredentialActive: async () => true, validate: async sub => ({
      ok: true, claims: { sub, scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' } },
    }) },
    identity: { linkAccount: async () => {}, resolveEnabledPrincipal: async sub => ({
      sub, userId: sub, authzVersion: 1, disabledAt: null,
    }) },
    windows: new InMemoryRateLimitStore(), ingest: { tokens, alerts, push: { dispatch, dispatchEncrypted } },
  }));
  const post = (body: object) => sendExpressRequest(app, '/events/ingest', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const feed = (user?: string) => sendExpressRequest(app, '/alerts', {
    headers: user ? { authorization: 'Bearer ' + user } : {},
  });
  return { dispatch, dispatchEncrypted, alerts, post, feed };
}

// Capture the actual HTTP/2 request without opening a port or contacting Apple.
async function transport() {
  const wire: { headers: OutgoingHttpHeaders; payload: string }[] = [];
  const open = () => ({
    on() {}, setTimeout() {}, close() {},
    request(headers: OutgoingHttpHeaders) {
      const stream = new EventEmitter();
      return Object.assign(stream, {
        setEncoding() {},
        end(payload: string) {
          wire.push({ headers, payload });
          stream.emit('response', { ':status': 200 });
          stream.emit('end');
          stream.emit('close');
        },
      });
    },
  }) as unknown as ClientHttp2Session;
  const pair = await generateKeyPair('ES256', { extractable: true });
  const dispatcher = new ApnsPushDispatcher({
    deliveryTargets: async () => [{ id: randomUUID(), token: 'device', bundleId: 'org.example.app',
      pushKey: undefined, revoke: async () => true }],
  }, {
    DOLLHOUSE_APNS_ENVIRONMENT: 'sandbox', DOLLHOUSE_APNS_PRIVATE_KEY: await exportPKCS8(pair.privateKey),
    DOLLHOUSE_APNS_TEAM_ID: 'team', DOLLHOUSE_APNS_KEY_ID: 'key', DOLLHOUSE_APNS_BUNDLE_ID: 'org.example.app',
  }, open);
  return { wire, dispatcher };
}

describe('Companion context privacy', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(() => {
    f.alerts.close();
    jest.restoreAllMocks();
  });

  it('returns context only in the owner feed and keeps headers and unencrypted APNs content generic', async () => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const input = { ...event, context, subtitle: 'private-subtitle', thread_id: 'private-thread',
      deep_link_url: 'https://example.org/private-link' };
    const response = await f.post(input);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toEqual({ alert_id: expect.any(String), accepted: true, deduplicated: false });
    expect((await f.feed()).status).toBe(401);
    expect(await (await f.feed('other')).json()).toEqual({ alerts: [] });
    const feed = await f.feed('owner');
    expect(feed.headers.get('cache-control')).toBe('no-store');
    const history = await feed.json();
    expect(history.alerts[0].context).toEqual({ ...context, reason: '[REDACTED]' });
    expect(history.alerts[0]).not.toHaveProperty('body');
    expect(JSON.stringify(f.alerts.list('owner'))).not.toContain('sensitive');
    expect((await f.post(input)).status).toBe(200);
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    const { dispatcher, wire } = await transport();
    expect(await dispatcher.dispatch(...f.dispatch.mock.calls[0])).toBe(1);
    dispatcher.close();
    expect(wire[0].headers['apns-collapse-id']).toBe(result.alert_id);
    expect(JSON.parse(wire[0].payload)).toEqual({
      alert_id: result.alert_id, source: 'agent', created_at: expect.any(String),
      aps: { category: 'INTEGRATION_ALERT', alert: { title: 'Dollhouse', body: 'New alert' } },
    });
    expect(JSON.stringify([wire, audit.mock.calls, f.dispatch.mock.calls])).not.toMatch(/private-|sensitive|context/u);
  });

  it('excludes context from both APNs serializers even for untyped callers', () => {
    const metadata = { alert_id: randomUUID(), source: event.source, created_at: new Date().toISOString(), context };
    const direct = { title: 'Update', body: 'New alert', userInfo: JSON.parse(JSON.stringify(metadata)) };
    expect(apnsPayload(direct)).not.toContain('private-');
    expect(encryptedApnsPayload(metadata, envelope(randomUUID(), pushKey()))).not.toContain('private-');
  });

  it('rejects invalid contexts and mixed encrypted events before history or dispatch', async () => {
    for (const invalid of [null, [], { extra: 'private' }, { reason: 'a'.repeat(257) }, JSON.parse('{"__proto__":{}}')]) {
      const response = await f.post({ ...event, context: invalid });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'invalid_event' });
    }
    const item = envelope(randomUUID(), pushKey());
    const encrypted = { event_id: 'one', source: 'agent', encrypted_payloads: [item] };
    expect((await f.post({ ...encrypted, context })).status).toBe(400);
    expect((await f.post({ ...encrypted, encrypted_payloads: [{ ...item, context }] })).status).toBe(400);
    expect(f.alerts.list('owner')).toEqual([]);
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.dispatchEncrypted).not.toHaveBeenCalled();
  });

  it('preserves the existing display and collapse behavior when context is absent', async () => {
    expect((await f.post(event)).status).toBe(200);
    expect(f.alerts.list('owner')[0]).not.toHaveProperty('context');
    expect(f.dispatch.mock.calls[0][1]).toMatchObject({
      title: event.title, body: event.body, collapseId: event.event_id,
      userInfo: { title: event.title, body: event.body },
    });
  });

  it('keeps direct encrypted submissions isolated from plaintext wrapper mutations', () => {
    const key = pushKey();
    const item = envelope(randomUUID(), key);
    const keys = [{ ...key, device_id: item.device_id }];
    const encrypted = { event_id: 'one', source: event.source,
      category: 'INTEGRATION_ALERT' as const, encrypted_payloads: [item] };
    const mixed = { ...encrypted, context };
    expect(f.alerts.accept('owner', mixed, keys)).toBeNull();
    const recipient = { ...item, context };
    expect(f.alerts.accept('owner', { ...encrypted, encrypted_payloads: [recipient] }, keys)).toBeNull();
    const result = f.alerts.accept('owner', encrypted, keys);
    expect(result?.push).toMatchObject({ encrypted: true, encrypted_payloads: [item] });
    Object.assign(item, { context });
    expect(JSON.stringify([result, f.alerts.list('owner')])).not.toContain('private-session');
  });

  it('scrubs direct submissions and repeated credentials before retaining any display fields', () => {
    const alerts = new RecentAlerts(true);
    try {
      const input = { ...event, category: 'INTEGRATION_ALERT' as const, context, body: context.reason,
        title: 'api_key=hidden', subtitle: 'ghp_hidden', thread_id: 'xoxb-hidden',
        deep_link_url: 'https://example.org/?access_token=hidden' };
      expect(alerts.accept('owner', { ...input, context: { reason: '' } })).toBeNull();
      expect(alerts.accept('owner', input)).toBeTruthy();
      const stored = alerts.list('owner');
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ context: { reason: '[REDACTED]' }, body: '[REDACTED]',
        title: '[REDACTED]', subtitle: '[REDACTED]', thread_id: '[REDACTED]' });
      expect(stored[0]).not.toHaveProperty('deep_link_url');
    } finally {
      alerts.close();
    }
  });
});
