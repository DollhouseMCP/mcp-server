import { jest } from '@jest/globals';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DEFAULT_BILLING_PLAN_CATALOG } from '../../../../src/billing/BillingConfig.js';
import { createEntitlementUnavailableError } from '../../../../src/billing/EntitlementDeniedError.js';
import { PromoService } from '../../../../src/billing/PostgresBilling.js';
import { promoCodes, promoRedemptions } from '../../../../src/database/schema/billing.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { createUserIdResolver } from '../../../../src/database/UserContext.js';
import type { DiContainerFacade } from '../../../../src/di/DiContainerFacade.js';
import { PackageResourceLocator } from '../../../../src/paths/PackageResourceLocator.js';
import { ContextTracker } from '../../../../src/security/encryption/ContextTracker.js';
import { SecureYamlParser } from '../../../../src/security/secureYamlParser.js';
import { slugNameKey } from '../../../../src/storage/ElementNameKeys.js';
import { SessionActivationRegistry } from '../../../../src/state/SessionActivationState.js';
import { CONSOLE_SIGNUP_INTENT_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import { resolveSelfSignupUserContext } from '../../../../src/web-console/WebConsoleRegistrar.js';
import {
  PostgresSelfSignupBillingProvisioner,
  type ISelfSignupBillingProvisioner,
} from '../../../../src/web-console/signup/SelfSignupBillingProvisioner.js';
import {
  DEFAULT_STARTER_ELEMENT_SPECS,
  STARTER_ELEMENT_COUNT,
  loadBundledStarterElements,
  PortfolioStoreStarterPortfolioProvisioner,
  type IStarterPortfolioProvisioner,
} from '../../../../src/web-console/signup/StarterPortfolioProvisioner.js';
import {
  SelfSignupAccountProvisioner,
  SIGNUP_PENDING_PROVISIONING_MODEL,
  type ITosConsentStore,
} from '../../../../src/web-console/signup/SelfSignupAccountProvisioner.js';
import {
  claimSignupIntentForSubject, createSignupIntent, getClaimedSignupIntentSubject, readSignupIntentFromCookie,
} from '../../../../src/auth/embedded-as/signupIntentStore.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { ManagerBackedPortfolioElementStore } from '../../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { PortfolioElementAlreadyExistsError } from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import { createRealManagerSuite } from '../../../helpers/di-mocks.js';
import { deriveSnapshot } from '../../../../src/billing/model.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const ACCEPTED_AT = new Date('2026-12-03T18:10:00.000Z');

function createMockBillingDb() {
  const insertedPromoCodes: Array<typeof promoCodes.$inferInsert & { id: string }> = [];
  const insertedRedemptions: Array<typeof promoRedemptions.$inferInsert> = [];
  const dialect = new PgDialect();

  const tx = {
    execute: jest.fn(() => Promise.resolve([{ canBypassRls: true, currentUser: 'postgres' }])),
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        innerJoin: jest.fn(() => ({
          where: jest.fn((filter: SQL) => ({
            limit: () => {
              const { params } = dialect.sqlToQuery(filter);
              const prior = insertedRedemptions.filter(row => row.userId === params[0]
                && insertedPromoCodes.some(code => code.id === row.promoCodeId && code.campaignTag === params[1]));
              return Promise.resolve(prior.slice(0, 1));
            },
          })),
        })),
        where: jest.fn((filter: SQL) => ({
          for: () => Promise.resolve([{ id: USER_ID }]),
          limit: () => {
            const { params } = dialect.sqlToQuery(filter);
            return Promise.resolve(insertedPromoCodes.filter(code => code.codeHash === params[0]));
          },
        })),
      })),
    })),
    insert: jest.fn((table: unknown) => ({
      values: jest.fn((value: typeof promoCodes.$inferInsert | typeof promoRedemptions.$inferInsert) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            if (table === promoCodes && 'codeHash' in value) {
              if (insertedPromoCodes.some(code => code.codeHash === value.codeHash)) return Promise.resolve([]);
              const id = String(insertedPromoCodes.length + 1);
              insertedPromoCodes.push({ ...value, id });
              return Promise.resolve([{ id }]);
            }
            if (table === promoRedemptions && 'promoCodeId' in value) {
              insertedRedemptions.push(value);
              return Promise.resolve([{ id: String(insertedRedemptions.length) }]);
            }
            throw new Error('Unexpected table');
          },
        }),
      })),
    })),
  };
  const db = {
    transaction: jest.fn((fn: (txArg: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as DatabaseInstance;
  return { db, insertedPromoCodes, insertedRedemptions };
}

describe('PortfolioStoreStarterPortfolioProvisioner', () => {
  it('scopes binding, reads, and authoring writes to the new user and uses the bound store', async () => {
    const bound = new InMemoryPortfolioElementStore();
    const unbound = new InMemoryPortfolioElementStore();
    const create = jest.spyOn(bound, 'create');
    const listByUser = jest.spyOn(bound, 'listByUser');
    let contextUserId: string | undefined;
    const bindForOperation = jest.fn((userId: string) => {
      expect(contextUserId).toBe(userId);
      return Promise.resolve(bound);
    });
    const assertOperationBinding = jest.fn(() => expect(contextUserId).toBe(USER_ID));
    Object.assign(bound, { assertOperationBinding });
    Object.assign(unbound, { bindForOperation });
    const provisioner = new PortfolioStoreStarterPortfolioProvisioner({
      portfolioStore: unbound,
      now: () => ACCEPTED_AT,
      withUserContext: async (userId, work) => {
        contextUserId = userId;
        try { return await work(); } finally { contextUserId = undefined; }
      },
    });

    await expect(provisioner.provisionForUser(USER_ID)).resolves.toEqual({ provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false });
    expect(bindForOperation).toHaveBeenCalledWith(USER_ID);
    expect(listByUser).toHaveBeenCalledWith(USER_ID);
    expect(create.mock.calls.map(([input]) => input.name)).toEqual(DEFAULT_STARTER_ELEMENT_SPECS.map(spec => spec.name));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID, writeIntent: 'authoring', now: ACCEPTED_AT }));
    expect(assertOperationBinding).toHaveBeenCalledTimes(1);
    await expect(provisioner.provisionForUser(USER_ID)).resolves.toEqual({ provisionedCount: 0, skippedExisting: true });
    expect(create).toHaveBeenCalledTimes(STARTER_ELEMENT_COUNT);
  });

  it('accepts a duplicate create and continues seeding the remaining elements', async () => {
    const store = new InMemoryPortfolioElementStore();
    const create = jest.spyOn(store, 'create').mockRejectedValueOnce(new PortfolioElementAlreadyExistsError());
    const provisioner = new PortfolioStoreStarterPortfolioProvisioner({ portfolioStore: store });
    await expect(provisioner.provisionForUser(USER_ID)).resolves.toEqual({ provisionedCount: STARTER_ELEMENT_COUNT - 1, skippedExisting: false });
    expect(create).toHaveBeenCalledTimes(STARTER_ELEMENT_COUNT);
  });

  it('resumes a partial seed while preserving previously written elements', async () => {
    const store = new InMemoryPortfolioElementStore();
    const originalCreate = store.create.bind(store);
    const create = jest.spyOn(store, 'create')
      .mockImplementationOnce(originalCreate)
      .mockRejectedValueOnce(new Error('Storage unavailable'));
    const provisioner = new PortfolioStoreStarterPortfolioProvisioner({ portfolioStore: store });
    const recordStarted = jest.fn(() => Promise.resolve());

    await expect(provisioner.provisionForUser(USER_ID, { resume: false, recordStarted })).rejects.toThrow('Storage unavailable');
    const existing = (await store.listByUser(USER_ID)).items;
    expect(existing).toHaveLength(1);
    await expect(provisioner.provisionForUser(USER_ID, { resume: true, recordStarted })).resolves.toEqual({
      provisionedCount: STARTER_ELEMENT_COUNT - 1, skippedExisting: false,
    });
    expect((await store.listByUser(USER_ID)).items).toContainEqual(existing[0]);
    expect(recordStarted).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(STARTER_ELEMENT_COUNT + 2);
  });

  it('retries a denied late member before any ensembles, even with ensembles supplied first', async () => {
    const store = new InMemoryPortfolioElementStore();
    const items = await loadBundledStarterElements();
    const ensembles = items.filter(item => item.elementType === 'ensembles');
    const members = items.filter(item => item.elementType !== 'ensembles');
    const provisioner = new PortfolioStoreStarterPortfolioProvisioner({
      portfolioStore: store, loadStarterElements: async () => [...ensembles, ...members],
    });
    const recordStarted = jest.fn(async () => {});
    const denial = createEntitlementUnavailableError('/billing', 'dollhouse', 'storage_bytes', 'Quota unavailable');
    const originalCreate = store.create.bind(store);
    const create = jest.spyOn(store, 'create').mockImplementation(async input => {
      if (input.name === members.at(-1)!.name) throw denial;
      return originalCreate(input);
    });

    await expect(provisioner.provisionForUser(USER_ID, { resume: false, recordStarted })).rejects.toBe(denial);
    expect(create.mock.calls.map(([input]) => input.name)).toEqual(members.map(item => item.name));
    const partial = (await store.listByUser(USER_ID)).items;
    expect(partial).toHaveLength(members.length - 1);

    create.mockImplementation(originalCreate);
    await expect(provisioner.provisionForUser(USER_ID, { resume: true, recordStarted })).resolves.toEqual({
      provisionedCount: ensembles.length + 1, skippedExisting: false,
    });
    const complete = (await store.listByUser(USER_ID)).items;
    expect(complete).toHaveLength(STARTER_ELEMENT_COUNT);
    expect(complete).toEqual(expect.arrayContaining(partial));
    expect(recordStarted).toHaveBeenCalledTimes(1);
  });

  it('does not mark an incomplete bundle as started or write any partial ensemble', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    const recordStarted = jest.fn(async () => {});
    const provisioner = new PortfolioStoreStarterPortfolioProvisioner({
      portfolioStore,
      specs: [...DEFAULT_STARTER_ELEMENT_SPECS, { elementType: 'skills', name: 'missing', relativePath: 'data/skills/missing.md' }],
    });
    await expect(provisioner.provisionForUser(USER_ID, { resume: false, recordStarted })).rejects.toThrow('missing.md');
    expect(recordStarted).not.toHaveBeenCalled();
    expect((await portfolioStore.listByUser(USER_ID)).items).toEqual([]);
  });

  it('loads and saves all bundled starter definitions with the real manager validators', async () => {
    const portfolioDir = await mkdtemp(path.join(tmpdir(), 'starter-portfolio-managers-'));
    try {
      const suite = createRealManagerSuite(portfolioDir);
      const store = new ManagerBackedPortfolioElementStore({
        managers: {
          personas: suite.personaManager,
          skills: suite.skillManager,
          templates: suite.templateManager,
          agents: suite.agentManager,
          memories: suite.memoryManager,
          ensembles: suite.ensembleManager,
        },
        getCurrentUserId: () => USER_ID,
      });
      const provisioner = new PortfolioStoreStarterPortfolioProvisioner({ portfolioStore: store });
      await expect(provisioner.provisionForUser(USER_ID)).resolves.toEqual({ provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false });
      const report = await store.listByUser(USER_ID);
      expect(report.complete).toBe(true);
      expect(report.failures).toEqual([]);
      expect(report.items.map(item => [item.type, slugNameKey(item.name), item.validationStatus]).sort())
        .toEqual(DEFAULT_STARTER_ELEMENT_SPECS.map(spec => [spec.elementType, spec.name, 'valid']).sort());

      const guide = await store.findByName(USER_ID, 'memories', 'welcome-to-dollhouse-guide');
      expect(guide?.metadata).toMatchObject({ author: 'DollhouseMCP', name: 'welcome-to-dollhouse-guide' });
      expect(guide?.tags).toContain('onboarding');
      const original = await readFile('data/memories/welcome-to-dollhouse-guide.yaml', 'utf8');
      expect(SecureYamlParser.parseRawYaml(guide!.content).entries)
        .toMatchObject(SecureYamlParser.parseRawYaml(original).entries as object[]);
      for (const name of ['workspace-preferences', 'project-notes']) {
        const scaffold = await store.findByName(USER_ID, 'memories', name);
        expect(scaffold?.metadata).toMatchObject({ name, author: 'DollhouseMCP', privacyLevel: 'private' });
        expect(SecureYamlParser.parseRawYaml(scaffold!.content).entries).toEqual([]);
      }
    } finally {
      await rm(portfolioDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('binds SessionActivationRegistry for hosted starter seeding when memory guard is off and DOLLHOUSE_USER is unset, cleaning up on success and failure', async () => {
    const previousUser = process.env.DOLLHOUSE_USER;
    delete process.env.DOLLHOUSE_USER;
    try {
      const tracker = new ContextTracker();
      const registry = new SessionActivationRegistry('stdio-default');
      const unguardedResolver = createUserIdResolver(tracker, registry, false);
      const guardedResolver = createUserIdResolver(tracker, registry, true);
      const services = new Map<string, unknown>([
        ['ContextTracker', tracker],
        ['SessionActivationRegistry', registry],
      ]);
      const container = {
        scopeOf: () => undefined,
        hasRegistration: (name: string) => services.has(name),
        resolve: <T>(name: string) => services.get(name) as T,
      } as unknown as DiContainerFacade;

      const withUserContext = resolveSelfSignupUserContext(container, () => ACCEPTED_AT);
      expect(withUserContext).toBeDefined();

      const backingStore = new InMemoryPortfolioElementStore();
      const resolvedIds: string[] = [];
      const originalList = backingStore.listByUser.bind(backingStore);
      const originalCreate = backingStore.create.bind(backingStore);
      jest.spyOn(backingStore, 'listByUser').mockImplementation(userId => {
        resolvedIds.push(unguardedResolver(), guardedResolver());
        return originalList(userId);
      });
      jest.spyOn(backingStore, 'create').mockImplementation(input => {
        resolvedIds.push(unguardedResolver(), guardedResolver());
        return originalCreate(input);
      });

      const provisioner = new PortfolioStoreStarterPortfolioProvisioner({
        portfolioStore: backingStore,
        withUserContext,
        now: () => ACCEPTED_AT,
      });

      await expect(provisioner.provisionForUser(USER_ID)).resolves.toEqual({ provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false });
      expect(resolvedIds).toHaveLength((1 + STARTER_ELEMENT_COUNT) * 2);
      expect(resolvedIds.every(id => id === USER_ID)).toBe(true);
      expect(registry.size).toBe(0);

      // Failure path also disposes the temporary session activation entry without leaking.
      await expect(
        withUserContext!(USER_ID, () => {
          expect(unguardedResolver()).toBe(USER_ID);
          expect(registry.size).toBe(1);
          return Promise.reject(new Error('Simulated seeding error'));
        }),
      ).rejects.toThrow('Simulated seeding error');
      expect(registry.size).toBe(0);
    } finally {
      if (previousUser === undefined) {
        delete process.env.DOLLHOUSE_USER;
      } else {
        process.env.DOLLHOUSE_USER = previousUser;
      }
    }
  });
});

describe('PostgresSelfSignupBillingProvisioner (Free, reverse trial, and promo code without card)', () => {
  const fixedNow = new Date('2026-12-03T18:00:00.000Z');

  it('provisions default Free tier without credit card when trialDays=0 and no promo code', async () => {
    const { db, insertedRedemptions } = createMockBillingDb();
    const freeSnapshot = {
      ...deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [], [], fixedNow),
      authzVersion: 1,
    };
    const billing = { reconcile: jest.fn(() => Promise.resolve(freeSnapshot)) };
    const promoService = { redeem: jest.fn(() => Promise.resolve('redemption-id')) };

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
        DEFAULT_BILLING_PLAN_CATALOG,
        [{ id: 'g1', tier: 'pro', modules: ['dollhouse', 'gateway'], source: 'promo', activeUntil: expectedExpiry }],
        [],
        fixedNow,
      ),
      authzVersion: 2,
    };
    const billing = { reconcile: jest.fn(() => Promise.resolve(proSnapshot)) };
    const promoService = { redeem: jest.fn(() => Promise.resolve('redemption-id')) };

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

  it('grants one reverse trial per user across configuration changes, including after expiration', async () => {
    const { db, insertedPromoCodes, insertedRedemptions } = createMockBillingDb();
    const billing = { reconcile: jest.fn(() => Promise.resolve({
      ...deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [], [], fixedNow), authzVersion: 1,
    })) };
    const promoService = { redeem: () => Promise.resolve('redemption-id') };
    const original = new PostgresSelfSignupBillingProvisioner({
      db, billing, promoService,
      now: () => fixedNow, trial: { durationDays: 30, tier: 'pro', modules: ['dollhouse'] },
    });
    const changed = new PostgresSelfSignupBillingProvisioner({
      db, billing, promoService,
      now: () => new Date(fixedNow.getTime() + 45 * 86_400_000),
      trial: { durationDays: 14, tier: 'team', modules: ['gateway'] },
    });

    await expect(original.provisionInitialEntitlement({ userId: USER_ID })).resolves.toMatchObject({ grantKind: 'reverse_trial' });
    await expect(changed.provisionInitialEntitlement({ userId: USER_ID })).resolves.toMatchObject({ grantKind: 'free' });
    expect(insertedPromoCodes).toHaveLength(1);
    await expect(changed.provisionInitialEntitlement({ userId: OTHER_USER_ID })).resolves.toMatchObject({ grantKind: 'reverse_trial' });
    expect(insertedRedemptions).toMatchObject([
      { userId: USER_ID, grantedTier: 'pro', grantedModules: ['dollhouse'] },
      { userId: OTHER_USER_ID, grantedTier: 'team', grantedModules: ['gateway'] },
    ]);
    expect(billing.reconcile).toHaveBeenCalledTimes(3);
  });

  it('redeems ?code= promo without card (verifiedCard=false) and handles card_required gracefully', async () => {
    const { db } = createMockBillingDb();
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_BILLING_PLAN_CATALOG,
        [{ id: 'p1', tier: 'team', modules: ['dollhouse'], source: 'promo', activeUntil: null }],
        [],
        fixedNow,
      ),
      authzVersion: 2,
    };
    const billing = { reconcile: jest.fn(() => Promise.resolve(proSnapshot)) };
    const promoService = { redeem: jest.fn(() => Promise.resolve('redemption-1')) };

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
      ...deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, [], [], fixedNow),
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

  it('classifies short/malformed ?code=WELCOME validation errors from PromoService as invalid and still grants reverse trial', async () => {
    const { db, insertedRedemptions } = createMockBillingDb();
    const expectedExpiry = new Date(fixedNow.getTime() + 14 * 86_400_000);
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_BILLING_PLAN_CATALOG,
        [{ id: 'rt-1', tier: 'pro', modules: ['dollhouse'], source: 'promo', activeUntil: expectedExpiry }],
        [],
        fixedNow,
      ),
      authzVersion: 1,
    };
    const billing = { reconcile: jest.fn(() => Promise.resolve(proSnapshot)) };
    const realPromoService = new PromoService(db, { consume: () => Promise.resolve(true) });

    const billingProvisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: 14, tier: 'pro', modules: ['dollhouse'] },
      billing,
      promoService: realPromoService,
      now: () => fixedNow,
    });

    const result = await billingProvisioner.provisionInitialEntitlement({
      userId: USER_ID,
      promoCode: 'WELCOME',
    });
    expect(result.promoStatus).toBe('invalid');
    expect(result.grantKind).toBe('reverse_trial');
    expect(result.effectiveTier).toBe('pro');
    expect(insertedRedemptions).toHaveLength(1);
    expect(billing.reconcile).toHaveBeenCalledWith({ userId: USER_ID }, fixedNow);

    // End-to-end through SelfSignupAccountProvisioner completes without pendingRetry.
    const storage = new InMemoryAuthStorageLayer();
    const handle = await createSignupIntent(storage, {
      provider: 'github',
      tosAcceptedAt: fixedNow,
      params: { code: 'WELCOME' },
      now: fixedNow,
    });
    await claimSignupIntentForSubject(storage, handle.intentHash, 'github_welcome', { isNewAccount: true });
    const accountProvisioner = new SelfSignupAccountProvisioner({
      authStorage: storage,
      tosConsentStore: { recordTosAcceptance: () => Promise.resolve() },
      starterPortfolio: { provisionForUser: () => Promise.resolve({ provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false }) },
      billingProvisioner,
      now: () => fixedNow,
    });
    const outcome = await accountProvisioner.completeIfPresent({
      cookieHeader: `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(handle.cookieValue)}`,
      userId: OTHER_USER_ID,
      sub: 'github_welcome',
      returnTo: '/ui/',
    });
    expect(outcome).toMatchObject({
      handled: true,
      pendingRetry: false,
      clearIntentCookie: true,
      returnTo: '/ui/?welcome=1&promo_status=invalid',
      billing: expect.objectContaining({
        effectiveTier: 'pro',
        grantKind: 'reverse_trial',
        promoStatus: 'invalid',
      }),
    });
    await expect(storage.genericGet(SIGNUP_PENDING_PROVISIONING_MODEL, OTHER_USER_ID)).resolves.toBeNull();
  });

  it('reports grantKind=reverse_trial on retry after an earlier attempt committed the trial but failed to reconcile', async () => {
    const { db, insertedRedemptions } = createMockBillingDb();
    const expectedExpiry = new Date(fixedNow.getTime() + 14 * 86_400_000);
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_BILLING_PLAN_CATALOG,
        [{ id: 'rt-retry', tier: 'pro', modules: ['dollhouse'], source: 'promo', activeUntil: expectedExpiry }],
        [],
        fixedNow,
      ),
      authzVersion: 1,
    };
    const billing = {
      reconcile: jest.fn<() => Promise<typeof proSnapshot>>()
        .mockRejectedValueOnce(new Error('Reconcile transiently failed'))
        .mockResolvedValueOnce(proSnapshot),
    };
    let currentTime = fixedNow;
    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: 14, tier: 'pro', modules: ['dollhouse'] },
      billing,
      promoService: { redeem: () => Promise.resolve('redemption-id') },
      now: () => currentTime,
    });

    await expect(provisioner.provisionInitialEntitlement({ userId: USER_ID })).rejects.toThrow('Reconcile transiently failed');
    expect(insertedRedemptions).toHaveLength(1);

    currentTime = new Date(fixedNow.getTime() + 5_000);
    const retryResult = await provisioner.provisionInitialEntitlement({ userId: USER_ID });
    expect(retryResult.grantKind).toBe('reverse_trial');
    expect(retryResult.effectiveTier).toBe('pro');
    expect(insertedRedemptions).toHaveLength(1);
    expect(billing.reconcile).toHaveBeenCalledTimes(2);
  });
});

