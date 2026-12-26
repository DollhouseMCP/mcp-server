import { json, Router, type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import { decideGatewayApproval, findGatewayApproval, GATEWAY_PREFIX, mergedApprovals } from '../supervision/GatewayApprovals.js';
import { gatewaySessionDecision } from '../supervision/GatewayContract.js';
import type { GatewayLinks } from '../supervision/SupervisionGatewayClient.js';
import { signingKeyId, signingPublicKey } from './authChallengeCrypto.js';
import { encryptedReplyEnvelope, pushEncryptionKey } from './PushEncryption.js';
import { mobileChallengeRouter } from './AuthChallengeRouter.js';
import type { AuthChallenges } from './AuthChallenges.js';
import type { CompanionDeviceStore } from './CompanionDeviceStore.js';
import type { CompanionReplyStore, ReplyStatus } from './CompanionReplyStore.js';
import type { PostgresCompanionApprovalStore } from '../approvals/PostgresCompanionApprovalStore.js';
import { COMPANION_MOBILE_SCOPE, COMPANION_OAUTH_CLIENT_ID } from '../../../auth/embedded-as/CompanionOAuthConstants.js';
import { createCompanionAuthMiddleware, rejectRequest, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import { producerRouter, tokenRouter, type IngestOptions } from './CompanionIngestRouter.js';

const deviceText = z.string().transform(value => value.normalize('NFC').trim())
  .pipe(z.string().min(1).regex(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}]+$/u));

const deviceRegistration = z.strictObject({
  apns_token: z.string().regex(/^[a-fA-F0-9]{64,200}$/u).toLowerCase(),
  apns_environment: z.enum(['sandbox', 'production']),
  bundle_id: z.string().max(255).refine(value => {
    const parts = value.split('.');
    return parts.length >= 2 && parts.every(part =>
      /^[a-zA-Z0-9-]{1,63}$/u.test(part) && !part.startsWith('-') && !part.endsWith('-'));
  }),
  device_label: deviceText.pipe(z.string().max(128)).optional(),
  app_version: deviceText.pipe(z.string().max(64)).optional(),
  device_signing_key_id: signingKeyId.optional(),
  device_signing_public_key: signingPublicKey.optional(),
  push_encryption_key: pushEncryptionKey.optional(),
}).refine(input => !!input.device_signing_key_id === !!input.device_signing_public_key);

type DeviceStore = Pick<CompanionDeviceStore, 'register' | 'list' | 'revoke'>;

// Body parser and database exceptions can contain request data. Never forward them.
const companionError: ErrorRequestHandler = (error, _req, res, _next) => {
  res.set('Cache-Control', 'no-store');
  if (error?.type === 'entity.too.large') return rejectRequest(res, 413, 'request_too_large');
  if (error?.status === 415) return rejectRequest(res, 415, 'unsupported_encoding');
  if (error?.status === 400) return rejectRequest(res, 400, 'invalid_request');
  return rejectRequest(res, 503, 'companion_unavailable');
};

function deviceRouter(store: DeviceStore): Router {
  const router = Router();
  router.post('/', json({ limit: '4kb', inflate: false }), async (req, res) => {
    const input = deviceRegistration.safeParse(req.body);
    if (!input.success) return res.status(400).json({ code: 'invalid_device' });
    return res.json(await store.register(res.locals.companionUserId, input.data));
  });
  router.get('/', async (_req, res) => {
    res.json({ devices: await store.list(res.locals.companionUserId) });
  });
  router.delete('/:device_id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.device_id);
    if (!id.success) return res.status(400).json({ code: 'invalid_device_id' });
    if (!await store.revoke(res.locals.companionUserId, id.data)) {
      return res.status(404).json({ code: 'device_not_found' });
    }
    return res.json({ revoked: true, device_id: id.data });
  });
  return router;
}

// Keep the same explicit mobile field list even if a store returns additional columns.
function mobileReplyStatus({ reply_id, alert_id, status, created_at, acked_at }: ReplyStatus) {
  return { reply_id, alert_id, status, created_at, acked_at };
}

function replyRouter(store?: CompanionReplyStore): Router {
  const router = Router();
  if (!store) {
    router.use(['/:alert_id/reply', '/:alert_id/replies'], (_req, res) => rejectRequest(res, 503, 'companion_unavailable'));
    return router;
  }
  router.param('alert_id', (req, res, next, value) => {
    const id = z.uuid().toLowerCase().safeParse(value);
    if (!id.success) return rejectRequest(res, 400, 'invalid_alert_id');
    req.params.alert_id = id.data;
    next();
  });
  const parse = json({ limit: '8kb', inflate: false });
  router.post('/:alert_id/reply', (req, res, next) => {
    parse(req, res, error => {
      if (error?.status === 400) return rejectRequest(res, 400, 'invalid_reply');
      next(error);
    });
  }, async (req, res) => {
    const input = encryptedReplyEnvelope.safeParse(req.body);
    if (!input.success) return rejectRequest(res, 400, 'invalid_reply');
    const result = await store.submit(res.locals.companionUserId, req.params.alert_id, input.data);
    if ('code' in result) return rejectRequest(res, result.code === 'reply_conflict' ? 409 : 429, result.code);
    return res.status(202).json({ accepted: true, deduplicated: result.deduplicated, ...mobileReplyStatus(result) });
  });
  router.get('/:alert_id/replies', async (req, res) => {
    const rows = await store.listForAlert(res.locals.companionUserId, req.params.alert_id);
    return res.json({ replies: rows.map(mobileReplyStatus) });
  });
  return router;
}

