import { Router, json, type ErrorRequestHandler, type Request } from 'express';
import { z } from 'zod';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import { env } from '../../../config/env.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { rejectRequest, reserveRequest, secureTransport, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import { challengeIdSchema, signingKeyId } from './authChallengeCrypto.js';
import { coarseLocation, type AuthChallenges } from './AuthChallenges.js';

// Reject altered protocol values to preserve signed bytes and opaque identifiers.
function canonical(value: string): boolean {
  const checked = UnicodeValidator.normalize(value);
  return checked.isValid && checked.normalizedContent === value;
}

const challengeId = challengeIdSchema.refine(canonical);
const proof = {
  device_id: z.uuid().refine(canonical), key_id: signingKeyId.refine(canonical),
  confirmation_method: z.enum(['biometric', 'passcode']).refine(canonical),
  signature: z.string().refine(canonical),
};
const approve = z.strictObject({ ...proof, number_choice: z.string().refine(canonical).optional() });
const deny = z.strictObject({ ...proof, report_unrecognized: z.boolean().optional() });
const idempotency = z.string().regex(/^[a-zA-Z0-9._~-]{1,128}$/u).refine(canonical);

export function mobileChallengeRouter(challenges: AuthChallenges): Router {
  const router = Router();
  router.param('id', (_req, res, next, id) => {
    if (!challengeId.safeParse(id).success) return rejectRequest(res, 404, 'challenge_not_found');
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
        { ...body.data, action, idempotencyKey: key.data }, res.locals.companionSub);
      res.status(result.status).json(result.body);
    });
  }
  return router;
}

// Never echo an arbitrary User-Agent or forward a client-supplied location.
function requesterSummary(rawAgent = '') {
  const agent = UnicodeValidator.normalize(rawAgent).normalizedContent;
  const browsers = [['Edg/', 'Edge'], ['Firefox/', 'Firefox'], ['Chrome/', 'Chrome'], ['Safari/', 'Safari']];
  const systems = [['iPhone', 'iOS'], ['iPad', 'iPadOS'], ['Android', 'Android'], ['Windows', 'Windows'],
    ['Macintosh', 'macOS'], ['Linux', 'Linux']];
  const browser = browsers.find(([part]) => agent.includes(part))?.[1] ?? 'Unknown client';
  const system = systems.find(([part]) => agent.includes(part))?.[1];
  return system ? browser + ' on ' + system : browser;
}

export function challengeRequester(req: Request) {
  return { summary: requesterSummary(req.get('User-Agent')), location: trustedChallengeCountry(req) };
}

export function reserveQrRequest(req: Request, windows: CompanionAuthOptions['windows'], create: boolean) {
  const ip = normalizeIp(req.ip ?? req.socket.remoteAddress ?? '');
  const scope = create ? 'companion:qr-create' : 'companion:qr-poll';
  return reserveRequest(windows, ip, scope, create ? 10 : 120);
}

// Trust for forwarding addresses alone does not guarantee that a proxy
// overwrites client-supplied geolocation headers. Require both assurances.
export function trustedChallengeCountry(req: Request): string {
  const peer = req.socket.remoteAddress;
  const trusts = req.app.get('trust proxy fn');
  if (!env.DOLLHOUSE_COMPANION_TRUST_CF_IPCOUNTRY || !peer || typeof trusts !== 'function' || !trusts(peer, 0)) {
    return 'Unknown';
  }
  const country = req.get('CF-IPCountry');
  return country?.length === 2 && canonical(country) ? coarseLocation(country) : 'Unknown';
}

export function qrLoginRouter(challenges: AuthChallenges | undefined, windows: CompanionAuthOptions['windows']): Router {
  const router = Router();
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!secureTransport(req)) return rejectRequest(res, 400, 'https_required');
    if (!challenges) return rejectRequest(res, 503, 'companion_unavailable');
    const origin = req.get('Origin');
    if (origin && (!canonical(origin) || origin !== challenges.origin)) return rejectRequest(res, 403, 'invalid_origin');
    if (!await reserveQrRequest(req, windows, req.method === 'POST')) return rejectRequest(res, 429, 'companion_rate_limited');
    next();
  });
  if (challenges) {
    router.post('/', async (req, res) => {
      const { summary, location } = challengeRequester(req);
      res.json(await challenges.createQr(summary, location));
    });
    router.get('/:id/status', async (req, res) => {
      const token = req.get('X-QR-Poll-Token');
      if (!token || !canonical(token) || !/^[A-Za-z0-9_-]{43}$/u.test(token) || !challengeId.safeParse(req.params.id).success) {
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