async function signupFixture(claim: 'new' | 'existing' | 'unclaimed' = 'new') {
  const storage = new InMemoryAuthStorageLayer();
  const handle = await createSignupIntent(storage, {
    provider: 'github',
    tosAcceptedAt: ACCEPTED_AT,
    params: { plan: 'pro', interval: 'year', code: 'C'.repeat(40), client: 'claude-code' },
    now: ACCEPTED_AT,
  });
  const sub = 'github_12345';
  if (claim !== 'unclaimed') {
    await claimSignupIntentForSubject(storage, handle.intentHash, sub, { isNewAccount: claim === 'new' });
  }
  const recordTosAcceptance = jest.fn<ITosConsentStore['recordTosAcceptance']>(() => Promise.resolve());
  const provisionForUser = jest.fn<IStarterPortfolioProvisioner['provisionForUser']>(
    () => Promise.resolve({ provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false }),
  );
  const provisionInitialEntitlement = jest.fn<ISelfSignupBillingProvisioner['provisionInitialEntitlement']>(
    () => Promise.resolve({ effectiveTier: 'pro', grantKind: 'promo', promoStatus: 'applied' }),
  );
  const provisionerOptions = {
    authStorage: storage,
    tosConsentStore: { recordTosAcceptance },
    starterPortfolio: { provisionForUser },
    billingProvisioner: { provisionInitialEntitlement },
    now: () => ACCEPTED_AT,
  };
  const provisioner = new SelfSignupAccountProvisioner(provisionerOptions);
  const cookieHeader = `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(handle.cookieValue)}`;
  const input = { cookieHeader, userId: USER_ID, sub, returnTo: '/ui/' };
  return {
    input, provisioner, provisionerOptions, storage, handle,
    recordTosAcceptance, provisionForUser, provisionInitialEntitlement,
    readIntent: () => readSignupIntentFromCookie(cookieHeader, storage, ACCEPTED_AT.getTime()),
    readPending: () => storage.genericGet(SIGNUP_PENDING_PROVISIONING_MODEL, USER_ID),
  };
}

