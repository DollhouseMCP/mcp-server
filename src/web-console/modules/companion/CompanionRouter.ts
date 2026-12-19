import { Router } from 'express';
import { COMPANION_MOBILE_SCOPE, COMPANION_OAUTH_CLIENT_ID } from '../../../auth/embedded-as/CompanionOAuthConstants.js';
import { createCompanionAuthMiddleware, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';

export function createCompanionRouter(options: CompanionAuthOptions): Router {
  const router = Router();
  router.use(createCompanionAuthMiddleware(options));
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
