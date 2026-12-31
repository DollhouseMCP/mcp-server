import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {
  deriveSnapshot,
  principalKey,
  snapshotExpired,
  type Grant,
  type Module,
  type Snapshot,
  type Tier,
  isLiveSubscriptionStatus,
} from '../../../../src/billing/model.js';
import { assertCatalogCurrency } from '../../../../src/billing/BillingStore.js';
import { PromoRateLimiter } from '../../../../src/billing/PromoRateLimiter.js';
import { hashPromoCode } from '../../../../src/billing/PostgresBilling.js';
import {
  DEFAULT_BILLING_PLAN_CATALOG,
  parseStripePriceMapFromJson,
} from '../../../../src/billing/BillingConfig.js';
import {
  StripeApiError,
  StripeClient,
  createCancelActiveSubscriptionsForUser,
  signStripeWebhookPayload,
  type IStripeClient,
  type StripeSubscription,
} from '../../../../src/billing/StripeClient.js';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { createStreamableHttpApp } from '../../../../src/server/createStreamableHttpApp.js';
import { assembleSecuredConsoleRouter } from '../../../../src/web-console/platform/ConsoleSecuredRouterAssembler.js';
import { ConsoleModuleRegistry } from '../../../../src/web-console/platform/ConsoleModuleRegistry.js';
import { createConsoleMetaModule } from '../../../../src/web-console/modules/console-meta/ConsoleMetaModule.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';
import { InMemoryAdminAuditWriter } from '../../../../src/web-console/audit/InMemoryAdminAuditWriter.js';
import { InMemoryConsoleIdentityResolver } from '../../../../src/web-console/identity/InMemoryConsoleIdentityResolver.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import { InMemoryIdempotencyStore } from '../../../../src/web-console/stores/InMemoryIdempotencyStore.js';
import { InMemoryRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import { InMemoryConsoleAccountAdminStore } from '../../../../src/web-console/stores/InMemoryConsoleAccountAdminStore.js';
import { InMemoryConsoleAccountAllowlistStore } from '../../../../src/web-console/stores/InMemoryConsoleAccountAllowlistStore.js';
import { InMemoryConsoleSecurityInvalidationStore } from '../../../../src/web-console/services/invalidation/InMemoryConsoleSecurityInvalidationStore.js';
import { InMemoryAccountAdminMutationTransactionRunner } from '../../../../src/web-console/modules/account-admin/AccountAdminMutationTransaction.js';
import { AccountAdminDeletionService, type AccountDeletionBillingOptions } from '../../../../src/web-console/modules/account-admin/AccountAdminDeletionService.js';
import type { ConsoleRequest, ConsoleRouteDefinition } from '../../../../src/web-console/platform/ConsolePlatformTypes.js';
import { env } from '../../../../src/config/env.js';
import { createBillingConsoleModule } from '../../../../src/web-console/modules/billing/BillingConsoleModule.js';
import { createStripeWebhookRouter } from '../../../../src/web-console/modules/billing/StripeWebhookRouter.js';
import { StripeWebhookService } from '../../../../src/web-console/modules/billing/StripeWebhookService.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { elements } from '../../../../src/database/schema/elements.js';
import {
  normalizeWaitlistPlans,
  type WaitlistPlan,
} from '../../../../src/billing/BillingDtos.js';
import {
  LIVE_CHECKOUT_BLOCKING_STATUSES,
  PostgresBillingConsoleStore,
  type BillingCustomerRecord,
  type BillingPromoRedemptionResult,
  type BillingSubscriptionSummary,
  type BillingWebhookApplyInput,
  type IBillingConsoleStore,
} from '../../../../src/web-console/modules/billing/BillingStore.js';
import type { VerifiedSubscriptionSnapshot } from '../../../../src/billing/SubscriptionSync.js';

const CONSOLE_ORIGIN = 'https://console.example.test';
const WEBHOOK_SECRET = 'whsec_test_billing_module_secret';

class FakeBillingConsoleStore implements IBillingConsoleStore {
  readonly customersByUser = new Map<string, BillingCustomerRecord>();
  readonly customersByStripe = new Map<string, BillingCustomerRecord>();
  readonly subscriptions = new Map<string, VerifiedSubscriptionSnapshot>();
  readonly subscriptionCustomers = new Map<string, string>();
  readonly snapshotCache = new Map<string, { snapshot: Snapshot; dirty: boolean }>();
  readonly webhookEvents = new Map<string, { type: string; status: 'processed' | 'ignored' }>();
  readonly auditEvents: { eventType: string; actorId?: string; targetId?: string; metadata: Record<string, unknown> }[] = [];
  readonly promoInventory = new Map<string, {
    tier: Tier;
    modules: Module[];
    expiresAt: Date | null;
    durationDays: number | null;
    active: boolean;
    maxRedemptions: number | null;
    redemptionsCount: number;
    redeemedBy: Set<string>;
  }>();
  readonly promoGrantsByUser = new Map<string, Grant[]>();
  readonly waitlistByUser = new Map<string, Set<WaitlistPlan>>();
  storageBytes = 42_000;
  creditsUsed = 0;
  reconcileCalls = 0;

  constructor(private readonly limiter: PromoRateLimiter) {}

  invalidateSnapshot(userId: string): void {
    const existing = this.snapshotCache.get(userId);
    if (existing) {
      this.snapshotCache.set(userId, { ...existing, dirty: true });
    }
  }

  seedSubscription(stripeCustomerId: string, snapshot: VerifiedSubscriptionSnapshot): void {
    this.subscriptions.set(snapshot.subscription.stripeSubscriptionId, snapshot);
    this.subscriptionCustomers.set(snapshot.subscription.stripeSubscriptionId, stripeCustomerId);
    const customer = this.customersByStripe.get(stripeCustomerId);
    if (customer?.userId) {
      this.invalidateSnapshot(customer.userId);
    }
  }

  addPromo(
    rawCode: string,
    spec: {
      tier: Tier;
      modules: Module[];
      expiresAt?: Date | null;
      durationDays?: number | null;
      active?: boolean;
      maxRedemptions?: number | null;
    },
  ): void {
    this.promoInventory.set(hashPromoCode(rawCode), {
      tier: spec.tier,
      modules: spec.modules,
      expiresAt: spec.expiresAt ?? null,
      durationDays: spec.durationDays ?? 30,
      active: spec.active ?? true,
      maxRedemptions: spec.maxRedemptions ?? null,
      redemptionsCount: 0,
      redeemedBy: new Set(),
    });
  }

  async readFreshSnapshot(userId: string, now = new Date()): Promise<Snapshot | null> {
    const cached = this.snapshotCache.get(userId);
    if (!cached || cached.dirty || snapshotExpired(cached.snapshot.modules, now)) {
      return null;
    }
    return cached.snapshot;
  }

  async reconcileUser(userId: string, now = new Date()): Promise<Snapshot> {
    this.reconcileCalls += 1;
    const customer = this.customersByUser.get(userId);
    const grants: Grant[] = [...(this.promoGrantsByUser.get(userId) ?? [])];
    if (customer) {
      for (const snap of this.subscriptions.values()) {
        if (this.subscriptionCustomers.get(snap.subscription.stripeSubscriptionId) === customer.stripeCustomerId) {
          const live = isLiveSubscriptionStatus(snap.subscription.status);
          for (const item of snap.items) {
            grants.push({
              id: item.stripeItemId,
              tier: snap.subscription.tier,
              modules: [item.module],
              source: snap.subscription.status === 'trialing' ? 'trial' : 'subscription',
              activeUntil: snap.subscription.currentPeriodEnd ?? null,
              endedAt: live ? null : snap.fetchedAt,
            });
          }
        }
      }
    }
    const budget = customer
      ? {
          overLimitPolicy: customer.overLimitPolicy,
          monthlySpendCapCents: customer.monthlySpendCapCents,
          monthlySpendCapCurrency: customer.monthlySpendCapCurrency,
        }
      : undefined;
    const snapshot = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, grants, [], now, budget);
    this.snapshotCache.set(userId, { snapshot, dirty: false });
    return snapshot;
  }

  async findLiveSubscriptionByUserId(userId: string): Promise<BillingSubscriptionSummary | null> {
    const customer = this.customersByUser.get(userId);
    if (!customer) return null;
    for (const [subId, snap] of this.subscriptions.entries()) {
      if (
        this.subscriptionCustomers.get(subId) === customer.stripeCustomerId &&
        (LIVE_CHECKOUT_BLOCKING_STATUSES as readonly string[]).includes(snap.subscription.status)
      ) {
        return {
          stripeSubscriptionId: subId,
          status: snap.subscription.status,
        };
      }
    }
    return null;
  }

  async getCustomerByUserId(userId: string): Promise<BillingCustomerRecord | null> {
    return this.customersByUser.get(userId) ?? null;
  }

  async getCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomerRecord | null> {
    return this.customersByStripe.get(stripeCustomerId) ?? null;
  }

  async getUserIdentity(userId: string) {
    return { id: userId, email: 'member@example.test', displayName: 'Test Member', username: 'member' };
  }

  async ensureBillingCustomerRecord(userId: string, stripeCustomerId: string): Promise<BillingCustomerRecord> {
    const existing = this.customersByUser.get(userId);
    if (existing) return existing;
    const record: BillingCustomerRecord = {
      id: randomUUID(),
      userId,
      orgId: null,
      stripeCustomerId,
      overLimitPolicy: 'human_confirm_fallback',
      monthlySpendCapCents: 0,
      monthlySpendCapCurrency: 'usd',
    };
    this.customersByUser.set(userId, record);
    this.customersByStripe.set(stripeCustomerId, record);
    return record;
  }

  async updateBillingPolicy(
    userId: string,
    policy: { readonly overLimitPolicy: Snapshot['overLimitPolicy']; readonly monthlySpendCapCents: number },
  ) {
    const existing = this.customersByUser.get(userId);
    if (!existing) throw new Error('Billing customer unavailable');
    const updated: BillingCustomerRecord = {
      ...existing,
      overLimitPolicy: policy.overLimitPolicy,
      monthlySpendCapCents: policy.monthlySpendCapCents,
    };
    this.customersByUser.set(userId, updated);
    this.customersByStripe.set(updated.stripeCustomerId, updated);
    this.invalidateSnapshot(userId);
    this.auditEvents.push({
      eventType: 'billing.policy.updated',
      actorId: userId,
      targetId: userId,
      metadata: { ...policy },
    });
    return policy;
  }

  async redeemPromoCode(userId: string, code: string, now = new Date()): Promise<BillingPromoRedemptionResult> {
    if (!await this.limiter.consume(principalKey({ userId }))) {
      throw new Error('Promo redemption rate limited');
    }
    const digest = hashPromoCode(code);
    const promo = this.promoInventory.get(digest);
    const pgErr = (pgCode: string, message: string) => Object.assign(new Error(message), { code: pgCode });
    if (!promo) throw pgErr('PB001', 'promo unavailable');
    if (promo.redeemedBy.has(userId)) throw pgErr('PB002', 'promo already redeemed');
    if (!promo.active) throw pgErr('PB003', 'promo inactive');
    if (promo.expiresAt && promo.expiresAt <= now) throw pgErr('PB004', 'promo expired');
    if (promo.maxRedemptions !== null && promo.redemptionsCount >= promo.maxRedemptions) {
      throw pgErr('PB005', 'promo exhausted');
    }

    promo.redeemedBy.add(userId);
    promo.redemptionsCount += 1;
    const grantExpiresAt = promo.durationDays === null
      ? null
      : new Date(now.getTime() + promo.durationDays * 86_400_000);
    const redemptionId = randomUUID();
    const list = this.promoGrantsByUser.get(userId) ?? [];
    list.push({
      id: redemptionId,
      tier: promo.tier,
      modules: promo.modules,
      source: 'promo',
      activeUntil: grantExpiresAt,
    });
    this.promoGrantsByUser.set(userId, list);
    this.invalidateSnapshot(userId);
    this.auditEvents.push({
      eventType: 'billing.promo.redeemed',
      actorId: userId,
      targetId: userId,
      metadata: { redemptionId, grantedTier: promo.tier, grantedModules: promo.modules },
    });
    return {
      redemptionId,
      tier: promo.tier,
      modules: promo.modules,
      expiresAt: grantExpiresAt,
    };
  }

  async getCurrentCreditUsage(_userId: string, now = new Date()) {
    return {
      creditsUsed: this.creditsUsed,
      periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    };
  }

  async getUserPortfolioStorageBytes(): Promise<number> {
    return this.storageBytes;
  }

  async listWaitlistPlansByUser(userId: string): Promise<readonly WaitlistPlan[]> {
    return normalizeWaitlistPlans([...(this.waitlistByUser.get(userId) ?? [])]);
  }

  async joinPlanWaitlist(userId: string, plan: WaitlistPlan): Promise<readonly WaitlistPlan[]> {
    let set = this.waitlistByUser.get(userId);
    if (!set) {
      set = new Set<WaitlistPlan>();
      this.waitlistByUser.set(userId, set);
    }
    set.add(plan);
    return normalizeWaitlistPlans([...set]);
  }

  async recordSecurityAuditEvent(event: {
    readonly eventType: string;
    readonly actorId?: string;
    readonly targetId?: string;
    readonly metadata: Record<string, unknown>;
  }): Promise<void> {
    this.auditEvents.push(event);
  }

  async hasWebhookEvent(stripeEventId: string): Promise<boolean> {
    return this.webhookEvents.has(stripeEventId);
  }

  async applyStripeWebhookEvent(input: BillingWebhookApplyInput): Promise<'duplicate' | 'processed' | 'ignored'> {
    if (this.webhookEvents.has(input.eventId)) {
      return 'duplicate';
    }
    const projection = input.verifiedSnapshot?.subscription ?? input.unmappedSubscription;
    if (projection) {
      assertCatalogCurrency(projection.currency, DEFAULT_BILLING_PLAN_CATALOG.currency);
    }
    if (input.ignoredAudit) {
      this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'ignored' });
      this.auditEvents.push({
        eventType: 'billing.webhook.ignored',
        actorId: 'stripe:webhook',
        metadata: {
          stripeEventId: input.eventId,
          stripeEventType: input.eventType,
          reason: input.ignoredAudit.reason,
          httpStatus: input.ignoredAudit.httpStatus,
          ...(input.ignoredAudit.stripeCode ? { stripeCode: input.ignoredAudit.stripeCode } : {}),
        },
      });
      return 'ignored';
    }
    if (!input.stripeCustomerId) {
      this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'ignored' });
      return 'ignored';
    }
    if (!input.verifiedSnapshot) {
      if (!input.unmappedSubscription) {
        this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'ignored' });
        return 'ignored';
      }
      const customer = this.customersByStripe.get(input.stripeCustomerId);
      const existingSub = this.subscriptions.get(input.unmappedSubscription.stripeSubscriptionId);
      if (!customer || !existingSub) {
        this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'ignored' });
        return 'ignored';
      }
      const isStale = input.now < existingSub.fetchedAt;
      if (!isStale) {
        this.seedSubscription(input.stripeCustomerId, {
          subscription: {
            ...existingSub.subscription,
            status: input.unmappedSubscription.status,
            currentPeriodStart: input.unmappedSubscription.currentPeriodStart,
            currentPeriodEnd: input.unmappedSubscription.currentPeriodEnd,
            cancelAtPeriodEnd: input.unmappedSubscription.cancelAtPeriodEnd,
            stripeUpdatedAt: null,
          },
          items: [],
          fetchedAt: input.now,
        });
      }
      this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'processed' });
      this.auditEvents.push({
        eventType: 'billing.webhook.processed',
        actorId: 'stripe:webhook',
        targetId: customer.userId ?? undefined,
        metadata: {
          stripeEventId: input.eventId,
          stripeEventType: input.eventType,
          stripeSubscriptionId: existingSub.subscription.stripeSubscriptionId,
          subscriptionStatus: input.unmappedSubscription.status,
          tier: existingSub.subscription.tier,
          unmappedPricesCleared: true,
          syncOutcome: isStale ? 'stale' : 'applied',
        },
      });
      return 'processed';
    }
    let customer = this.customersByStripe.get(input.stripeCustomerId);
    if (!customer && input.fallbackUserId) {
      customer = await this.ensureBillingCustomerRecord(input.fallbackUserId, input.stripeCustomerId);
    }
    if (!customer) {
      this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'ignored' });
      return 'ignored';
    }
    const existingSub = this.subscriptions.get(input.verifiedSnapshot.subscription.stripeSubscriptionId);
    const isStale = Boolean(existingSub && input.verifiedSnapshot.fetchedAt < existingSub.fetchedAt);
    if (!isStale) {
      this.seedSubscription(input.stripeCustomerId, input.verifiedSnapshot);
    }
    this.webhookEvents.set(input.eventId, { type: input.eventType, status: 'processed' });
    this.auditEvents.push({
      eventType: 'billing.webhook.processed',
      actorId: 'stripe:webhook',
      targetId: customer.userId ?? undefined,
      metadata: {
        stripeEventId: input.eventId,
        stripeEventType: input.eventType,
        stripeSubscriptionId: input.verifiedSnapshot.subscription.stripeSubscriptionId,
        subscriptionStatus: input.verifiedSnapshot.subscription.status,
        tier: input.verifiedSnapshot.subscription.tier,
        syncOutcome: isStale ? 'stale' : 'applied',
      },
    });
    return 'processed';
  }
}

