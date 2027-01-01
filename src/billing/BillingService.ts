import { createHash } from 'node:crypto';
import type { IStripeClient } from './StripeClient.js';
import {
  resolveCheckoutLineItems,
  type BillingPriceCatalog,
} from './BillingConfig.js';
import { getErrorCode } from '../database/db-utils.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import type { ElementStorageUsage } from '../storage/ElementStorageUsageReporter.js';
import {
  buildBillingPlanDto,
  buildBillingSnapshotDto,
  buildBillingUsageDto,
  parseCheckoutRequest,
  parsePolicyRequest,
  parsePortalRequest,
  parseRedeemRequest,
  parseWaitlistRequest,
  type BillingCheckoutRequestDto,
  type BillingPlanDto,
  type BillingPlanInput,
  type BillingSnapshotDto,
  type BillingUsageDto,
  type BillingUsageSnapshot,
} from './BillingDtos.js';
import {
  classifyPromoError,
  type BillingCustomerRecord,
  type BillingPlanDisplay,
  type BillingSubscriptionSummary,
  type IBillingConsoleStore,
} from './BillingStore.js';
import type { Snapshot } from './model.js';

const MAX_BILLING_INPUT_DEPTH = 8;
const CHECKOUT_IDEMPOTENCY_WINDOW_MS = 60_000;
const PG_UNDEFINED_TABLE = '42P01';

export interface BillingConsoleRequest {
  readonly body?: unknown;
  readonly consoleAuthentication?: { readonly userId: string };
}

export interface BillingConsoleResponse {
  readonly status: number;
  readonly headers?: { readonly 'Cache-Control'?: string };
  readonly body?: unknown;
}

export interface BillingPortfolioElementReader {
  bindForOperation?(userId: string): Promise<BillingPortfolioElementReader>;
  summarizeByUser(userId: string): Promise<{ readonly items: readonly unknown[] }>;
}

export interface BillingRuntimeSessionReader {
  countActivePresenceByUser(userId: string, now?: Date): Promise<number>;
}

export type BillingStoreProvider<T> = T | (() => T | null | undefined) | null;

export interface BillingServiceOptions {
  readonly store: IBillingConsoleStore;
  readonly stripe: IStripeClient | null;
  readonly priceCatalog: BillingPriceCatalog;
  readonly publicBaseUrl?: string;
  readonly portalConfigurationId?: string;
  readonly portfolioStore?: BillingStoreProvider<BillingPortfolioElementReader>;
  readonly runtimeStore?: BillingStoreProvider<BillingRuntimeSessionReader>;
  readonly now?: () => Date;
}

function requireAuthenticatedUserId(req: BillingConsoleRequest): string {
  const userId = req.consoleAuthentication?.userId;
  if (!userId) {
    throw new Error('Console authentication middleware has not run');
  }
  return userId;
}

function resolveOptionalStore<T>(provider: BillingStoreProvider<T> | undefined): T | null {
  if (typeof provider === 'function') {
    return (provider as () => T | null | undefined)() ?? null;
  }
  return provider ?? null;
}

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

