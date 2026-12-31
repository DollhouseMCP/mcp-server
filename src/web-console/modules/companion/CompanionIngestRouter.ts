import { json, Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { ApnsPushDispatcher } from './ApnsPushDispatcher.js';
import { rejectRequest, reserveRequest, secureTransport, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import type { CompanionIngestTokenStore } from './CompanionIngestTokenStore.js';
import type { CompanionDeviceStore } from './CompanionDeviceStore.js';
import type { CompanionReplyStore } from './CompanionReplyStore.js';
import { companionSource as source, encryptedPayloads } from './PushEncryption.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { contextEnvelope } from '../../../security/contextEnvelope.js';
import type { RecentAlerts } from './RecentAlerts.js';

const pollQuery = z.strictObject({
  limit: z.string().regex(/^(?:[1-9]|[1-4]\d|50)$/u).transform(Number).default(20),
});
const ackPath = '/replies/:reply_id/ack';
const ackBody = z.strictObject({});

function text(max: number) {
  return z.string().regex(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}]+$/u)
    .transform(value => value.normalize('NFC').trim()).pipe(z.string().min(1).max(max));
}

export const tokenRequest = z.strictObject({
  // Reject separators before trim can hide them at either end of a label.
  label: z.string().regex(/^[^\p{Zl}\p{Zp}]+$/u).pipe(text(128))
    .refine(label => !/dhc_ing_[A-Za-z0-9_-]{43}/u.test(label)),
  source_scope: source,
  expires_in_days: z.number().int().min(1).max(365).default(30),
});
export type TokenRequest = z.infer<typeof tokenRequest>;

function safeLink(value: string): boolean {
  // URL normalization can silently remove empty userinfo or repair malformed slashes.
  if (/[\p{Z}\\\p{Cc}\p{Cs}\p{Bidi_Control}\uFEFF]|%(?![a-f\d]{2})/iu.test(value)) return false;
  const match = /^https:\/\/(\[[A-Fa-f\d:.]+\]|[A-Za-z\d.-]+)(?::(\d{1,5}))?(?:[/?#]|$)/u.exec(value);
  if (!match || Number(match[2]) === 0 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.protocol !== 'https:') return false;
  const host = match[1];
  if (host.startsWith('[')) return true; // URL validated the IPv6 literal.
  return host.length <= 253 && host.toLowerCase() === url.hostname && host.split('.').every(label =>
    label.length > 0 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'));
}

const eventFields = {
  source,
  event_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:~-]+$/u),
  category: z.literal('INTEGRATION_ALERT').default('INTEGRATION_ALERT'),
};

const integrationEvent = z.strictObject({
  ...eventFields,
  // Never extend eventFields: it is also the cleartext E2EE wrapper.
  context: contextEnvelope.optional(),
  title: text(120),
  subtitle: text(120).optional(),
  body: text(500),
  thread_id: text(128).optional(),
  deep_link_url: z.string().refine(safeLink).optional(),
});

const encryptedEvent = z.strictObject({ ...eventFields, encrypted_payloads: encryptedPayloads });
export type IntegrationEvent = z.infer<typeof integrationEvent> | z.infer<typeof encryptedEvent>;
export type IntegrationAlert = Omit<z.infer<typeof integrationEvent>, 'category' | 'event_id'> & {
  alert_id: string;
  created_at: string;
};
export type EncryptedAlert = Pick<IntegrationAlert, 'alert_id' | 'source' | 'created_at'> & {
  encrypted: true;
  encrypted_payloads: z.infer<typeof encryptedPayloads>;
};

export interface IngestOptions {
  tokens: Pick<CompanionIngestTokenStore, 'mint' | 'list' | 'revoke' | 'authenticate'>;
  push: Pick<ApnsPushDispatcher, 'dispatch' | 'dispatchEncrypted'>;
  alerts: RecentAlerts;
  replies?: CompanionReplyStore;
}

export function tokenRouter(tokens: IngestOptions['tokens']): Router {
  const router = Router();
  router.post('/', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const input = tokenRequest.safeParse(req.body);
    if (!input.success) return res.status(400).json({ code: 'invalid_token_request' });
    return res.status(201).json(await tokens.mint(res.locals.companionUserId, input.data));
  });
  router.get('/', async (_req, res) => {
    res.json({ tokens: await tokens.list(res.locals.companionUserId) });
  });
  router.delete('/:token_id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.token_id);
    if (!id.success) return res.status(400).json({ code: 'invalid_token_id' });
    if (!await tokens.revoke(res.locals.companionUserId, id.data)) {
      SecurityMonitor.logSecurityEvent({
        type: 'OPERATION_FAILED', severity: 'LOW', source: 'CompanionIngest', details: 'Token revocation rejected',
      });
      return res.status(404).json({ code: 'token_not_found' });
    }
    return res.json({ revoked: true, token_id: id.data });
  });
  return router;
}

