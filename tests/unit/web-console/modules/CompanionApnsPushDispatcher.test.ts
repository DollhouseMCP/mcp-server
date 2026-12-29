import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { envelope, pushKey } from '../../../helpers/web-console/companionPush.js';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type IncomingHttpHeaders } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { ApnsPushDispatcher } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import type { CompanionDeviceStore } from '../../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import { logger } from '../../../../src/utils/logger.js';

const token = randomBytes(32).toString('hex');
const user = 'owner';
const alert = { title: 'Approval', body: 'Review request' };
const config = {
  DOLLHOUSE_APNS_TEAM_ID: 'team',
  DOLLHOUSE_APNS_KEY_ID: 'kid',
  DOLLHOUSE_APNS_BUNDLE_ID: 'org.example.default',
  DOLLHOUSE_APNS_ENVIRONMENT: 'sandbox' as const,
};
let pem: string;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  publicKey = pair.publicKey;
  pem = await exportPKCS8(pair.privateKey);
});

function fixture() {
  const server = createServer();
  const received: { headers: IncomingHttpHeaders; body: string }[] = [];
  const reply = { status: 200, body: '' };
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => { body += chunk; });
    stream.on('end', () => {
      received.push({ headers, body });
      if (!reply.status) return;
      stream.respond({ ':status': reply.status });
      stream.end(reply.body);
    });
  });
  const open = jest.fn((_origin: string) => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    return connect('http://127.0.0.1:' + address.port);
  });
  const target = { id: randomUUID(), pushKey: pushKey(), token, bundleId: 'org.example.app', revoke: jest.fn(async () => true) };
  const devices = { deliveryTargets: jest.fn<CompanionDeviceStore['deliveryTargets']>(async () => [target]) };
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  const dispatcher = new ApnsPushDispatcher(devices, { ...config, DOLLHOUSE_APNS_PRIVATE_KEY: pem }, open);
  return { server, received, reply, open, target, devices, warn, dispatcher };
}