describe('SelfSignupAccountProvisioner', () => {
  it('records ToS, grants billing before seeding, and consumes the intent once across concurrent callbacks', async () => {
    const fixture = await signupFixture();
    const { provisioner, input } = fixture;
    const [first, replay] = await Promise.all([
      provisioner.completeIfPresent(input), provisioner.completeIfPresent(input),
    ]);

    expect(first).toMatchObject({
      handled: true, clearIntentCookie: true, pendingRetry: false,
      tosAcceptedAt: ACCEPTED_AT, starterElementsProvisioned: STARTER_ELEMENT_COUNT,
      returnTo: '/ui/?welcome=1&plan=pro&interval=year&client=claude-code&promo_status=applied',
    });
    expect(replay).toEqual({ handled: false, clearIntentCookie: true, returnTo: '/ui/' });
    expect(fixture.recordTosAcceptance).toHaveBeenCalledWith(USER_ID, ACCEPTED_AT);
    expect(fixture.provisionInitialEntitlement).toHaveBeenCalledWith({ userId: USER_ID, promoCode: 'C'.repeat(40) });
    expect(fixture.provisionInitialEntitlement.mock.invocationCallOrder[0])
      .toBeLessThan(fixture.provisionForUser.mock.invocationCallOrder[0]);
    expect(fixture.recordTosAcceptance).toHaveBeenCalledTimes(1);
    await expect(fixture.readIntent()).resolves.toBeNull();
    await expect(fixture.readPending()).resolves.toBeNull();
  });

  it.each([
    { kind: 'subject mismatch', claim: 'new' as const, sub: 'github_99999' },
    { kind: 'unclaimed', claim: 'unclaimed' as const, sub: 'github_12345' },
    { kind: 'existing account', claim: 'existing' as const, sub: 'github_12345' },
  ])('leaves a $kind intent unconsumed without provisioning while clearing the browser cookie', async ({ claim, sub }) => {
    const fixture = await signupFixture(claim);
    await expect(fixture.provisioner.completeIfPresent({ ...fixture.input, sub }))
      .resolves.toEqual({ handled: false, clearIntentCookie: true, returnTo: fixture.input.returnTo });
    await expect(fixture.readIntent()).resolves.not.toBeNull();
    await expect(fixture.readPending()).resolves.toBeNull();
    expect(fixture.recordTosAcceptance).not.toHaveBeenCalled();
    expect(fixture.provisionInitialEntitlement).not.toHaveBeenCalled();
    expect(fixture.provisionForUser).not.toHaveBeenCalled();
  });

  it('does not request clearing the intent cookie when no signup intent cookie was sent', async () => {
    const fixture = await signupFixture('existing');
    await expect(fixture.provisioner.completeIfPresent({ ...fixture.input, cookieHeader: undefined }))
      .resolves.toEqual({ handled: false, returnTo: fixture.input.returnTo });
  });

  it('scrubs plaintext promo code from persisted pending state once billingDone is true', async () => {
    const fixture = await signupFixture();
    fixture.provisionForUser.mockRejectedValueOnce(new Error('Starter seeding unavailable'));

    await expect(fixture.provisioner.completeIfPresent(fixture.input))
      .resolves.toMatchObject({ handled: true, pendingRetry: true, clearIntentCookie: false });

    const savedPending = await fixture.readPending() as {
      billingDone?: boolean;
      starterDone?: boolean;
      params?: Record<string, unknown>;
      billingResult?: { promoStatus?: string };
    } | null;
    expect(savedPending).not.toBeNull();
    expect(savedPending?.billingDone).toBe(true);
    expect(savedPending?.starterDone).toBe(false);
    expect(savedPending?.params).toEqual({ plan: 'pro', interval: 'year', client: 'claude-code' });
    expect(savedPending?.params).not.toHaveProperty('code');
    expect(savedPending?.billingResult?.promoStatus).toBe('applied');

    // Retry still completes cleanly and preserves promo_status=applied in returnTo.
    await expect(fixture.provisioner.completeIfPresent(fixture.input)).resolves.toMatchObject({
      handled: true,
      pendingRetry: false,
      clearIntentCookie: true,
      returnTo: '/ui/?welcome=1&plan=pro&interval=year&client=claude-code&promo_status=applied',
    });
  });

  it.each([true, false])('retries only failed billing when the cookie is present=%s', async sendCookie => {
    const fixture = await signupFixture();
    fixture.provisionInitialEntitlement.mockRejectedValueOnce(new Error('Billing unavailable'));
    await expect(fixture.provisioner.completeIfPresent(fixture.input))
      .resolves.toMatchObject({ handled: true, clearIntentCookie: false, pendingRetry: true });
    await expect(fixture.readPending()).resolves.toMatchObject({ tosDone: true, billingDone: false, starterDone: true });
    await expect(fixture.readIntent()).resolves.not.toBeNull();

    const retry = new SelfSignupAccountProvisioner(fixture.provisionerOptions);
    const cookieHeader = sendCookie ? fixture.input.cookieHeader : undefined;
    await expect(retry.completeIfPresent({ ...fixture.input, cookieHeader }))
      .resolves.toMatchObject({ handled: true, clearIntentCookie: sendCookie, pendingRetry: false });
    expect(fixture.recordTosAcceptance).toHaveBeenCalledTimes(1);
    expect(fixture.provisionForUser).toHaveBeenCalledTimes(1);
    expect(fixture.provisionInitialEntitlement).toHaveBeenCalledTimes(2);
    await expect(fixture.readPending()).resolves.toBeNull();
    await expect(fixture.readIntent()).resolves.toBeNull();
  });

  it.each(['starter', 'ToS'])('keeps the intent active and retries a failed %s write', async step => {
    const fixture = await signupFixture();
    const failed = step === 'starter' ? fixture.provisionForUser : fixture.recordTosAcceptance;
    failed.mockRejectedValueOnce(new Error('Temporarily unavailable'));

    await expect(fixture.provisioner.completeIfPresent(fixture.input)).resolves.toMatchObject({ pendingRetry: true });
    await expect(fixture.readIntent()).resolves.not.toBeNull();
    await expect(fixture.provisioner.completeIfPresent(fixture.input)).resolves.toMatchObject({ pendingRetry: false });
    await expect(fixture.readIntent()).resolves.toBeNull();
    await expect(fixture.readPending()).resolves.toBeNull();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(fixture.provisionInitialEntitlement).toHaveBeenCalledTimes(1);
  });

  it('keeps the original new-account flag when the same subject claims again', async () => {
    const fixture = await signupFixture('existing');
    const { storage, handle: { intentHash }, input: { sub } } = fixture;
    await expect(claimSignupIntentForSubject(storage, intentHash, sub)).resolves.toBe(true);
    await expect(getClaimedSignupIntentSubject(storage, intentHash)).resolves.toEqual({ sub, isNewAccount: false });
    await expect(claimSignupIntentForSubject(storage, intentHash, 'github_other')).resolves.toBe(false);
  });
});

