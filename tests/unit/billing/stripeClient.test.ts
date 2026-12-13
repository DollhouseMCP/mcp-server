import { describe, expect, it, jest } from '@jest/globals';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import {
  STRIPE_API_VERSION,
  StripeApiError,
  StripeSubscriptionCurrencyError,
  type StripeSubscription,
  StripeClient,
  cancelActiveSubscriptionsForUser,
  createCancelActiveSubscriptionsForUser,
  encodeStripeForm,
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
  type StripeFetchFn,
} from '../../../src/billing/StripeClient.js';
import {
  DEFAULT_BILLING_PLAN_CATALOG,
  extractUnmappedSubscriptionState,
  mapStripeSubscriptionToSnapshot,
  parsePlanCatalogFromJson,
  parseStripePriceMapFromJson,
  resolveCheckoutLineItems,
} from '../../../src/billing/BillingConfig.js';
import { catalogDigest } from '../../../src/billing/model.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('encodeStripeForm', () => {
  it('encodes nested objects, arrays, booleans, and omits null/undefined', () => {
    const form = encodeStripeForm({
      mode: 'subscription',
      allow_promotion_codes: true,
      customer: 'cus_123',
      ignoredNull: null,
      ignoredUndefined: undefined,
      line_items: [{ price: 'price_pro', quantity: 1 }],
      metadata: { userId: 'u-1', plan: 'pro' },
    });
    expect(form.get('mode')).toBe('subscription');
    expect(form.get('allow_promotion_codes')).toBe('true');
    expect(form.get('customer')).toBe('cus_123');
    expect(form.get('line_items[0][price]')).toBe('price_pro');
    expect(form.get('line_items[0][quantity]')).toBe('1');
    expect(form.get('metadata[userId]')).toBe('u-1');
    expect(form.get('metadata[plan]')).toBe('pro');
    expect(form.has('ignoredNull')).toBe(false);
    expect(form.has('ignoredUndefined')).toBe(false);
  });
});

