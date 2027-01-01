import { randomUUID } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Request, Response } from 'express';
import {
  DEFAULT_BILLING_PLAN_CATALOG,
  parseStripePriceMapFromJson,
} from '../../../src/billing/BillingConfig.js';
import { BillingService, type BillingRuntimeSessionReader } from '../../../src/billing/BillingService.js';
import {
  LIVE_CHECKOUT_BLOCKING_STATUSES,
  PostgresBillingConsoleStore,
  type BillingCustomerRecord,
  type BillingSubscriptionSummary,
  type BillingWebhookApplyInput,
  type IBillingConsoleStore,
} from '../../../src/billing/BillingStore.js';
import { PromoRateLimiter } from '../../../src/billing/PromoRateLimiter.js';
import { PostgresBilling } from '../../../src/billing/PostgresBilling.js';
import {
  StripeApiError,
  StripeClient,
  signStripeWebhookPayload,
  type IStripeClient,
} from '../../../src/billing/StripeClient.js';
import { createStripeWebhookRouter } from '../../../src/billing/StripeWebhookRouter.js';
import { StripeWebhookService } from '../../../src/billing/StripeWebhookService.js';
import { catalogDigest, deriveSnapshot, type Snapshot } from '../../../src/billing/model.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import type { moduleEntitlements } from '../../../src/database/schema/billing.js';

const CONSOLE_ORIGIN = 'https://console.example.test';
const WEBHOOK_SECRET = 'whsec_test_billing_webhooks_unit';

function createPriceCatalog() {
  return parseStripePriceMapFromJson(JSON.stringify({
    'pro:month:dollhouse': 'price_pro_dh_m',
    'pro:month:gateway': 'price_pro_gw_m',
    'team:year:dollhouse': 'price_team_dh_y',
  }));
}

function createMockStripe(): jest.Mocked<IStripeClient> {
  return {
    createCustomer: jest.fn<IStripeClient['createCustomer']>().mockResolvedValue({
      id: 'cus_test_1',
      email: 'member@example.test',
    }),
    createCheckoutSession: jest.fn<IStripeClient['createCheckoutSession']>().mockResolvedValue({
      id: 'cs_test_1',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      mode: 'subscription',
    }),
    createBillingPortalSession: jest.fn<IStripeClient['createBillingPortalSession']>().mockResolvedValue({
      id: 'bps_test_1',
      url: 'https://billing.stripe.com/p/session/bps_test_1',
    }),
    retrieveSubscription: jest.fn<IStripeClient['retrieveSubscription']>(),
    retrieveCheckoutSession: jest.fn<IStripeClient['retrieveCheckoutSession']>(),
    listActiveSubscriptions: jest.fn<IStripeClient['listActiveSubscriptions']>().mockResolvedValue([]),
    cancelSubscription: jest.fn<IStripeClient['cancelSubscription']>().mockResolvedValue(null),
    deleteCustomer: jest.fn<IStripeClient['deleteCustomer']>().mockResolvedValue(undefined),
    cancelAndDelete: jest.fn<IStripeClient['cancelAndDelete']>().mockResolvedValue(undefined),
  };
}

function createStubStore(overrides: Partial<IBillingConsoleStore> = {}): IBillingConsoleStore {
  const defaultSnapshot = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [], [], new Date('2026-12-03T12:00:00.000Z'));
  const customer: BillingCustomerRecord = {
    id: 'bc_1',
    userId: '00000000-0000-4000-8000-000000000001',
    orgId: null,
    stripeCustomerId: 'cus_test_1',
    overLimitPolicy: 'human_confirm_fallback',
    monthlySpendCapCents: 0,
    monthlySpendCapCurrency: 'usd',
  };
  return {
    readFreshSnapshot: jest.fn<IBillingConsoleStore['readFreshSnapshot']>().mockResolvedValue(defaultSnapshot),
    reconcileUser: jest.fn<IBillingConsoleStore['reconcileUser']>().mockResolvedValue(defaultSnapshot),
    findLiveSubscriptionByUserId: jest.fn<IBillingConsoleStore['findLiveSubscriptionByUserId']>().mockResolvedValue(null),
    getCustomerByUserId: jest.fn<IBillingConsoleStore['getCustomerByUserId']>().mockResolvedValue(customer),
    getCustomerByStripeId: jest.fn<IBillingConsoleStore['getCustomerByStripeId']>().mockResolvedValue(customer),
    getUserIdentity: jest.fn<IBillingConsoleStore['getUserIdentity']>().mockResolvedValue({
      id: customer.userId!,
      email: 'member@example.test',
      displayName: 'Member',
      username: 'member',
    }),
    ensureBillingCustomerRecord: jest.fn<IBillingConsoleStore['ensureBillingCustomerRecord']>().mockResolvedValue(customer),
    updateBillingPolicy: jest.fn<IBillingConsoleStore['updateBillingPolicy']>().mockResolvedValue({
      overLimitPolicy: 'human_confirm_fallback',
      monthlySpendCapCents: 0,
    }),
    redeemPromoCode: jest.fn<IBillingConsoleStore['redeemPromoCode']>(),
    getCurrentCreditUsage: jest.fn<IBillingConsoleStore['getCurrentCreditUsage']>().mockResolvedValue({
      creditsUsed: 0,
      periodStart: new Date('2026-12-01T00:00:00.000Z'),
      periodEnd: new Date('2027-01-01T00:00:00.000Z'),
    }),
    getUserPortfolioStorageBytes: jest.fn<IBillingConsoleStore['getUserPortfolioStorageBytes']>().mockResolvedValue(0),
    listWaitlistPlansByUser: jest.fn<IBillingConsoleStore['listWaitlistPlansByUser']>().mockResolvedValue([]),
    joinPlanWaitlist: jest.fn<IBillingConsoleStore['joinPlanWaitlist']>().mockImplementation(async (_uid, plan) => [plan]),
    recordSecurityAuditEvent: jest.fn<IBillingConsoleStore['recordSecurityAuditEvent']>().mockResolvedValue(undefined),
    hasWebhookEvent: jest.fn<IBillingConsoleStore['hasWebhookEvent']>().mockResolvedValue(false),
    applyStripeWebhookEvent: jest.fn<IBillingConsoleStore['applyStripeWebhookEvent']>().mockResolvedValue('ignored'),
    ...overrides,
  };
}

