import { readFile } from 'node:fs/promises';
import { connect, type ClientHttp2Session, type OutgoingHttpHeaders } from 'node:http2';
import { importPKCS8, SignJWT } from 'jose';
import { env, type Env } from '../../../config/env.js';
import { logger } from '../../../utils/logger.js';
import type { CompanionDeviceStore } from './CompanionDeviceStore.js';
import type { EncryptedAlert, IntegrationAlert } from './CompanionIngestRouter.js';
import { matchesPushKey, type EncryptedPayload } from './PushEncryption.js';

type Settings = Partial<Pick<Env, 'DOLLHOUSE_APNS_TEAM_ID' | 'DOLLHOUSE_APNS_KEY_ID' | 'DOLLHOUSE_APNS_BUNDLE_ID'
  | 'DOLLHOUSE_APNS_PRIVATE_KEY' | 'DOLLHOUSE_APNS_PRIVATE_KEY_FILE' | 'DOLLHOUSE_APNS_ENVIRONMENT'>>;
type Targets = Pick<CompanionDeviceStore, 'deliveryTargets'>;
type Target = Awaited<ReturnType<Targets['deliveryTargets']>>[number];
type IntegrationPushInfo = Pick<IntegrationAlert, 'alert_id' | 'source' | 'created_at'> &
  Partial<Omit<IntegrationAlert, 'context'>> & { url?: string };

export interface ApnsAlert {
  title: string;
  subtitle?: string;
  body: string;
  timeSensitive?: boolean;
  category?: 'GATEKEEPER_APPROVAL' | 'INTEGRATION_ALERT' | 'AUTH_MFA_CHALLENGE';
  interruptionLevel?: 'time-sensitive';
  userInfo?: (IntegrationPushInfo | { challenge_id: string; url: string } | {
    source?: 'supervision_gateway';
    approval_id: string; session_id: string; tool_name: string; risk_level: string; expires_at: string;
  }) & { context?: never };
  collapseId?: string;
  /** Unix seconds, including zero for immediate delivery only. */
  expiration?: number;
}

export function apnsPayload(alert: ApnsAlert): string {
  // Last line of defense for callers outside TypeScript.
  const { context: _context, ...routing } = alert.userInfo ?? {};
  return JSON.stringify({ ...routing, aps: {
    alert: { title: alert.title, subtitle: alert.subtitle, body: alert.body },
    category: alert.category,
    'interruption-level': alert.interruptionLevel ?? (alert.timeSensitive ? 'time-sensitive' : undefined),
  } });
}

export function encryptedApnsPayload(alert: Pick<EncryptedAlert, 'source' | 'alert_id' | 'created_at'>,
  { alg, key_id, epk, nonce, ct }: EncryptedPayload): string {
  return JSON.stringify({
    aps: {
      alert: { title: 'Dollhouse', body: 'New encrypted alert' },
      'mutable-content': 1, sound: 'default', category: 'INTEGRATION_ALERT',
    },
    alert_id: alert.alert_id, source: alert.source, created_at: alert.created_at,
    dollhouse_e2ee: { v: 1, alg, key_id, epk, nonce, ct },
  });
}

const REFRESH_SECONDS = 45 * 60;
const origins = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

function configuration(settings: Settings) {
  const { DOLLHOUSE_APNS_TEAM_ID: teamId, DOLLHOUSE_APNS_KEY_ID: kid, DOLLHOUSE_APNS_BUNDLE_ID: bundleId,
    DOLLHOUSE_APNS_PRIVATE_KEY: inline, DOLLHOUSE_APNS_PRIVATE_KEY_FILE: file,
    DOLLHOUSE_APNS_ENVIRONMENT: environment } = settings;
  if (!teamId || !kid || !bundleId || !environment || Boolean(file) === Boolean(inline)) return undefined;

  let cached: { issued: number; token: string } | undefined;
  let signing: Promise<string> | undefined;
  const refresh = async (issued: number) => {
    const pem = file ? await readFile(file, 'utf8') : inline;
    const key = await importPKCS8(pem?.trim() ?? '', 'ES256');
    const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid })
      .setIssuer(teamId).setIssuedAt(issued).sign(key);
    cached = { issued, token };
    return token;
  };
  function providerToken() {
    const now = Math.floor(Date.now() / 1000);
    if (cached && now >= cached.issued && now - cached.issued < REFRESH_SECONDS) return cached.token;
    signing ??= refresh(now).finally(() => { signing = undefined; });
    return signing;
  }
  return { environment, bundleId, providerToken };
}

type Config = NonNullable<ReturnType<typeof configuration>>;
type Outcome = 'delivered' | 'invalid' | 'failed';