type ApprovalStore = Pick<PostgresCompanionApprovalStore, 'listPendingAcrossSessions' | 'find' | 'decide'>;
const listQuery = z.strictObject({
  status: z.literal('pending').default('pending'),
  limit: z.string().regex(/^(?:[1-9]\d?|100)$/u).transform(Number).default(50),
});
const approveBody = z.strictObject({
  scope: z.enum(['once', 'session', 'input_session']).optional(),
  confirmation_method: z.enum(['biometric', 'passcode']).optional(),
});
const denyBody = z.strictObject({}).transform((): z.infer<typeof approveBody> => ({}));
const gatewayApprove = gatewaySessionDecision.extend({ confirmation_method: approveBody.shape.confirmation_method });
const gatewayDeny = gatewaySessionDecision.omit({ scope: true });
const localJson = json({ limit: '1kb', inflate: false });
// Leave room for up to 512 JSON-escaped characters in the gateway reason.
const gatewayJson = json({ limit: '4kb', inflate: false });
const keySchema = z.string().regex(/^[a-zA-Z0-9._~-]{1,128}$/u);
const detailPath = '/sessions/:session_id/approvals/:approval_id';

function approvalRouter(store: ApprovalStore, links?: GatewayLinks): Router {
  const router = Router();
  router.get('/approvals', async (req, res) => {
    const query = listQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ code: 'invalid_query' });
    const userId = res.locals.companionUserId;
    const local = await store.listPendingAcrossSessions(userId, query.data.limit);
    return res.json(await mergedApprovals(local, links?.get(userId), undefined, query.data.limit));
  });
  router.get(detailPath, async (req, res) => {
    const userId = res.locals.companionUserId;
    const { session_id: sessionId, approval_id: approvalId } = req.params;
    const dto = approvalId.startsWith(GATEWAY_PREFIX)
      ? await findGatewayApproval(links?.get(userId), sessionId, approvalId)
      : await store.find({ userId, sessionId, approvalId });
    return dto ? res.json(dto) : res.status(404).json({ code: 'approval_not_found' });
  });
  for (const action of ['approve', 'deny'] as const) {
    router.post(`${detailPath}/${action}`, (req, res, next) => {
      const parse = req.params.approval_id.startsWith(GATEWAY_PREFIX) ? gatewayJson : localJson;
      return parse(req, res, next);
    }, async (req, res) => {
      const key = keySchema.safeParse(req.get('Idempotency-Key'));
      if (!key.success) return res.status(400).json({ code: 'invalid_idempotency_key' });
      const hasBody = req.get('Transfer-Encoding') || Number(req.get('Content-Length')) > 0;
      if (hasBody && !req.is('application/json')) return res.status(400).json({ code: 'invalid_request' });
      const userId = res.locals.companionUserId;
      if (req.params.approval_id.startsWith(GATEWAY_PREFIX)) {
        const input = (action === 'approve' ? gatewayApprove : gatewayDeny).safeParse(req.body ?? {});
        if (!input.success) return res.status(400).json({ code: 'invalid_request' });
        const gateway = await decideGatewayApproval(links?.get(userId), {
          userId, sessionId: req.params.session_id, approvalId: req.params.approval_id, action, source: 'companion',
          reason: input.data.reason,
        });
        return res.status(gateway.status).json(gateway.body);
      }
      const body = (action === 'approve' ? approveBody : denyBody).safeParse(req.body ?? {});
      if (!body.success) return res.status(400).json({ code: 'invalid_request' });
      const { scope, confirmation_method: confirmationMethod } = body.data;
      const result = await store.decide({ userId, sessionId: req.params.session_id,
        approvalId: req.params.approval_id, key: key.data, decision: action === 'approve' ? 'approved' : 'denied',
        scope, confirmationMethod });
      return res.status(result.status).json(result.body);
    });
  }
  return router;
}

export function createCompanionRouter(options: CompanionAuthOptions & {
  devices?: DeviceStore; approvals?: ApprovalStore; ingest?: IngestOptions;
  replies?: CompanionReplyStore;
  challenges?: AuthChallenges;
  gatewayLinks?: GatewayLinks;
}): Router {
  const router = Router();
  const replies = options.replies ?? options.ingest?.replies;
  const ingest = options.ingest && { ...options.ingest, replies };
  router.use('/events', producerRouter(ingest, options.windows, options.devices));
  router.use(createCompanionAuthMiddleware(options));
  router.use('/alerts', replyRouter(replies));
  if (options.challenges) router.use('/auth-challenges', mobileChallengeRouter(options.challenges));
  else router.use('/auth-challenges', (_req, res) => rejectRequest(res, 503, 'companion_unavailable'));
  if (ingest) {
    router.use('/ingest-tokens', tokenRouter(ingest.tokens));
    router.get('/alerts', (_req, res) => res.json({ alerts: ingest.alerts.list(res.locals.companionUserId) }));
  } else router.use(['/ingest-tokens', '/alerts'], (_req, res) => rejectRequest(res, 503, 'companion_unavailable'));
  if (options.devices) router.use('/devices', deviceRouter(options.devices));
  else router.use('/devices', (_req, res) => res.status(503).json({ code: 'companion_unavailable' }));
  if (options.approvals) router.use(approvalRouter(options.approvals, options.gatewayLinks));
  else router.use(['/approvals', detailPath], (_req, res) => res.status(503).json({ code: 'companion_unavailable' }));
  router.get('/me', (_req, res) => {
    res.json({
      user_id: res.locals.companionUserId,
      scope: COMPANION_MOBILE_SCOPE,
      client_id: COMPANION_OAUTH_CLIENT_ID,
      companion_api_version: 'v1',
    });
  });
  router.use(companionError);
  return router;
}
