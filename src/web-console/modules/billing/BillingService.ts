import type { IStripeClient } from '../../../billing/StripeClient.js';
import {
  resolveCheckoutLineItems,
  type BillingPriceCatalog,
} from '../../../billing/BillingConfig.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import type { IPortfolioElementStore } from '../../stores/IPortfolioElementStore.js';
import type { IRuntimeSessionControlStore } from '../../services/runtime/IRuntimeSessionControlStore.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandlerResult, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import {
  buildBillingSnapshotDto,
  parseCheckoutRequest,
  parsePolicyRequest,
  parsePortalRequest,
  parseRedeemRequest,
  type BillingSnapshotDto,
  type BillingUsageSnapshot,
} from './BillingDtos.js';
import {
  classifyPromoError,
  type BillingCustomerRecord,
  type IBillingConsoleStore,
} from './BillingStore.js';

const MAX_BILLING_INPUT_DEPTH = 8;

/**
 * Recursively normalize user-supplied string fields and keys via UnicodeValidator.
 * Strings that fail Unicode validation (control/zero-width/direction-override/confusable attacks)
 * evaluate to `null` so downstream DTO validators reject them cleanly instead of silently stripping characters.
 */
function normalizeBillingInput(rawBody: unknown, depth = 0): unknown {
  if (depth > MAX_BILLING_INPUT_DEPTH) {
    return null;
  }
  if (typeof rawBody === 'string') {
    const result = UnicodeValidator.normalize(rawBody);
    return result.isValid ? result.normalizedContent : null;
  }
  if (Array.isArray(rawBody)) {
    return rawBody.map(item => normalizeBillingInput(item, depth + 1));
  }
  if (rawBody !== null && typeof rawBody === 'object') {
    const normalized: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(rawBody as Record<string, unknown>)) {
      const keyResult = UnicodeValidator.normalize(key);
      if (!keyResult.isValid) {
        return null;
      }
      normalized[keyResult.normalizedContent] = normalizeBillingInput(value, depth + 1);
    }
    return normalized;
  }
  return rawBody;
}

export interface BillingServiceOptions {
  readonly store: IBillingConsoleStore;
  readonly stripe: IStripeClient | null;
  readonly priceCatalog: BillingPriceCatalog;
  readonly publicBaseUrl: string;
  readonly portalConfigurationId?: string;
  readonly portfolioStore?: IPortfolioElementStore | null;
  readonly runtimeStore?: IRuntimeSessionControlStore | null;
  readonly now?: () => Date;
}

function problemResult(status: number, code: string, title: string, detail: string): ConsoleHandlerResult {
  return {
    status,
    headers: { 'Cache-Control': 'no-store' },
    body: {
      type: 'about:blank',
      title,
      status,
      code,
      detail,
    },
  };
}

export class BillingService {
  private readonly now: () => Date;

  constructor(private readonly options: BillingServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async getBilling(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    try {
      const dto = await this.buildSnapshotForUser(userId, this.now());
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: dto,
      };
    } catch {
      return problemResult(503, 'billing_unavailable', 'Billing unavailable', 'Billing state could not be loaded.');
    }
  }

