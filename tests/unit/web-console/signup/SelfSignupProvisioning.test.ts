import { jest } from '@jest/globals';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { CONSOLE_SIGNUP_INTENT_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import {
  DEFAULT_SELF_SIGNUP_PLAN_CATALOG,
  PostgresSelfSignupBillingProvisioner,
  type ISelfSignupBillingProvisioner,
} from '../../../../src/web-console/signup/SelfSignupBillingProvisioner.js';
import {
  DEFAULT_STARTER_ELEMENT_SPECS,
  loadBundledStarterElements,
  PostgresStarterPortfolioProvisioner,
  type IStarterPortfolioProvisioner,
} from '../../../../src/web-console/signup/StarterPortfolioProvisioner.js';
import {
  SelfSignupAccountProvisioner,
  type ITosConsentStore,
} from '../../../../src/web-console/signup/SelfSignupAccountProvisioner.js';
import { createSignupIntent } from '../../../../src/web-console/signup/SignupIntentStore.js';
import { catalogDigest, deriveSnapshot } from '../../../../src/billing/model.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

function createMockRlsDatabase(existingElementRows: Array<{ id: string }> = []) {
  const executedQueries: string[] = [];
  const insertedElements: Array<Record<string, unknown>> = [];
  const insertedTags: Array<Record<string, unknown>> = [];
  let seq = 0;

  const tx = {
    execute: jest.fn(async (query: { queryChunks?: unknown[] }) => {
      const text = JSON.stringify(query);
      executedQueries.push(text);
      return [];
    }),
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(async () => existingElementRows),
        })),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn((val: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (Array.isArray(val)) {
          insertedTags.push(...val);
          return { onConflictDoNothing: jest.fn(async () => []) };
        }
        insertedElements.push(val);
        seq += 1;
        const rowId = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
        return {
          onConflictDoNothing: jest.fn(() => ({
            returning: jest.fn(async () => [{ id: rowId }]),
          })),
        };
      }),
    })),
  };

  const db = {
    transaction: jest.fn(async (fn: (txArg: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as DatabaseInstance;

  return { db, tx, executedQueries, insertedElements, insertedTags };
}

function createMockBillingDb() {
  const insertedPromoCodes: Array<Record<string, unknown>> = [];
  const insertedRedemptions: Array<Record<string, unknown>> = [];
  const tx = {
    execute: jest.fn(async () => [{ canBypassRls: true, currentUser: 'postgres' }]),
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          for: jest.fn(async () => [{ id: USER_ID }]),
          limit: jest.fn(async () => [{ id: '22222222-2222-4222-8222-222222222222' }]),
        })),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn((val: Record<string, unknown>) => {
        if ('codeHash' in val) {
          insertedPromoCodes.push(val);
          return {
            onConflictDoNothing: jest.fn(() => ({
              returning: jest.fn(async () => [{ id: '22222222-2222-4222-8222-222222222222' }]),
            })),
          };
        }
        insertedRedemptions.push(val);
        return { onConflictDoNothing: jest.fn(async () => []) };
      }),
    })),
  };
  const db = {
    transaction: jest.fn(async (fn: (txArg: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as DatabaseInstance;
  return { db, insertedPromoCodes, insertedRedemptions };
}

describe('PostgresStarterPortfolioProvisioner (RLS-isolated starter portfolio)', () => {
  it('writes starter elements and tags strictly inside withUserContext RLS transaction', async () => {
    const { db, executedQueries, insertedElements, insertedTags } = createMockRlsDatabase([]);
    const provisioner = new PostgresStarterPortfolioProvisioner({
      db,
      loadStarterElements: async () => [
        {
          elementType: 'personas',
          name: 'dollhouse-expert',
          rawContent: '---\nname: dollhouse-expert\ndescription: Starter helper\ntags:\n  - starter\n  - guide\n---\nHello!',
        },
        {
          elementType: 'skills',
          name: 'code-review',
          rawContent: '---\nname: code-review\ndescription: Review code\ntags:\n  - engineering\n---\nReview body',
        },
      ],
    });

    const result = await provisioner.provisionForUser(USER_ID);
    expect(result).toEqual({ provisionedCount: 2, skippedExisting: false });

    // Confirm PostgreSQL RLS context was set to the target userId before writes.
    expect(executedQueries.some(q => q.includes('app.current_user_id') && q.includes(USER_ID))).toBe(true);
    expect(insertedElements).toHaveLength(2);
    expect(insertedElements.every(el => el.userId === USER_ID && el.visibility === 'private')).toBe(true);
    expect(insertedTags).toHaveLength(3);
    expect(insertedTags.every(tag => tag.userId === USER_ID)).toBe(true);
  });

  it('loads all default starter elements from package-root data/ directory on disk', async () => {
    const loaded = await loadBundledStarterElements();
    expect(loaded).toHaveLength(DEFAULT_STARTER_ELEMENT_SPECS.length);
    for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
      const match = loaded.find(item => item.elementType === spec.elementType && item.name === spec.name);
      expect(match).toBeDefined();
      expect(match!.rawContent.trim().length).toBeGreaterThan(50);
    }

    // Also verify default PostgresStarterPortfolioProvisioner (no loadStarterElements override)
    // inserts all 4 bundled elements into RLS-scoped storage.
    const { db, insertedElements } = createMockRlsDatabase([]);
    const defaultProvisioner = new PostgresStarterPortfolioProvisioner({ db });
    const result = await defaultProvisioner.provisionForUser(USER_ID);
    expect(result).toEqual({
      provisionedCount: DEFAULT_STARTER_ELEMENT_SPECS.length,
      skippedExisting: false,
    });
    expect(insertedElements).toHaveLength(DEFAULT_STARTER_ELEMENT_SPECS.length);
  });

  it('skips provisioning idempotently when the user already has elements', async () => {
    const { db, insertedElements } = createMockRlsDatabase([{ id: 'existing-element-id' }]);
    const provisioner = new PostgresStarterPortfolioProvisioner({
      db,
      loadStarterElements: async () => [
        { elementType: 'personas', name: 'dollhouse-expert', rawContent: '---\nname: dollhouse-expert\n---\nBody' },
      ],
    });

    const result = await provisioner.provisionForUser(USER_ID);
    expect(result).toEqual({ provisionedCount: 0, skippedExisting: true });
    expect(insertedElements).toHaveLength(0);
  });
});

describe('PostgresSelfSignupBillingProvisioner (Free, reverse trial, and promo code without card)', () => {
  const fixedNow = new Date('2026-12-03T18:00:00.000Z');

  it('exposes the canonical fallback PlanCatalog across all tiers', () => {
    expect(catalogDigest(DEFAULT_SELF_SIGNUP_PLAN_CATALOG)).toMatch(/^[a-f0-9]{64}$/);
    expect(DEFAULT_SELF_SIGNUP_PLAN_CATALOG).toEqual({
      currency: 'usd',
      tiers: {
        free: {
          maxElements: 50,
          maxStorageBytes: 50 * 1024 * 1024,
          maxSessions: 2,
          retentionDays: 7,
          supervisionCreditsMonthly: 0,
        },
        pro: {
          maxElements: 500,
          maxStorageBytes: 1024 * 1024 * 1024,
          maxSessions: 5,
          retentionDays: 30,
          supervisionCreditsMonthly: 0,
        },
        team: {
          maxElements: 2_500,
          maxStorageBytes: 10 * 1024 * 1024 * 1024,
          maxSessions: 10,
          retentionDays: 30,
          supervisionCreditsMonthly: 3_000,
        },
        business: {
          maxElements: 10_000,
          maxStorageBytes: 50 * 1024 * 1024 * 1024,
          maxSessions: 25,
          retentionDays: 90,
          supervisionCreditsMonthly: 5_000,
        },
        enterprise: {
          maxElements: 100_000,
          maxStorageBytes: 500 * 1024 * 1024 * 1024,
          maxSessions: 1_000,
          retentionDays: 90,
          supervisionCreditsMonthly: 5_000,
        },
      },
    });
  });

  it('provisions default Free tier without credit card when trialDays=0 and no promo code', async () => {
    const { db, insertedRedemptions } = createMockBillingDb();
    const freeSnapshot = {
      ...deriveSnapshot(DEFAULT_SELF_SIGNUP_PLAN_CATALOG, [], [], fixedNow),
      authzVersion: 1,
    };
    const billing = { reconcile: jest.fn(async () => freeSnapshot) };
    const promoService = { redeem: jest.fn(async () => 'redemption-id') };

    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: 0, tier: 'pro', modules: ['dollhouse'] },
      billing,
      promoService,
      now: () => fixedNow,
    });

    const result = await provisioner.provisionInitialEntitlement({ userId: USER_ID });
    expect(result.effectiveTier).toBe('free');
    expect(result.grantKind).toBe('free');
    expect(insertedRedemptions).toHaveLength(0);
    expect(promoService.redeem).not.toHaveBeenCalled();
    expect(billing.reconcile).toHaveBeenCalledWith({ userId: USER_ID }, fixedNow);
  });

  it('grants configurable no-card reverse trial driven by server config durationDays', async () => {
    const { db, insertedPromoCodes, insertedRedemptions } = createMockBillingDb();
    const trialDays = 21;
    const expectedExpiry = new Date(fixedNow.getTime() + trialDays * 86_400_000);
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_SELF_SIGNUP_PLAN_CATALOG,
        [{ id: 'g1', tier: 'pro', modules: ['dollhouse', 'gateway'], source: 'promo', activeUntil: expectedExpiry }],
        [],
        fixedNow,
      ),
      authzVersion: 2,
    };
    const billing = { reconcile: jest.fn(async () => proSnapshot) };
    const promoService = { redeem: jest.fn(async () => 'redemption-id') };

    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: trialDays, tier: 'pro', modules: ['dollhouse', 'gateway'] },
      billing,
      promoService,
      now: () => fixedNow,
    });

    const result = await provisioner.provisionInitialEntitlement({ userId: USER_ID });
    expect(result.effectiveTier).toBe('pro');
    expect(result.grantKind).toBe('reverse_trial');
    expect(insertedPromoCodes).toHaveLength(1);
    expect(insertedPromoCodes[0].durationDays).toBe(21);
    expect(insertedPromoCodes[0].requiresCard).toBe(false);
    expect(insertedRedemptions).toHaveLength(1);
    expect(insertedRedemptions[0].userId).toBe(USER_ID);
    expect(insertedRedemptions[0].grantExpiresAt).toEqual(expectedExpiry);
  });

  it('redeems ?code= promo without card (verifiedCard=false) and handles card_required gracefully', async () => {
    const { db } = createMockBillingDb();
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_SELF_SIGNUP_PLAN_CATALOG,
        [{ id: 'p1', tier: 'team', modules: ['dollhouse'], source: 'promo', activeUntil: null }],
        [],
        fixedNow,
      ),
      authzVersion: 2,
    };
    const billing = { reconcile: jest.fn(async () => proSnapshot) };
    const promoService = { redeem: jest.fn(async () => 'redemption-1') };

    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: 0, tier: 'pro', modules: ['dollhouse'] },
      billing,
      promoService,
      now: () => fixedNow,
    });

    const applied = await provisioner.provisionInitialEntitlement({
      userId: USER_ID,
      promoCode: 'A'.repeat(40),
    });
    expect(applied.grantKind).toBe('promo');
    expect(applied.promoStatus).toBe('applied');
    expect(promoService.redeem).toHaveBeenCalledWith({ userId: USER_ID }, 'A'.repeat(40), false);

    // Card-required promo (PB006) falls back cleanly to Free tier with promoStatus='card_required'.
    const freeSnapshot = {
      ...deriveSnapshot(DEFAULT_SELF_SIGNUP_PLAN_CATALOG, [], [], fixedNow),
      authzVersion: 1,
    };
    billing.reconcile.mockResolvedValueOnce(freeSnapshot);
    promoService.redeem.mockRejectedValueOnce(Object.assign(new Error('verified card required'), { code: 'PB006' }));

    const cardRequired = await provisioner.provisionInitialEntitlement({
      userId: USER_ID,
      promoCode: 'B'.repeat(40),
    });
    expect(cardRequired.grantKind).toBe('free');
    expect(cardRequired.promoStatus).toBe('card_required');
  });
});