describe('verifyStripeWebhookSignature', () => {
  const secret = 'whsec_test_signing_secret_value';
  const rawBody = Buffer.from('{"id":"evt_123","type":"invoice.paid","note":"exact  bytes — café"}', 'utf8');
  const nowSec = 1_750_000_000;

  it('accepts a valid signature over exact raw body bytes', () => {
    const header = signStripeWebhookPayload(rawBody, secret, nowSec - 10);
    const result = verifyStripeWebhookSignature(rawBody, header, secret, { nowSeconds: nowSec });
    expect(result).toEqual({ valid: true, timestamp: nowSec - 10 });
  });

  it('supports secret rotation with multiple v1 entries', () => {
    const validHeader = signStripeWebhookPayload(rawBody, secret, nowSec);
    const validSig = validHeader.split(',v1=')[1];
    const rotated = `t=${nowSec},v1=${'0'.repeat(64)},v1=${validSig}`;
    expect(verifyStripeWebhookSignature(rawBody, rotated, secret, { nowSeconds: nowSec })).toEqual({
      valid: true,
      timestamp: nowSec,
    });
  });

  it('rejects tampered raw body bytes', () => {
    const header = signStripeWebhookPayload(rawBody, secret, nowSec);
    const tampered = Buffer.from(rawBody.toString('utf8').replace('exact  bytes', 'exact bytes'), 'utf8');
    expect(verifyStripeWebhookSignature(tampered, header, secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'signature_mismatch',
    });
  });

  it('rejects wrong webhook secret', () => {
    const header = signStripeWebhookPayload(rawBody, 'whsec_wrong_secret', nowSec);
    expect(verifyStripeWebhookSignature(rawBody, header, secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'signature_mismatch',
    });
  });

  it('rejects missing secret, missing header, and malformed headers', () => {
    const header = signStripeWebhookPayload(rawBody, secret, nowSec);
    expect(verifyStripeWebhookSignature(rawBody, header, '', { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'missing_secret',
    });
    expect(verifyStripeWebhookSignature(rawBody, undefined, secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'missing_header',
    });
    expect(verifyStripeWebhookSignature(rawBody, 't=notanumber,v1=abc', secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'malformed_header',
    });
    expect(verifyStripeWebhookSignature(rawBody, `t=${nowSec},t=${nowSec},v1=${'a'.repeat(64)}`, secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'malformed_header',
    });
  });

  it('enforces replay timestamp tolerance <= 300 seconds in both past and future', () => {
    const stale = signStripeWebhookPayload(rawBody, secret, nowSec - 301);
    expect(verifyStripeWebhookSignature(rawBody, stale, secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'timestamp_out_of_tolerance',
    });

    const tooFuture = signStripeWebhookPayload(rawBody, secret, nowSec + 301);
    expect(verifyStripeWebhookSignature(rawBody, tooFuture, secret, { nowSeconds: nowSec })).toEqual({
      valid: false,
      reason: 'timestamp_out_of_tolerance',
    });

    // Even if a caller requests >300s tolerance, max is clamped to 300s.
    expect(verifyStripeWebhookSignature(rawBody, stale, secret, { nowSeconds: nowSec, toleranceSeconds: 600 })).toEqual({
      valid: false,
      reason: 'timestamp_out_of_tolerance',
    });

    const boundary = signStripeWebhookPayload(rawBody, secret, nowSec - 300);
    expect(verifyStripeWebhookSignature(rawBody, boundary, secret, { nowSeconds: nowSec }).valid).toBe(true);
  });
});

describe('StripeClient', () => {
  it('creates customers, checkout sessions with allow_promotion_codes, and billing portal sessions', async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const fetchFn: StripeFetchFn = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (url.endsWith('/v1/customers')) {
        return jsonResponse({ id: 'cus_abc123', email: 'user@example.test', metadata: { userId: 'u1' } });
      }
      if (url.endsWith('/v1/checkout/sessions')) {
        return jsonResponse({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1', mode: 'subscription' });
      }
      if (url.endsWith('/v1/billing_portal/sessions')) {
        return jsonResponse({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/bps_1' });
      }
      return jsonResponse({}, 404);
    };

    const client = new StripeClient({ secretKey: 'sk_test_fixture', fetchFn });
    const customer = await client.createCustomer({
      email: 'user@example.test',
      metadata: { userId: 'u1' },
      idempotencyKey: 'idem-cust-1',
    });
    expect(customer.id).toBe('cus_abc123');
    expect(calls[0].headers['Idempotency-Key']).toBe('idem-cust-1');
    expect(calls[0].headers['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(calls[0].headers.Authorization).toBe('Bearer sk_test_fixture');

    const checkout = await client.createCheckoutSession({
      customerId: customer.id,
      lineItems: [{ price: 'price_pro_month', quantity: 1 }],
      successUrl: 'https://console.example.test/ui?tab=billing&checkout=success',
      cancelUrl: 'https://console.example.test/ui?tab=billing&checkout=cancel',
      allowPromotionCodes: true,
      mode: 'subscription',
      clientReferenceId: 'u1',
      metadata: { userId: 'u1', plan: 'pro' },
      subscriptionMetadata: { userId: 'u1', plan: 'pro' },
      idempotencyKey: 'idem-checkout-1',
    });
    expect(checkout.id).toBe('cs_test_1');
    expect(checkout.url).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(calls[1].headers['Idempotency-Key']).toBe('idem-checkout-1');
    expect(calls[1].headers['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(calls[1].body).toContain('allow_promotion_codes=true');
    expect(calls[1].body).toContain('line_items%5B0%5D%5Bprice%5D=price_pro_month');

    const portal = await client.createBillingPortalSession({
      customerId: customer.id,
      returnUrl: 'https://console.example.test/ui?tab=billing',
      configurationId: 'bpc_123',
    });
    expect(portal.url).toBe('https://billing.stripe.com/p/session/bps_1');
    expect(calls[2].headers['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(calls[2].body).toContain('configuration=bpc_123');
  });

  it('pins the Stripe-Version header on every GET, POST, and DELETE Stripe API request', async () => {
    const headerLog: { method: string; version: string | undefined; idempotencyKey: string | undefined }[] = [];
    const fetchFn: StripeFetchFn = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      headerLog.push({
        method,
        version: headers['Stripe-Version'],
        idempotencyKey: headers['Idempotency-Key'],
      });
      if (url.includes('/v1/subscriptions/sub_1')) {
        return jsonResponse({ id: 'sub_1', customer: 'cus_1', status: 'active', currency: 'usd', items: { data: [] } });
      }
      if (url.includes('/v1/checkout/sessions')) {
        return jsonResponse({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1', mode: 'subscription' });
      }
      if (method === 'DELETE') {
        return jsonResponse({ id: 'cus_1', deleted: true });
      }
      return jsonResponse({}, 404);
    };

    const client = new StripeClient({ secretKey: 'sk_test_fixture', fetchFn });
    await client.retrieveSubscription('sub_1');
    await client.createCheckoutSession({
      customerId: 'cus_1',
      lineItems: [{ price: 'price_1', quantity: 1 }],
      successUrl: 'https://console.example.test/ok',
      cancelUrl: 'https://console.example.test/cancel',
      allowPromotionCodes: true,
      mode: 'subscription',
      idempotencyKey: '  idem-trimmed  ',
    });
    await client.deleteCustomer('cus_1', { idempotencyKey: 'idem-del-1' });

    expect(STRIPE_API_VERSION).toBe('2025-03-31.basil');
    expect(headerLog).toEqual([
      { method: 'GET', version: STRIPE_API_VERSION, idempotencyKey: undefined },
      { method: 'POST', version: STRIPE_API_VERSION, idempotencyKey: 'idem-trimmed' },
      { method: 'DELETE', version: STRIPE_API_VERSION, idempotencyKey: 'idem-del-1' },
    ]);
  });

  it('retrieves subscriptions, lists active subscriptions, and handles cancelAndDelete idempotently', async () => {
    const methods: string[] = [];
    const fetchFn: StripeFetchFn = async (input, init) => {
      const url = String(input);
      methods.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('/v1/subscriptions?')) {
        return jsonResponse({
          data: [
            { id: 'sub_live1', customer: 'cus_1', status: 'active', currency: 'usd', items: { data: [] } },
            { id: 'sub_done1', customer: 'cus_1', status: 'canceled', currency: 'usd', items: { data: [] } },
          ],
        });
      }
      if (init?.method === 'DELETE' && url.endsWith('/v1/subscriptions/sub_missing')) {
        return jsonResponse({ error: { code: 'resource_missing', type: 'invalid_request_error' } }, 404);
      }
      if (init?.method === 'DELETE' && url.endsWith('/v1/subscriptions/sub_live1')) {
        return jsonResponse({ id: 'sub_live1', customer: 'cus_1', status: 'canceled', currency: 'usd', items: { data: [] } });
      }
      if (init?.method === 'DELETE' && url.endsWith('/v1/customers/cus_1')) {
        return jsonResponse({ id: 'cus_1', deleted: true });
      }
      return jsonResponse({ error: { code: 'unexpected' } }, 500);
    };

    const client = new StripeClient({ secretKey: 'sk_test_fixture', fetchFn });
    await client.cancelAndDelete({
      customerId: 'cus_1',
      subscriptionIds: ['sub_missing'],
      idempotencyKey: 'billing-delete:job-1',
    });

    expect(methods).toContain('DELETE https://api.stripe.com/v1/subscriptions/sub_missing');
    expect(methods).toContain('DELETE https://api.stripe.com/v1/subscriptions/sub_live1');
    expect(methods).toContain('DELETE https://api.stripe.com/v1/customers/cus_1');
  });

  it('paginates through all subscription pages via starting_after so active subscriptions past page 1 are canceled', async () => {
    const requestedUrls: string[] = [];
    const canceledSubIds: string[] = [];

    const fetchFn: StripeFetchFn = async (input, init) => {
      const url = String(input);
      requestedUrls.push(`${init?.method ?? 'GET'} ${url}`);

      if ((init?.method ?? 'GET') === 'GET' && url.includes('/v1/subscriptions?')) {
        const parsedUrl = new URL(url);
        const startingAfter = parsedUrl.searchParams.get('starting_after');
        if (!startingAfter) {
          return jsonResponse({
            has_more: true,
            data: [
              { id: 'sub_hist_001', customer: 'cus_many', status: 'canceled', currency: 'usd', items: { data: [] } },
              { id: 'sub_hist_100', customer: 'cus_many', status: 'incomplete_expired', currency: 'usd', items: { data: [] } },
            ],
          });
        }
        if (startingAfter === 'sub_hist_100') {
          return jsonResponse({
            has_more: false,
            data: [
              { id: 'sub_page2_active', customer: 'cus_many', status: 'active', currency: 'usd', items: { data: [] } },
              { id: 'sub_page2_paused', customer: 'cus_many', status: 'paused', currency: 'usd', items: { data: [] } },
              { id: 'sub_page2_canceled', customer: 'cus_many', status: 'canceled', currency: 'usd', items: { data: [] } },
            ],
          });
        }
        return jsonResponse({ error: { code: 'unexpected_cursor' } }, 400);
      }

      if (init?.method === 'DELETE' && url.includes('/v1/subscriptions/')) {
        const subId = url.split('/v1/subscriptions/')[1];
        canceledSubIds.push(subId);
        return jsonResponse({ id: subId, customer: 'cus_many', status: 'canceled', currency: 'usd', items: { data: [] } });
      }

      if (init?.method === 'DELETE' && url.endsWith('/v1/customers/cus_many')) {
        return jsonResponse({ id: 'cus_many', deleted: true });
      }

      return jsonResponse({ error: { code: 'unexpected' } }, 500);
    };

    const client = new StripeClient({ secretKey: 'sk_test_fixture', fetchFn });
    const activeSubs = await client.listActiveSubscriptions('cus_many');
    expect(activeSubs.map(sub => sub.id)).toEqual(['sub_page2_active', 'sub_page2_paused']);

    const listCalls = requestedUrls.filter(entry => entry.startsWith('GET ') && entry.includes('/v1/subscriptions?'));
    expect(listCalls).toHaveLength(2);
    expect(new URL(listCalls[0].slice(4)).searchParams.get('starting_after')).toBeNull();
    expect(new URL(listCalls[1].slice(4)).searchParams.get('starting_after')).toBe('sub_hist_100');

    await client.cancelAndDelete({
      customerId: 'cus_many',
      subscriptionIds: [],
      idempotencyKey: 'billing-delete:job-paged',
    });
    expect(canceledSubIds).toEqual(['sub_page2_active', 'sub_page2_paused']);
  });

  it('fails loudly if Stripe subscription pagination stalls or exceeds the safety page cap', async () => {
    const stalledClient = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async () => jsonResponse({ has_more: true, data: [] }),
    });
    await expect(stalledClient.listActiveSubscriptions('cus_stalled')).rejects.toThrow(
      'without advancing cursor',
    );

    let pageCounter = 0;
    const runawayClient = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async () => {
        pageCounter += 1;
        return jsonResponse({
          has_more: true,
          data: [
            { id: `sub_runaway_${pageCounter}`, customer: 'cus_runaway', status: 'canceled', currency: 'usd', items: { data: [] } },
          ],
        });
      },
    });
    await expect(runawayClient.listActiveSubscriptions('cus_runaway')).rejects.toThrow(
      'exceeded maximum pagination limit',
    );
    expect(pageCounter).toBe(50);
  });

  it('rejects malformed Stripe IDs and throws StripeApiError on upstream failure', async () => {
    const fetchFn: StripeFetchFn = async () => jsonResponse({ error: { code: 'api_error', type: 'api_error' } }, 500);
    const client = new StripeClient({ secretKey: 'sk_test_fixture', fetchFn });

    await expect(client.retrieveSubscription('../etc/passwd')).rejects.toThrow('Invalid Stripe subscription ID');
    await expect(client.retrieveSubscription('sub_valid123')).rejects.toBeInstanceOf(StripeApiError);
  });
});

describe('BillingConfig', () => {
  it('applies published portfolio quotas to a legacy catalog and accepts custom Enterprise limits', () => {
    const catalog = structuredClone(DEFAULT_BILLING_PLAN_CATALOG);
    for (const tier of ['free', 'pro', 'team', 'business'] as const) {
      catalog.tiers[tier].maxElements = 50;
      catalog.tiers[tier].maxStorageBytes = 100;
      catalog.tiers[tier].maxSessions = 75;
    }
    catalog.tiers.enterprise.maxElements = 250_000;
    catalog.tiers.enterprise.maxStorageBytes = 2 * 1024 ** 4;
    catalog.tiers.enterprise.retentionDays = 365;

    const resolved = parsePlanCatalogFromJson(JSON.stringify(catalog));

    for (const tier of ['free', 'pro', 'team', 'business'] as const) {
      expect(resolved.tiers[tier]).toEqual({
        ...DEFAULT_BILLING_PLAN_CATALOG.tiers[tier],
        maxSessions: 75,
      });
    }
    expect(resolved.tiers.enterprise).toEqual(catalog.tiers.enterprise);
  });

  it('validates DEFAULT_BILLING_PLAN_CATALOG against canonical tier limits and parses price maps and subscriptions', () => {
    expect(catalogDigest(DEFAULT_BILLING_PLAN_CATALOG)).toMatch(/^[a-f0-9]{64}$/);
    expect(parsePlanCatalogFromJson(undefined)).toBe(DEFAULT_BILLING_PLAN_CATALOG);
    expect(DEFAULT_BILLING_PLAN_CATALOG).toEqual({
      currency: 'usd',
      tiers: {
        free: {
          maxElements: null,
          maxStorageBytes: 50 * 1024 * 1024,
          maxSessions: 2,
          retentionDays: 7,
          supervisionCreditsMonthly: 0,
        },
        pro: {
          maxElements: null,
          maxStorageBytes: 1024 * 1024 * 1024,
          maxSessions: 5,
          retentionDays: 30,
          supervisionCreditsMonthly: 0,
        },
        team: {
          maxElements: null,
          maxStorageBytes: 10 * 1024 * 1024 * 1024,
          maxSessions: 10,
          retentionDays: 30,
          supervisionCreditsMonthly: 3_000,
        },
        business: {
          maxElements: null,
          maxStorageBytes: 10 * 1024 * 1024 * 1024,
          maxSessions: 25,
          retentionDays: 90,
          supervisionCreditsMonthly: 5_000,
        },
        enterprise: {
          maxElements: null,
          maxStorageBytes: 500 * 1024 * 1024 * 1024,
          maxSessions: 1_000,
          retentionDays: 90,
          supervisionCreditsMonthly: 5_000,
        },
      },
    });

    const priceCatalog = parseStripePriceMapFromJson(JSON.stringify({
      'pro:month:dollhouse': 'price_pro_dh_m',
      'pro:month:gateway': 'price_pro_gw_m',
      'team:year:dollhouse+gateway': 'price_team_bundle_y',
    }));

    expect(resolveCheckoutLineItems(priceCatalog, 'pro', 'month', ['dollhouse', 'gateway'])).toEqual([
      { price: 'price_pro_dh_m', quantity: 1 },
      { price: 'price_pro_gw_m', quantity: 1 },
    ]);
    expect(resolveCheckoutLineItems(priceCatalog, 'team', 'year', ['gateway', 'dollhouse'])).toEqual([
      { price: 'price_team_bundle_y', quantity: 1 },
    ]);
    expect(resolveCheckoutLineItems(priceCatalog, 'business', 'month', ['dollhouse'])).toBeNull();

    const now = new Date('2026-12-03T12:00:00.000Z');
    const snapshot = mapStripeSubscriptionToSnapshot({
      id: 'sub_bundle_1',
      customer: 'cus_1',
      status: 'active',
      currency: 'usd',
      currentPeriodStart: 1_764_547_200,
      currentPeriodEnd: 1_767_225_600,
      cancelAtPeriodEnd: false,
      metadata: {},
      items: [{ id: 'si_1', priceId: 'price_team_bundle_y', quantity: 3, interval: 'year' }],
    }, priceCatalog, now);

    expect(snapshot).not.toBeNull();
    expect(snapshot!.subscription).toMatchObject({
      stripeSubscriptionId: 'sub_bundle_1',
      tier: 'team',
      billingInterval: 'year',
      status: 'active',
      seatQuantity: 3,
      currency: 'usd',
      stripeUpdatedAt: null,
    });
    expect(snapshot!.items).toEqual([
      { module: 'dollhouse', stripeItemId: 'si_1', stripePriceId: 'price_team_bundle_y' },
      { module: 'gateway', stripeItemId: 'si_1', stripePriceId: 'price_team_bundle_y' },
    ]);
  });

  it('rejects unrecognized Stripe price IDs instead of falling back to metadata or default pro tier', () => {
    const priceCatalog = parseStripePriceMapFromJson(JSON.stringify({
      'pro:month:dollhouse': 'price_pro_dh_m',
    }));
    const now = new Date('2026-12-03T12:00:00.000Z');

    // Unrecognized price with spoofed/stale metadata must return null (no paid grant).
    const unmapped = mapStripeSubscriptionToSnapshot({
      id: 'sub_other_product',
      customer: 'cus_1',
      status: 'active',
      currency: 'usd',
      currentPeriodStart: 1_764_547_200,
      currentPeriodEnd: 1_767_225_600,
      cancelAtPeriodEnd: false,
      metadata: { plan: 'enterprise', interval: 'year', modules: 'dollhouse,gateway,adapters' },
      items: [{ id: 'si_unknown', priceId: 'price_unrelated_product', quantity: 1, interval: 'month' }],
    }, priceCatalog, now);
    expect(unmapped).toBeNull();

    // Empty price catalog must never invent paid grants.
    const emptyCatalogResult = mapStripeSubscriptionToSnapshot({
      id: 'sub_any',
      customer: 'cus_1',
      status: 'active',
      currency: 'usd',
      currentPeriodStart: 1_764_547_200,
      currentPeriodEnd: 1_767_225_600,
      cancelAtPeriodEnd: false,
      metadata: { plan: 'pro', modules: 'dollhouse' },
      items: [{ id: 'si_1', priceId: 'price_pro_dh_m', quantity: 1, interval: 'month' }],
    }, { entries: [] }, now);
    expect(emptyCatalogResult).toBeNull();

    // Mixed subscription: only recognized prices contribute tier/modules; unknown items are ignored.
    const mixed = mapStripeSubscriptionToSnapshot({
      id: 'sub_mixed',
      customer: 'cus_1',
      status: 'active',
      currency: 'usd',
      currentPeriodStart: 1_764_547_200,
      currentPeriodEnd: 1_767_225_600,
      cancelAtPeriodEnd: false,
      metadata: { plan: 'enterprise', modules: 'dollhouse,gateway,adapters' },
      items: [
        { id: 'si_unknown', priceId: 'price_unrelated', quantity: 10, interval: 'year' },
        { id: 'si_known', priceId: 'price_pro_dh_m', quantity: 1, interval: 'month' },
      ],
    }, priceCatalog, now);
    expect(mixed).not.toBeNull();
    expect(mixed!.subscription).toMatchObject({
      tier: 'pro',
      billingInterval: 'month',
      seatQuantity: 1,
    });
    expect(mixed!.items).toEqual([
      { module: 'dollhouse', stripeItemId: 'si_known', stripePriceId: 'price_pro_dh_m' },
    ]);
  });
});

describe('cancelActiveSubscriptionsForUser', () => {
  function mockDbWithCustomer(
    customer: { id: string; stripeCustomerId: string } | null,
    localSubs: { stripeSubscriptionId: string; status: string }[] = [],
  ): DatabaseInstance {
    let selectCall = 0;
    const tx = {
      execute: jest.fn<() => Promise<Record<string, unknown>[]>>()
        .mockResolvedValueOnce([{ canBypassRls: true }])
        .mockResolvedValueOnce([]),
      select: () => ({
        from: () => ({
          where: async () => {
            selectCall += 1;
            if (selectCall === 1) return customer ? [customer] : [];
            return localSubs;
          },
        }),
      }),
    };
    return {
      transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx),
    } as unknown as DatabaseInstance;
  }

  it('returns empty list when the user has no billing customer', async () => {
    const db = mockDbWithCustomer(null);
    const result = await cancelActiveSubscriptionsForUser('00000000-0000-4000-8000-000000000001', {
      db,
      stripe: null,
    });
    expect(result).toEqual({ canceledSubscriptionIds: [] });
  });

  it('fails closed when active subscriptions exist and Stripe is not configured', async () => {
    const db = mockDbWithCustomer(
      { id: 'c1', stripeCustomerId: 'cus_1' },
      [{ stripeSubscriptionId: 'sub_active_1', status: 'active' }],
    );
    await expect(
      cancelActiveSubscriptionsForUser('00000000-0000-4000-8000-000000000001', { db, stripe: null }),
    ).rejects.toThrow('Stripe is not configured');
  });

  it('cancels all local and remote active subscriptions and fails closed on Stripe error', async () => {
    const userId = '00000000-0000-4000-8000-000000000001';
    const db = mockDbWithCustomer(
      { id: 'c1', stripeCustomerId: 'cus_1' },
      [{ stripeSubscriptionId: 'sub_local', status: 'active' }],
    );
    const cancelSubscription = jest.fn<StripeClient['cancelSubscription']>().mockResolvedValue(null);
    const listActiveSubscriptions = jest.fn<StripeClient['listActiveSubscriptions']>().mockResolvedValue([
      {
        id: 'sub_remote',
        customer: 'cus_1',
        status: 'trialing',
        currency: 'usd',
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        metadata: {},
        items: [],
      },
    ]);

    const hook = createCancelActiveSubscriptionsForUser({
      db,
      stripe: { listActiveSubscriptions, cancelSubscription },
    });
    const res = await hook(userId);
    expect(res.canceledSubscriptionIds).toEqual(['sub_local', 'sub_remote']);
    expect(cancelSubscription).toHaveBeenCalledWith('sub_local', {
      idempotencyKey: `account-delete-cancel:${userId}:sub_local`,
    });

    const failingDb = mockDbWithCustomer(
      { id: 'c1', stripeCustomerId: 'cus_1' },
      [{ stripeSubscriptionId: 'sub_fail', status: 'active' }],
    );
    cancelSubscription.mockRejectedValueOnce(new StripeApiError('Stripe outage', 503));
    await expect(
      cancelActiveSubscriptionsForUser(userId, {
        db: failingDb,
        stripe: { listActiveSubscriptions: async () => [], cancelSubscription },
      }),
    ).rejects.toThrow('Stripe outage');
  });

  it('treats an already-deleted Stripe customer (404 or resource_missing) as successful cleanup', async () => {
    const userId = '00000000-0000-4000-8000-000000000001';

    // Case 1: Remote customer returns HTTP 404 with no local active subscriptions.
    const dbNoLocal = mockDbWithCustomer({ id: 'c1', stripeCustomerId: 'cus_deleted_404' }, []);
    const stripe404 = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async () => jsonResponse({ error: { code: 'resource_missing', type: 'invalid_request_error' } }, 404),
    });
    await expect(
      cancelActiveSubscriptionsForUser(userId, { db: dbNoLocal, stripe: stripe404 }),
    ).resolves.toEqual({ canceledSubscriptionIds: [] });

    // Case 2: Remote customer returns HTTP 400 with stripeCode='resource_missing' and stale local active subscription.
    const dbWithStaleLocal = mockDbWithCustomer(
      { id: 'c2', stripeCustomerId: 'cus_deleted_400' },
      [{ stripeSubscriptionId: 'sub_stale_local', status: 'active' }],
    );
    const stripeResourceMissing = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.includes('/v1/subscriptions?')) {
          return jsonResponse({ error: { code: 'resource_missing', type: 'invalid_request_error' } }, 400);
        }
        if (init?.method === 'DELETE' && url.endsWith('/v1/subscriptions/sub_stale_local')) {
          return jsonResponse({ error: { code: 'resource_missing', type: 'invalid_request_error' } }, 404);
        }
        return jsonResponse({ error: { code: 'unexpected' } }, 500);
      },
    });
    await expect(
      cancelActiveSubscriptionsForUser(userId, { db: dbWithStaleLocal, stripe: stripeResourceMissing }),
    ).resolves.toEqual({ canceledSubscriptionIds: ['sub_stale_local'] });
  });

  it('still fails closed on non-404 Stripe errors (500, auth 401, network) during customer subscription lookup', async () => {
    const userId = '00000000-0000-4000-8000-000000000001';

    const stripe500 = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async () => jsonResponse({ error: { code: 'api_error', type: 'api_error' } }, 500),
    });
    await expect(
      cancelActiveSubscriptionsForUser(userId, {
        db: mockDbWithCustomer({ id: 'c1', stripeCustomerId: 'cus_err_500' }, []),
        stripe: stripe500,
      }),
    ).rejects.toBeInstanceOf(StripeApiError);

    const stripe401 = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async () => jsonResponse({ error: { code: 'api_key_expired', type: 'authentication_error' } }, 401),
    });
    await expect(
      cancelActiveSubscriptionsForUser(userId, {
        db: mockDbWithCustomer({ id: 'c1', stripeCustomerId: 'cus_err_401' }, []),
        stripe: stripe401,
      }),
    ).rejects.toBeInstanceOf(StripeApiError);

    const stripeNetworkErr = new StripeClient({
      secretKey: 'sk_test_fixture',
      fetchFn: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(
      cancelActiveSubscriptionsForUser(userId, {
        db: mockDbWithCustomer({ id: 'c1', stripeCustomerId: 'cus_err_net' }, []),
        stripe: stripeNetworkErr,
      }),
    ).rejects.toThrow('fetch failed');
  });
});

