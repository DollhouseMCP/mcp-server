import { json, Router, type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import type { CompanionDeviceStore } from './CompanionDeviceStore.js';
import { COMPANION_MOBILE_SCOPE, COMPANION_OAUTH_CLIENT_ID } from '../../../auth/embedded-as/CompanionOAuthConstants.js';
import { createCompanionAuthMiddleware, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';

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
});

type DeviceStore = Pick<CompanionDeviceStore, 'register' | 'list' | 'revoke'>;

// Body parser and database exceptions can contain request data. Never forward them.
const deviceError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error?.type === 'entity.too.large') return res.status(413).json({ code: 'request_too_large' });
  if (error?.status === 400) return res.status(400).json({ code: 'invalid_request' });
  return res.status(503).json({ code: 'companion_unavailable' });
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
  router.use(deviceError);
  return router;
}

export function createCompanionRouter(options: CompanionAuthOptions & { devices?: DeviceStore }): Router {
  const router = Router();
  router.use(createCompanionAuthMiddleware(options));
  if (options.devices) router.use('/devices', deviceRouter(options.devices));
  else router.use('/devices', (_req, res) => res.status(503).json({ code: 'companion_unavailable' }));
  router.get('/me', (_req, res) => {
    res.json({
      user_id: res.locals.companionUserId,
      scope: COMPANION_MOBILE_SCOPE,
      client_id: COMPANION_OAUTH_CLIENT_ID,
      companion_api_version: 'v1',
    });
  });
  return router;
}