function createMockStripeClient(): jest.Mocked<IStripeClient> {
  return {
    createCustomer: jest.fn<IStripeClient['createCustomer']>().mockResolvedValue({
      id: 'cus_created_1',
      email: 'member@example.test',
    }),
    createCheckoutSession: jest.fn<IStripeClient['createCheckoutSession']>().mockResolvedValue({
      id: 'cs_live_123',
      url: 'https://checkout.stripe.com/c/pay/cs_live_123',
      mode: 'subscription',
    }),
    createBillingPortalSession: jest.fn<IStripeClient['createBillingPortalSession']>().mockResolvedValue({
      id: 'bps_live_123',
      url: 'https://billing.stripe.com/p/session/bps_live_123',
    }),
    retrieveSubscription: jest.fn<IStripeClient['retrieveSubscription']>(),
    retrieveCheckoutSession: jest.fn<IStripeClient['retrieveCheckoutSession']>(),
    listActiveSubscriptions: jest.fn<IStripeClient['listActiveSubscriptions']>().mockResolvedValue([]),
    cancelSubscription: jest.fn<IStripeClient['cancelSubscription']>().mockResolvedValue(null),
    deleteCustomer: jest.fn<IStripeClient['deleteCustomer']>().mockResolvedValue(undefined),
    cancelAndDelete: jest.fn<IStripeClient['cancelAndDelete']>().mockResolvedValue(undefined),
  };
}