function invokeRouterPost(
  router: ReturnType<typeof createStripeWebhookRouter>,
  rawBody: Buffer,
  signatureHeader: string,
): Promise<{ status: number; body: unknown; cacheControl?: string }> {
  return new Promise((resolve, reject) => {
    const req = {
      method: 'POST',
      url: '/webhooks/stripe',
      originalUrl: '/webhooks/stripe',
      path: '/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'content-length': String(rawBody.length),
        'stripe-signature': signatureHeader,
      },
      complete: true,
      _body: true,
      body: rawBody,
      header(name: string) {
        return name.toLowerCase() === 'stripe-signature' ? signatureHeader : undefined;
      },
      get(name: string) {
        return name.toLowerCase() === 'stripe-signature' ? signatureHeader : undefined;
      },
    } as unknown as Request;

    let responseStatus = 200;
    const headers: Record<string, string> = {};
    const res = {
      set(field: string, value: string) {
        headers[field.toLowerCase()] = value;
        return res;
      },
      status(code: number) {
        responseStatus = code;
        return res;
      },
      json(payload: unknown) {
        resolve({ status: responseStatus, body: payload, cacheControl: headers['cache-control'] });
        return res;
      },
      send(payload: unknown) {
        resolve({ status: responseStatus, body: payload, cacheControl: headers['cache-control'] });
        return res;
      },
    } as unknown as Response;

    router(req, res, (err?: unknown) => {
      if (err) reject(err);
      else resolve({ status: responseStatus, body: null, cacheControl: headers['cache-control'] });
    });
  });
}

describe('BillingService duplicate subscription guard & idempotency (#3396 Fix 1)', () => {
  const userId = '00000000-0000-4000-8000-000000000001';

  it.each(LIVE_CHECKOUT_BLOCKING_STATUSES)(
    'returns 409 Conflict with Customer Portal guidance when user already has a %s subscription',
    async status => {
      const store = createStubStore({
        findLiveSubscriptionByUserId: jest.fn<IBillingConsoleStore['findLiveSubscriptionByUserId']>()
          .mockResolvedValue({ stripeSubscriptionId: `sub_${status}_1`, status }),
      });
      const stripe = createMockStripe();
      const service = new BillingService({
        store,
        stripe,
        priceCatalog: createPriceCatalog(),
        publicBaseUrl: CONSOLE_ORIGIN,
      });

      const response = await service.createCheckout({
        consoleAuthentication: { userId },
        body: { plan: 'pro', interval: 'month', modules: ['dollhouse'] },
      });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        status: 409,
        code: 'active_subscription_exists',
        title: 'Conflict',
      });
      expect(String((response.body as { detail?: string }).detail)).toContain('Customer Portal');
      expect(String((response.body as { detail?: string }).detail)).toContain('/api/v1/me/billing/portal');
      expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
    },
  );

  it('allows checkout when no live subscription exists (e.g. canceled or incomplete_expired) and sends deterministic Idempotency-Key', async () => {
    let clockMs = Date.parse('2026-12-03T12:00:05.000Z');
    const store = createStubStore({
      findLiveSubscriptionByUserId: jest.fn<IBillingConsoleStore['findLiveSubscriptionByUserId']>().mockResolvedValue(null),
    });
    const stripe = createMockStripe();
    const service = new BillingService({
      store,
      stripe,
      priceCatalog: createPriceCatalog(),
      publicBaseUrl: CONSOLE_ORIGIN,
      now: () => new Date(clockMs),
    });

    const first = await service.createCheckout({
      consoleAuthentication: { userId },
      body: { plan: 'pro', interval: 'month', modules: ['gateway', 'dollhouse'] },
    });
    expect(first.status).toBe(200);

    // Double-submit 5 seconds later within the same window -> identical Idempotency-Key even if module array order varies.
    clockMs += 5_000;
    const second = await service.createCheckout({
      consoleAuthentication: { userId },
      body: { plan: 'pro', interval: 'month', modules: ['dollhouse', 'gateway'] },
    });
    expect(second.status).toBe(200);

    // Different plan or next window -> distinct Idempotency-Key.
    clockMs += 60_000;
    const third = await service.createCheckout({
      consoleAuthentication: { userId },
      body: { plan: 'team', interval: 'year', modules: ['dollhouse'] },
    });
    expect(third.status).toBe(200);

    const key1 = stripe.createCheckoutSession.mock.calls[0][0].idempotencyKey;
    const key2 = stripe.createCheckoutSession.mock.calls[1][0].idempotencyKey;
    const key3 = stripe.createCheckoutSession.mock.calls[2][0].idempotencyKey;
    expect(key1).toMatch(/^billing-checkout:user:/);
    expect(key1).toBe(key2);
    expect(key3).not.toBe(key1);
  });

  it('PostgresBillingConsoleStore.findLiveSubscriptionByUserId restricts live check to active, trialing, past_due and returns null for canceled/incomplete_expired', async () => {
    let capturedRows: BillingSubscriptionSummary[] = [];
    const tx = {
      execute: jest.fn<() => Promise<Record<string, unknown>[]>>()
        .mockResolvedValue([{ canBypassRls: true }]),
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: async () => capturedRows,
            }),
          }),
        }),
      }),
    };
    const db = {
      transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx),
    } as unknown as DatabaseInstance;
    const pgStore = new PostgresBillingConsoleStore(
      db,
      DEFAULT_BILLING_PLAN_CATALOG,
      new PromoRateLimiter(new InMemoryRateLimitStore()),
    );

    expect(LIVE_CHECKOUT_BLOCKING_STATUSES).toEqual(['active', 'trialing', 'past_due']);
    capturedRows = [];
    await expect(pgStore.findLiveSubscriptionByUserId(userId)).resolves.toBeNull();

    capturedRows = [{ stripeSubscriptionId: 'sub_past_due_1', status: 'past_due' }];
    await expect(pgStore.findLiveSubscriptionByUserId(userId)).resolves.toEqual({
      stripeSubscriptionId: 'sub_past_due_1',
      status: 'past_due',
    });
  });
});

