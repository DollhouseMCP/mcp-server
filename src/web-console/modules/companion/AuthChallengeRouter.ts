import { Router, json, type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import { rejectRequest, reserveRequest, secureTransport, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import { challengeIdSchema, signingKeyId } from './authChallengeCrypto.js';
import type { AuthChallenges } from './AuthChallenges.js';

const proof = {
  device_id: z.uuid(), key_id: signingKeyId, confirmation_method: z.enum(['biometric', 'passcode']),
  signature: z.string(),
};
const approve = z.strictObject({ ...proof, number_choice: z.string().optional() });
const deny = z.strictObject({ ...proof, report_unrecognized: z.boolean().optional() });
const idempotency = z.string().regex(/^[a-zA-Z0-9._~-]{1,128}$/u);

export function mobileChallengeRouter(challenges: AuthChallenges): Router {
  const router = Router();
  router.param('id', (_req, res, next, id) => {
    if (!challengeIdSchema.safeParse(id).success) return rejectRequest(res, 404, 'challenge_not_found');
    next();
  });
  router.get('/:id', async (req, res) => {
    const result = await challenges.inspect(res.locals.companionUserId, req.params.id);
    res.status(result.status).json(result.body);
  });
  for (const action of ['approve', 'deny'] as const) {
    router.post(`/:id/${action}`, json({ limit: '2kb', inflate: false }), async (req, res) => {
      const key = idempotency.safeParse(req.get('Idempotency-Key'));
      const body = (action === 'approve' ? approve : deny).safeParse(req.body);
      if (!key.success || !body.success) return rejectRequest(res, 400, 'invalid_request');
      const result = await challenges.decide(res.locals.companionUserId, req.params.id,
        { ...body.data, action, idempotencyKey: key.data });
      res.status(result.status).json(result.body);
    });
  }
  return router;
}

// Never echo an arbitrary User-Agent or forward a client-supplied location.
function requesterSummary(agent = '') {
  const browsers = [['Edg/', 'Edge'], ['Firefox/', 'Firefox'], ['Chrome/', 'Chrome'], ['Safari/', 'Safari']];
  const systems = [['iPhone', 'iOS'], ['iPad', 'iPadOS'], ['Android', 'Android'], ['Windows', 'Windows'],
    ['Macintosh', 'macOS'], ['Linux', 'Linux']];
  const browser = browsers.find(([part]) => agent.includes(part))?.[1] ?? 'Unknown client';
  const system = systems.find(([part]) => agent.includes(part))?.[1];
  return system ? browser + ' on ' + system : browser;
}

export function qrLoginRouter(challenges: AuthChallenges | undefined, windows: CompanionAuthOptions['windows']): Router {
  const router = Router();
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!secureTransport(req)) return rejectRequest(res, 400, 'https_required');
    if (!challenges) return rejectRequest(res, 503, 'companion_unavailable');
    if (req.get('Origin') && req.get('Origin') !== challenges.origin) return rejectRequest(res, 403, 'invalid_origin');
    const ip = normalizeIp(req.ip ?? req.socket.remoteAddress ?? '');
    const create = req.method === 'POST';
    const scope = create ? 'companion:qr-create' : 'companion:qr-poll';
    if (!await reserveRequest(windows, ip, scope, create ? 10 : 120)) return rejectRequest(res, 429, 'companion_rate_limited');
    next();
  });
  if (challenges) {
    router.post('/', async (req, res) => {
      res.json(await challenges.createQr(requesterSummary(req.get('User-Agent'))));
    });
    router.get('/:id/status', async (req, res) => {
      const token = req.get('X-QR-Poll-Token');
      if (!token || !/^[A-Za-z0-9_-]{43}$/u.test(token) || !challengeIdSchema.safeParse(req.params.id).success) {
        return rejectRequest(res, 403, 'invalid_poll_token');
      }
      const result = await challenges.poll(req.params.id, token);
      res.status(result.status).json(result.body);
    });
  }
  const unavailable: ErrorRequestHandler = (_error, _req, res, _next) => rejectRequest(res, 503, 'companion_unavailable');
  router.use(unavailable);
  return router;
}
