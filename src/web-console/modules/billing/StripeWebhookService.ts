import {
  DEFAULT_STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  verifyStripeWebhookSignature,
  type IStripeClient,
} from '../../../billing/StripeClient.js';
import {
  extractUnmappedSubscriptionState,
  mapStripeSubscriptionToSnapshot,
  type BillingPriceCatalog,
} from '../../../billing/BillingConfig.js';
import type { IBillingConsoleStore } from './BillingStore.js';

export const HANDLED_STRIPE_WEBHOOK_EVENTS = new Set([
  'checkout.session.completed',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.updated',
  'customer.subscription.deleted',
] as const);

const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9]{1,200}$/;
const EVENT_TYPE_PATTERN = /^[a-z_.]{1,100}$/;

export interface StripeWebhookServiceOptions {
  readonly store: IBillingConsoleStore;
  readonly stripe: IStripeClient | null;
  readonly webhookSecret: string | undefined;
  readonly priceCatalog: BillingPriceCatalog;
  readonly toleranceSeconds?: number;
  readonly now?: () => Date;
}

export interface StripeWebhookResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

interface ParsedStripeEnvelope {
  readonly id: string;
  readonly type: string;
  readonly dataObject: Record<string, unknown>;
}

function stringOrNestedId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && 'id' in value && typeof (value as { id: unknown }).id === 'string') {
    return (value as { id: string }).id;
  }
  return null;
}

function extractInvoiceSubscriptionId(obj: Record<string, unknown>): string | null {
  const direct = stringOrNestedId(obj.subscription);
  if (direct) return direct;
  const parent = obj.parent as Record<string, unknown> | undefined;
  const subDetails = parent?.subscription_details as Record<string, unknown> | undefined;
  return stringOrNestedId(subDetails?.subscription);
}

function parseStripeEnvelope(rawBody: Buffer): ParsedStripeEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id : '';
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (!EVENT_ID_PATTERN.test(id) || !EVENT_TYPE_PATTERN.test(type)) return null;
  const data = obj.data as Record<string, unknown> | undefined;
  const dataObject = data?.object;
  if (!dataObject || typeof dataObject !== 'object' || Array.isArray(dataObject)) return null;
  return {
    id,
    type,
    dataObject: dataObject as Record<string, unknown>,
  };
}

/**
 * Verifies raw-body Stripe HMAC signatures, re-fetches authoritative Stripe objects
 * outside any database transaction, and atomically records event idempotency,
 * subscription sync, entitlement reconciliation, and security audit entries.
 */
export class StripeWebhookService {
  private readonly now: () => Date;
  private readonly toleranceSeconds: number;

  constructor(private readonly options: StripeWebhookServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.toleranceSeconds = Math.min(
      DEFAULT_STRIPE_WEBHOOK_TOLERANCE_SECONDS,
      Math.max(0, Math.trunc(options.toleranceSeconds ?? DEFAULT_STRIPE_WEBHOOK_TOLERANCE_SECONDS)),
    );
  }