describe('Billing Console Module & Stripe Webhooks (#3380)', () => {
  const userId = randomUUID();
  const opaque = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 11));
  const priceCatalog = parseStripePriceMapFromJson(JSON.stringify({
    'pro:month:dollhouse': 'price_pro_dh_m',
    'pro:month:gateway': 'price_pro_gw_m',
    'pro:year:dollhouse': 'price_pro_dh_y',
    'team:month:dollhouse': 'price_team_dh_m',
  }));
  const fixedNow = new Date('2026-12-03T12:00:00.000Z');
  let clockMs = fixedNow.getTime();
  let store: FakeBillingConsoleStore;
  let stripe: jest.Mocked<IStripeClient>;
  const activeServers: Server[] = [];

  async function buildApp(opts?: {
    billingEnabled?: boolean;
    stripeClient?: IStripeClient | null;
    webhookSecret?: string;
    runtimeStore?: InMemoryRuntimeSessionControlStore;
  }): Promise<Server> {
    const billingEnabled = opts?.billingEnabled ?? true;
    const runtimeStore = opts?.runtimeStore ?? new InMemoryRuntimeSessionControlStore();
    const now = new Date(clockMs);
    const sessions = new InMemoryConsoleSessionStore();
    await sessions.create({
      idHash: opaque.hashOpaqueValue('billing-session'),
      userId,
      authSub: 'billing-sub',
      csrfTokenHash: opaque.hashOpaqueValue('csrf-token'),
      grantedCapabilities: ['console:self'],
      elevation: null,
      createdAt: now,
      lastUsedAt: now,
      idleExpiresAt: new Date(now.getTime() + 600_000),
      absoluteExpiresAt: new Date(now.getTime() + 3_600_000),
      revokedAt: null,
      lastIp: null,
      userAgent: null,
    });
    const registry = new ConsoleModuleRegistry();
    registry.register(createConsoleMetaModule({ getRouteManifest: () => registry.createRouteManifest() }));

    let webhookRouter: express.Router | undefined;
    if (billingEnabled) {
      const effectiveStripe = opts?.stripeClient !== undefined ? opts.stripeClient : stripe;
      const effectiveWebhookSecret = opts && 'webhookSecret' in opts ? opts.webhookSecret : WEBHOOK_SECRET;
      registry.register(createBillingConsoleModule({
        store,
        stripe: effectiveStripe,
        priceCatalog,
        publicBaseUrl: CONSOLE_ORIGIN,
        runtimeStore,
        now: () => new Date(clockMs),
      }));
      const webhookService = new StripeWebhookService({
        store,
        stripe: effectiveStripe,
        webhookSecret: effectiveWebhookSecret,
        priceCatalog,
        now: () => new Date(clockMs),
      });
      webhookRouter = createStripeWebhookRouter(webhookService);
    }

    const app = createStreamableHttpApp({
      host: '127.0.0.1',
      allowedHosts: ['127.0.0.1', 'localhost'],
      billingWebhookRouter: webhookRouter,
    });
    app.use(assembleSecuredConsoleRouter(registry, {
      sessionStore: sessions,
      identityResolver: new InMemoryConsoleIdentityResolver([
        { sub: 'billing-sub', userId, disabledAt: null, authzVersion: 1 },
      ]),
      opaqueValues: opaque,
      consoleOrigin: CONSOLE_ORIGIN,
      adminAuditWriter: new InMemoryAdminAuditWriter(),
      idempotencyStore: new InMemoryIdempotencyStore(),
      runtimeStore,
      idleTimeoutMs: 600_000,
      now: () => new Date(clockMs),
    }));
    const server = await new Promise<Server>((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    activeServers.push(server);
    return server;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      const server = activeServers.pop()!;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  const readHeaders = () => ({
    Cookie: 'dh_session=billing-session',
  });

  const writeHeaders = () => ({
    Origin: CONSOLE_ORIGIN,
    'X-Console-Request': '1',
    'X-CSRF-Token': 'csrf-token',
    Cookie: 'dh_session=billing-session; dh_csrf=csrf-token',
    'Idempotency-Key': randomUUID(),
  });

  beforeEach(() => {
    clockMs = fixedNow.getTime();
    store = new FakeBillingConsoleStore(new PromoRateLimiter(new InMemoryRateLimitStore()));
    stripe = createMockStripeClient();
  });

  describe('feature flag gating (DOLLHOUSE_BILLING_ENABLED)', () => {
    it('leaves billing routes and webhook unmounted when disabled and defaults DOLLHOUSE_BILLING_ENABLED to false', async () => {
      expect(env.DOLLHOUSE_BILLING_ENABLED).toBe(false);
      expect(env.DOLLHOUSE_STRIPE_SECRET_KEY).toBeUndefined();
      expect(env.DOLLHOUSE_STRIPE_WEBHOOK_SECRET).toBeUndefined();

      const app = await buildApp({ billingEnabled: false });
      expect((await request(app).get('/api/v1/me/billing').set(readHeaders())).status).toBe(404);
      expect((await request(app).get('/api/v1/me/billing/plan').set(readHeaders())).status).toBe(404);
      expect((await request(app).get('/api/v1/me/billing/usage').set(readHeaders())).status).toBe(404);
      expect((await request(app).post('/webhooks/stripe').set('Content-Type', 'application/json').send('{}')).status).toBe(404);

      const manifest = await request(app).get('/api/v1/me/manifest').set(readHeaders());
      expect(manifest.status).toBe(200);
      expect(manifest.body.routes.some((r: { path: string }) => r.path.includes('/billing'))).toBe(false);
    });
  });

  describe('GET /api/v1/me/billing', () => {
    it('advertises private plan and usage reads that together match the full response for the signed-in owner', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_plan_1');
      await store.joinPlanWaitlist(userId, 'team');
      const app = await buildApp();
      const manifest = await request(app).get('/api/v1/me/manifest').set(readHeaders());
      const full = await request(app).get('/api/v1/me/billing').set(readHeaders());
      const { usage, ...plan } = full.body;
      expect(plan).toMatchObject({ portalAvailable: true, waitlistPlans: ['team'] });
      for (const [part, expected] of Object.entries({ plan, usage })) {
        const path = `/api/v1/me/billing/${part}`;
        expect(manifest.body.routes).toContainEqual(expect.objectContaining({ method: 'GET', path }));
        expect((await request(app).get(path)).status).toBe(401);
        const res = await request(app).get(path).query({ userId: randomUUID() }).set(readHeaders());
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.body).toEqual(expected);
        expect(JSON.stringify(res.body)).not.toContain('cus_plan_1');
      }
      expect(store.reconcileCalls).toBe(1);
      for (const method of Object.values(stripe)) expect(method).not.toHaveBeenCalled();
    });

    it('returns the exact shared contract shape without leaking Stripe customer IDs', async () => {
      const app = await buildApp();
      const res = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        billingEnabled: true,
        effectiveTier: 'free',
        currency: 'usd',
        overLimitPolicy: 'human_confirm_fallback',
        monthlySpendCapCents: 0,
        portalAvailable: false,
        checkoutAvailable: true,
        trial: { active: false, endsAt: null },
        subscriptionStatus: null,
        limits: {
          maxElements: null,
          maxStorageBytes: 50 * 1024 * 1024,
          maxSessions: 2,
          retentionDays: 7,
          supervisionCreditsMonthly: 0,
        },
        usage: {
          elements: 0,
          storageBytes: 42_000,
          sessions: 0,
          supervisionCreditsUsed: 0,
          supervisionCreditsPeriodStart: '2026-12-01T00:00:00.000Z',
          supervisionCreditsPeriodEnd: '2027-01-01T00:00:00.000Z',
        },
        modules: [
          { module: 'dollhouse', status: 'active', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
          { module: 'gateway', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
          { module: 'adapters', status: 'inactive', sourceType: 'free', grantedTier: 'free', activeUntil: null, graceUntil: null },
        ],
        deterministicGatekeeper: { required: true, unlimited: true, credits: 0 },
        waitlistPlans: [],
      });
      expect(JSON.stringify(res.body)).not.toContain('cus_');
    });

    it('keeps paid entitlements and surfaces subscriptionStatus past_due during Stripe dunning, then clears it on recovery', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_dunning_1');
      const app = await buildApp();
      const seed = (status: 'active' | 'past_due' | 'canceled') => store.seedSubscription('cus_dunning_1', {
        subscription: {
          stripeSubscriptionId: 'sub_dunning_1', tier: 'pro', billingInterval: 'month', status, seatQuantity: 1, currency: 'usd',
          currentPeriodStart: new Date(clockMs - 3_600_000), currentPeriodEnd: new Date(clockMs + 86_400_000),
          cancelAtPeriodEnd: false, stripeUpdatedAt: null,
        },
        items: [{ module: 'dollhouse', stripeItemId: 'si_1', stripePriceId: 'price_pro_dh_m' }],
        fetchedAt: new Date(clockMs),
      });

      seed('past_due');
      const dunning = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(dunning.status).toBe(200);
      expect(dunning.body.subscriptionStatus).toBe('past_due');
      expect(dunning.body.effectiveTier).toBe('pro');
      expect(dunning.body.limits).toMatchObject({ maxElements: null, maxStorageBytes: 1024 ** 3 });
      expect(dunning.body.modules[0]).toMatchObject({ module: 'dollhouse', status: 'active', sourceType: 'subscription' });

      seed('active');
      const recovered = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(recovered.body.subscriptionStatus).toBe('active');
      expect(recovered.body.effectiveTier).toBe('pro');

      // A terminal status is no longer "live": nothing is reported as past_due.
      seed('canceled');
      const canceled = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(canceled.body.subscriptionStatus).toBeNull();
    });

    it('reads cached fresh snapshot without write-locking reconcileUser on repeated polls, reconciling only when missing or dirty', async () => {
      const app = await buildApp();
      expect(store.reconcileCalls).toBe(0);

      const first = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(first.status).toBe(200);
      expect(store.reconcileCalls).toBe(1);

      const second = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(second.status).toBe(200);
      expect(store.reconcileCalls).toBe(1);

      store.invalidateSnapshot(userId);
      const third = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(third.status).toBe(200);
      expect(store.reconcileCalls).toBe(2);
    });

    it('requires authentication', async () => {
      const app = await buildApp();
      expect((await request(app).get('/api/v1/me/billing')).status).toBe(401);
    });

    it('reports uncapped active session counts above 100 and 500 without list-limit truncation', async () => {
      const runtimeStore = new InMemoryRuntimeSessionControlStore();
      const now = new Date(clockMs);
      const activeLease = new Date(clockMs + 300_000);
      const expiredLease = new Date(clockMs - 1_000);
      const accountCorrelationId = randomUUID();
      const otherUserId = randomUUID();

      // Register 501 active sessions for the user (exceeds both the default 100 list limit
      // and the 500 max list limit / enterprise default allowance).
      for (let i = 0; i < 501; i += 1) {
        await runtimeStore.registerPresence({
          sessionId: `active-session-${i}`,
          userId,
          accountCorrelationId,
          replicaId: 'replica-a',
          transport: 'streamable-http',
          startedAt: now,
          lastActiveAt: now,
          leaseUntil: activeLease,
        });
      }
      // Register non-countable sessions: closing, expired, and another user's active session.
      await runtimeStore.registerPresence({
        sessionId: 'closing-session',
        userId,
        accountCorrelationId,
        replicaId: 'replica-a',
        transport: 'streamable-http',
        startedAt: now,
        lastActiveAt: now,
        leaseUntil: activeLease,
      });
      await runtimeStore.markPresenceClosing('closing-session', now);
      await runtimeStore.registerPresence({
        sessionId: 'expired-session',
        userId,
        accountCorrelationId,
        replicaId: 'replica-a',
        transport: 'streamable-http',
        startedAt: new Date(clockMs - 10_000),
        lastActiveAt: new Date(clockMs - 5_000),
        leaseUntil: expiredLease,
      });
      await runtimeStore.registerPresence({
        sessionId: 'other-user-session',
        userId: otherUserId,
        accountCorrelationId: randomUUID(),
        replicaId: 'replica-a',
        transport: 'streamable-http',
        startedAt: now,
        lastActiveAt: now,
        leaseUntil: activeLease,
      });

      // Confirm listPresenceByUser still applies the default 100 limit, while GET /api/v1/me/billing is uncapped.
      expect(await runtimeStore.listPresenceByUser(userId, { now })).toHaveLength(100);

      const app = await buildApp({ runtimeStore });
      const res = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(res.status).toBe(200);
      expect(res.body.usage.sessions).toBe(501);
    });
  });

  describe('POST /api/v1/me/billing/checkout & POST /api/v1/me/billing/portal', () => {
    it('ensures customer exists, starts Stripe Checkout with allow_promotion_codes, and enforces open-redirect protection', async () => {
      const app = await buildApp();

      const created = await request(app)
        .post('/api/v1/me/billing/checkout')
        .set(writeHeaders())
        .send({
          plan: 'pro',
          interval: 'month',
          modules: ['dollhouse', 'gateway'],
          successUrl: '/ui?tab=billing&checkout=success',
          cancelUrl: `${CONSOLE_ORIGIN}/ui?tab=billing&checkout=cancel`,
        });

      expect(created.status).toBe(200);
      expect(created.body).toEqual({
        url: 'https://checkout.stripe.com/c/pay/cs_live_123',
        sessionId: 'cs_live_123',
      });
      expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
      expect(stripe.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
        customerId: 'cus_created_1',
        allowPromotionCodes: true,
        mode: 'subscription',
        clientReferenceId: userId,
        successUrl: `${CONSOLE_ORIGIN}/ui?tab=billing&checkout=success`,
        cancelUrl: `${CONSOLE_ORIGIN}/ui?tab=billing&checkout=cancel`,
      }));

      // Portal is now available because customer row was ensured.
      const portal = await request(app)
        .post('/api/v1/me/billing/portal')
        .set(writeHeaders())
        .send({ returnUrl: '/ui?tab=billing' });
      expect(portal.status).toBe(200);
      expect(portal.body).toEqual({ url: 'https://billing.stripe.com/p/session/bps_live_123' });

      // Open-redirect URLs must be rejected with 400.
      for (const badUrl of [
        'https://evil.example/phish',
        '//evil.example/phish',
        '/\\evil.example',
        'javascript:alert(1)',
        'https://user:pass@console.example.test/ui',
        '/ui\r\nLocation: https://evil.example',
      ]) {
        const badCheckout = await request(app)
          .post('/api/v1/me/billing/checkout')
          .set(writeHeaders())
          .send({ plan: 'pro', interval: 'month', successUrl: badUrl, cancelUrl: '/ui' });
        expect(badCheckout.status).toBe(400);
        expect(badCheckout.body.code).toBe('invalid_redirect_url');

        const badPortal = await request(app)
          .post('/api/v1/me/billing/portal')
          .set(writeHeaders())
          .send({ returnUrl: badUrl });
        expect(badPortal.status).toBe(400);
        expect(badPortal.body.code).toBe('invalid_redirect_url');
      }
    });

    it('defaults omitted checkout and portal redirect URLs to the mounted /ui console route', async () => {
      const app = await buildApp();

      const checkout = await request(app)
        .post('/api/v1/me/billing/checkout')
        .set(writeHeaders())
        .send({ plan: 'pro', interval: 'month' });
      expect(checkout.status).toBe(200);
      expect(stripe.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
        successUrl: `${CONSOLE_ORIGIN}/ui?tab=billing&checkout=success`,
        cancelUrl: `${CONSOLE_ORIGIN}/ui?tab=billing&checkout=cancel`,
      }));

      const portal = await request(app)
        .post('/api/v1/me/billing/portal')
        .set(writeHeaders())
        .send({});
      expect(portal.status).toBe(200);
      expect(stripe.createBillingPortalSession).toHaveBeenCalledWith(expect.objectContaining({
        returnUrl: `${CONSOLE_ORIGIN}/ui?tab=billing`,
      }));
    });

    it('rejects portal with 400 when user has no Stripe customer yet and fails closed 503 when Stripe is unconfigured', async () => {
      const app = await buildApp();
      const noCustomer = await request(app)
        .post('/api/v1/me/billing/portal')
        .set(writeHeaders())
        .send({ returnUrl: '/ui?tab=billing' });
      expect(noCustomer.status).toBe(400);
      expect(noCustomer.body.code).toBe('no_billing_customer');

      const unconfiguredApp = await buildApp({ stripeClient: null });
      const checkout503 = await request(unconfiguredApp)
        .post('/api/v1/me/billing/checkout')
        .set(writeHeaders())
        .send({ plan: 'pro', interval: 'month' });
      expect(checkout503.status).toBe(503);

      const portal503 = await request(unconfiguredApp)
        .post('/api/v1/me/billing/portal')
        .set(writeHeaders())
        .send({ returnUrl: '/ui?tab=billing' });
      expect(portal503.status).toBe(503);
    });

    it('rejects duplicate checkout with 409 Conflict and portal guidance for active/trialing/past_due subscriptions and allows canceled', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_live_guard_1');
      const app = await buildApp();

      for (const status of ['active', 'trialing', 'past_due'] as const) {
        store.subscriptions.clear();
        store.seedSubscription('cus_live_guard_1', {
          subscription: {
            stripeSubscriptionId: `sub_guard_${status}`,
            tier: 'pro',
            billingInterval: 'month',
            status,
            seatQuantity: 1,
            currency: 'usd',
            currentPeriodStart: new Date(clockMs - 3_600_000),
            currentPeriodEnd: new Date(clockMs + 86_400_000),
            cancelAtPeriodEnd: false,
            stripeUpdatedAt: null,
          },
          items: [{ module: 'dollhouse', stripeItemId: 'si_1', stripePriceId: 'price_pro_dh_m' }],
          fetchedAt: new Date(clockMs),
        });

        const blocked = await request(app)
          .post('/api/v1/me/billing/checkout')
          .set(writeHeaders())
          .send({ plan: 'team', interval: 'month', modules: ['dollhouse'] });
        expect(blocked.status).toBe(409);
        expect(blocked.body.code).toBe('active_subscription_exists');
        expect(blocked.body.detail).toContain('/api/v1/me/billing/portal');
      }
      expect(stripe.createCheckoutSession).not.toHaveBeenCalled();

      // Canceled subscriptions do not block starting a fresh subscription checkout.
      store.subscriptions.clear();
      store.seedSubscription('cus_live_guard_1', {
        subscription: {
          stripeSubscriptionId: 'sub_guard_canceled',
          tier: 'pro',
          billingInterval: 'month',
          status: 'canceled',
          seatQuantity: 1,
          currency: 'usd',
          currentPeriodStart: new Date(clockMs - 3_600_000),
          currentPeriodEnd: new Date(clockMs + 86_400_000),
          cancelAtPeriodEnd: true,
          stripeUpdatedAt: null,
        },
        items: [{ module: 'dollhouse', stripeItemId: 'si_old', stripePriceId: 'price_pro_dh_m' }],
        fetchedAt: new Date(clockMs),
      });

      const allowed = await request(app)
        .post('/api/v1/me/billing/checkout')
        .set(writeHeaders())
        .send({ plan: 'pro', interval: 'month', modules: ['dollhouse'] });
      expect(allowed.status).toBe(200);
      expect(stripe.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^billing-checkout:user:/),
      }));
    });
  });

  describe('POST /api/v1/me/billing/redeem', () => {
    const VALID_PROMO_CODE = 'EVENTDEMO2026PROMO00000000000001';
    const EXPIRED_PROMO_CODE = 'EXPIREDCODE100000000000000000001';
    const MISS_PROMO_1 = 'NOPE1111110000000000000000000001';
    const MISS_PROMO_2 = 'NOPE2222220000000000000000000002';
    const MISS_PROMO_3 = 'NOPE3333330000000000000000000003';

    it('atomically redeems valid promo codes and returns updated billing snapshot, rejecting replays and enforcing rate limits', async () => {
      store.addPromo(VALID_PROMO_CODE, { tier: 'pro', modules: ['dollhouse', 'gateway'], durationDays: 30 });
      store.addPromo(EXPIRED_PROMO_CODE, {
        tier: 'pro',
        modules: ['dollhouse'],
        expiresAt: new Date(clockMs - 1_000),
      });
      const app = await buildApp();

      const ok = await request(app)
        .post('/api/v1/me/billing/redeem')
        .set(writeHeaders())
        .send({ code: VALID_PROMO_CODE });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({
        redeemed: true,
        tier: 'pro',
        modules: ['dollhouse', 'gateway'],
        billing: {
          billingEnabled: true,
          effectiveTier: 'pro',
        },
      });
      expect(typeof ok.body.expiresAt).toBe('string');

      // Already redeemed -> 400
      const duplicate = await request(app)
        .post('/api/v1/me/billing/redeem')
        .set(writeHeaders())
        .send({ code: VALID_PROMO_CODE });
      expect(duplicate.status).toBe(400);
      expect(duplicate.body.code).toBe('promo_already_redeemed');

      // Expired -> 400
      const expired = await request(app)
        .post('/api/v1/me/billing/redeem')
        .set(writeHeaders())
        .send({ code: EXPIRED_PROMO_CODE });
      expect(expired.status).toBe(400);
      expect(expired.body.code).toBe('promo_expired');

      // Exhaust remaining attempts in the 5/min PromoRateLimiter window (attempts 4 and 5 fail with 400, attempt 6 returns 429).
      expect((await request(app).post('/api/v1/me/billing/redeem').set(writeHeaders()).send({ code: MISS_PROMO_1 })).status).toBe(400);
      expect((await request(app).post('/api/v1/me/billing/redeem').set(writeHeaders()).send({ code: MISS_PROMO_2 })).status).toBe(400);
      const limited = await request(app)
        .post('/api/v1/me/billing/redeem')
        .set(writeHeaders())
        .send({ code: MISS_PROMO_3 });
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe('rate_limited');
    });

    it('rejects short promo codes below the 32-character minimum to prevent enumeration', async () => {
      const app = await buildApp();
      const shortRes = await request(app)
        .post('/api/v1/me/billing/redeem')
        .set(writeHeaders())
        .send({ code: 'SHORT-PROMO-2026' });
      expect(shortRes.status).toBe(400);
      expect(shortRes.body.code).toBe('invalid_promo_code');
    });

    it('rejects disallowed Unicode direction-override and zero-width characters in billing inputs', async () => {
      const app = await buildApp();

      const badPromo = await request(app)
        .post('/api/v1/me/billing/redeem')
        .set(writeHeaders())
        .send({ code: 'EVENT\u202EDEMO-2026' });
      expect(badPromo.status).toBe(400);
      expect(badPromo.body.code).toBe('invalid_promo_code');

      const badRedirect = await request(app)
        .post('/api/v1/me/billing/checkout')
        .set(writeHeaders())
        .send({ plan: 'pro', interval: 'month', successUrl: '/ui\u200B?tab=billing' });
      expect(badRedirect.status).toBe(400);
      expect(badRedirect.body.code).toBe('invalid_redirect_url');
    });
  });

  describe('PATCH /api/v1/me/billing/policy', () => {
    it('updates overLimitPolicy and monthlySpendCapCents and rejects invalid payloads', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_policy_1');
      const app = await buildApp();

      const updated = await request(app)
        .patch('/api/v1/me/billing/policy')
        .set(writeHeaders())
        .send({ overLimitPolicy: 'metered_cap', monthlySpendCapCents: 2500 });
      expect(updated.status).toBe(200);
      expect(updated.body).toEqual({ overLimitPolicy: 'metered_cap', monthlySpendCapCents: 2500 });

      const billing = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(billing.body.overLimitPolicy).toBe('metered_cap');
      expect(billing.body.monthlySpendCapCents).toBe(2500);

      // Validation failures -> 400
      expect((await request(app).patch('/api/v1/me/billing/policy').set(writeHeaders()).send({
        overLimitPolicy: 'unlimited_free',
        monthlySpendCapCents: 0,
      })).status).toBe(400);
      expect((await request(app).patch('/api/v1/me/billing/policy').set(writeHeaders()).send({
        overLimitPolicy: 'metered_cap',
        monthlySpendCapCents: -100,
      })).status).toBe(400);
      expect((await request(app).patch('/api/v1/me/billing/policy').set(writeHeaders()).send({
        overLimitPolicy: 'metered_cap',
        monthlySpendCapCents: 12.5,
      })).status).toBe(400);
    });
  });

  describe('POST /webhooks/stripe (unauthenticated raw-body ingestion)', () => {
    function makeStripeSub(overrides: Partial<StripeSubscription> = {}): StripeSubscription {
      const nowSec = Math.floor(clockMs / 1000);
      return {
        id: 'sub_lifecycle_1',
        customer: 'cus_webhook_1',
        status: 'active',
        currency: 'usd',
        currentPeriodStart: nowSec - 3_600,
        currentPeriodEnd: nowSec + 86_400 * 30,
        cancelAtPeriodEnd: false,
        metadata: { userId, plan: 'pro', interval: 'month', modules: 'dollhouse' },
        items: [{ id: 'si_1', priceId: 'price_pro_dh_m', quantity: 1, interval: 'month' }],
        ...overrides,
      };
    }

    it.each([' USD', 'eur'])('keeps a %s delivery retryable and applies the corrected event once', async currency => {
      const app = await buildApp();
      const sub = makeStripeSub({ currency });
      stripe.retrieveSubscription.mockResolvedValueOnce(sub).mockResolvedValueOnce(makeStripeSub({ currency: 'uSd' }));
      const raw = JSON.stringify({
        id: 'evt_currency', type: 'customer.subscription.updated', data: { object: { id: sub.id, customer: sub.customer } },
      });
      const post = () => request(app).post('/webhooks/stripe').set('Content-Type', 'application/json')
        .set('stripe-signature', signStripeWebhookPayload(raw, WEBHOOK_SECRET, Math.floor(clockMs / 1000))).send(raw);
      const failure = await post();
      expect(failure.status).toBe(500);
      expect(failure.body).toEqual({ code: 'webhook_processing_failed' });
      expect(store.webhookEvents.size).toBe(0);
      expect(store.customersByStripe.has(sub.customer)).toBe(false);
      expect(store.subscriptions.size).toBe(0);
      expect(store.auditEvents).toHaveLength(0);
      expect(await post()).toMatchObject({ status: 200, body: { received: true, status: 'processed' } });
      expect(await post()).toMatchObject({ status: 200, body: { received: true, status: 'duplicate' } });
      expect(store.auditEvents).toHaveLength(1);
      expect(stripe.retrieveSubscription).toHaveBeenCalledTimes(2);
    });

    it('fails closed 503 when DOLLHOUSE_STRIPE_WEBHOOK_SECRET is unset', async () => {
      const app = await buildApp({ webhookSecret: undefined });
      const res = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .send('{"id":"evt_1","type":"invoice.paid","data":{"object":{}}}');
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('webhook_not_configured');
    });

    it('rejects missing, tampered, and stale-timestamp signatures with 400', async () => {
      const app = await buildApp();
      const raw = JSON.stringify({ id: 'evt_bad1', type: 'invoice.paid', data: { object: {} } });
      const nowSec = Math.floor(clockMs / 1000);

      expect((await request(app).post('/webhooks/stripe').set('Content-Type', 'application/json').send(raw)).status).toBe(400);

      const staleSig = signStripeWebhookPayload(raw, WEBHOOK_SECRET, nowSec - 301);
      expect((await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', staleSig)
        .send(raw)).status).toBe(400);

      const validSig = signStripeWebhookPayload(raw, WEBHOOK_SECRET, nowSec);
      const tamperedBody = `${raw} `;
      expect((await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', validSig)
        .send(tamperedBody)).status).toBe(400);

      // Raw payload containing non-NFC Unicode bytes MUST be verified against exact raw bytes (never mutated).
      const rawNfd = JSON.stringify({ id: 'evt_nfdbytes1', type: 'customer.created', data: { object: { note: 'cafe\u0301' } } });
      const nfdSig = signStripeWebhookPayload(rawNfd, WEBHOOK_SECRET, nowSec);
      const nfdRes = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', nfdSig)
        .send(rawNfd);
      expect(nfdRes.status).toBe(200);
      expect(nfdRes.body).toEqual({ received: true, status: 'ignored' });

      // Signature header containing suspicious Unicode escape patterns is rejected with 400.
      const escapedSig = `${validSig},${'\\u0030'.repeat(11)}`;
      expect((await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', escapedSig)
        .send(raw)).status).toBe(400);
    });

    it('ingests all 5 lifecycle events idempotently without session/CSRF and updates entitlements + security audit events', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_webhook_1');
      const getUserPortfolioUsage = jest.fn<PostgresBillingConsoleStore['getUserPortfolioUsage']>()
        .mockResolvedValue({ elementCount: 5, storageBytes: 1024 });
      Object.assign(store, { getUserPortfolioUsage });
      const app = await buildApp();
      const nowSec = Math.floor(clockMs / 1000);

      // Warm the entitlement snapshot before the first signed event, then read
      // again at the same clock time to catch stale response caches.
      const initial = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(initial.body).toMatchObject({ effectiveTier: 'free', usage: { elements: 5, storageBytes: 1024 } });
      const readPlan = () => request(app).get('/api/v1/me/billing/plan').set(readHeaders());
      expect((await readPlan()).body.effectiveTier).toBe('free');
      expect(getUserPortfolioUsage).toHaveBeenCalledWith(userId);
      expect(stripe.retrieveSubscription).not.toHaveBeenCalled();

      const sendSignedEvent = async (event: Record<string, unknown>) => {
        // Deliberately include non-canonical whitespace to verify exact raw bytes are signed.
        const raw = `  ${JSON.stringify(event, null, 2)}  `;
        const sig = signStripeWebhookPayload(raw, WEBHOOK_SECRET, nowSec);
        return request(app)
          .post('/webhooks/stripe')
          .set('Content-Type', 'application/json')
          .set('stripe-signature', sig)
          .send(raw);
      };

      // 1. checkout.session.completed -> re-fetches checkout session + subscription
      stripe.retrieveCheckoutSession.mockResolvedValueOnce({
        id: 'cs_completed_1',
        url: '',
        customer: 'cus_webhook_1',
        subscription: 'sub_lifecycle_1',
        mode: 'subscription',
        clientReferenceId: userId,
      });
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({ status: 'trialing' }));

      const r1 = await sendSignedEvent({
        id: 'evt_checkout1',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_completed_1' } },
      });
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual({ received: true, status: 'processed' });

      expect((await readPlan()).body).toMatchObject({ effectiveTier: 'pro', trial: { active: true } });
      const afterCheckout = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(afterCheckout.body.effectiveTier).toBe('pro');
      expect(afterCheckout.body.trial.active).toBe(true);

      // Duplicate delivery of evt_checkout1 -> idempotently ignored without extra Stripe call
      const dup = await sendSignedEvent({
        id: 'evt_checkout1',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_completed_1' } },
      });
      expect(dup.status).toBe(200);
      expect(dup.body).toEqual({ received: true, status: 'duplicate' });
      expect(stripe.retrieveCheckoutSession).toHaveBeenCalledTimes(1);

      // 2. invoice.paid -> transitions to active
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({ status: 'active' }));
      const r2 = await sendSignedEvent({
        id: 'evt_invpaid1',
        type: 'invoice.paid',
        data: { object: { customer: 'cus_webhook_1', subscription: 'sub_lifecycle_1' } },
      });
      expect(r2.status).toBe(200);
      expect(r2.body).toEqual({ received: true, status: 'processed' });

      // 3. customer.subscription.updated -> upgrades to team
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({
        status: 'active',
        items: [{ id: 'si_team', priceId: 'price_team_dh_m', quantity: 2, interval: 'month' }],
      }));
      const r3 = await sendSignedEvent({
        id: 'evt_subupd1',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_lifecycle_1', customer: 'cus_webhook_1' } },
      });
      expect(r3.status).toBe(200);
      expect((await readPlan()).body.effectiveTier).toBe('team');
      const afterUpgrade = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(afterUpgrade.body.effectiveTier).toBe('team');

      // 4. invoice.payment_failed -> syncs past_due (Stripe Smart Retries: paid access stays live)
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({
        status: 'past_due',
        items: [{ id: 'si_team', priceId: 'price_team_dh_m', quantity: 2, interval: 'month' }],
      }));
      const r4 = await sendSignedEvent({
        id: 'evt_invfail1',
        type: 'invoice.payment_failed',
        data: { object: { customer: 'cus_webhook_1', subscription: 'sub_lifecycle_1' } },
      });
      expect(r4.status).toBe(200);
      expect((await readPlan()).body).toMatchObject({ effectiveTier: 'team', subscriptionStatus: 'past_due' });
      const afterPastDue = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(afterPastDue.body.effectiveTier).toBe('team');
      expect(afterPastDue.body.subscriptionStatus).toBe('past_due');

      // 5. customer.subscription.deleted -> syncs canceled
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({ status: 'canceled' }));
      const r5 = await sendSignedEvent({
        id: 'evt_subdel1',
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_lifecycle_1', customer: 'cus_webhook_1' } },
      });
      expect(r5.status).toBe(200);
      expect(r5.body).toEqual({ received: true, status: 'processed' });
      // Only a terminal status drops paid access (read-only grace).
      expect((await readPlan()).body).toMatchObject({ effectiveTier: 'free', subscriptionStatus: null });
      const afterCanceled = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(afterCanceled.body.effectiveTier).toBe('free');
      expect(afterCanceled.body.subscriptionStatus).toBeNull();
      expect(afterCanceled.body.usage).toMatchObject({ elements: 5, storageBytes: 1024 });
      expect(getUserPortfolioUsage).toHaveBeenCalledTimes(5);
      expect(stripe.retrieveSubscription).toHaveBeenCalledTimes(5);

      // Unhandled Stripe event -> recorded as ignored
      const ignored = await sendSignedEvent({
        id: 'evt_other1',
        type: 'customer.created',
        data: { object: { id: 'cus_webhook_1' } },
      });
      expect(ignored.status).toBe(200);
      expect(ignored.body).toEqual({ received: true, status: 'ignored' });

      // Verify exactly 5 processed security audit events (zero duplicates, zero for ignored event)
      const webhookAudits = store.auditEvents.filter(e => e.eventType === 'billing.webhook.processed');
      expect(webhookAudits).toHaveLength(5);
      expect(webhookAudits.map(e => e.metadata.stripeEventType)).toEqual([
        'checkout.session.completed',
        'invoice.paid',
        'customer.subscription.updated',
        'invoice.payment_failed',
        'customer.subscription.deleted',
      ]);
    });

    it('preserves pre-fetch ordering so a delayed older Stripe response cannot overwrite a newer cancellation', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_webhook_1');
      const app = await buildApp();
      const nowSec = Math.floor(clockMs / 1000);

      let resolveSlowFetch!: (sub: StripeSubscription) => void;
      const slowFetchPromise = new Promise<StripeSubscription>(resolve => {
        resolveSlowFetch = resolve;
      });
      let notifyFirstFetchEntered!: () => void;
      const firstFetchEntered = new Promise<void>(resolve => {
        notifyFirstFetchEntered = resolve;
      });

      let fetchCount = 0;
      stripe.retrieveSubscription.mockImplementation(async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          // Delivery 1 starts first (at t=0) and stays in flight while clock advances.
          notifyFirstFetchEntered();
          return slowFetchPromise;
        }
        // Delivery 2 starts later (at t+10s) and finishes immediately with canceled state.
        return makeStripeSub({ status: 'canceled' });
      });

      const sendSigned = (id: string, type: string) => {
        const raw = JSON.stringify({
          id,
          type,
          data: { object: { id: 'sub_lifecycle_1', customer: 'cus_webhook_1' } },
        });
        const sig = signStripeWebhookPayload(raw, WEBHOOK_SECRET, Math.floor(clockMs / 1000));
        return request(app)
          .post('/webhooks/stripe')
          .set('Content-Type', 'application/json')
          .set('stripe-signature', sig)
          .send(raw)
          .then(res => res);
      };

      // Start Delivery 1 at t=0 (slow active fetch) and wait deterministically until it enters retrieveSubscription.
      const delivery1Promise = sendSigned('evt_slowactive1', 'customer.subscription.updated');
      await firstFetchEntered;
      expect(fetchCount).toBe(1);

      // Advance clock by 10 seconds and complete Delivery 2 (fast canceled fetch)
      clockMs = (nowSec + 10) * 1000;
      const delivery2 = await sendSigned('evt_fastcanceled2', 'customer.subscription.deleted');
      expect(delivery2.status).toBe(200);
      expect(store.subscriptions.get('sub_lifecycle_1')?.subscription.status).toBe('canceled');

      // Advance clock further and let Delivery 1 finally finish with stale active snapshot
      clockMs = (nowSec + 25) * 1000;
      resolveSlowFetch(makeStripeSub({ status: 'active' }));
      const delivery1 = await delivery1Promise;
      expect(delivery1.status).toBe(200);

      // Canceled state must NOT be overwritten by the delayed earlier fetch!
      expect(store.subscriptions.get('sub_lifecycle_1')?.subscription.status).toBe('canceled');
      const billing = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(billing.body.effectiveTier).toBe('free');
    });

    it('ignores subscriptions with unrecognized Stripe price IDs instead of granting paid entitlements', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_webhook_1');
      const app = await buildApp();
      const nowSec = Math.floor(clockMs / 1000);

      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({
        id: 'sub_unrelated_1',
        status: 'active',
        metadata: { userId, plan: 'enterprise', interval: 'year', modules: 'dollhouse,gateway,adapters' },
        items: [{ id: 'si_other', priceId: 'price_unmapped_product', quantity: 1, interval: 'month' }],
      }));

      const raw = JSON.stringify({
        id: 'evt_unmapped1',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_unrelated_1', customer: 'cus_webhook_1' } },
      });
      const sig = signStripeWebhookPayload(raw, WEBHOOK_SECRET, nowSec);
      const res = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', sig)
        .send(raw);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, status: 'ignored' });
      expect(store.subscriptions.has('sub_unrelated_1')).toBe(false);

      const billing = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(billing.body.effectiveTier).toBe('free');
    });

    it('ends previously granted module entitlements when a tracked subscription switches to an unmapped price', async () => {
      await store.ensureBillingCustomerRecord(userId, 'cus_webhook_1');
      const app = await buildApp();
      const nowSec = Math.floor(clockMs / 1000);

      // Step 1: Track an active Pro subscription with a recognized price.
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({
        id: 'sub_tracked_1',
        status: 'active',
        items: [{ id: 'si_known', priceId: 'price_pro_dh_m', quantity: 1, interval: 'month' }],
      }));
      const raw1 = JSON.stringify({
        id: 'evt_trackedactive1',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_tracked_1', customer: 'cus_webhook_1' } },
      });
      const r1 = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', signStripeWebhookPayload(raw1, WEBHOOK_SECRET, nowSec))
        .send(raw1);
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual({ received: true, status: 'processed' });
      expect((await request(app).get('/api/v1/me/billing').set(readHeaders())).body.effectiveTier).toBe('pro');

      // Step 2: Subscription switches its only item to an unmapped Stripe price.
      clockMs = (nowSec + 10) * 1000;
      stripe.retrieveSubscription.mockResolvedValueOnce(makeStripeSub({
        id: 'sub_tracked_1',
        status: 'active',
        items: [{ id: 'si_unmapped', priceId: 'price_unmapped_product', quantity: 1, interval: 'month' }],
      }));
      const raw2 = JSON.stringify({
        id: 'evt_trackedunmapped2',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_tracked_1', customer: 'cus_webhook_1' } },
      });
      const r2 = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', signStripeWebhookPayload(raw2, WEBHOOK_SECRET, nowSec + 10))
        .send(raw2);
      expect(r2.status).toBe(200);
      expect(r2.body).toEqual({ received: true, status: 'processed' });
      expect(store.subscriptions.get('sub_tracked_1')?.items).toEqual([]);
      expect(store.auditEvents.some(e => e.metadata.unmappedPricesCleared === true)).toBe(true);

      // Previously active Pro entitlement must end immediately instead of staying stuck active.
      const afterClear = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(afterClear.body.effectiveTier).toBe('free');
    });

    it('records permanent Stripe 4xx re-fetches as ignored with audit and returns 200, while keeping 500/429 retryable', async () => {
      const app = await buildApp();
      const nowSec = Math.floor(clockMs / 1000);

      stripe.retrieveCheckoutSession.mockRejectedValueOnce(
        new StripeApiError('No such checkout session', 404, 'resource_missing'),
      );
      const raw404 = JSON.stringify({
        id: 'evt_perm404http1',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_missing_http' } },
      });
      const res404 = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', signStripeWebhookPayload(raw404, WEBHOOK_SECRET, nowSec))
        .send(raw404);
      expect(res404.status).toBe(200);
      expect(res404.body).toEqual({ received: true, status: 'ignored' });
      expect(store.auditEvents.some(e => (
        e.eventType === 'billing.webhook.ignored' &&
        e.metadata.stripeEventId === 'evt_perm404http1' &&
        e.metadata.httpStatus === 404 &&
        e.metadata.stripeCode === 'resource_missing'
      ))).toBe(true);

      stripe.retrieveSubscription.mockRejectedValueOnce(new StripeApiError('Rate limited', 429, 'rate_limit'));
      const raw429 = JSON.stringify({
        id: 'evt_retry429http1',
        type: 'invoice.paid',
        data: { object: { customer: 'cus_webhook_1', subscription: 'sub_retry' } },
      });
      const res429 = await request(app)
        .post('/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', signStripeWebhookPayload(raw429, WEBHOOK_SECRET, nowSec))
        .send(raw429);
      expect(res429.status).toBe(500);
      expect(store.webhookEvents.has('evt_retry429http1')).toBe(false);
    });
  });

  describe('AccountAdminDeletionService billing cancellation guarantees', () => {
    async function createDeletionFixture(billing: AccountDeletionBillingOptions) {
      const adminId = randomUUID();
      const targetId = randomUUID();
      const now = new Date('2026-12-03T12:00:00.000Z');
      const accountAdminStore = new InMemoryConsoleAccountAdminStore([
        {
          userId: adminId,
          primarySub: 'admin-sub',
          username: 'admin-user',
          displayName: 'Admin User',
          email: 'admin@example.test',
          emailVerified: true,
          authMethods: ['local-password'],
          roles: ['admin'],
          disabledAt: null,
          createdAt: now,
          lastLoginAt: now,
          adminFactorEnrolled: true,
          accountCorrelationId: randomUUID(),
          authzVersion: 1,
        },
        {
          userId: targetId,
          primarySub: 'paying-sub',
          username: 'paying-user',
          displayName: 'Paying User',
          email: 'paying@example.test',
          emailVerified: true,
          authMethods: ['local-password'],
          roles: [],
          disabledAt: null,
          createdAt: now,
          lastLoginAt: now,
          adminFactorEnrolled: false,
          accountCorrelationId: randomUUID(),
          authzVersion: 1,
        },
      ]);
      const sessionStore = new InMemoryConsoleSessionStore();
      const auditWriter = new InMemoryAdminAuditWriter();
      const invalidationStore = new InMemoryConsoleSecurityInvalidationStore();
      const transactionRunner = new InMemoryAccountAdminMutationTransactionRunner({
        accountAdminStore,
        accountAllowlistStore: new InMemoryConsoleAccountAllowlistStore(),
        securityInvalidationStore: invalidationStore,
        adminAuditWriter: auditWriter,
      });
      const revocation = {
        userId: targetId, revokedAt: now, linkedSubjectsProcessed: 1,
        oauthGrantFamiliesDiscovered: 1, oauthGrantFamiliesRevoked: 1,
        subjects: [{ sub: 'paying-sub', grantsDiscovered: 1, grantsRevoked: 1 }],
      };
      const revokeGrants = jest.fn(async () => revocation);
      const revokeSessionsSpy = jest.spyOn(sessionStore, 'revokeForUser');
      const service = new AccountAdminDeletionService({
        accountAdminStore,
        sessionStore,
        oauthGrantRevocationService: { revokePrincipalGrants: revokeGrants },
        transactionRunner,
        billing,
        now: () => now,
      });
      const req = {
        method: 'DELETE',
        originalUrl: `/api/v1/admin/accounts/users/${targetId}`,
        ip: '127.0.0.1',
        headers: { 'user-agent': 'billing-test' },
        get: (name: string) => (name.toLowerCase() === 'user-agent' ? 'billing-test' : undefined),
        body: {},
        consoleContext: { correlationId: randomUUID(), receivedAt: now },
        consoleAuthentication: {
          sessionIdHash: Buffer.alloc(32, 1),
          userId: adminId,
          authSub: 'admin-sub',
          authzVersion: 1,
          grantedCapabilities: ['console:admin:accounts'],
          elevation: {
            capabilities: ['console:admin:accounts'],
            expiresAt: new Date(now.getTime() + 300_000),
            acr: 'urn:dollhouse:acr:admin-stepup',
            amr: ['otp'],
            authTime: now,
          },
        },
      } as unknown as ConsoleRequest;
      const route = {
        method: 'DELETE',
        path: '/api/v1/admin/accounts/users/:user_id',
        audience: 'admin',
        requiredCapability: 'console:admin:accounts',
        auditOperation: 'accounts.users.delete',
      } as unknown as ConsoleRouteDefinition;
      return { service, req, route, targetId, accountAdminStore, revocation, revokeGrants, revokeSessionsSpy };
    }

    it('fails closed before destructive writes when billing is enabled but no cancellation hook is wired', async () => {
      const f = await createDeletionFixture({ required: true, cancellationHook: null });

      const res = await f.service.deletePrincipal(f.req, f.route, f.targetId);
      expect(res.status).toBe(503);
      expect((res.body as { code?: string }).code).toBe('billing_cancellation_unavailable');
      expect(f.revokeSessionsSpy).not.toHaveBeenCalled();
      expect(f.revokeGrants).not.toHaveBeenCalled();
      expect(await f.accountAdminStore.findPrincipal(f.targetId)).not.toBeNull();
    });

    it('never touches Stripe before the delete commits: revokes credentials, deletes, then nudges the cleanup worker', async () => {
      const order: string[] = [];
      const cancellationHook = jest.fn(async () => ({ canceledSubscriptionIds: ['sub_paid_1'] }));
      const drainCleanup = jest.fn(async () => {
        order.push('drain_cleanup');
      });
      const f = await createDeletionFixture({ required: true, cancellationHook, drainCleanup });
      f.revokeSessionsSpy.mockImplementation(async () => {
        order.push('revoke_sessions');
        return 1;
      });
      f.revokeGrants.mockImplementation(async () => {
        order.push('revoke_grants');
        return f.revocation;
      });

      const res = await f.service.deletePrincipal(f.req, f.route, f.targetId);
      expect(res.status).toBe(200);
      expect(order).toEqual(['revoke_sessions', 'revoke_grants', 'drain_cleanup']);
      expect(cancellationHook).not.toHaveBeenCalled();
      expect(await f.accountAdminStore.findPrincipal(f.targetId)).toBeNull();
    });

    it('does not nudge Stripe cleanup when the deletion transaction fails', async () => {
      const drainCleanup = jest.fn(async () => undefined);
      const f = await createDeletionFixture({
        required: true,
        cancellationHook: jest.fn(async () => ({ canceledSubscriptionIds: [] })),
        drainCleanup,
      });
      jest.spyOn(f.accountAdminStore, 'deletePrincipal').mockRejectedValueOnce(new Error('db failure'));

      await expect(f.service.deletePrincipal(f.req, f.route, f.targetId)).rejects.toThrow('db failure');
      expect(drainCleanup).not.toHaveBeenCalled();
      expect(await f.accountAdminStore.findPrincipal(f.targetId)).not.toBeNull();
    });

    it('proceeds with account deletion when the Stripe customer was already deleted remotely (404/resource_missing)', async () => {
      let selectCall = 0;
      const mockDb = {
        transaction: async (work: (t: unknown) => Promise<unknown>) => work({
          execute: jest.fn<() => Promise<Record<string, unknown>[]>>()
            .mockResolvedValueOnce([{ canBypassRls: true }])
            .mockResolvedValueOnce([]),
          select: () => ({
            from: () => ({
              where: async () => {
                selectCall += 1;
                if (selectCall === 1) return [{ id: 'c1', stripeCustomerId: 'cus_already_deleted' }];
                return [];
              },
            }),
          }),
        }),
      } as unknown as DatabaseInstance;
      const stripeMissing = new StripeClient({
        secretKey: 'sk_test_fixture',
        fetchFn: async () => new Response(
          JSON.stringify({ error: { code: 'resource_missing', type: 'invalid_request_error' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      });
      const cancelHook = createCancelActiveSubscriptionsForUser({
        db: mockDb,
        stripe: stripeMissing,
      });
      const f = await createDeletionFixture({ required: true, cancellationHook: cancelHook });

      const res = await f.service.deletePrincipal(f.req, f.route, f.targetId);
      expect(res.status).toBe(200);
      expect(await f.accountAdminStore.findPrincipal(f.targetId)).toBeNull();
    });
  });

  describe('PostgresBillingConsoleStore.getUserPortfolioStorageBytes', () => {
    it('queries canonical elements.raw_content and propagates database errors instead of masking them as 0', async () => {
      let queriedTable: unknown = null;
      const okTx = {
        execute: jest.fn<() => Promise<Record<string, unknown>[]>>()
          .mockResolvedValueOnce([{ canBypassRls: true }])
          .mockResolvedValueOnce([]),
        select: () => ({
          from: (table: unknown) => {
            queriedTable = table;
            return {
              where: async () => [{ elementCount: '3', storageBytes: '12345' }],
            };
          },
        }),
      };
      const okDb = {
        transaction: async (work: (tx: unknown) => Promise<unknown>) => work(okTx),
      } as unknown as DatabaseInstance;

      const pgStore = new PostgresBillingConsoleStore(
        okDb,
        DEFAULT_BILLING_PLAN_CATALOG,
        new PromoRateLimiter(new InMemoryRateLimitStore()),
      );
      expect(await pgStore.getUserPortfolioStorageBytes(userId)).toBe(12345);
      expect(queriedTable).toBe(elements);

      const failingTx = {
        execute: jest.fn<() => Promise<Record<string, unknown>[]>>()
          .mockResolvedValueOnce([{ canBypassRls: true }])
          .mockResolvedValueOnce([]),
        select: () => ({
          from: () => ({
            where: async () => {
              throw new Error('relation "elements" does not exist');
            },
          }),
        }),
      };
      const failingDb = {
        transaction: async (work: (tx: unknown) => Promise<unknown>) => work(failingTx),
      } as unknown as DatabaseInstance;
      const failingStore = new PostgresBillingConsoleStore(
        failingDb,
        DEFAULT_BILLING_PLAN_CATALOG,
        new PromoRateLimiter(new InMemoryRateLimitStore()),
      );
      await expect(failingStore.getUserPortfolioStorageBytes(userId)).rejects.toThrow('relation "elements" does not exist');
    });
  });

  describe('POST /api/v1/me/billing/waitlist', () => {
    it('persists 1-click plan waitlist joins idempotently, reflects them in GET /api/v1/me/billing, and validates plan + auth', async () => {
      const app = await buildApp();

      // Unauthenticated request rejected with 401
      const unauth = await request(app)
        .post('/api/v1/me/billing/waitlist')
        .set({ Origin: CONSOLE_ORIGIN, 'X-Console-Request': '1' })
        .send({ plan: 'team' });
      expect(unauth.status).toBe(401);

      // First join for Team succeeds
      const first = await request(app)
        .post('/api/v1/me/billing/waitlist')
        .set(writeHeaders())
        .send({ plan: 'team' });
      expect(first.status).toBe(200);
      expect(first.body).toEqual({
        joined: true,
        plan: 'team',
        waitlistPlans: ['team'],
      });

      // Repeat join for Team is idempotent
      const repeat = await request(app)
        .post('/api/v1/me/billing/waitlist')
        .set(writeHeaders())
        .send({ plan: 'team' });
      expect(repeat.status).toBe(200);
      expect(repeat.body).toEqual({
        joined: true,
        plan: 'team',
        waitlistPlans: ['team'],
      });

      // Join Enterprise too -> canonical order ['team', 'enterprise']
      const second = await request(app)
        .post('/api/v1/me/billing/waitlist')
        .set(writeHeaders())
        .send({ plan: 'enterprise' });
      expect(second.status).toBe(200);
      expect(second.body).toEqual({
        joined: true,
        plan: 'enterprise',
        waitlistPlans: ['team', 'enterprise'],
      });

      // GET /api/v1/me/billing includes persisted waitlistPlans
      const snapshot = await request(app).get('/api/v1/me/billing').set(readHeaders());
      expect(snapshot.status).toBe(200);
      expect(snapshot.body.waitlistPlans).toEqual(['team', 'enterprise']);

      // Invalid / already-launched plan rejected with 400
      const invalid = await request(app)
        .post('/api/v1/me/billing/waitlist')
        .set(writeHeaders())
        .send({ plan: 'pro' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_waitlist_plan');
    });
  });
});