interface DockerfileCopyEntry {
  readonly fromStage: string | null;
  readonly source: string;
  readonly destination: string;
}

function parseDockerfileStages(source: string): Map<string, string[]> {
  const stages = new Map<string, string[]>();
  let currentStage: string | null = null;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const fromMatch = /^FROM\s+\S+\s+AS\s+([A-Za-z0-9._-]+)$/iu.exec(line);
    if (fromMatch) {
      currentStage = fromMatch[1];
      stages.set(currentStage, []);
      continue;
    }
    if (currentStage) {
      stages.get(currentStage)!.push(line);
    }
  }
  return stages;
}

function normalizeAppRelativePath(rawPath: string): string {
  return rawPath
    .replace(/^\/app\//u, '')
    .replace(/^\.\//u, '')
    .replace(/\/+$/u, '');
}

function extractStageDataCopies(stageLines: readonly string[]): DockerfileCopyEntry[] {
  const entries: DockerfileCopyEntry[] = [];
  for (const line of stageLines) {
    if (!line.startsWith('COPY ')) continue;
    const tokens = line.slice('COPY '.length).trim().split(/\s+/u);
    let fromStage: string | null = null;
    const operands: string[] = [];
    for (const token of tokens) {
      if (token.startsWith('--from=')) {
        fromStage = token.slice('--from='.length);
      } else if (!token.startsWith('--')) {
        operands.push(token);
      }
    }
    if (operands.length < 2) continue;
    const rawDest = operands.at(-1)!;
    const destIsDirTarget = rawDest.endsWith('/');
    const normalizedDest = normalizeAppRelativePath(rawDest);
    for (const rawSrc of operands.slice(0, -1)) {
      const src = normalizeAppRelativePath(rawSrc);
      const dest = destIsDirTarget && path.posix.extname(src) !== ''
        ? path.posix.join(normalizedDest, path.posix.basename(src))
        : normalizedDest;
      if (dest === 'data' || dest.startsWith('data/')) {
        entries.push({ fromStage, source: src, destination: dest });
      }
    }
  }
  return entries;
}

function isAssetCoveredByCopies(copies: readonly DockerfileCopyEntry[], relativePath: string): boolean {
  return copies.some((entry) => {
    if (entry.destination === relativePath) return true;
    return relativePath.startsWith(`${entry.destination}/`);
  });
}

function matchGlobSegment(pattern: string, segment: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === segment;
  const parts = pattern.split('*');
  let cursor = 0;
  if (parts[0] && !segment.startsWith(parts[0])) return false;
  cursor = parts[0].length;
  const lastPart = parts.at(-1)!;
  if (lastPart && !segment.endsWith(lastPart)) return false;
  const limit = segment.length - lastPart.length;
  if (limit < cursor) return false;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!part) continue;
    const found = segment.indexOf(part, cursor);
    if (found === -1 || found + part.length > limit) return false;
    cursor = found + part.length;
  }
  return true;
}

