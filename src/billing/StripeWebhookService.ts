import {
  DEFAULT_STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  StripeApiError,
  verifyStripeWebhookSignature,
  type IStripeClient,
  type StripeSubscription,
} from './StripeClient.js';
import {
  extractUnmappedSubscriptionState,
  mapStripeSubscriptionToSnapshot,
  type BillingPriceCatalog,
} from './BillingConfig.js';
import type { BillingWebhookIgnoredAudit, IBillingConsoleStore } from './BillingStore.js';

export const HANDLED_STRIPE_WEBHOOK_EVENTS = new Set([
  'checkout.session.completed',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.updated',
  'customer.subscription.deleted',
] as const);

const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9]{1,200}$/;
const EVENT_TYPE_PATTERN = /^[a-z_.]{1,100}$/;
const SAFE_STRIPE_CODE_PATTERN = /^[a-z0-9_]{1,64}$/i;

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

interface ResolvedWebhookTarget {
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string;
  readonly fallbackUserId: string | null;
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

function sanitizeStripeCode(code: string | undefined): string | undefined {
  return code && SAFE_STRIPE_CODE_PATTERN.test(code) ? code : undefined;
}

/**
 * Only these Stripe statuses mean the referenced object can never be fetched:
 * 400 (invalid request), 404 (resource_missing) and 410 (gone). Every other 4xx
 * (401/403 key rotation, restricted key or WAF block, 409 conflict, 408, 429) is an
 * operator- or transient-fixable condition and must stay retryable so paid webhooks
 * are never permanently dropped.
 */
const PERMANENT_STRIPE_STATUSES: ReadonlySet<number> = new Set([400, 404, 410]);

/**
 * Classify permanent Stripe 4xx API errors so stale/missing Stripe objects stop
 * 3-day webhook retry storms, without swallowing recoverable auth/conflict failures.
 */
function classifyPermanentStripe4xx(error: unknown): BillingWebhookIgnoredAudit | null {
  if (!(error instanceof StripeApiError) || !PERMANENT_STRIPE_STATUSES.has(error.status)) {
    return null;
  }
  return {
    reason: 'stripe_permanent_4xx',
    httpStatus: error.status,
    stripeCode: sanitizeStripeCode(error.stripeCode),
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
    const validated = this.validateAndVerifyWebhook(rawBody, signatureHeader);
    if (!validated.ok) {
      return validated.response;
    }
    const { envelope, now } = validated;

    // Fast-path idempotency check to avoid unnecessary Stripe API round-trips on retries.
    // Authoritative atomic deduplication still happens inside applyStripeWebhookEvent.
    if (await this.options.store.hasWebhookEvent(envelope.id)) {
      return {
        status: 200,
        body: { received: true, status: 'duplicate' },
      };
    }

    if (!HANDLED_STRIPE_WEBHOOK_EVENTS.has(envelope.type as never)) {
      return this.recordIgnoredEvent(envelope, now);
    }

    // All handled lifecycle events require re-fetching authoritative Stripe state
    // OUTSIDE the database transaction. Fail closed if Stripe client is absent.
    const stripe = this.options.stripe;
    if (!stripe) {
      return {
        status: 503,
        body: { code: 'billing_provider_unavailable', detail: 'Stripe client is not configured.' },
      };
    }

    const fetched = await this.fetchAuthoritativeSubscription(envelope, stripe, now);
    if (!fetched.ok) {
      return fetched.response;
    }

    return this.persistVerifiedWebhook(envelope, fetched.target, fetched.subscription, fetched.fetchStartedAt);
  }

  private async fetchAuthoritativeSubscription(
    envelope: ParsedStripeEnvelope,
    stripe: IStripeClient,
    now: Date,
  ): Promise<
    | {
        readonly ok: true;
        readonly target: ResolvedWebhookTarget;
        readonly subscription: StripeSubscription;
        readonly fetchStartedAt: Date;
      }
    | { readonly ok: false; readonly response: StripeWebhookResponse }
  > {
    try {
      const target = await this.resolveWebhookTarget(envelope, stripe);
      if (!target) {
        return { ok: false, response: await this.recordIgnoredEvent(envelope, now) };
      }
      // Capture the ordering timestamp BEFORE initiating the Stripe fetch so a slow
      // earlier fetch can never stamp a newer `fetchedAt` than a faster later fetch.
      const fetchStartedAt = this.now();
      const subscription = await stripe.retrieveSubscription(target.stripeSubscriptionId);
      return { ok: true, target, subscription, fetchStartedAt };
    } catch (error) {
      const permanent4xx = classifyPermanentStripe4xx(error);
      if (permanent4xx) {
        return { ok: false, response: await this.recordIgnoredEvent(envelope, now, permanent4xx) };
      }
      throw error;
    }
  }

  private async persistVerifiedWebhook(
    envelope: ParsedStripeEnvelope,
    target: ResolvedWebhookTarget,
    authoritativeSub: StripeSubscription,
    fetchStartedAt: Date,
  ): Promise<StripeWebhookResponse> {
    const verifiedSnapshot = mapStripeSubscriptionToSnapshot(
      authoritativeSub,
      this.options.priceCatalog,
      fetchStartedAt,
    );

    const outcome = await this.options.store.applyStripeWebhookEvent(
      verifiedSnapshot
        ? {
            eventId: envelope.id,
            eventType: envelope.type,
            stripeCustomerId: authoritativeSub.customer || target.stripeCustomerId,
            fallbackUserId: target.fallbackUserId ?? authoritativeSub.metadata.userId ?? null,
            verifiedSnapshot,
            now: fetchStartedAt,
          }
        : {
            eventId: envelope.id,
            eventType: envelope.type,
            stripeCustomerId: authoritativeSub.customer || target.stripeCustomerId,
            verifiedSnapshot: null,
            unmappedSubscription: extractUnmappedSubscriptionState(authoritativeSub),
            now: fetchStartedAt,
          },
    );

    return {
      status: 200,
      body: { received: true, status: outcome },
    };
  }

  private validateAndVerifyWebhook(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
  ):
    | { readonly ok: true; readonly envelope: ParsedStripeEnvelope; readonly now: Date }
    | { readonly ok: false; readonly response: StripeWebhookResponse } {
    if (!this.options.webhookSecret || this.options.webhookSecret.trim() === '') {
      return {
        ok: false,
        response: {
          status: 503,
          body: { code: 'webhook_not_configured', detail: 'Stripe webhook secret is not configured.' },
        },
      };
    }

    if (!rawBody || !Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      return {
        ok: false,
        response: {
          status: 400,
          body: { code: 'invalid_webhook_payload', detail: 'Raw JSON webhook body is required.' },
        },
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
        ok: false,
        response: {
          status: 400,
          body: { code: 'invalid_signature', detail: 'Stripe webhook signature verification failed.' },
        },
      };
    }

    const envelope = parseStripeEnvelope(rawBody);
    if (!envelope) {
      return {
        ok: false,
        response: {
          status: 400,
          body: { code: 'invalid_webhook_payload', detail: 'Malformed Stripe event envelope.' },
        },
      };
    }

    return { ok: true, envelope, now };
  }

  private async recordIgnoredEvent(
    envelope: ParsedStripeEnvelope,
    now: Date,
    ignoredAudit?: BillingWebhookIgnoredAudit,
  ): Promise<StripeWebhookResponse> {
    const outcome = await this.options.store.applyStripeWebhookEvent({
      eventId: envelope.id,
      eventType: envelope.type,
      stripeCustomerId: null,
      verifiedSnapshot: null,
      ignoredAudit,
      now,
    });
    return { status: 200, body: { received: true, status: outcome } };
  }

  private async resolveWebhookTarget(
    envelope: ParsedStripeEnvelope,
    stripe: IStripeClient,
  ): Promise<ResolvedWebhookTarget | null> {
    let stripeCustomerId: string | null = null;
    let stripeSubscriptionId: string | null = null;
    let fallbackUserId: string | null = null;

    if (envelope.type === 'checkout.session.completed') {
      const sessionId = stringOrNestedId(envelope.dataObject.id);
      if (!sessionId?.startsWith('cs_')) return null;
      const session = await stripe.retrieveCheckoutSession(sessionId);
      stripeCustomerId = session.customer ?? null;
      stripeSubscriptionId = session.subscription ?? null;
      fallbackUserId = session.clientReferenceId ?? session.metadata?.userId ?? null;
      if (session.mode !== 'subscription') return null;
    } else if (envelope.type === 'invoice.paid' || envelope.type === 'invoice.payment_failed') {
      stripeSubscriptionId = extractInvoiceSubscriptionId(envelope.dataObject);
      stripeCustomerId = stringOrNestedId(envelope.dataObject.customer);
    } else {
      // customer.subscription.updated | customer.subscription.deleted
      stripeSubscriptionId = stringOrNestedId(envelope.dataObject.id);
      stripeCustomerId = stringOrNestedId(envelope.dataObject.customer);
    }

    if (!stripeSubscriptionId?.startsWith('sub_')) {
      return null;
    }
    return { stripeCustomerId, stripeSubscriptionId, fallbackUserId };
  }
}
