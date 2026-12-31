import { randomUUID } from 'node:crypto';
import { contextEnvelope, redactContextText } from '../../../security/contextEnvelope.js';
import { apnsPayload, encryptedApnsPayload, type ApnsAlert } from './ApnsPushDispatcher.js';
import type { EncryptedAlert, IntegrationAlert, IntegrationEvent } from './CompanionIngestRouter.js';
import { encryptedPayloads, matchesPushKey, type PushEncryptionKey } from './PushEncryption.js';

const DAY = 86_400_000;
const RETRY_WINDOW = 15 * 60_000;
const MAX_USERS = 512;

type StoredAlert = (Omit<IntegrationAlert, 'body'> & { body?: string }) | (EncryptedAlert & { body?: never });
type AlertMetadata = Pick<IntegrationAlert, 'alert_id' | 'source' | 'created_at'>;
type Recipient = PushEncryptionKey & { device_id: string };

interface History {
  alerts: { time: number; alert: StoredAlert }[];
  events: Map<string, { time: number; id: string }>;
}

function prune(history: History, now: number) {
  history.alerts = history.alerts.filter(entry => entry.time > now - DAY);
  for (const [key, event] of history.events) {
    if (event.time > now - RETRY_WINDOW) break;
    history.events.delete(key);
  }
}

function contextualAlert(input: Extract<IntegrationEvent, { body: string }>,
  metadata: AlertMetadata, storeBody: boolean) {
  // Internal producers can bypass the router. Recheck before recording, and
  // scrub the display fields too in case a producer repeated a credential.
  const parsed = contextEnvelope.safeParse(input.context);
  if (!parsed.success) return null;
  const { title, subtitle, thread_id, deep_link_url, body, category } = input;
  const alert = {
    ...metadata, context: parsed.data, title: redactContextText(title),
    ...(subtitle && { subtitle: redactContextText(subtitle) }),
    ...(thread_id && { thread_id: redactContextText(thread_id) }),
    ...(deep_link_url && redactContextText(deep_link_url) === deep_link_url && { deep_link_url }),
    ...(storeBody && { body: redactContextText(body) }),
  };
  // Only server-generated identifiers and fixed display text may reach APNs.
  const push: ApnsAlert = {
    category, collapseId: metadata.alert_id, title: 'Dollhouse', body: 'New alert', userInfo: metadata,
  };
  return { alert, push };
}

function encryptedAlert(input: Extract<IntegrationEvent, { encrypted_payloads: unknown }>,
  metadata: AlertMetadata, keys: Recipient[]) {
  // Store only strict copies, even for direct submissions. Never retain
  // caller-owned recipient objects that could acquire plaintext metadata.
  const recipients = encryptedPayloads.safeParse(input.encrypted_payloads);
  if ('context' in input || !recipients.success) return null;
  const active = new Map(keys.map(key => [key.device_id, key]));
  const encrypted_payloads = [];
  for (const item of recipients.data) {
    if (Buffer.byteLength(encryptedApnsPayload(metadata, item)) > 4096) return null;
    if (matchesPushKey(item, active.get(item.device_id))) encrypted_payloads.push(item);
  }
  if (!encrypted_payloads.length) return null;
  const alert: EncryptedAlert = { ...metadata, encrypted: true, encrypted_payloads };
  return { alert, push: alert };
}

function prepare(input: IntegrationEvent, keys: Recipient[], now: number, storeBody: boolean) {
  const metadata = { alert_id: randomUUID(), source: input.source, created_at: new Date(now).toISOString() };
  if ('encrypted_payloads' in input) return encryptedAlert(input, metadata, keys);

  const { event_id, category, body, context, ...fields } = input;
  if (context !== undefined) return contextualAlert(input, metadata, storeBody);
  const alert = { ...fields, ...metadata };
  const push: ApnsAlert = {
    category, collapseId: event_id.slice(0, 64), title: fields.title, subtitle: fields.subtitle, body,
    userInfo: { ...alert, body, ...(fields.deep_link_url ? { url: fields.deep_link_url } : {}) },
  };
  // The APNs wire limit includes duplicated display text and routing fields.
  if (Buffer.byteLength(apnsPayload(push)) > 4096) return null;
  return { alert: storeBody ? { ...alert, body } : alert, push };
}

export class RecentAlerts {
  private readonly users = new Map<string, History>();
  private cleanup?: NodeJS.Timeout;

  constructor(private readonly storeBody = false) {}

  close(): void {
    clearTimeout(this.cleanup);
    this.users.clear();
    this.cleanup = undefined;
  }

  private scheduleCleanup(): void {
    if (this.cleanup || !this.users.size) return;
    this.cleanup = setTimeout(() => {
      this.cleanup = undefined;
      const now = Date.now();
      for (const [userId, history] of this.users) {
        prune(history, now);
        if (!history.alerts.length) this.users.delete(userId);
      }
      this.scheduleCleanup();
    }, 60_000).unref();
  }

  list(userId: string) {
    const history = this.users.get(userId);
    if (!history) return [];
    prune(history, Date.now());
    return history.alerts.map(entry => entry.alert);
  }

  // Record synchronously before awaiting APNs so concurrent retries see the same ID.
  accept(userId: string, input: IntegrationEvent, keys: Recipient[] = []) {
    const now = Date.now();
    const history: History = this.users.get(userId) ?? { alerts: [], events: new Map() };
    prune(history, now);
    const eventKey = input.source + ':' + input.event_id;
    const prior = history.events.get(eventKey);
    if (prior) return { alert_id: prior.id, push: null };

    const prepared = prepare(input, keys, now, this.storeBody);
    if (!prepared) return null;
    const { alert, push } = prepared;
    const { alert_id } = alert;
    history.alerts.unshift({ time: now, alert });
    if (history.alerts.length > 100) history.alerts.pop();
    history.events.set(eventKey, { time: now, id: alert_id });
    if (history.events.size > 900) history.events.delete(history.events.keys().next().value!);
    this.users.delete(userId);
    this.users.set(userId, history);
    if (this.users.size > MAX_USERS) this.users.delete(this.users.keys().next().value!);
    this.scheduleCleanup();
    return { alert_id, push };
  }
}