function outcome(status: number, body: string): Outcome {
  if (status === 200) return 'delivered';
  try {
    const reason = JSON.parse(body)?.reason;
    if ((status === 410 && reason === 'Unregistered') || (status === 400 && reason === 'BadDeviceToken')) {
      return 'invalid';
    }
  } catch {
    // Untrusted diagnostics must neither revoke a device nor reach logs.
  }
  return 'failed';
}

function send(session: ClientHttp2Session, headers: OutgoingHttpHeaders, payload: string, timeout: number) {
  return new Promise<Outcome>(resolve => {
    const stream = session.request(headers);
    let status = 0;
    let body = '';
    const timer = setTimeout(() => {
      resolve('failed');
      stream.close();
      if (session.connecting) session.destroy();
    }, timeout);
    stream.on('response', response => { status = response[':status'] ?? 0; });
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      if (body.length + chunk.length > 4096) {
        resolve('failed');
        stream.close();
      } else body += chunk;
    });
    stream.on('error', () => resolve('failed'));
    stream.on('end', () => resolve(outcome(status, body)));
    stream.on('close', () => {
      clearTimeout(timer);
      resolve('failed');
    });
    stream.end(payload);
  });
}

export class ApnsPushDispatcher {
  private readonly config;
  private session?: ClientHttp2Session;
  private closed = false;

  constructor(
    private readonly devices: Targets,
    settings: Settings = env,
    private readonly open: (origin: string) => ClientHttp2Session = connect,
    private readonly timeoutMs = 10_000,
  ) {
    this.config = configuration(settings);
  }

  get enabled(): boolean {
    return !!this.config && !this.closed;
  }

  close(): void {
    this.closed = true;
    this.session?.close();
  }

  private connection(config: Config): ClientHttp2Session {
    if (this.closed) throw new Error('APNs dispatcher closed');
    if (!this.session || this.session.closed || this.session.destroyed) {
      const session = this.open(origins[config.environment]);
      session.on('error', () => session.destroy());
      session.setTimeout(60_000, () => session.close());
      this.session = session;
    }
    return this.session;
  }

  private async deliver(config: Config, target: Target, alert: Pick<ApnsAlert, 'collapseId' | 'expiration'>,
    payload: string): Promise<boolean> {
    const headers = {
      ':method': 'POST', ':path': '/3/device/' + target.token,
      authorization: 'bearer ' + await config.providerToken(),
      'apns-topic': target.bundleId || config.bundleId,
      'apns-push-type': 'alert', 'apns-priority': '10',
      ...(alert.collapseId ? { 'apns-collapse-id': alert.collapseId } : {}),
      ...(alert.expiration === undefined ? {} : { 'apns-expiration': String(alert.expiration) }),
    };
    const result = await send(this.connection(config), headers, payload, this.timeoutMs);
    if (result === 'invalid') await target.revoke();
    if (result === 'failed') logger.warn('APNs delivery failed');
    return result === 'delivered';
  }

  /** Returns the number accepted by APNs. No credentials means no database or network I/O. */
  async dispatch(userId: string, alert: ApnsAlert): Promise<number> {
    if (!this.config || this.closed) return 0;
    const payload = apnsPayload(alert);
    return this.dispatchTo(alert, () => payload, config => alert.category === 'AUTH_MFA_CHALLENGE'
      ? this.devices.deliveryTargets(userId, config.environment, true)
      : this.devices.deliveryTargets(userId, config.environment));
  }

  async dispatchEncrypted(userId: string, alert: EncryptedAlert): Promise<number> {
    const recipients = new Map(alert.encrypted_payloads.map(item => [item.device_id, item]));
    // Recheck the active registration in the APNs environment after ingest, including rotation.
    return this.dispatchTo({ collapseId: alert.alert_id }, target => {
      const item = recipients.get(target.id);
      if (!item || !matchesPushKey(item, target.pushKey)) return undefined;
      const payload = encryptedApnsPayload(alert, item);
      return Buffer.byteLength(payload) <= 4096 ? payload : undefined;
    }, config => this.devices.deliveryTargets(userId, config.environment, false, [...recipients.keys()]));
  }

  private async dispatchTo(alert: Pick<ApnsAlert, 'collapseId' | 'expiration'>,
    payloadFor: (target: Target) => string | undefined, load: (config: Config) => Promise<Target[]>): Promise<number> {
    if (!this.config || this.closed) return 0;
    let delivered = 0;
    try {
      for (const target of await load(this.config)) {
        if (this.closed) break;
        const payload = payloadFor(target);
        if (payload && await this.deliver(this.config, target, alert, payload)) delivered++;
      }
    } catch {
      // Transport exceptions may contain request paths, credentials or key file names.
      logger.warn('APNs dispatch unavailable');
    }
    return delivered;
  }
}