function producerAuth(options: IngestOptions, windows: CompanionAuthOptions['windows']): RequestHandler {
  return async (req, res, next) => {
    res.locals.ingest = true;
    res.set('Cache-Control', 'no-store');
    if (!secureTransport(req)) return rejectRequest(res, 400, 'https_required');
    const bearer = /^Bearer (dhc_ing_[A-Za-z0-9_-]{43})$/u.exec(req.headers.authorization ?? '');
    const principal = bearer && await options.tokens.authenticate(bearer[1]);
    if (!principal) {
      res.set('WWW-Authenticate', 'Bearer');
      return rejectRequest(res, 401, 'authentication_required');
    }
    if (!await reserveRequest(windows, principal.userId, 'companion:ingest')) {
      return rejectRequest(res, 429, 'ingest_rate_limited');
    }
    res.locals.producer = principal;
    next();
  };
}

type Devices = Pick<CompanionDeviceStore, 'list'>;

export async function activePushKeys(devices: Devices, userId: string, environment?: 'sandbox' | 'production') {
  const rows = await devices.list(userId);
  return rows.flatMap(({ device_id, apns_environment, push_encryption_key: key }) => {
    if (!key || (environment && apns_environment !== environment)) return [];
    return [{ device_id, key_id: key.key_id, alg: key.alg, public_key: key.public_key }];
  });
}

const eventJson = json({
  limit: '64kb', inflate: false,
  verify: (_req, res, buffer) => { (res as Response).locals.eventBytes = buffer.length; },
});

async function acceptEvent(options: IngestOptions, devices: Devices | undefined, res: Response, event: IntegrationEvent) {
  const { userId, sourceScope } = res.locals.producer;
  if (sourceScope !== 'generic' && sourceScope !== event.source) {
    return rejectRequest(res, 403, 'source_scope_mismatch');
  }
  const encrypted = 'encrypted_payloads' in event;
  if (encrypted && !devices) return rejectRequest(res, 503, 'companion_unavailable');
  const keys = encrypted && devices ? await activePushKeys(devices, userId) : [];
  const result = options.alerts.accept(userId, event, keys);
  if (!result) return encrypted ? rejectRequest(res, 400, 'invalid_event') : rejectRequest(res, 413, 'alert_too_large');
  if (result.push && 'encrypted' in result.push) await options.push.dispatchEncrypted(userId, result.push);
  else if (result.push) await options.push.dispatch(userId, result.push);
  res.json({ accepted: true, deduplicated: !result.push, alert_id: result.alert_id });
}

function producerReplyRoutes(router: Router, authenticate: RequestHandler, store: CompanionReplyStore) {
  router.get('/replies', authenticate, async (req, res) => {
    const query = pollQuery.safeParse(req.query);
    if (!query.success) return rejectRequest(res, 400, 'invalid_query');
    const { userId, sourceScope } = res.locals.producer;
    return res.json({ replies: await store.listPendingForProducer(userId, sourceScope, query.data.limit) });
  });
  router.post(ackPath, authenticate, json({ limit: '1kb', inflate: false }), async (req, res) => {
    const id = z.uuid().toLowerCase().safeParse(req.params.reply_id);
    if (!id.success) return rejectRequest(res, 400, 'invalid_reply_id');
    const hasBody = req.get('Transfer-Encoding') || Number(req.get('Content-Length')) > 0;
    if (hasBody && !req.is('application/json')) return rejectRequest(res, 415, 'json_required');
    if (hasBody && !ackBody.safeParse(req.body).success) return rejectRequest(res, 400, 'invalid_request');
    const { userId, sourceScope } = res.locals.producer;
    const result = await store.ack(userId, sourceScope, id.data);
    if (!result) return rejectRequest(res, 404, 'reply_not_found');
    return res.json(result);
  });
}

function registerIngestRoute(router: Router, authenticate: RequestHandler, options: IngestOptions, devices?: Devices) {
  router.post('/ingest', authenticate, (req, res, next) => {
    if (!req.is('application/json')) return rejectRequest(res, 415, 'json_required');
    next();
  }, eventJson, async (req, res) => {
    const encrypted = Object.hasOwn(req.body ?? {}, 'encrypted_payloads');
    if (!encrypted && res.locals.eventBytes > 8192) return rejectRequest(res, 413, 'request_too_large');
    const input = (encrypted ? encryptedEvent : integrationEvent).safeParse(req.body);
    if (!input.success) return rejectRequest(res, 400, 'invalid_event');
    return acceptEvent(options, devices, res, input.data);
  });
}

export function producerRouter(options: IngestOptions | undefined, windows: CompanionAuthOptions['windows'], devices?: Devices) {
  const router = Router();
  const unavailable: RequestHandler = (_req, res) => {
    res.locals.ingest = true;
    res.set('Cache-Control', 'no-store');
    rejectRequest(res, 503, 'companion_unavailable');
  };
  if (!options?.replies) {
    router.get('/replies', unavailable);
    router.post(ackPath, unavailable);
  }
  if (!options) {
    router.get('/push-keys', unavailable);
    router.post('/ingest', unavailable);
    return router;
  }
  const authenticate = producerAuth(options, windows);
  if (options.replies) producerReplyRoutes(router, authenticate, options.replies);
  if (devices) {
    router.get('/push-keys', authenticate, async (_req, res) => {
      res.json({ push_keys: await activePushKeys(devices, res.locals.producer.userId) });
    });
  } else router.get('/push-keys', unavailable);
  registerIngestRoute(router, authenticate, options, devices);
  return router;
}