describe('StripeWebhookService & router permanent 4xx handling (#3396 Fix 2)', () => {
  const fixedNow = new Date('2026-12-03T12:00:00.000Z');
  const nowSec = Math.floor(fixedNow.getTime() / 1000);

  function makeSignedPayload(event: Record<string, unknown>) {
    const raw = Buffer.from(JSON.stringify(event), 'utf8');
    const sig = signStripeWebhookPayload(raw, WEBHOOK_SECRET, nowSec);
    return { raw, sig };
  }

  it.each(['transport', 'injected'])('returns a sanitized 500 before claiming invalid %s currency', async source => {
    const store = createStubStore();
    const sub = { id: 'sub_retry_1', customer: 'cus_1', status: 'active', currency: 'private-value' };
    const fake = createMockStripe();
    fake.retrieveSubscription.mockResolvedValue({
      ...sub, currentPeriodStart: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, metadata: {}, items: [],
    });
    const stripe = source === 'injected' ? fake : new StripeClient({
      secretKey: randomUUID(), fetchFn: async () => Response.json(sub),
    });
    const router = createStripeWebhookRouter(new StripeWebhookService({
      store, stripe, webhookSecret: WEBHOOK_SECRET, priceCatalog: createPriceCatalog(), now: () => fixedNow,
    }));
    const { raw, sig } = makeSignedPayload({
      id: 'evt_currency', type: 'customer.subscription.updated', data: { object: { id: sub.id, customer: sub.customer } },
    });
    const response = await invokeRouterPost(router, raw, sig);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ code: 'webhook_processing_failed' });
    expect(store.applyStripeWebhookEvent).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'checkout.session.completed 404 resource_missing', type: 'checkout.session.completed', data: { id: 'cs_missing_1' }, status: 404, stripeCode: 'resource_missing' },
    { label: 'invoice.paid 404 resource_missing', type: 'invoice.paid', data: { customer: 'cus_1', subscription: 'sub_missing_1' }, status: 404, stripeCode: 'resource_missing' },
    { label: 'customer.subscription.updated 400 invalid_request', type: 'customer.subscription.updated', data: { id: 'sub_bad_1', customer: 'cus_1' }, status: 400, stripeCode: undefined },
    { label: 'customer.subscription.deleted 410 gone', type: 'customer.subscription.deleted', data: { id: 'sub_gone_1', customer: 'cus_1' }, status: 410, stripeCode: undefined },
  ])(
    'records ignored webhook + non-PII billing.webhook.ignored audit and returns HTTP 200 on permanent 4xx (%s)',
    async ({ type, data, status, stripeCode }) => {
      const applyCalls: BillingWebhookApplyInput[] = [];
      const store = createStubStore({
        applyStripeWebhookEvent: jest.fn<IBillingConsoleStore['applyStripeWebhookEvent']>(async input => {
          applyCalls.push(input);
          return 'ignored';
        }),
      });
      const stripe = createMockStripe();
      const apiErr = new StripeApiError(`Stripe returned ${status} user@secret.example`, status, stripeCode);
      if (type === 'checkout.session.completed') {
        stripe.retrieveCheckoutSession.mockRejectedValueOnce(apiErr);
      } else {
        stripe.retrieveSubscription.mockRejectedValueOnce(apiErr);
      }

      const webhookService = new StripeWebhookService({
        store,
        stripe,
        webhookSecret: WEBHOOK_SECRET,
        priceCatalog: createPriceCatalog(),
        now: () => fixedNow,
      });
      const router = createStripeWebhookRouter(webhookService);
      const { raw, sig } = makeSignedPayload({ id: `evt_perm${status}`, type, data: { object: data } });

      const res = await invokeRouterPost(router, raw, sig);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, status: 'ignored' });
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0].ignoredAudit).toEqual({
        reason: 'stripe_permanent_4xx',
        httpStatus: status,
        stripeCode,
      });
      expect(JSON.stringify(applyCalls[0])).not.toContain('user@secret.example');
    },
  );

  it.each([
    { label: '500 api_error', err: new StripeApiError('Internal server error', 500, 'api_error') },
    { label: '503 unavailable', err: new StripeApiError('Service unavailable', 503) },
    { label: '429 rate_limit', err: new StripeApiError('Rate limited', 429, 'rate_limit') },
    { label: '408 timeout', err: new StripeApiError('Request timeout', 408) },
    { label: '401 account_invalid (key rotation)', err: new StripeApiError('Invalid API key', 401, 'account_invalid') },
    { label: '403 forbidden (restricted key / WAF)', err: new StripeApiError('Forbidden', 403, 'forbidden') },
    { label: '409 conflict', err: new StripeApiError('Conflict', 409) },
    { label: 'network TypeError', err: new TypeError('fetch failed') },
  ])(
    'keeps %s retryable by returning HTTP 500 without marking event ignored',
    async ({ err }) => {
      const store = createStubStore();
      const stripe = createMockStripe();
      stripe.retrieveSubscription.mockRejectedValueOnce(err);

      const webhookService = new StripeWebhookService({
        store,
        stripe,
        webhookSecret: WEBHOOK_SECRET,
        priceCatalog: createPriceCatalog(),
        now: () => fixedNow,
      });
      const router = createStripeWebhookRouter(webhookService);
      const { raw, sig } = makeSignedPayload({
        id: 'evt_retryable1',
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_retry_1', customer: 'cus_1' } },
      });

      const res = await invokeRouterPost(router, raw, sig);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        code: 'webhook_processing_failed',
      });
      expect(store.applyStripeWebhookEvent).not.toHaveBeenCalled();
    },
  );
});

