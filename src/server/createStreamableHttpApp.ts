import express, { type Express, type Router } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { hostHeaderValidation, localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { logger } from '../utils/logger.js';
import { invitationAdminBodyBoundary } from './invitationAdminBodyBoundary.js';

/** Internal mount seam only; bootstrap must validate the complete deployment first. */
export interface OnboardingHttpRouters {
  readonly claimPageRouter: Router;
  readonly apiRouter: Router;
}

/** Preserve the SDK default app; opt-in routes must own their bodies before JSON parsing. */
export function createStreamableHttpApp(options: {
  readonly host: string;
  readonly allowedHosts?: string[];
  readonly onboarding?: OnboardingHttpRouters;
  readonly selfSignupRouter?: Router;
  readonly hostedHookRouter?: Router;
  readonly billingWebhookRouter?: Router;
}): Express {
  if (!options.onboarding && !options.selfSignupRouter && !options.hostedHookRouter && !options.billingWebhookRouter) {
    return createMcpExpressApp(options);
  }
  const app = express();
  // SDK 1.27 host-selection parity, using its exported validators directly.
  // Its app factory installs express.json() first, so it cannot host these routes.
  if (options.allowedHosts) app.use(hostHeaderValidation(options.allowedHosts));
  else if (['127.0.0.1', 'localhost', '::1'].includes(options.host)) app.use(localhostHostValidation());
  else if (options.host === '0.0.0.0' || options.host === '::') {
    logger.warn('Server is binding to all interfaces without DNS rebinding protection; configure allowedHosts or authentication.');
  }
  if (options.onboarding) {
    app.get('/auth/onboarding/invitation', options.onboarding.claimPageRouter);
    app.use('/auth/onboarding', options.onboarding.apiRouter);
    app.use('/api/v1/admin/accounts/invitations', ...invitationAdminBodyBoundary());
  }
  // Self-serve public signup owns its bounded body parser and Turnstile CSP.
  if (options.selfSignupRouter) {
    app.use('/signup', options.selfSignupRouter);
  }
  // Hooks own their size limit and fixed JSON parse-error response. The SDK's
  // earlier generic parser must never handle raw native tool_input errors.
  if (options.hostedHookRouter) app.use(options.hostedHookRouter);
  // Stripe webhooks require exact raw request body bytes for HMAC-SHA256 verification
  // before global express.json() consumes and re-serializes the stream.
  if (options.billingWebhookRouter) app.use(options.billingWebhookRouter);
  app.use(express.json());
  return app;
}