function matchGlobSegments(
  patternParts: readonly string[],
  pathParts: readonly string[],
  pi = 0,
  si = 0,
): boolean {
  if (pi === patternParts.length) return si === pathParts.length;
  const token = patternParts[pi];
  if (token === '**') {
    if (matchGlobSegments(patternParts, pathParts, pi + 1, si)) return true;
    return si < pathParts.length && matchGlobSegments(patternParts, pathParts, pi, si + 1);
  }
  if (si >= pathParts.length) return false;
  return matchGlobSegment(token, pathParts[si]) && matchGlobSegments(patternParts, pathParts, pi + 1, si + 1);
}

function isCoveredByPackageFiles(filesEntries: readonly string[], relativePath: string): boolean {
  let included = false;
  const pathParts = relativePath.split('/');
  for (const rawEntry of filesEntries) {
    const isNegated = rawEntry.startsWith('!');
    const entry = (isNegated ? rawEntry.slice(1) : rawEntry).replace(/^\.\//u, '').replace(/\/+$/u, '');
    const matched = entry.includes('*')
      ? matchGlobSegments(entry.split('/'), pathParts)
      : entry === relativePath || relativePath.startsWith(`${entry}/`);
    if (matched) {
      included = !isNegated;
    }
  }
  return included;
}

describe('Starter portfolio asset packaging parity', () => {
  const repoRoot = process.cwd();

  it('verifies every declared starter element exists on disk and is packaged in npm files', async () => {
    const pkgJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      files?: string[];
    };
    const packageFiles = pkgJson.files ?? [];
    const verifyScript = await readFile(path.join(repoRoot, 'scripts', 'verify-npm-package-assets.mjs'), 'utf8');

    expect(verifyScript).toContain('...DEFAULT_STARTER_ELEMENT_SPECS.map(spec => spec.relativePath)');
    for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
      const diskPath = path.resolve(repoRoot, spec.relativePath);
      const info = await stat(diskPath);
      expect(info.isFile()).toBe(true);
      expect(info.size).toBeGreaterThan(0);
      expect(isCoveredByPackageFiles(packageFiles, spec.relativePath)).toBe(true);
    }
  });

  it.each([
    {
      dockerfile: 'docker/Dockerfile',
      dockerignore: '.dockerignore',
      requiresBuilderCopy: true,
    },
    {
      dockerfile: 'docker/Dockerfile.prebuilt',
      dockerignore: 'docker/Dockerfile.prebuilt.dockerignore',
      requiresBuilderCopy: false,
    },
  ])(
    'bundles and loads every starter asset in $dockerfile runtime-assets stage',
    async ({ dockerfile, dockerignore, requiresBuilderCopy }) => {
      const dockerfileSource = await readFile(path.join(repoRoot, dockerfile), 'utf8');
      const dockerignoreSource = await readFile(path.join(repoRoot, dockerignore), 'utf8');
      const stages = parseDockerfileStages(dockerfileSource);

      // Ensure dockerignore does not exclude any starter asset directory or file.
      const ignorePatterns = dockerignoreSource
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));
      for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
        const assetDir = path.posix.dirname(spec.relativePath);
        expect(ignorePatterns).not.toContain('data/');
        expect(ignorePatterns).not.toContain('data');
        expect(ignorePatterns).not.toContain(`${assetDir}/`);
        expect(ignorePatterns).not.toContain(assetDir);
        expect(ignorePatterns).not.toContain(spec.relativePath);
      }

      if (requiresBuilderCopy) {
        const builderLines = stages.get('builder') ?? [];
        const builderDataCopies = extractStageDataCopies(builderLines);
        for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
          expect(isAssetCoveredByCopies(builderDataCopies, spec.relativePath)).toBe(true);
        }
      }

      const runtimeAssetsLines = stages.get('runtime-assets') ?? [];
      const runtimeDataCopies = extractStageDataCopies(runtimeAssetsLines);
      expect(runtimeDataCopies.length).toBeGreaterThan(0);
      for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
        expect(isAssetCoveredByCopies(runtimeDataCopies, spec.relativePath)).toBe(true);
      }

      const productionLines = stages.get('production') ?? [];
      expect(
        productionLines.some(line => line.includes('COPY --from=runtime-assets') && line.endsWith(' /app /app')),
      ).toBe(true);

      // Simulate the distroless /app tree with ONLY the data/ paths copied by this Dockerfile's
      // runtime-assets stage (and a dist/ locator tree with no src/ tree present).
      const simulatedAppRoot = await mkdtemp(path.join(tmpdir(), 'starter-portfolio-docker-parity-'));
      try {
        await mkdir(path.join(simulatedAppRoot, 'dist', 'paths'), { recursive: true });
        for (const copyEntry of runtimeDataCopies) {
          const srcPath = path.resolve(repoRoot, copyEntry.source);
          const dstPath = path.resolve(simulatedAppRoot, copyEntry.destination);
          await mkdir(path.dirname(dstPath), { recursive: true });
          await cp(srcPath, dstPath, { recursive: true });
        }

        const compiledLocatorUrl = pathToFileURL(
          path.join(simulatedAppRoot, 'dist', 'paths', 'PackageResourceLocator.js'),
        ).href;
        const prodLocator = new PackageResourceLocator(compiledLocatorUrl);
        const loaded = await loadBundledStarterElements(DEFAULT_STARTER_ELEMENT_SPECS, prodLocator);

        expect(loaded).toHaveLength(STARTER_ELEMENT_COUNT);
        for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
          const match = loaded.find(item => item.elementType === spec.elementType && item.name === spec.name);
          expect(match).toBeDefined();
          expect(match!.rawContent.trim().length).toBeGreaterThan(50);
        }
      } finally {
        await rm(simulatedAppRoot, { recursive: true, force: true });
      }
    },
  );
});