function problemResult(status: number, code: string, title: string, detail: string): BillingConsoleResponse {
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

function buildCheckoutIdempotencyKey(
  userId: string,
  input: BillingCheckoutRequestDto,
  now: Date,
): string {
  const bucket = Math.floor(now.getTime() / CHECKOUT_IDEMPOTENCY_WINDOW_MS);
  const sortedModules = [...input.modules].sort((a, b) => a.localeCompare(b));
  const payloadHash = createHash('sha256')
    .update(JSON.stringify({
      plan: input.plan,
      interval: input.interval,
      modules: sortedModules,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
    }))
    .digest('hex')
    .slice(0, 24);
  return `billing-checkout:user:${userId}:w:${bucket}:${payloadHash}`;
}

export class BillingService {
  private readonly now: () => Date;

  constructor(private readonly options: BillingServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async getBilling(req: BillingConsoleRequest, view: 'full' | 'plan' | 'usage' = 'full'): Promise<BillingConsoleResponse> {
    const userId = requireAuthenticatedUserId(req);
    try {
      const now = this.now();
      let dto: BillingPlanDto | BillingUsageDto;
      if (view === 'plan') dto = buildBillingPlanDto(await this.collectPlan(userId, now));
      else if (view === 'usage') dto = buildBillingUsageDto(await this.collectUsage(userId, now));
      else dto = await this.buildSnapshotForUser(userId, now);
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: dto,
      };
    } catch {
      return problemResult(503, 'billing_unavailable', 'Billing unavailable', 'Billing state could not be loaded.');
    }
  }

  async createCheckout(req: BillingConsoleRequest): Promise<BillingConsoleResponse> {
    const userId = requireAuthenticatedUserId(req);
    if (!this.options.publicBaseUrl) {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Stripe checkout is not configured.');
    }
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

    const liveCheck = await this.checkLiveSubscription(userId);
    if (liveCheck) return liveCheck;

    return this.executeCheckoutSession(userId, parsed.value, lineItems);
  }

  async createPortal(req: BillingConsoleRequest): Promise<BillingConsoleResponse> {
    const userId = requireAuthenticatedUserId(req);
    if (!this.options.publicBaseUrl) {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Stripe customer portal is not configured.');
    }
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

  async redeemPromo(req: BillingConsoleRequest): Promise<BillingConsoleResponse> {
    const userId = requireAuthenticatedUserId(req);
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

  async updatePolicy(req: BillingConsoleRequest): Promise<BillingConsoleResponse> {
    const userId = requireAuthenticatedUserId(req);
    const parsed = parsePolicyRequest(normalizeBillingInput(req.body));
    if (!parsed.ok) {
      return problemResult(400, parsed.code, 'Invalid billing policy', parsed.detail);
    }

    const now = this.now();
    try {
      const customerCheck = await this.ensureCustomerForPolicyUpdate(userId, parsed.value);
      if (customerCheck) return customerCheck;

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

  async joinWaitlist(req: BillingConsoleRequest): Promise<BillingConsoleResponse> {
    const userId = requireAuthenticatedUserId(req);
    const parsed = parseWaitlistRequest(normalizeBillingInput(req.body));
    if (!parsed.ok) {
      return problemResult(400, parsed.code, 'Invalid waitlist request', parsed.detail);
    }

    const now = this.now();
    try {
      const waitlistPlans = await this.options.store.joinPlanWaitlist(userId, parsed.value.plan);
      try {
        await this.options.store.recordSecurityAuditEvent({
          eventType: 'billing.waitlist.joined',
          actorId: userId,
          targetId: userId,
          metadata: { plan: parsed.value.plan },
          occurredAt: now.getTime(),
        });
      } catch {
        // Waitlist row is already durably recorded; do not fail response on best-effort audit write.
      }
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          joined: true,
          plan: parsed.value.plan,
          waitlistPlans,
        },
      };
    } catch {
      return problemResult(503, 'billing_unavailable', 'Billing unavailable', 'Unable to join the plan waitlist right now.');
    }
  }

  private async checkLiveSubscription(userId: string): Promise<BillingConsoleResponse | null> {
    let liveSubscription: BillingSubscriptionSummary | null;
    try {
      liveSubscription = await this.options.store.findLiveSubscriptionByUserId(userId);
    } catch {
      return problemResult(503, 'billing_unavailable', 'Billing unavailable', 'Unable to inspect existing subscriptions.');
    }
    if (!liveSubscription) {
      return null;
    }
    return problemResult(
      409,
      'active_subscription_exists',
      'Conflict',
      'An active subscription already exists for this account. Use the Customer Portal (/api/v1/me/billing/portal) to manage or change your plan instead of starting a second checkout.',
    );
  }

  private async executeCheckoutSession(
    userId: string,
    checkout: BillingCheckoutRequestDto,
    lineItems: readonly { readonly price: string; readonly quantity: number }[],
  ): Promise<BillingConsoleResponse> {
    const stripe = this.options.stripe;
    if (!stripe) {
      return problemResult(503, 'billing_provider_unavailable', 'Billing provider unavailable', 'Stripe checkout is not configured.');
    }
    try {
      const now = this.now();
      const customer = await this.ensureCustomer(userId);
      const metadata: Record<string, string> = {
        userId,
        plan: checkout.plan,
        interval: checkout.interval,
        modules: checkout.modules.join(','),
      };
      const session = await stripe.createCheckoutSession({
        customerId: customer.stripeCustomerId,
        lineItems,
        successUrl: checkout.successUrl,
        cancelUrl: checkout.cancelUrl,
        allowPromotionCodes: true,
        mode: 'subscription',
        clientReferenceId: userId,
        metadata,
        subscriptionMetadata: metadata,
        idempotencyKey: buildCheckoutIdempotencyKey(userId, checkout, now),
      });
      await this.recordCheckoutAuditBestEffort(userId, checkout, session.id, now);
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

  private async recordCheckoutAuditBestEffort(
    userId: string,
    checkout: BillingCheckoutRequestDto,
    sessionId: string,
    now: Date,
  ): Promise<void> {
    try {
      await this.options.store.recordSecurityAuditEvent({
        eventType: 'billing.checkout.created',
        actorId: userId,
        targetId: userId,
        metadata: {
          plan: checkout.plan,
          interval: checkout.interval,
          modules: [...checkout.modules],
          sessionId,
        },
        occurredAt: now.getTime(),
      });
    } catch {
      // Checkout session was already created at Stripe; do not drop redirect on best-effort audit write.
    }
  }

  private async ensureCustomerForPolicyUpdate(
    userId: string,
    policy: { readonly overLimitPolicy: Snapshot['overLimitPolicy']; readonly monthlySpendCapCents: number },
  ): Promise<BillingConsoleResponse | null> {
    const customer = await this.options.store.getCustomerByUserId(userId);
    if (customer) return null;
    if (this.options.stripe) {
      await this.ensureCustomer(userId);
      return null;
    }
    if (policy.overLimitPolicy === 'human_confirm_fallback' && policy.monthlySpendCapCents === 0) {
      return {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          overLimitPolicy: 'human_confirm_fallback',
          monthlySpendCapCents: 0,
        },
      };
    }
    return problemResult(
      400,
      'no_billing_customer',
      'No billing customer',
      'A billing customer is required to configure metered spend caps.',
    );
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
    const [plan, usage] = await Promise.all([
      this.collectPlan(userId, now),
      this.collectUsage(userId, now),
    ]);
    return buildBillingSnapshotDto({ ...plan, usage });
  }

  private async collectPlan(userId: string, now: Date): Promise<BillingPlanInput> {
    const stripeConfigured = this.options.stripe !== null;
    const [snapshot, display] = await Promise.all([
      this.resolveSnapshotForUser(userId, now),
      this.collectPlanDisplay(userId),
    ]);
    return {
      snapshot,
      portalAvailable: stripeConfigured && display.hasCustomer,
      checkoutAvailable: stripeConfigured && this.options.priceCatalog.entries.length > 0,
      subscriptionStatus: display.subscriptionStatus,
      waitlistPlans: display.waitlistPlans,
    };
  }

  private async collectPlanDisplay(userId: string): Promise<BillingPlanDisplay> {
    const { store, stripe } = this.options;
    if (store.getPlanDisplay) {
      try {
        return await store.getPlanDisplay(userId);
      } catch (error) {
        // Avoid sending three more queries to an unavailable database.
        if (getErrorCode(error) !== PG_UNDEFINED_TABLE) throw error;
      }
    }

    // Older adapters or a missing optional display table must not take down
    // the plan. Keep customer lookup strict and the two badges best-effort.
    const [customer, subscription, waitlistPlans] = await Promise.all([
      stripe ? store.getCustomerByUserId(userId) : null,
      store.findLiveSubscriptionByUserId(userId).catch(() => null),
      store.listWaitlistPlansByUser(userId).catch(() => []),
    ]);
    return { hasCustomer: customer !== null, subscriptionStatus: subscription?.status ?? null, waitlistPlans };
  }

  private async resolveSnapshotForUser(userId: string, now: Date): Promise<Snapshot> {
    const fresh = await this.options.store.readFreshSnapshot(userId, now);
    if (fresh) {
      return fresh;
    }
    return this.options.store.reconcileUser(userId, now);
  }

  private async collectUsage(userId: string, now: Date): Promise<BillingUsageSnapshot> {
    const [portfolio, sessions, credits] = await Promise.all([
      this.collectPortfolioUsage(userId),
      this.countActiveSessions(userId, now),
      this.options.store.getCurrentCreditUsage(userId, now),
    ]);
    return {
      elements: portfolio.elementCount,
      storageBytes: portfolio.storageBytes,
      sessions,
      supervisionCreditsUsed: credits.creditsUsed,
      supervisionCreditsPeriodStart: credits.periodStart,
      supervisionCreditsPeriodEnd: credits.periodEnd,
    };
  }

  private async collectPortfolioUsage(userId: string): Promise<ElementStorageUsage> {
    const { store } = this.options;
    // Hosted storage already counts rows when measuring bytes. Avoid loading and
    // validating every definition, and propagate measurement failures as a 503.
    if (store.getUserPortfolioUsage) return store.getUserPortfolioUsage(userId);

    // Compatibility for stores that expose only the byte total.
    const [elementCount, storageBytes] = await Promise.all([
      this.countElements(userId),
      store.getUserPortfolioStorageBytes(userId),
    ]);
    return { elementCount, storageBytes };
  }

  private async countElements(userId: string): Promise<number> {
    const store = resolveOptionalStore(this.options.portfolioStore);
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
    const store = resolveOptionalStore(this.options.runtimeStore);
    if (!store) return 0;
    try {
      return await store.countActivePresenceByUser(userId, now);
    } catch {
      return 0;
    }
  }
}