describe('BillingService promo code length guard (#3396 Fix 5)', () => {
  it('rejects short promo codes (<32 chars) via PostgresBilling normalizePromoCode', async () => {
    const store = createStubStore({
      redeemPromoCode: jest.fn<IBillingConsoleStore['redeemPromoCode']>(async (uid, code) => {
        // Real PostgresBilling normalizePromoCode throws 'Invalid promo code' for <32 chars.
        const { hashPromoCode } = await import('../../../src/billing/PostgresBilling.js');
        hashPromoCode(code);
        return { redemptionId: randomUUID(), tier: 'pro', modules: ['dollhouse'], expiresAt: null };
      }),
    });
    const service = new BillingService({
      store,
      stripe: createMockStripe(),
      priceCatalog: createPriceCatalog(),
      publicBaseUrl: CONSOLE_ORIGIN,
    });

    const shortRes = await service.redeemPromo({
      consoleAuthentication: { userId: '00000000-0000-4000-8000-000000000001' },
      body: { code: 'EVENT-DEMO-2026' },
    });
    expect(shortRes.status).toBe(400);
    expect((shortRes.body as { code?: string }).code).toBe('invalid_promo_code');

    const validRes = await service.redeemPromo({
      consoleAuthentication: { userId: '00000000-0000-4000-8000-000000000001' },
      body: { code: 'ABCDEFGH-JKLMNPQR-STUVWXYZ-23456789' },
    });
    expect(validRes.status).toBe(200);
  });
});

