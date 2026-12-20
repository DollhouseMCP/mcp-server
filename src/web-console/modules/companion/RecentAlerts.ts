import { randomUUID } from 'node:crypto';
import { apnsPayload, type ApnsAlert } from './ApnsPushDispatcher.js';
import type { IntegrationAlert, IntegrationEvent } from './CompanionIngestRouter.js';

const DAY = 86_400_000;
const RETRY_WINDOW = 15 * 60_000;
const MAX_USERS = 512;

interface History {
  alerts: { time: number; alert: Omit<IntegrationAlert, 'body'> & { body?: string } }[];
  events: Map<string, { time: number; id: string }>;
}

function prune(history: History, now: number) {
  history.alerts = history.alerts.filter(entry => entry.time > now - DAY);
  for (const [key, event] of history.events) {
    if (event.time > now - RETRY_WINDOW) break;
    history.events.delete(key);
  }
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
  accept(userId: string, input: IntegrationEvent) {
    const now = Date.now();
    const history: History = this.users.get(userId) ?? { alerts: [], events: new Map() };
    prune(history, now);
    const { event_id, category, body, ...fields } = input;
    const prior = history.events.get(event_id);
    if (prior) return { alert_id: prior.id, push: null };

    const alert_id = randomUUID();
    const alert = { ...fields, alert_id, created_at: new Date(now).toISOString() };
    const push: ApnsAlert = {
      category, collapseId: event_id.slice(0, 64), title: fields.title, subtitle: fields.subtitle, body,
      userInfo: { ...alert, body, ...(fields.deep_link_url ? { url: fields.deep_link_url } : {}) },
    };
    // The APNs wire limit includes duplicated display text and routing fields.
    if (Buffer.byteLength(apnsPayload(push)) > 4096) return null;

    history.alerts.unshift({ time: now, alert: this.storeBody ? { ...alert, body } : alert });
    if (history.alerts.length > 100) history.alerts.pop();
    history.events.set(event_id, { time: now, id: alert_id });
    if (history.events.size > 900) history.events.delete(history.events.keys().next().value!);
    this.users.delete(userId);
    this.users.set(userId, history);
    if (this.users.size > MAX_USERS) this.users.delete(this.users.keys().next().value!);
    this.scheduleCleanup();
    return { alert_id, push };
  }
}