describe('SelfSignupAccountProvisioner (atomic single-use intent + ToS persistence)', () => {
  it('consumes signup intent once, persists tos_accepted_at, seeds portfolio, and provisions billing', async () => {
    const storage = new InMemoryAuthStorageLayer();
    const acceptedAt = new Date('2026-12-03T18:10:00.000Z');
    const handle = await createSignupIntent(storage, {
      provider: 'github',
      tosAcceptedAt: acceptedAt,
      params: { plan: 'pro', interval: 'year', code: 'C'.repeat(40), client: 'claude-code' },
      now: acceptedAt,
    });

    const tosConsentStore: ITosConsentStore = {
      recordTosAcceptance: jest.fn(async () => undefined),
    };
    const starterPortfolio: IStarterPortfolioProvisioner = {
      provisionForUser: jest.fn(async () => ({ provisionedCount: 4, skippedExisting: false })),
    };
    const billingProvisioner: ISelfSignupBillingProvisioner = {
      provisionInitialEntitlement: jest.fn(async () => ({
        effectiveTier: 'pro' as const,
        grantKind: 'promo' as const,
        promoStatus: 'applied' as const,
      })),
    };

    const provisioner = new SelfSignupAccountProvisioner({
      authStorage: storage,
      tosConsentStore,
      starterPortfolio,
      billingProvisioner,
      now: () => acceptedAt,
    });

    const cookieHeader = `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(handle.cookieValue)}`;
    const first = await provisioner.completeIfPresent({
      cookieHeader,
      userId: USER_ID,
      sub: 'github_12345',
      returnTo: '/ui/?welcome=1&plan=pro&interval=year&client=claude-code',
    });

    expect(first.handled).toBe(true);
    expect(first.tosAcceptedAt).toEqual(acceptedAt);
    expect(first.starterElementsProvisioned).toBe(4);
    expect(first.returnTo).toBe('/ui/?welcome=1&plan=pro&interval=year&client=claude-code&promo_status=applied');
    expect(first.returnTo).not.toContain('CCCC');
    expect(tosConsentStore.recordTosAcceptance).toHaveBeenCalledWith(USER_ID, acceptedAt);
    expect(starterPortfolio.provisionForUser).toHaveBeenCalledWith(USER_ID);
    expect(billingProvisioner.provisionInitialEntitlement).toHaveBeenCalledWith({
      userId: USER_ID,
      promoCode: 'C'.repeat(40),
    });

    // Replay of the same signup intent cookie is a no-op (single-use enforcement).
    const replay = await provisioner.completeIfPresent({
      cookieHeader,
      userId: USER_ID,
      sub: 'github_12345',
      returnTo: '/ui/',
    });
    expect(replay.handled).toBe(false);
    expect(tosConsentStore.recordTosAcceptance).toHaveBeenCalledTimes(1);
  });
});
