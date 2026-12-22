import { json, Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { ApnsPushDispatcher } from './ApnsPushDispatcher.js';
import { rejectRequest, reserveRequest, secureTransport, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import type { CompanionIngestTokenStore } from './CompanionIngestTokenStore.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import type { RecentAlerts } from './RecentAlerts.js';

const source = z.enum(['zulip', 'agent', 'webhook', 'generic']);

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

const integrationEvent = z.strictObject({
  source,
  event_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:~-]+$/u),
  title: text(120),
  subtitle: text(120).optional(),
  body: text(500),
  thread_id: text(128).optional(),
  deep_link_url: z.string().refine(safeLink).optional(),
  category: z.literal('INTEGRATION_ALERT').default('INTEGRATION_ALERT'),
});

export type IntegrationEvent = z.infer<typeof integrationEvent>;
export type IntegrationAlert = Omit<IntegrationEvent, 'category' | 'event_id'> & {
  alert_id: string;
  created_at: string;
};

export interface IngestOptions {
  tokens: Pick<CompanionIngestTokenStore, 'mint' | 'list' | 'revoke' | 'authenticate'>;
  push: Pick<ApnsPushDispatcher, 'dispatch'>;
  alerts: RecentAlerts;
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
    if (!req.is('application/json')) return rejectRequest(res, 415, 'json_required');
    res.locals.producer = principal;
    next();
  };
}

export function ingestHandlers(options: IngestOptions, windows: CompanionAuthOptions['windows']): RequestHandler[] {
  return [producerAuth(options, windows), json({ limit: '8kb', inflate: false }), async (req, res) => {
    const input = integrationEvent.safeParse(req.body);
    if (!input.success) return rejectRequest(res, 400, 'invalid_event');
    const { userId, sourceScope } = res.locals.producer;
    if (sourceScope !== 'generic' && sourceScope !== input.data.source) {
      return rejectRequest(res, 403, 'source_scope_mismatch');
    }
    const result = options.alerts.accept(userId, input.data);
    if (!result) return rejectRequest(res, 413, 'alert_too_large');
    if (result.push) await options.push.dispatch(userId, result.push);
    res.json({ accepted: true, deduplicated: !result.push, alert_id: result.alert_id });
  }];
}