describe('Companion APNs HTTP/2 delivery', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(async () => {
    f = fixture();
    f.server.listen(0, '127.0.0.1');
    await once(f.server, 'listening');
  });
  afterEach(async () => {
    f.dispatcher.close();
    await new Promise<void>(resolve => f.server.close(() => resolve()));
    jest.restoreAllMocks();
  });

  it('signs one provider JWT for concurrent requests and refreshes after 45 minutes', async () => {
    const start = Math.floor(Date.now() / 1000);
    const now = jest.spyOn(Date, 'now').mockReturnValue(start * 1000);
    const send = () => f.dispatcher.dispatch(user, { ...alert, timeSensitive: true, collapseId: 'approval', expiration: 0 });
    expect(await Promise.all([send(), send()])).toEqual([1, 1]);
    expect(f.devices.deliveryTargets).toHaveBeenCalledWith(user, 'sandbox');
    expect(f.open).toHaveBeenCalledWith('https://api.sandbox.push.apple.com');
    const { headers, body } = f.received[0];
    expect(headers).toMatchObject({
      ':method': 'POST', ':path': '/3/device/' + token, 'apns-topic': f.target.bundleId,
      'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': 'approval', 'apns-expiration': '0',
    });
    expect(JSON.parse(body)).toEqual({ aps: { alert, 'interruption-level': 'time-sensitive' } });
    const verify = (i: number) => jwtVerify(f.received[i].headers.authorization!.slice('bearer '.length), publicKey);
    expect(headers.authorization).toMatch(/^bearer /u);
    expect(await verify(0)).toMatchObject({
      protectedHeader: { alg: 'ES256', kid: 'kid' }, payload: { iss: 'team', iat: start },
    });
    now.mockReturnValue((start + 2699) * 1000);
    await send();
    expect(f.received.map(row => row.headers.authorization)).toEqual(Array(3).fill(headers.authorization));
    now.mockReturnValue((start + 2700) * 1000);
    await Promise.all([send(), send()]);
    expect(await verify(3)).toMatchObject({ payload: { iat: start + 2700 } });
    expect(f.received[4].headers.authorization).toBe(f.received[3].headers.authorization);
    expect(f.open).toHaveBeenCalledTimes(1);
  });

  it('targets only signing devices for MFA', async () => {
    await f.dispatcher.dispatch(user, { ...alert, category: 'AUTH_MFA_CHALLENGE' });
    expect(f.devices.deliveryTargets).toHaveBeenCalledWith(user, 'sandbox', true);
  });

  it('sends approval routing fields beside aps and iOS category inside aps', async () => {
    const userInfo = { approval_id: 'cli-id', session_id: 'session', tool_name: 'Bash',
      risk_level: 'high', expires_at: new Date().toISOString() };
    await f.dispatcher.dispatch(user, { ...alert, category: 'GATEKEEPER_APPROVAL', userInfo,
      interruptionLevel: 'time-sensitive', collapseId: userInfo.approval_id });
    expect(f.received[0].headers['apns-collapse-id']).toBe(userInfo.approval_id);
    expect(JSON.parse(f.received[0].body)).toEqual({ ...userInfo,
      aps: { alert, category: 'GATEKEEPER_APPROVAL', 'interruption-level': 'time-sensitive' } });
  });

  const sources = ['agent', 'dollhouse'] as const;
  it.each(sources)('sends %s display text, category and routing fields on the wire', async source => {
    const display = { title: 'Build', subtitle: 'Update', body: 'Complete' };
    const url = 'https://example.org/build';
    const userInfo = { ...display, alert_id: 'alert', source, thread_id: 'job',
      url, deep_link_url: url, created_at: new Date().toISOString() };
    await f.dispatcher.dispatch(user, { ...display, category: 'INTEGRATION_ALERT', userInfo, collapseId: 'job' });
    expect(f.received[0].headers['apns-collapse-id']).toBe('job');
    expect(JSON.parse(f.received[0].body)).toEqual({ ...userInfo, aps: { alert: display, category: 'INTEGRATION_ALERT' } });
  });

  it.each(sources)('routes one opaque %s envelope per matching device, excluding stale, legacy and untargeted devices', async source => {
    const second = { ...f.target, id: randomUUID(), token: randomBytes(32).toString('hex'), pushKey: pushKey() };
    const stale = { ...f.target, id: randomUUID() };
    const legacy = { ...f.target, id: randomUUID(), pushKey: undefined };
    f.devices.deliveryTargets.mockResolvedValue([second, legacy, stale, f.target, { ...f.target, id: randomUUID() }]);
    const firstPayload = envelope(f.target.id, f.target.pushKey);
    const secondPayload = envelope(second.id, second.pushKey);
    const encrypted_payloads = [firstPayload, secondPayload, envelope(stale.id, pushKey()), envelope(legacy.id, pushKey())];
    const metadata = { source, alert_id: randomUUID(), created_at: new Date().toISOString() };
    const push = { ...metadata, encrypted: true as const, encrypted_payloads };
    expect(await f.dispatcher.dispatchEncrypted(user, push)).toBe(2);
    expect(f.devices.deliveryTargets).toHaveBeenCalledWith(user, 'sandbox', false, encrypted_payloads.map(p => p.device_id));
    expect(f.received).toHaveLength(2);
    for (const [target, payload] of [[f.target, firstPayload], [second, secondPayload]] as const) {
      const sent = f.received.find(row => row.headers[':path'] === '/3/device/' + target.token)!;
      const { alg, key_id, epk, nonce, ct } = payload;
      expect(Buffer.byteLength(sent.body)).toBeLessThanOrEqual(4096);
      expect(JSON.parse(sent.body)).toEqual({ ...metadata,
        aps: { alert: { title: 'Dollhouse', body: 'New encrypted alert' },
          'mutable-content': 1, sound: 'default', category: 'INTEGRATION_ALERT' },
        dollhouse_e2ee: { v: 1, alg, key_id, epk, nonce, ct },
      });
    }
    f.devices.deliveryTargets.mockRejectedValueOnce(new Error(JSON.stringify(push) + token));
    expect(await f.dispatcher.dispatchEncrypted(user, push)).toBe(0);
    expect(f.warn.mock.calls).toEqual([['APNs dispatch unavailable']]);
  });

  it('supports production with a mounted key, default topic and ordinary alerts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'apns-'));
    const file = join(dir, 'key.p8');
    f.target.bundleId = '';
    const dispatcher = new ApnsPushDispatcher(f.devices, {
      ...config, DOLLHOUSE_APNS_ENVIRONMENT: 'production', DOLLHOUSE_APNS_PRIVATE_KEY_FILE: file,
    }, f.open);
    try {
      expect(await dispatcher.dispatch(user, alert)).toBe(0);
      expect(f.open).not.toHaveBeenCalled();
      await writeFile(file, pem, { mode: 0o600 });
      expect(await dispatcher.dispatch(user, alert)).toBe(1);
      expect(f.open).toHaveBeenCalledWith('https://api.push.apple.com');
      expect(f.devices.deliveryTargets).toHaveBeenCalledWith(user, 'production');
      expect(f.received[0].headers['apns-topic']).toBe(config.DOLLHOUSE_APNS_BUNDLE_ID);
      expect(f.received[0].headers['apns-collapse-id']).toBeUndefined();
      expect(f.received[0].headers['apns-expiration']).toBeUndefined();
      expect(JSON.parse(f.received[0].body)).toEqual({ aps: { alert } });
    } finally {
      dispatcher.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([[410, 'Unregistered'], [400, 'BadDeviceToken']] as const)('revokes on %i %s', async (status, reason) => {
    f.reply.status = status;
    f.reply.body = JSON.stringify({ reason });
    expect(await f.dispatcher.dispatch(user, alert)).toBe(0);
    expect(f.target.revoke).toHaveBeenCalledTimes(1);
  });

  it('keeps devices on malformed, mismatched and transient failures and logs only fixed messages', async () => {
    f.reply.status = 400;
    for (const body of [token, JSON.stringify({ reason: 'Unregistered' }), token.repeat(65)]) {
      f.reply.body = body;
      expect(await f.dispatcher.dispatch(user, alert)).toBe(0);
    }
    f.reply.status = 503;
    f.reply.body = JSON.stringify({ reason: 'BadDeviceToken' });
    expect(await f.dispatcher.dispatch(user, alert)).toBe(0);
    f.devices.deliveryTargets.mockRejectedValueOnce(new Error(token + pem));
    expect(await f.dispatcher.dispatch(user, alert)).toBe(0);
    expect(f.target.revoke).not.toHaveBeenCalled();
    expect(f.warn.mock.calls).toEqual([
      ...Array(4).fill(['APNs delivery failed']), ['APNs dispatch unavailable'],
    ]);
    expect(JSON.stringify(f.warn.mock.calls)).not.toContain(token);
  });

  it('bounds stalled requests and stops accepting alerts after close', async () => {
    f.reply.status = 0;
    const dispatcher = new ApnsPushDispatcher(f.devices, { ...config, DOLLHOUSE_APNS_PRIVATE_KEY: pem }, f.open, 100);
    try {
      expect(await dispatcher.dispatch(user, alert)).toBe(0);
      expect(f.target.revoke).not.toHaveBeenCalled();
    } finally {
      dispatcher.close();
    }
    expect(await dispatcher.dispatch(user, alert)).toBe(0);
    expect(f.devices.deliveryTargets).toHaveBeenCalledTimes(1);
  });

  it('does no work without credentials and suppresses key parsing errors', async () => {
    expect(await new ApnsPushDispatcher(f.devices, config, f.open).dispatch(user, alert)).toBe(0);
    expect(f.devices.deliveryTargets).not.toHaveBeenCalled();
    const broken = new ApnsPushDispatcher(f.devices, { ...config, DOLLHOUSE_APNS_PRIVATE_KEY: token }, f.open);
    expect(await broken.dispatch(user, alert)).toBe(0);
    expect(f.warn.mock.calls).toEqual([['APNs dispatch unavailable']]);
    expect(f.open).not.toHaveBeenCalled();
  });
});