describe('subscription currency', () => {
  const base = { id: 'sub_currency', customer: 'cus_1', status: 'active' };
  const catalog = parseStripePriceMapFromJson(JSON.stringify({ 'pro:month:gateway': 'price_known' }));
  const at = new Date('2030-01-01T00:00:00Z');
  const client = (body: unknown) => new StripeClient({ secretKey: 'unit', fetchFn: async () => jsonResponse(body) });

  function projected(currency: unknown, priceId: string): StripeSubscription {
    return {
      ...base, currency: currency as string, currentPeriodStart: null, currentPeriodEnd: null,
      metadata: {}, cancelAtPeriodEnd: false, items: [{ id: 'si_1', priceId, quantity: 1 }],
    };
  }

  it.each([undefined, null, 1, {}, '', '   ', ' usd', 'usd ', 'usd\n', 'US', 'USDA', 'us1', 'u$d', 'uſd', 'ＵＳＤ'])(
    'rejects %j before price selection or unmapped projection', async currency => {
      const result = client({ ...base, currency }).retrieveSubscription(base.id);
      await expect(result).rejects.toBeInstanceOf(StripeSubscriptionCurrencyError);
      await expect(result).rejects.toMatchObject({
        status: 502, message: 'Invalid subscription currency', stripeCode: 'invalid_subscription_currency',
      });
      for (const price of ['price_known', 'price_other']) {
        const sub = projected(currency, price);
        expect(() => mapStripeSubscriptionToSnapshot(sub, catalog, at)).toThrow(StripeSubscriptionCurrencyError);
        expect(() => extractUnmappedSubscriptionState(sub)).toThrow(StripeSubscriptionCurrencyError);
      }
    },
  );

  it.each([['USD', 'usd'], ['uSd', 'usd'], ['EUR', 'eur']])('retains and normalizes %s', async (currency, expected) => {
    const sub = await client({ ...base, currency }).retrieveSubscription(base.id);
    expect(sub.currency).toBe(expected);
    const mapped = mapStripeSubscriptionToSnapshot(projected(currency, 'price_known'), catalog, at);
    expect(mapped?.subscription.currency).toBe(expected);
    expect(mapStripeSubscriptionToSnapshot(sub, catalog, at)).toBeNull();
    expect(extractUnmappedSubscriptionState(sub).currency).toBe(expected);
  });

  it('propagates missing currency from a later page and cancellation as an upstream failure', async () => {
    const fetchFn = jest.fn<StripeFetchFn>()
      .mockResolvedValueOnce(jsonResponse({ has_more: true, data: [{ ...base, id: 'sub_first', currency: 'usd' }] }))
      .mockResolvedValueOnce(jsonResponse({ has_more: false, data: [base] }));
    const stripe = new StripeClient({ secretKey: 'unit', fetchFn });
    await expect(stripe.listActiveSubscriptions(base.customer)).rejects.toBeInstanceOf(StripeSubscriptionCurrencyError);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await expect(client(base).cancelSubscription(base.id)).rejects.toBeInstanceOf(StripeSubscriptionCurrencyError);
  });
});