describe('BillingService.getBilling & PostgresBilling.readFreshSnapshot (#3396 Fix 6)', () => {
  const userId = '00000000-0000-4000-8000-000000000001';
  const now = new Date('2026-12-03T12:00:00.000Z');
  const future = new Date('2026-12-10T12:00:00.000Z');

  it('loads hosted display fields in one owner-scoped statement alongside the fresh snapshot', async () => {
    const otherId = randomUUID();
    const statements: { sql: string; params: unknown[] }[] = [];
    const tx = drizzle(async (sql, params, method) => {
      if (method === 'execute') return { rows: [{ canBypassRls: true }] };
      statements.push({ sql, params });
      return { rows: params.includes(userId)
        ? [['customer-id', 'past_due', 'enterprise'], ['customer-id', 'past_due', 'team']]
        : [[null, null, 'business']] };
    });
    const transaction = jest.fn((work: (t: typeof tx) => Promise<unknown>) => work(tx));
    const pg = new PostgresBillingConsoleStore(
      { transaction } as unknown as DatabaseInstance, DEFAULT_BILLING_PLAN_CATALOG, new PromoRateLimiter(new InMemoryRateLimitStore()),
    );
    const store = createStubStore({ getPlanDisplay: id => pg.getPlanDisplay(id) });
    const service = new BillingService({ store, stripe: createMockStripe(), priceCatalog: createPriceCatalog(), now: () => now });
    const first = service.getBilling({ consoleAuthentication: { userId }, body: { userId: otherId } }, 'plan');
    expect(store.readFreshSnapshot).toHaveBeenCalledWith(userId, now);
    expect(transaction).toHaveBeenCalledTimes(1);
    const second = service.getBilling({ consoleAuthentication: { userId: otherId }, body: { userId } }, 'plan');
    await expect(first).resolves.toMatchObject({
      status: 200, body: { portalAvailable: true, subscriptionStatus: 'past_due', waitlistPlans: ['team', 'enterprise'] },
    });
    await expect(second).resolves.toMatchObject({
      status: 200, body: { portalAvailable: false, subscriptionStatus: null, waitlistPlans: ['business'] },
    });
    expect(statements).toHaveLength(2);
    expect(statements.map(q => q.params)).toEqual(expect.arrayContaining([
      [...LIVE_CHECKOUT_BLOCKING_STATUSES, userId], [...LIVE_CHECKOUT_BLOCKING_STATUSES, otherId],
    ]));
    const { sql } = statements[0];
    expect(sql).toContain('"billing_customers"."user_id" = "users"."id"');
    expect(sql).toContain('"subscriptions"."billing_customer_id" = "billing_customers"."id"');
    expect(sql).toContain('"billing_plan_waitlist"."user_id" = "users"."id"');
    expect(sql).toContain('"users"."id" = $4');
    expect(sql).toContain('"users"."deleted_at" is null');
    expect(sql).not.toContain('stripe_');
    expect(store.getCustomerByUserId).not.toHaveBeenCalled();
    expect(store.findLiveSubscriptionByUserId).not.toHaveBeenCalled();
    expect(store.listWaitlistPlansByUser).not.toHaveBeenCalled();
  });

  it.each([
    ['active', 'past_due'],
    ['past_due', 'active'],
  ])('prioritizes past_due when live subscriptions arrive as %s then %s', async (first, second) => {
    const tx = drizzle(async (_sql, _params, method) => ({
      rows: method === 'execute'
        ? [{ canBypassRls: true }]
        : [['customer-id', first, null], ['customer-id', second, null]],
    }));
    const db = { transaction: (work: (t: typeof tx) => Promise<unknown>) => work(tx) } as unknown as DatabaseInstance;
    const store = new PostgresBillingConsoleStore(db, DEFAULT_BILLING_PLAN_CATALOG, new PromoRateLimiter(new InMemoryRateLimitStore()));
    await expect(store.getPlanDisplay(userId)).resolves.toMatchObject({ subscriptionStatus: 'past_due' });
  });

  it.each([
    ['pool timeout', new Error('connection timed out')],
    ['too many connections', { code: '53300' }],
  ])('returns 503 without additional display queries on %s', async (_reason, error) => {
    const store = createStubStore({
      getPlanDisplay: jest.fn<PostgresBillingConsoleStore['getPlanDisplay']>().mockRejectedValue(error),
    });
    const service = new BillingService({ store, stripe: createMockStripe(), priceCatalog: createPriceCatalog(), now: () => now });
    await expect(service.getBilling({ consoleAuthentication: { userId } }, 'plan')).resolves.toMatchObject({
      status: 503, body: { code: 'billing_unavailable' },
    });
    expect(store.getCustomerByUserId).not.toHaveBeenCalled();
    expect(store.findLiveSubscriptionByUserId).not.toHaveBeenCalled();
    expect(store.listWaitlistPlansByUser).not.toHaveBeenCalled();
  });

  it.each([
    ['direct', { code: '42P01' }],
    ['wrapped', new Error('query failed', { cause: { code: '42P01' } })],
  ])('falls back on a %s missing-table error without masking an unavailable customer', async (_kind, error) => {
    const store = createStubStore({
      getPlanDisplay: jest.fn<PostgresBillingConsoleStore['getPlanDisplay']>().mockRejectedValue(error),
      findLiveSubscriptionByUserId: jest.fn<IBillingConsoleStore['findLiveSubscriptionByUserId']>().mockRejectedValue(error),
      listWaitlistPlansByUser: jest.fn<IBillingConsoleStore['listWaitlistPlansByUser']>().mockRejectedValue(error),
      getCustomerByUserId: jest.fn<IBillingConsoleStore['getCustomerByUserId']>()
        .mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('customer unavailable')),
    });
    const service = new BillingService({ store, stripe: createMockStripe(), priceCatalog: createPriceCatalog(), now: () => now });
    const req = { consoleAuthentication: { userId } };
    await expect(service.getBilling(req, 'plan')).resolves.toMatchObject({
      status: 200, body: { portalAvailable: false, subscriptionStatus: null, waitlistPlans: [] },
    });
    expect(store.getCustomerByUserId).toHaveBeenCalledWith(userId);
    expect(store.findLiveSubscriptionByUserId).toHaveBeenCalledWith(userId);
    expect(store.listWaitlistPlansByUser).toHaveBeenCalledWith(userId);
    await expect(service.getBilling(req, 'plan')).resolves.toMatchObject({ status: 503, body: { code: 'billing_unavailable' } });
  });

  it('reads the plan without any usage work and measures usage without repeating plan or Stripe reads', async () => {
    const getUserPortfolioUsage = jest.fn<PostgresBillingConsoleStore['getUserPortfolioUsage']>()
      .mockResolvedValue({ elementCount: 100, storageBytes: 5000 });
    const store = createStubStore({ getUserPortfolioUsage });
    const stripe = createMockStripe();
    const countActivePresenceByUser = jest.fn<BillingRuntimeSessionReader['countActivePresenceByUser']>().mockResolvedValue(2);
    const service = new BillingService({
      store, stripe, priceCatalog: createPriceCatalog(), runtimeStore: { countActivePresenceByUser }, now: () => now,
    });
    const req = { consoleAuthentication: { userId }, body: { userId: randomUUID() } };
    const plan = service.getBilling(req, 'plan');
    expect(store.readFreshSnapshot).toHaveBeenCalledWith(userId, now);
    expect(store.getCustomerByUserId).toHaveBeenCalledWith(userId);
    expect(store.findLiveSubscriptionByUserId).toHaveBeenCalledWith(userId);
    expect(store.listWaitlistPlansByUser).toHaveBeenCalledWith(userId);
    const response = await plan;
    expect(response).toMatchObject({ status: 200, body: { effectiveTier: 'free', portalAvailable: true } });
    expect(response.body).not.toHaveProperty('usage');
    expect(getUserPortfolioUsage).not.toHaveBeenCalled();
    expect(countActivePresenceByUser).not.toHaveBeenCalled();
    expect(store.getCurrentCreditUsage).not.toHaveBeenCalled();

    const usage = service.getBilling(req, 'usage');
    expect(getUserPortfolioUsage).toHaveBeenCalledWith(userId);
    expect(countActivePresenceByUser).toHaveBeenCalledWith(userId, now);
    expect(store.getCurrentCreditUsage).toHaveBeenCalledWith(userId, now);
    await expect(usage).resolves.toMatchObject({ status: 200, body: { elements: 100, storageBytes: 5000, sessions: 2 } });
    for (const method of [store.readFreshSnapshot, store.getCustomerByUserId, store.findLiveSubscriptionByUserId,
      store.listWaitlistPlansByUser, getUserPortfolioUsage, countActivePresenceByUser, store.getCurrentCreditUsage]) {
      expect(method).toHaveBeenCalledTimes(1);
    }
    expect(store.reconcileUser).not.toHaveBeenCalled();
    for (const method of Object.values(stripe)) expect(method).not.toHaveBeenCalled();
  });

  it('never serves a previously paid plan when the next snapshot needs reconciliation and the store fails', async () => {
    const paid = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [{
      id: 'sub_item_1', tier: 'pro', modules: ['dollhouse'], source: 'subscription', activeUntil: future,
    }], [], now);
    const store = createStubStore({
      readFreshSnapshot: jest.fn<IBillingConsoleStore['readFreshSnapshot']>().mockResolvedValueOnce(paid).mockResolvedValue(null),
      reconcileUser: jest.fn<IBillingConsoleStore['reconcileUser']>().mockRejectedValue(new Error('private database error')),
    });
    const service = new BillingService({ store, stripe: null, priceCatalog: createPriceCatalog(), now: () => now });
    const req = { consoleAuthentication: { userId } };
    await expect(service.getBilling(req, 'plan')).resolves.toMatchObject({ status: 200, body: { effectiveTier: 'pro' } });
    const failed = await service.getBilling(req, 'plan');
    expect(store.reconcileUser).toHaveBeenCalledWith(userId, now);
    expect(failed).toMatchObject({ status: 503, headers: { 'Cache-Control': 'no-store' }, body: { code: 'billing_unavailable' } });
    expect(failed.body).not.toHaveProperty('effectiveTier');
    expect(JSON.stringify(failed.body)).not.toContain('private database error');
  });

  it('serves GET /api/v1/me/billing from readFreshSnapshot without calling reconcileUser when fresh', async () => {
    const freshSnapshot: Snapshot = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [{
      id: 'sub_item_1',
      tier: 'pro',
      modules: ['dollhouse', 'gateway'],
      source: 'subscription',
      activeUntil: future,
    }], [], now);
    const readFreshSnapshot = jest.fn<IBillingConsoleStore['readFreshSnapshot']>().mockResolvedValue(freshSnapshot);
    const reconcileUser = jest.fn<IBillingConsoleStore['reconcileUser']>();
    const getUserPortfolioUsage = jest.fn<PostgresBillingConsoleStore['getUserPortfolioUsage']>()
      .mockResolvedValue({ elementCount: 600, storageBytes: 614_400 });
    const store = createStubStore({ readFreshSnapshot, reconcileUser, getUserPortfolioUsage });
    const stripe = createMockStripe();
    const portfolioStore = jest.fn(() => null);
    const countActivePresenceByUser = jest.fn<BillingRuntimeSessionReader['countActivePresenceByUser']>().mockResolvedValue(2);
    const service = new BillingService({
      store,
      stripe,
      portfolioStore,
      runtimeStore: { countActivePresenceByUser },
      priceCatalog: createPriceCatalog(),
      publicBaseUrl: CONSOLE_ORIGIN,
      now: () => now,
    });

    const pending = service.getBilling({ consoleAuthentication: { userId } });
    // Check before yielding to the first await so sequential reads cannot pass.
    expect(readFreshSnapshot).toHaveBeenCalledWith(userId, now);
    expect(store.getCustomerByUserId).toHaveBeenCalledWith(userId);
    expect(store.findLiveSubscriptionByUserId).toHaveBeenCalledWith(userId);
    expect(store.listWaitlistPlansByUser).toHaveBeenCalledWith(userId);
    expect(store.getCurrentCreditUsage).toHaveBeenCalledWith(userId, now);
    expect(countActivePresenceByUser).toHaveBeenCalledWith(userId, now);
    expect(getUserPortfolioUsage).toHaveBeenCalledWith(userId);
    const response = await pending;
    expect(response.status).toBe(200);
    expect((response.body as { effectiveTier?: string }).effectiveTier).toBe('pro');
    expect(response.headers).toEqual({ 'Cache-Control': 'no-store' });
    expect(response.body).toMatchObject({ usage: { elements: 600, storageBytes: 614_400, sessions: 2 } });
    expect(getUserPortfolioUsage).toHaveBeenCalledTimes(1);
    expect(store.getUserPortfolioStorageBytes).not.toHaveBeenCalled();
    expect(portfolioStore).not.toHaveBeenCalled();
    expect(reconcileUser).not.toHaveBeenCalled();
    for (const method of Object.values(stripe)) expect(method).not.toHaveBeenCalled();
  });

  it('binds the aggregate to each authenticated owner even with concurrent requests and a conflicting body', async () => {
    const otherId = randomUUID();
    const dialect = new PgDialect();
    const where = jest.fn(async (condition: SQL) => {
      const { params } = dialect.sqlToQuery(condition);
      return params[0] === userId
        ? [{ elementCount: '3', storageBytes: '4096' }]
        : [{ elementCount: '0', storageBytes: '0' }];
    });
    const tx = {
      execute: async () => [{ canBypassRls: true }],
      select: () => ({ from: () => ({ where }) }),
    };
    const db = {
      transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx),
    } as unknown as DatabaseInstance;
    const pgStore = new PostgresBillingConsoleStore(db, DEFAULT_BILLING_PLAN_CATALOG, new PromoRateLimiter(new InMemoryRateLimitStore()));
    const paid = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [{
      id: 'sub_item_1', tier: 'pro', modules: ['dollhouse'], source: 'subscription', activeUntil: future,
    }], [], now);
    const free = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [], [], now);
    const store = createStubStore({
      getUserPortfolioUsage: id => pgStore.getUserPortfolioUsage(id),
      readFreshSnapshot: async id => id === userId ? paid : free,
      listWaitlistPlansByUser: async id => id === userId ? ['team'] : [],
    });
    const service = new BillingService({ store, stripe: null, priceCatalog: createPriceCatalog(), now: () => now });
    const [first, second] = await Promise.all([
      service.getBilling({ consoleAuthentication: { userId }, body: { userId: otherId } }),
      service.getBilling({ consoleAuthentication: { userId: otherId }, body: { userId } }),
    ]);
    expect(first.body).toMatchObject({ effectiveTier: 'pro', waitlistPlans: ['team'], usage: { elements: 3, storageBytes: 4096 } });
    expect(second.body).toMatchObject({ effectiveTier: 'free', waitlistPlans: [], usage: { elements: 0, storageBytes: 0 } });
    expect(where).toHaveBeenCalledTimes(2);
    const queries = where.mock.calls.map(([condition]) => dialect.sqlToQuery(condition));
    expect(queries.map(q => q.params)).toEqual(expect.arrayContaining([[userId], [otherId]]));
    for (const query of queries) expect(query.sql).toBe('"elements"."user_id" = $1');
    expect(store.getCustomerByUserId).not.toHaveBeenCalled();
  });

  it('fails closed on aggregate errors and retries without falling back to a listing or caching the failure', async () => {
    const getUserPortfolioUsage = jest.fn<PostgresBillingConsoleStore['getUserPortfolioUsage']>()
      .mockRejectedValueOnce(new Error('private database error'))
      .mockResolvedValueOnce({ elementCount: 1, storageBytes: 42 });
    const store = createStubStore({
      getUserPortfolioUsage,
      findLiveSubscriptionByUserId: async () => { throw new Error('status unavailable'); },
      listWaitlistPlansByUser: async () => { throw new Error('waitlist unavailable'); },
    });
    const portfolioStore = jest.fn(() => null);
    const service = new BillingService({ store, portfolioStore, stripe: null, priceCatalog: createPriceCatalog() });
    const req = { consoleAuthentication: { userId } };
    const failed = await service.getBilling(req);
    expect(failed).toMatchObject({ status: 503, headers: { 'Cache-Control': 'no-store' }, body: { code: 'billing_unavailable' } });
    expect(JSON.stringify(failed)).not.toContain('private database error');
    await expect(service.getBilling(req)).resolves.toMatchObject({
      status: 200,
      body: { portalAvailable: false, subscriptionStatus: null, waitlistPlans: [], usage: { elements: 1, storageBytes: 42 } },
    });
    expect(getUserPortfolioUsage).toHaveBeenCalledTimes(2);
    expect(portfolioStore).not.toHaveBeenCalled();
    expect(store.getUserPortfolioStorageBytes).not.toHaveBeenCalled();
  });

  it('calls reconcileUser when readFreshSnapshot returns null (missing, dirty, or expired snapshot)', async () => {
    const reconciledSnapshot = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [], [], now);
    const readFreshSnapshot = jest.fn<IBillingConsoleStore['readFreshSnapshot']>().mockResolvedValue(null);
    const reconcileUser = jest.fn<IBillingConsoleStore['reconcileUser']>().mockResolvedValue(reconciledSnapshot);
    const store = createStubStore({ readFreshSnapshot, reconcileUser });
    const service = new BillingService({
      store,
      stripe: createMockStripe(),
      priceCatalog: createPriceCatalog(),
      publicBaseUrl: CONSOLE_ORIGIN,
      now: () => now,
    });

    const response = await service.getBilling({ consoleAuthentication: { userId } });
    expect(response.status).toBe(200);
    expect(readFreshSnapshot).toHaveBeenCalledWith(userId, now);
    expect(reconcileUser).toHaveBeenCalledWith(userId, now);
  });

  it('PostgresBilling.readFreshSnapshot performs select-only reads (zero advisory locks/writes) and returns null when missing, dirty, digest-mismatched, or expired', async () => {
    const digest = catalogDigest(DEFAULT_BILLING_PLAN_CATALOG);
    const entitlementId = 'ent_1';
    const baseEntRow = {
      id: entitlementId,
      userId,
      orgId: null,
      effectiveTier: 'pro',
      maxElements: 500,
      maxStorageBytes: 1024,
      maxSessions: 5,
      retentionDays: 30,
      supervisionCreditsMonthly: 0,
      overLimitPolicy: 'human_confirm_fallback',
      monthlySpendCapCents: 0,
      currency: 'usd',
      policyDigest: digest,
      dirty: false,
      authzVersion: 1,
    };
    const baseModules: Omit<typeof moduleEntitlements.$inferSelect, 'id'>[] = [
      { entitlementId, module: 'adapters', status: 'inactive', sourceType: 'free', sourceRef: null, grantedTier: 'free', activeUntil: null, graceUntil: null },
      { entitlementId, module: 'dollhouse', status: 'active', sourceType: 'subscription', sourceRef: 'sub_1', grantedTier: 'pro', activeUntil: future, graceUntil: null },
      { entitlementId, module: 'gateway', status: 'inactive', sourceType: 'free', sourceRef: null, grantedTier: 'free', activeUntil: null, graceUntil: null },
    ];

    let nextEntRows: typeof baseEntRow[] = [baseEntRow];
    let nextModuleRows = [...baseModules];
    const insertCalls: unknown[] = [];
    const updateCalls: unknown[] = [];
    const executeSqls: string[] = [];

    let selectCounter = 0;
    const dialect = new PgDialect();
    const tx = {
      execute: jest.fn(async (query: SQL) => {
        executeSqls.push(dialect.sqlToQuery(query).sql);
        return [{ canBypassRls: true }];
      }),
      select: () => {
        selectCounter++;
        // Single joined statement: entitlement + module rows come from one MVCC snapshot.
        const joinedRows = () => nextEntRows.flatMap(entitlement => nextModuleRows.map(module => ({ entitlement, module })));
        return {
          from: () => ({
            innerJoin: () => ({
              where: () => {
                const res = Promise.resolve(joinedRows());
                return Object.assign(res, {
                  for: () => {
                    throw new Error('readFreshSnapshot must not acquire row share/update locks');
                  },
                });
              },
            }),
          }),
        };
      },
      insert: () => {
        insertCalls.push(true);
        throw new Error('readFreshSnapshot must not write');
      },
      update: () => {
        updateCalls.push(true);
        throw new Error('readFreshSnapshot must not write');
      },
    };
    const db = {
      transaction: async (work: (t: unknown) => Promise<unknown>) => {
        selectCounter = 0;
        return work(tx);
      },
    } as unknown as DatabaseInstance;

    const pgBilling = new PostgresBilling(db, DEFAULT_BILLING_PLAN_CATALOG);

    // Fresh snapshot -> returned in canonical module order without locks or writes.
    const fresh = await pgBilling.readFreshSnapshot({ userId }, now);
    expect(fresh).not.toBeNull();
    expect(fresh!.modules.map(m => m.module)).toEqual(['dollhouse', 'gateway', 'adapters']);
    // Tear-free: exactly one SELECT (joined), not separate entitlement/module reads.
    expect(selectCounter).toBe(1);
    expect(insertCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    // Only withSystemContext role check + actor reset; zero pg_advisory_xact_lock calls.
    expect(executeSqls).toHaveLength(2);
    expect(executeSqls.some(sqlText => sqlText.includes('pg_advisory_xact_lock'))).toBe(false);

    // Missing row -> null
    nextEntRows = [];
    await expect(pgBilling.readFreshSnapshot({ userId }, now)).resolves.toBeNull();

    // Dirty row -> null
    nextEntRows = [{ ...baseEntRow, dirty: true }];
    await expect(pgBilling.readFreshSnapshot({ userId }, now)).resolves.toBeNull();

    // Policy digest mismatch -> null
    nextEntRows = [{ ...baseEntRow, policyDigest: 'stale-digest' }];
    await expect(pgBilling.readFreshSnapshot({ userId }, now)).resolves.toBeNull();

    // Expired activeUntil -> null
    nextEntRows = [baseEntRow];
    nextModuleRows = baseModules.map(m => (m.module === 'dollhouse' ? { ...m, activeUntil: now } : m));
    await expect(pgBilling.readFreshSnapshot({ userId }, now)).resolves.toBeNull();

    // Expired graceUntil -> null
    nextModuleRows = baseModules.map(m => (
      m.module === 'dollhouse'
        ? { ...m, status: 'grace', activeUntil: null, graceUntil: now }
        : m
    ));
    await expect(pgBilling.readFreshSnapshot({ userId }, now)).resolves.toBeNull();
  });
});