  async handleWebhook(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
  ): Promise<StripeWebhookResponse> {
    if (!this.options.webhookSecret || this.options.webhookSecret.trim() === '') {
      return {
        status: 503,
        body: { code: 'webhook_not_configured', detail: 'Stripe webhook secret is not configured.' },
      };
    }

    if (!rawBody || !Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      return {
        status: 400,
        body: { code: 'invalid_webhook_payload', detail: 'Raw JSON webhook body is required.' },
      };
    }

    const now = this.now();
    const verification = verifyStripeWebhookSignature(
      rawBody,
      signatureHeader,
      this.options.webhookSecret,
      {
        toleranceSeconds: this.toleranceSeconds,
        nowSeconds: Math.floor(now.getTime() / 1000),
      },
    );
    if (!verification.valid) {
      return {
        status: 400,
        body: { code: 'invalid_signature', detail: 'Stripe webhook signature verification failed.' },
      };
    }

    const envelope = parseStripeEnvelope(rawBody);
    if (!envelope) {
      return {
        status: 400,
        body: { code: 'invalid_webhook_payload', detail: 'Malformed Stripe event envelope.' },
      };
    }

    // Fast-path idempotency check to avoid unnecessary Stripe API round-trips on retries.
    // Authoritative atomic deduplication still happens inside applyStripeWebhookEvent.
    if (await this.options.store.hasWebhookEvent(envelope.id)) {
      return {
        status: 200,
        body: { received: true, status: 'duplicate' },
      };
    }

    if (!HANDLED_STRIPE_WEBHOOK_EVENTS.has(envelope.type as never)) {
      const outcome = await this.options.store.applyStripeWebhookEvent({
        eventId: envelope.id,
        eventType: envelope.type,
        stripeCustomerId: null,
        verifiedSnapshot: null,
        now,
      });
      return {
        status: 200,
        body: { received: true, status: outcome },
      };
    }

    // All handled lifecycle events require re-fetching authoritative Stripe state
    // OUTSIDE the database transaction. Fail closed if Stripe client is absent.
    if (!this.options.stripe) {
      return {
        status: 503,
        body: { code: 'billing_provider_unavailable', detail: 'Stripe client is not configured.' },
      };
    }

    let stripeCustomerId: string | null = null;
    let stripeSubscriptionId: string | null = null;
    let fallbackUserId: string | null = null;

    if (envelope.type === 'checkout.session.completed') {
      const sessionId = stringOrNestedId(envelope.dataObject.id);
      if (!sessionId || !sessionId.startsWith('cs_')) {
        const outcome = await this.options.store.applyStripeWebhookEvent({
          eventId: envelope.id,
          eventType: envelope.type,
          stripeCustomerId: null,
          verifiedSnapshot: null,
          now,
        });
        return { status: 200, body: { received: true, status: outcome } };
      }

      const session = await this.options.stripe.retrieveCheckoutSession(sessionId);
      stripeCustomerId = session.customer ?? null;
      stripeSubscriptionId = session.subscription ?? null;
      fallbackUserId = session.clientReferenceId ?? session.metadata?.userId ?? null;
      if (session.mode !== 'subscription' || !stripeSubscriptionId) {
        const outcome = await this.options.store.applyStripeWebhookEvent({
          eventId: envelope.id,
          eventType: envelope.type,
          stripeCustomerId: null,
          verifiedSnapshot: null,
          now,
        });
        return { status: 200, body: { received: true, status: outcome } };
      }
    } else if (envelope.type === 'invoice.paid' || envelope.type === 'invoice.payment_failed') {
      stripeSubscriptionId = extractInvoiceSubscriptionId(envelope.dataObject);
      stripeCustomerId = stringOrNestedId(envelope.dataObject.customer);
      if (!stripeSubscriptionId) {
        const outcome = await this.options.store.applyStripeWebhookEvent({
          eventId: envelope.id,
          eventType: envelope.type,
          stripeCustomerId: null,
          verifiedSnapshot: null,
          now,
        });
        return { status: 200, body: { received: true, status: outcome } };
      }
    } else {
      // customer.subscription.updated | customer.subscription.deleted
      stripeSubscriptionId = stringOrNestedId(envelope.dataObject.id);
      stripeCustomerId = stringOrNestedId(envelope.dataObject.customer);
    }

    if (!stripeSubscriptionId || !stripeSubscriptionId.startsWith('sub_')) {
      const outcome = await this.options.store.applyStripeWebhookEvent({
        eventId: envelope.id,
        eventType: envelope.type,
        stripeCustomerId: null,
        verifiedSnapshot: null,
        now,
      });
      return { status: 200, body: { received: true, status: outcome } };
    }

    // Capture the ordering timestamp BEFORE initiating the Stripe fetch so a slow
    // earlier fetch can never stamp a newer `fetchedAt` than a faster later fetch.
    const fetchStartedAt = this.now();
    // Re-fetch authoritative subscription directly from Stripe outside any DB transaction.
    const authoritativeSub = await this.options.stripe.retrieveSubscription(stripeSubscriptionId);
    const verifiedSnapshot = mapStripeSubscriptionToSnapshot(
      authoritativeSub,
      this.options.priceCatalog,
      fetchStartedAt,
    );

    if (!verifiedSnapshot) {
      const outcome = await this.options.store.applyStripeWebhookEvent({
        eventId: envelope.id,
        eventType: envelope.type,
        stripeCustomerId: authoritativeSub.customer || stripeCustomerId,
        verifiedSnapshot: null,
        unmappedSubscription: extractUnmappedSubscriptionState(authoritativeSub),
        now: fetchStartedAt,
      });
      return {
        status: 200,
        body: { received: true, status: outcome },
      };
    }

    const outcome = await this.options.store.applyStripeWebhookEvent({
      eventId: envelope.id,
      eventType: envelope.type,
      stripeCustomerId: authoritativeSub.customer || stripeCustomerId,
      fallbackUserId: fallbackUserId ?? authoritativeSub.metadata.userId ?? null,
      verifiedSnapshot,
      now: fetchStartedAt,
    });

    return {
      status: 200,
      body: { received: true, status: outcome },
    };
  }
}
