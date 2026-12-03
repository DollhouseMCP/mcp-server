import { Router, raw, type ErrorRequestHandler } from 'express';
import type { StripeWebhookService } from './StripeWebhookService.js';

export const STRIPE_WEBHOOK_PATH = '/webhooks/stripe';
const STRIPE_WEBHOOK_BODY_LIMIT = '512kb';

/**
 * Unauthenticated raw-body Express router for `POST /webhooks/stripe`.
 * Must be mounted BEFORE global `express.json()` so HMAC-SHA256 verification
 * hashes the exact raw bytes sent by Stripe.
 */
export function createStripeWebhookRouter(service: StripeWebhookService): Router {
  const router = Router();

  router.post(
    STRIPE_WEBHOOK_PATH,
    raw({ type: 'application/json', limit: STRIPE_WEBHOOK_BODY_LIMIT }),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const signature = typeof req.headers['stripe-signature'] === 'string'
          ? req.headers['stripe-signature']
          : undefined;
        const rawBody = Buffer.isBuffer(req.body) ? req.body : undefined;
        const result = await service.handleWebhook(rawBody, signature);
        res.status(result.status).json(result.body);
      } catch {
        res.status(500).json({ code: 'webhook_processing_failed' });
      }
    },
  );

  const errorHandler: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.set('Cache-Control', 'no-store');
    res.status(400).json({ code: 'invalid_webhook_payload' });
  };
  router.use(STRIPE_WEBHOOK_PATH, errorHandler);

  return router;
}