describe('BillingService.joinWaitlist', () => {
  const userId = '00000000-0000-4000-8000-000000000001';

  it.each(['team', 'business', 'enterprise'] as const)(
    'records 1-click waitlist signup for %s and emits non-PII audit event',
    async plan => {
      const store = createStubStore({
        joinPlanWaitlist: jest.fn<IBillingConsoleStore['joinPlanWaitlist']>().mockResolvedValue([plan]),
      });
      const service = new BillingService({
        store,
        stripe: createMockStripe(),
        priceCatalog: createPriceCatalog(),
        publicBaseUrl: CONSOLE_ORIGIN,
      });

      const res = await service.joinWaitlist({
        consoleAuthentication: { userId },
        body: { plan },
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        joined: true,
        plan,
        waitlistPlans: [plan],
      });
      expect(store.joinPlanWaitlist).toHaveBeenCalledWith(userId, plan);
      expect(store.recordSecurityAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        eventType: 'billing.waitlist.joined',
        actorId: userId,
        targetId: userId,
        metadata: { plan },
      }));
    },
  );

  it('rejects non-waitlist plans with 400 and propagates waitlistPlans in getBilling', async () => {
    const store = createStubStore({
      listWaitlistPlansByUser: jest.fn<IBillingConsoleStore['listWaitlistPlansByUser']>()
        .mockResolvedValue(['team', 'enterprise']),
    });
    const service = new BillingService({
      store,
      stripe: createMockStripe(),
      priceCatalog: createPriceCatalog(),
      publicBaseUrl: CONSOLE_ORIGIN,
    });

    const snapshot = await service.getBilling({ consoleAuthentication: { userId } });
    expect(snapshot.status).toBe(200);
    expect((snapshot.body as { waitlistPlans?: string[] }).waitlistPlans).toEqual(['team', 'enterprise']);

    for (const invalidPlan of ['free', 'pro', 'invalid', '', null]) {
      const bad = await service.joinWaitlist({
        consoleAuthentication: { userId },
        body: { plan: invalidPlan },
      });
      expect(bad.status).toBe(400);
      expect((bad.body as { code?: string }).code).toBe('invalid_waitlist_plan');
    }
    expect(store.joinPlanWaitlist).not.toHaveBeenCalled();
  });

  it('PostgresBillingConsoleStore.joinPlanWaitlist locks the billing principal before inserting and rejects tombstoned/missing users', async () => {
    const dialect = new PgDialect();
    const events: string[] = [];
    let parentRows: Array<{ id: string }> = [{ id: userId }];

    const tx = {
      execute: jest.fn(async (query: SQL) => {
        const sqlText = dialect.sqlToQuery(query).sql;
        if (sqlText.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
        }
        return [{ canBypassRls: true }];
      }),
      select: () => ({
        from: () => ({
          where: () => {
            const rowsPromise = Promise.resolve([{ plan: 'team' }]);
            return Object.assign(rowsPromise, {
              for: async (mode: string) => {
                events.push(`parent_lock:${mode}`);
                return parentRows;
              },
            });
          },
        }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: async () => {
            events.push('insert_waitlist');
          },
        }),
      }),
    };
    const db = {
      transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx),
    } as unknown as DatabaseInstance;
    const pgStore = new PostgresBillingConsoleStore(
      db,
      DEFAULT_BILLING_PLAN_CATALOG,
      new PromoRateLimiter(new InMemoryRateLimitStore()),
    );

    await expect(pgStore.joinPlanWaitlist(userId, 'team')).resolves.toEqual(['team']);
    expect(events).toEqual(['parent_lock:key share', 'advisory_lock', 'insert_waitlist']);

    // Deleted / tombstoned user must fail before advisory lock or insert.
    events.length = 0;
    parentRows = [];
    await expect(pgStore.joinPlanWaitlist(userId, 'business')).rejects.toThrow('Billing principal unavailable');
    expect(events).toEqual(['parent_lock:key share']);
  });
});
