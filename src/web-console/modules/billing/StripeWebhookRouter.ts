import { Router, raw, type ErrorRequestHandler } from 'express';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import type { StripeWebhookService } from './StripeWebhookService.js';

export const STRIPE_WEBHOOK_PATH = '/webhooks/stripe';
const STRIPE_WEBHOOK_BODY_LIMIT = '512kb';

/**
 * Validate the opaque `stripe-signature` header via UnicodeValidator without
 * rewriting tampered headers; reject any header containing disallowed Unicode.
 */
function validateSignatureHeader(header: unknown): string | undefined {
  if (typeof header !== 'string') return undefined;
  const checked = UnicodeValidator.normalize(header);
  return checked.isValid && checked.normalizedContent === header
    ? checked.normalizedContent
    : undefined;
}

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
        const signature = validateSignatureHeader(req.headers['stripe-signature']);
        // Raw request bytes MUST NOT be mutated or Unicode-normalized before HMAC verification.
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