  async createCheckout(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    const parsed = parseCheckoutRequest(normalizeBillingInput(req.body), this.options.publicBaseUrl);
    if (!parsed.ok) {
      return problemResult(400, parsed.code, 'Invalid checkout request', parsed.detail);
    }
    if (!this.options.stripe) {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Stripe checkout is not configured.');
    }

    const lineItems = resolveCheckoutLineItems(
      this.options.priceCatalog,
      parsed.value.plan,
      parsed.value.interval,
      parsed.value.modules,
    );
    if (!lineItems || lineItems.length === 0) {
      return problemResult(400, 'plan_unavailable', 'Plan unavailable', 'The requested plan and interval are not configured.');
    }

    try {
      const customer = await this.ensureCustomer(userId);
      const metadata: Record<string, string> = {
        userId,
        plan: parsed.value.plan,
        interval: parsed.value.interval,
        modules: parsed.value.modules.join(','),
      };
      const session = await this.options.stripe.createCheckoutSession({
        customerId: customer.stripeCustomerId,
        lineItems,
        successUrl: parsed.value.successUrl,
        cancelUrl: parsed.value.cancelUrl,
        allowPromotionCodes: true,
        mode: 'subscription',
        clientReferenceId: userId,
        metadata,
        subscriptionMetadata: metadata,
      });

      try {
        await this.options.store.recordSecurityAuditEvent({
          eventType: 'billing.checkout.created',
          actorId: userId,
          targetId: userId,
          metadata: {
            plan: parsed.value.plan,
            interval: parsed.value.interval,
            modules: [...parsed.value.modules],
            sessionId: session.id,
          },
          occurredAt: this.now().getTime(),
        });
      } catch {
        // Checkout session was already created at Stripe; do not drop redirect on best-effort audit write.
      }

      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          url: session.url,
          sessionId: session.id,
        },
      };
    } catch {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Unable to start Stripe checkout session.');
    }
  }

  async createPortal(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    const parsed = parsePortalRequest(normalizeBillingInput(req.body), this.options.publicBaseUrl);
    if (!parsed.ok) {
      return problemResult(400, parsed.code, 'Invalid portal request', parsed.detail);
    }
    if (!this.options.stripe) {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Stripe customer portal is not configured.');
    }

    let customer: BillingCustomerRecord | null;
    try {
      customer = await this.options.store.getCustomerByUserId(userId);
    } catch {
      return problemResult(503, 'billing_unavailable', 'Billing unavailable', 'Unable to inspect billing customer state.');
    }
    if (!customer) {
      return problemResult(400, 'no_billing_customer', 'No billing customer', 'No Stripe customer exists for this account yet.');
    }

    try {
      const session = await this.options.stripe.createBillingPortalSession({
        customerId: customer.stripeCustomerId,
        returnUrl: parsed.value.returnUrl,
        configurationId: this.options.portalConfigurationId,
      });
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          url: session.url,
        },
      };
    } catch {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Unable to create Stripe billing portal session.');
    }
  }

  async redeemPromo(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    const parsed = parseRedeemRequest(normalizeBillingInput(req.body));
    if (!parsed.ok) {
      return problemResult(400, parsed.code, 'Invalid promo code', parsed.detail);
    }

    const now = this.now();
    try {
      const redeemed = await this.options.store.redeemPromoCode(userId, parsed.value.code, now);
      const billing = await this.buildSnapshotForUser(userId, now);
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          redeemed: true,
          tier: redeemed.tier,
          modules: [...redeemed.modules],
          expiresAt: redeemed.expiresAt ? redeemed.expiresAt.toISOString() : null,
          billing,
        },
      };
    } catch (error) {
      const classified = classifyPromoError(error);
      return problemResult(classified.status, classified.code, 'Promo redemption failed', classified.detail);
    }
  }

  async updatePolicy(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    const parsed = parsePolicyRequest(normalizeBillingInput(req.body));
    if (!parsed.ok) {
      return problemResult(400, parsed.code, 'Invalid billing policy', parsed.detail);
    }

    const now = this.now();
    try {
      let customer = await this.options.store.getCustomerByUserId(userId);
      if (!customer) {
        if (this.options.stripe) {
          customer = await this.ensureCustomer(userId);
        } else if (
          parsed.value.overLimitPolicy === 'human_confirm_fallback' &&
          parsed.value.monthlySpendCapCents === 0
        ) {
          return {
            status: 200,
            headers: { 'Cache-Control': 'no-store' },
            body: {
              overLimitPolicy: 'human_confirm_fallback',
              monthlySpendCapCents: 0,
            },
          };
        } else {
          return problemResult(
            400,
            'no_billing_customer',
            'No billing customer',
            'A billing customer is required to configure metered spend caps.',
          );
        }
      }

      const updated = await this.options.store.updateBillingPolicy(userId, parsed.value, now);
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: updated,
      };
    } catch {
      return problemResult(503, 'billing_unavailable', 'Billing unavailable', 'Unable to update billing policy.');
    }
  }

  private async ensureCustomer(userId: string): Promise<BillingCustomerRecord> {
    const existing = await this.options.store.getCustomerByUserId(userId);
    if (existing) return existing;
    if (!this.options.stripe) {
      throw new Error('Stripe is not configured');
    }
    const identity = await this.options.store.getUserIdentity(userId);
    const created = await this.options.stripe.createCustomer({
      email: identity?.email ?? undefined,
      name: identity?.displayName ?? identity?.username ?? undefined,
      metadata: { userId },
      idempotencyKey: `billing-customer:user:${userId}`,
    });
    return this.options.store.ensureBillingCustomerRecord(userId, created.id);
  }

  private async buildSnapshotForUser(userId: string, now: Date): Promise<BillingSnapshotDto> {
    const [snapshot, customer, usage] = await Promise.all([
      this.options.store.reconcileUser(userId, now),
      this.options.store.getCustomerByUserId(userId),
      this.collectUsage(userId, now),
    ]);
    const stripeConfigured = this.options.stripe !== null;
    const checkoutAvailable = stripeConfigured && this.options.priceCatalog.entries.length > 0;
    const portalAvailable = stripeConfigured && customer !== null;
    return buildBillingSnapshotDto({
      snapshot,
      usage,
      portalAvailable,
      checkoutAvailable,
    });
  }

  private async collectUsage(userId: string, now: Date): Promise<BillingUsageSnapshot> {
    const [elements, storageBytes, sessions, credits] = await Promise.all([
      this.countElements(userId),
      this.options.store.getUserPortfolioStorageBytes(userId),
      this.countActiveSessions(userId, now),
      this.options.store.getCurrentCreditUsage(userId, now),
    ]);
    return {
      elements,
      storageBytes,
      sessions,
      supervisionCreditsUsed: credits.creditsUsed,
      supervisionCreditsPeriodStart: credits.periodStart,
      supervisionCreditsPeriodEnd: credits.periodEnd,
    };
  }

  private async countElements(userId: string): Promise<number> {
    const store = this.options.portfolioStore;
    if (!store) return 0;
    try {
      const bound = store.bindForOperation ? await store.bindForOperation(userId) : store;
      const report = await bound.summarizeByUser(userId);
      return Array.isArray(report.items) ? report.items.length : 0;
    } catch {
      return 0;
    }
  }

  private async countActiveSessions(userId: string, now: Date): Promise<number> {
    const store = this.options.runtimeStore;
    if (!store) return 0;
    try {
      return await store.countActivePresenceByUser(userId, now);
    } catch {
      return 0;
    }
  }
}
