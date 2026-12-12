import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import { withSystemContext } from '../../../src/database/admin.js';
import { withUserContext } from '../../../src/database/rls.js';
import { getErrorCode, type DrizzleTx } from '../../../src/database/db-utils.js';
import { adminAuditEvents, securityAuditEvents, users, userAdminRoles } from '../../../src/database/schema/index.js';
import * as b from '../../../src/database/schema/billing.js';
import { principalWhere, PostgresBilling, PromoService, UserScopedPostgresBillingReader, generatePromoCode } from '../../../src/billing/PostgresBilling.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { createPostgresSelfSignupBillingProvisioner } from '../../../src/web-console/signup/SelfSignupBillingProvisioner.js';
import { catalogDigest, principalKey, REVERSE_TRIAL_CAMPAIGN_TAG, type PlanCatalog, type Principal, type Snapshot } from '../../../src/billing/model.js';
import { BillingService } from '../../../src/billing/BillingService.js';
import { PostgresBillingConsoleStore } from '../../../src/billing/BillingStore.js';
import { signStripeWebhookPayload, StripeClient, StripeSubscriptionCurrencyError, type StripeFetchFn } from '../../../src/billing/StripeClient.js';
import { EntitlementReader } from '../../../src/billing/EntitlementReader.js';
import { DEFAULT_BILLING_PLAN_CATALOG } from '../../../src/billing/BillingConfig.js';
import { EntitlementEnforcer } from '../../../src/billing/EntitlementEnforcer.js';
import { EntitlementElementWriteAdmission } from '../../../src/billing/EntitlementElementWriteAdmission.js';
import type { ElementWriteAdmissionPort, ElementWriteDescriptor } from '../../../src/billing/ElementWriteAdmissionPort.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { slugNameKey } from '../../../src/storage/ElementNameKeys.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { DEFAULT_STARTER_ELEMENT_SPECS, STARTER_ELEMENT_COUNT, PortfolioStoreStarterPortfolioProvisioner } from '../../../src/web-console/signup/StarterPortfolioProvisioner.js';
import { createRealManagerSuite } from '../../helpers/di-mocks.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { measureElementStorageUsage } from '../../../src/storage/ElementStorageUsageReporter.js';
import { StripeWebhookService } from '../../../src/billing/StripeWebhookService.js';
import { SupervisionCreditEvaluator, type SupervisionCreditAlert } from '../../../src/billing/SupervisionCreditEvaluator.js';
import { thresholdAlertId } from '../../../src/billing/creditSpend.js';
import { createDatabaseConnection } from '../../../src/database/connection.js';
import { UsageLedger } from '../../../src/billing/UsageLedger.js';
import { syncSubscription, type VerifiedSubscriptionSnapshot } from '../../../src/billing/SubscriptionSync.js';
import { AdminComps, type AdminCompAuditContext, type AdminCompGrantInput } from '../../../src/billing/AdminComps.js';
import { BillingCleanup } from '../../../src/billing/BillingCleanup.js';
import { applyBillingEvent } from '../../../src/billing/WebhookLedger.js';
import { purgeBillingUserDataWithTx } from '../../../src/billing/purge.js';
import { deleteConsolePrincipalWithTx } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { PostgresAdminAuditWriter } from '../../../src/web-console/audit/PostgresAdminAuditWriter.js';
import { verifyAdminAuditRow, type AdminAuditChainMaterial } from '../../../src/web-console/audit/AdminAuditChain.js';
import { TEST_DB_ADMIN_URL, buildSkillContent, closeTestDb, fixedUserId, getTestAdminDb, getTestDb, isDatabaseAvailable } from './test-db-helpers.js';

const limits = (n: number) => ({ maxElements: n, maxStorageBytes: n * 1000, maxSessions: n, retentionDays: n, supervisionCreditsMonthly: n });
const catalog: PlanCatalog = { currency: 'usd', tiers: { free: { ...limits(1), supervisionCreditsMonthly: 0 }, pro: limits(10), team: limits(20), business: limits(30), enterprise: limits(40) } };
const now = new Date();
const later = new Date(now.getTime() + 86_400_000 * 10);
const prior = new Date(now.getTime() - 86_400_000);
const auditKeyMaterial = { keyId: 'billing-test-hmac-key', key: randomBytes(32) };
let available = false;
const ownedUsers: string[] = []; const ownedOrgs: string[] = []; const ownedPromos: string[] = []; const ownedCustomers: string[] = []; const ownedEvents: string[] = [];
const admin = () => getTestAdminDb();
const service = () => new PostgresBilling(admin(), catalog);
function billingConsole(at: Date, fetchFn = jest.fn<StripeFetchFn>()) {
  return new BillingService({
    store: new PostgresBillingConsoleStore(admin(), catalog, { consume: async () => true }),
    stripe: new StripeClient({ secretKey: randomUUID(), fetchFn }),
    priceCatalog: { entries: [{ stripePriceId: 'price_bundle', tier: 'pro', interval: 'month', modules: ['dollhouse', 'gateway'] }] },
    publicBaseUrl: 'https://console.example.test',
    now: () => at,
  });
}
const compAuditWriter = () => new PostgresAdminAuditWriter(admin(), { resolve: async () => auditKeyMaterial });
async function compAuditRows(compId: string): Promise<AdminAuditChainMaterial[]> {
  const rows = await admin().select().from(adminAuditEvents)
    .where(eq(adminAuditEvents.resourceId, compId)).orderBy(adminAuditEvents.sequenceId);
  // Preserve the database's JSONB key order when verifying the signed payload.
  return rows.map(row => ({
    ...row,
    actorRole: row.actorRole as AdminAuditChainMaterial['actorRole'],
    actorCapabilityRole: row.actorCapabilityRole as AdminAuditChainMaterial['actorCapabilityRole'],
    capability: row.capability as AdminAuditChainMaterial['capability'],
    argsRedacted: row.argsRedacted as AdminAuditChainMaterial['argsRedacted'],
    result: row.result as AdminAuditChainMaterial['result'],
    resultDetailRedacted: row.resultDetailRedacted as AdminAuditChainMaterial['resultDetailRedacted'],
  }));
}
const compAuditContext = (actorUserId: string): AdminCompAuditContext => ({
  actorUserId,
  actorSub: `billing-test:${actorUserId}`,
  actorRole: 'admin',
  actorCapabilityRole: 'admin',
  actorConsoleSessionHash: Buffer.alloc(32, 9),
  capability: 'console:admin:accounts',
  elevationAcr: 'urn:dollhouse:acr:admin-mfa',
  elevationAmr: ['mfa'],
  elevationAuthTime: now,
  correlationId: randomUUID(),
  endpoint: 'POST /api/v1/admin/billing/comps',
  clientIp: '198.51.100.20',
  userAgent: 'billing-integration-test',
});
async function user(): Promise<string> { const id = randomUUID(); await admin().insert(users).values({ id, username: `billing-test-${id}` }); ownedUsers.push(id); return id; }
async function organization(): Promise<string> {
  const [org] = await admin().insert(b.organizations).values({}).returning();
  ownedOrgs.push(org.id);
  return org.id;
}
async function principalCustomer(principal: Principal) {
  const stripeCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
  ownedCustomers.push(stripeCustomerId);
  const [row] = await admin().insert(b.billingCustomers).values({ ...principal, stripeCustomerId }).returning();
  return row;
}
const customer = (userId: string) => principalCustomer({ userId });
async function promo(overrides: Partial<typeof b.promoCodes.$inferInsert> = {}) { const code = generatePromoCode(); const [row] = await admin().insert(b.promoCodes).values({ codeHash: code.codeHash, codePrefix: code.codePrefix, tier: 'pro', modules: ['gateway'], durationDays: 30, ...overrides }).returning(); ownedPromos.push(row.id); return { row, code }; }
async function sqlCode(work: Promise<unknown>, code: string) { try { await work; throw new Error('Expected PostgreSQL refusal'); } catch (error) { expect(getErrorCode(error)).toBe(code); } }
async function subscription(userId: string, modules: ('dollhouse' | 'gateway' | 'adapters')[] = ['dollhouse', 'gateway']) {
  const c = await customer(userId);
  const input: VerifiedSubscriptionSnapshot = {
    subscription: { stripeSubscriptionId: `sub_${randomUUID()}`, tier: 'pro', billingInterval: 'month', status: 'active', seatQuantity: 1, currency: 'usd', currentPeriodStart: prior, currentPeriodEnd: later },
    items: modules.map(module => ({ module, stripeItemId: 'si_bundle', stripePriceId: 'price_bundle' })), fetchedAt: now,
  };
  await syncSubscription(admin(), { userId }, input); return { c, input };
}

beforeAll(async () => { available = await isDatabaseAvailable(); if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Billing PostgreSQL proof required'); });
afterAll(async () => {
  if (!available) return;
  await admin().delete(userAdminRoles).where(inArray(userAdminRoles.userId, ownedUsers));
  await ownedUsers.reduce<Promise<void>>(async (prev, id) => {
    await prev;
    await withSystemContext(admin(), async tx => {
      await purgeBillingUserDataWithTx(tx, id);
      try {
        await tx.transaction(async sp => { await sp.delete(users).where(eq(users.id, id)); });
      } catch (error) {
        // Users referenced by retained tamper-evident admin_audit_events stay as tombstones.
        if (getErrorCode(error) !== '23503') throw error;
      }
    });
  }, Promise.resolve());
  await ownedOrgs.reduce<Promise<void>>(async (prev, id) => { await prev; await admin().delete(b.organizations).where(eq(b.organizations.id, id)); }, Promise.resolve());
  await ownedPromos.reduce<Promise<void>>(async (prev, id) => { await prev; await admin().delete(b.promoCodes).where(eq(b.promoCodes.id, id)); }, Promise.resolve());
  await ownedCustomers.reduce<Promise<void>>(async (prev, id) => { await prev; await admin().delete(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId, id)); }, Promise.resolve());
  await ownedEvents.reduce<Promise<void>>(async (prev, id) => { await prev; await admin().delete(b.billingWebhookEvents).where(eq(b.billingWebhookEvents.stripeEventId, id)); }, Promise.resolve());
  await closeTestDb();
});

describe('hosted portfolio storage quotas', () => {
  const planCatalog = DEFAULT_BILLING_PLAN_CATALOG;
  const metadata = { author: 'test-author', version: '1.0.0', description: 'Storage quota fixture', tags: [] };

  function hostedEnforcer() {
    const billing = new PostgresBilling(admin(), planCatalog);
    const reader = new EntitlementReader(new UserScopedPostgresBillingReader(getTestDb(), planCatalog), undefined, {
      ensureSnapshot: async principal => { await billing.reconcile(principal); },
    });
    return new EntitlementEnforcer({ reader, billingEnabled: true });
  }

  function admittedSkills(userId: string) {
    const admission = new EntitlementElementWriteAdmission(hostedEnforcer());
    return new DatabaseStorageLayer(getTestDb(), fixedUserId(userId), 'skills', () => admission);
  }

  it('admits every hosted starter write for a fresh Free principal, including serialized memory bytes', async () => {
    if (!available) return;
    const userId = await user();
    const enforcer = hostedEnforcer();
    expect(await enforcer.readAccess({ userId })).toMatchObject({ effectiveTier: 'free' });
    const admission = new EntitlementElementWriteAdmission(enforcer);
    const admitted: ElementWriteDescriptor[] = [];
    const recordingAdmission: ElementWriteAdmissionPort = {
      async prepare(id) {
        const prepared = await admission.prepare(id);
        if (!prepared) throw new Error('Starter write bypassed billing');
        return {
          async admit(tx, write) {
            await prepared.admit(tx, write);
            admitted.push(write);
          },
        };
      },
    };
    const getCurrentUserId = fixedUserId(userId);
    const storageLayerFactory = new DatabaseStorageLayerFactory(getTestDb(), getCurrentUserId, () => recordingAdmission);
    const directory = await mkdtemp(path.join(tmpdir(), 'free-starters-'));
    try {
      const suite = createRealManagerSuite(directory, { storageLayerFactory });
      const portfolioStore = new ManagerBackedPortfolioElementStore({
        getCurrentUserId,
        managers: {
          personas: suite.personaManager, skills: suite.skillManager, templates: suite.templateManager,
          agents: suite.agentManager, memories: suite.memoryManager, ensembles: suite.ensembleManager,
        },
      });
      const provisioner = new PortfolioStoreStarterPortfolioProvisioner({ portfolioStore });
      await expect(provisioner.provisionForUser(userId)).resolves.toEqual({
        provisionedCount: STARTER_ELEMENT_COUNT, skippedExisting: false,
      });
      expect(admitted.map(write => [write.userId, write.elementType, slugNameKey(write.elementName)]))
        .toEqual(DEFAULT_STARTER_ELEMENT_SPECS.map(spec => [userId, spec.elementType, spec.name]));
      const usage = await withUserContext(getTestDb(), userId, tx => measureElementStorageUsage(tx, userId));
      expect(usage).toEqual({
        elementCount: STARTER_ELEMENT_COUNT,
        storageBytes: admitted.reduce((sum, write) => sum + write.byteSize, 0),
      });
      expect(usage.storageBytes).toBeLessThanOrEqual(100_000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000); // The complete seed takes a separate metered transaction for each element.

  it('accepts a Free write at 50 MB and rolls back one byte of additional growth', async () => {
    if (!available) return;
    const userId = await user();
    const content = buildSkillContent('last-skill');
    const limit = 50 * 1024 ** 2;
    const fillerBytes = 400 * 1024;
    // Seed 128 existing rows whose combined size leaves room for the final write.
    await admin().execute(sql`
      INSERT INTO elements (user_id, element_type, name, raw_content, content_hash, byte_size)
      SELECT ${userId}, 'skills', 'filler-' || row_no, repeat('a', bytes), repeat('a', 64), bytes
      FROM generate_series(1, 128) AS row_no
      CROSS JOIN LATERAL (
        SELECT ${fillerBytes}::int - CASE WHEN row_no = 128 THEN ${Buffer.byteLength(content)}::int ELSE 0 END AS bytes
      ) AS sizes
    `);

    const skills = admittedSkills(userId);
    const elementId = await skills.writeContent('skills', 'last-skill', content, metadata);
    await expect(skills.writeContent('skills', 'last-skill', content + 'x', metadata)).rejects.toMatchObject({
      decision: { status: 402, payload: {
        error: { code: 'ENTITLEMENT_LIMIT_EXCEEDED', resource: 'storage_bytes', limit, current: limit },
      } },
    });
    await expect(skills.readContent(elementId)).resolves.toBe(content);
  });

  it('refreshes a legacy Pro snapshot and persists new elements above the previous count cap', async () => {
    if (!available) return;
    const userId = await user();
    await subscription(userId, ['dollhouse']);
    const legacyCatalog = structuredClone(planCatalog);
    legacyCatalog.tiers.pro.maxElements = 500;
    await new PostgresBilling(admin(), legacyCatalog).reconcile({ userId });
    await admin().execute(sql`
      INSERT INTO elements (user_id, element_type, name, raw_content, content_hash, byte_size)
      SELECT ${userId}, 'skills', 'prior-' || row_no, 'a', repeat('a', 64), 1
      FROM generate_series(1, 500) AS row_no
    `);

    const content = buildSkillContent('new-skill');
    await expect(admittedSkills(userId).writeContent('skills', 'new-skill', content, metadata)).resolves.toEqual(expect.any(String));
    const [snapshot] = await admin().select().from(b.entitlements).where(eq(b.entitlements.userId, userId));
    expect(snapshot).toMatchObject({ effectiveTier: 'pro', maxElements: null, maxStorageBytes: 1024 ** 3 });
    await expect(withUserContext(getTestDb(), userId, tx => measureElementStorageUsage(tx, userId)))
      .resolves.toEqual({ elementCount: 501, storageBytes: 500 + Buffer.byteLength(content) });
  });
});

describe('billing migrations and real tenant role', () => {
  it('has forced RLS on every new table, no tenant mutation policies, and restricted definer RPCs', async () => {
    if (!available) return;
    const names = ['organizations', 'billing_customers', 'subscriptions', 'subscription_items', 'entitlements', 'module_entitlements', 'admin_comps', 'promo_codes', 'promo_redemptions', 'billing_webhook_events', 'supervision_usage_events', 'supervision_usage_periods', 'billing_cleanup_jobs'];
    const tables = await admin().execute(sql`SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY(ARRAY[${sql.join(names.map(n => sql`${n}`), sql`, `)}]::text[])`);
    expect(tables).toHaveLength(names.length); expect(tables.every(t => t.relrowsecurity && t.relforcerowsecurity)).toBe(true);
    const policies = await admin().execute(sql`SELECT tablename,cmd FROM pg_policies WHERE schemaname='public' AND tablename=ANY(ARRAY[${sql.join(names.map(n => sql`${n}`), sql`, `)}]::text[])`);
    expect(policies).toHaveLength(5); expect(policies.every(p => p.cmd === 'SELECT')).toBe(true);
    const roles = await getTestDb().execute(sql`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`);
    expect(roles[0]).toMatchObject({ rolsuper: false, rolbypassrls: false });
    const privileges = await admin().execute(sql`SELECT has_function_privilege('dollhouse_app','public.billing_redeem_promo(text,uuid,uuid,boolean)','EXECUTE') AS promo,has_function_privilege('dollhouse_app','public.billing_spend_credits(uuid,uuid,text,timestamptz,timestamptz,integer,text,integer)','EXECUTE') AS spend`);
    expect(privileges[0]).toMatchObject({ promo: false, spend: false });
  });
  it('allows own-row SELECT only; deny-all tables hide all rows and every tenant write fails', async () => {
    if (!available) return;
    const a = await user(), other = await user(); await subscription(a); await subscription(other);
    await service().reconcile({ userId: a }); await service().reconcile({ userId: other });
    const { code } = await promo(); const promos = new PromoService(admin(), { consume: async () => true }); await promos.redeem({ userId: a }, code.code);
    await admin().insert(b.supervisionUsagePeriods).values([{ userId: a, periodStart: prior, periodEnd: later }, { userId: other, periodStart: prior, periodEnd: later }]);
    await admin().insert(b.supervisionUsageEvents).values({ userId: a, idempotencyKey: randomUUID(), periodStart: prior, creditsDelta: 1, eventKind: 'llm' });
    const readOnly = [b.subscriptions, b.entitlements, b.moduleEntitlements, b.promoRedemptions, b.supervisionUsagePeriods];
    for (const table of readOnly) {
      const rows = await withUserContext(getTestDb(), a, tx => tx.select().from(table));
      expect(rows.length).toBeGreaterThan(0);
      if (table === b.moduleEntitlements) expect(rows).toHaveLength(3); else expect(rows).toHaveLength(1);
      // DELETE/UPDATE see no writable rows, rather than allowing tenant mutation.
      const removed = await withUserContext(getTestDb(), a, tx => tx.delete(table).returning()); expect(removed).toHaveLength(0);
    }
    for (const table of [b.organizations, b.billingCustomers, b.promoCodes, b.adminComps, b.billingWebhookEvents, b.supervisionUsageEvents, b.billingCleanupJobs, b.subscriptionItems]) {
      expect(await withUserContext(getTestDb(), a, tx => tx.select().from(table))).toHaveLength(0);
      expect(await withUserContext(getTestDb(), a, tx => tx.delete(table).returning())).toHaveLength(0);
    }
    // Setting app.billing_user_purge from a non-privileged tenant session still cannot delete usage events.
    const purgedByTenant = await withUserContext(getTestDb(), a, async tx => {
      await tx.execute(sql`SELECT set_config('app.billing_user_purge', ${a}, true)`);
      return tx.delete(b.supervisionUsageEvents).returning();
    });
    expect(purgedByTenant).toHaveLength(0);
    expect(await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId, a))).toHaveLength(1);

    await sqlCode(withUserContext(getTestDb(), a, tx => tx.insert(b.billingCustomers).values({ userId: a, stripeCustomerId: 'cus_forbidden' })), '42501');
    await sqlCode(withUserContext(getTestDb(), a, tx => tx.insert(b.organizations).values({})), '42501');
    await sqlCode(withUserContext(getTestDb(), a, tx => tx.execute(sql`SELECT public.billing_redeem_promo(${code.codeHash},${a}::uuid,NULL,false)`)), '42501');
    await sqlCode(withUserContext(getTestDb(), a, tx => tx.execute(sql`SELECT public.billing_spend_credits(${a}::uuid,NULL,'forbidden',NOW(),NOW()+INTERVAL '1 month',1,'llm',1)`)), '42501');
  });
  it('rejects an unprivileged purge with PB011 even when RLS permits the fixture delete', async () => {
    if (!available) return;
    const userId = await user();
    const [event] = await admin().insert(b.supervisionUsageEvents).values({
      userId, idempotencyKey: randomUUID(), periodStart: prior, creditsDelta: 1, eventKind: 'llm',
    }).returning();
    const policies = sql`SELECT policyname, cmd, roles, qual FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'supervision_usage_events' ORDER BY policyname`;
    const original = await admin().execute(policies);
    expect(original).toHaveLength(0);

    const attempt = withSystemContext(admin(), async tx => {
      // Transactional DDL lets the tenant reach the trigger without changing deployed privileges.
      await tx.execute(sql`CREATE POLICY billing_test_read ON public.supervision_usage_events
        FOR SELECT TO dollhouse_app USING (user_id = current_setting('app.current_user_id')::uuid)`);
      await tx.execute(sql`CREATE POLICY billing_test_delete ON public.supervision_usage_events
        FOR DELETE TO dollhouse_app USING (user_id = current_setting('app.current_user_id')::uuid)`);
      await tx.execute(sql`SET LOCAL ROLE dollhouse_app`);
      await tx.execute(sql`SELECT set_config('app.current_user_id', ${userId}, true),
        set_config('app.billing_user_purge', ${userId}, true)`);
      const [role] = await tx.execute(sql`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
      expect(role).toMatchObject({ current_user: 'dollhouse_app', rolsuper: false, rolbypassrls: false });
      expect(await tx.select().from(b.supervisionUsageEvents)).toEqual([event]);
      // An invisible parent would incorrectly exercise the account-deletion cascade escape.
      expect(await tx.select({ id: users.id, deletedAt: users.deletedAt }).from(users).where(eq(users.id, userId)))
        .toEqual([{ id: userId, deletedAt: null }]);
      await tx.delete(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.id, event.id));
      throw new Error('Expected the append-only trigger to reject DELETE');
    });
    const code = await attempt.catch((error: unknown) => getErrorCode(error) ?? Promise.reject(error));
    expect(code).toBe('PB011');
    await withSystemContext(admin(), async tx => {
      expect(await tx.execute(policies)).toEqual(original);
      expect(await tx.select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.id, event.id))).toEqual([event]);
    });
  });
  it('supports an org FK from day one while denying all org tenant access', async () => {
    if (!available) return; const [org] = await admin().insert(b.organizations).values({}).returning(); ownedOrgs.push(org.id);
    const code = await promo(); await new PromoService(admin(), { consume: async () => true }).redeem({ orgId: org.id }, code.code.code);
    expect((await service().reconcile({ orgId: org.id })).effectiveTier).toBe('pro');
    await sqlCode(new PromoService(admin(), { consume: async () => true }).redeem({ orgId: org.id }, code.code.code), 'PB002');
    const stripeCustomerId = `cus_${randomUUID()}`; ownedCustomers.push(stripeCustomerId);
    await admin().insert(b.billingCustomers).values({ orgId: org.id, stripeCustomerId });
    await sqlCode(admin().insert(b.billingCustomers).values({ orgId: org.id, stripeCustomerId: `cus_${randomUUID()}` }), '23505');
    const u = await user(); expect(await withUserContext(getTestDb(), u, tx => tx.select().from(b.entitlements))).toHaveLength(0);
    await sqlCode(admin().insert(b.billingCustomers).values({ orgId: randomUUID(), stripeCustomerId: 'cus_missing_org' }), '23503');
  });
  it('enforces forced RLS, own-row SELECT only, and unique (user_id, plan) on billing_plan_waitlist', async () => {
    if (!available) return;
    const [tbl] = await admin().execute(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname='billing_plan_waitlist'`);
    expect(tbl).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    const a = await user(), other = await user();
    await admin().insert(b.billingPlanWaitlist).values([{ userId: a, plan: 'team' }, { userId: other, plan: 'enterprise' }]);
    const rowsA = await withUserContext(getTestDb(), a, tx => tx.select().from(b.billingPlanWaitlist));
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0].plan).toBe('team');
    expect(await withUserContext(getTestDb(), a, tx => tx.delete(b.billingPlanWaitlist).returning())).toHaveLength(0);
    await sqlCode(withUserContext(getTestDb(), a, tx => tx.insert(b.billingPlanWaitlist).values({ userId: a, plan: 'business' })), '42501');
    await sqlCode(admin().insert(b.billingPlanWaitlist).values({ userId: a, plan: 'team' }), '23505');
  });
});

describe('atomic promo redemption', () => {
  it('serializes a final-slot race, keeps the counter exact, and rejects duplicate principals', async () => {
    if (!available) return;
    const ids = await Promise.all([user(), user(), user(), user()]); const { row, code } = await promo({ maxRedemptions: 1 });
    const ps = new PromoService(admin(), { consume: async () => true });
    const results = await Promise.allSettled(ids.map(userId => ps.redeem({ userId }, code.code)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(getErrorCode(r.reason)).toBe('PB005');
    const [saved] = await admin().select().from(b.promoCodes).where(eq(b.promoCodes.id, row.id)); expect(saved.redemptionsCount).toBe(1);
    const winning = ids[results.findIndex(r => r.status === 'fulfilled')]; await sqlCode(ps.redeem({ userId: winning }, code.code), 'PB002');
  });
  it.each([
    [{ active: false }, 'PB003'], [{ expiresAt: prior }, 'PB004'], [{ requiresCard: true }, 'PB006'],
  ] as const)('refuses an ineligible promo %j', async (overrides, code) => {
    if (!available) return; const u = await user(); const p = await promo(overrides); await sqlCode(new PromoService(admin(), { consume: async () => true }).redeem({ userId: u }, p.code.code), code);
    expect((await admin().select().from(b.promoRedemptions).where(eq(b.promoRedemptions.userId, u)))).toHaveLength(0);
  });
  it('treats an unknown card-verification result as unverified', async () => {
    if (!available) return; const u = await user(), p = await promo({ requiresCard: true });
    await sqlCode(admin().execute(sql`SELECT public.billing_redeem_promo(${p.code.codeHash},${u}::uuid,NULL,NULL)`), 'PB006');
    expect(await new PromoService(admin(), { consume: async () => true }).redeem({ userId: u }, p.code.code, true)).toMatch(/^[a-f0-9-]{36}$/);
  });
  it('snapshots the grant so editing a code cannot silently rewrite existing grants', async () => {
    if (!available) return; const u = await user(); const p = await promo({ durationDays: 2 });
    await new PromoService(admin(), { consume: async () => true }).redeem({ userId: u }, p.code.code);
    await admin().update(b.promoCodes).set({ tier: 'enterprise', modules: ['adapters'], active: false }).where(eq(b.promoCodes.id, p.row.id));
    const snapshot = await service().reconcile({ userId: u }); expect(snapshot.effectiveTier).toBe('pro'); expect(snapshot.modules[1].sourceType).toBe('promo');
  });
});

describe('self-signup billing', () => {
  it('allows only one reverse trial per user across trial changes and reconciles the configured catalog', async () => {
    if (!available) return;
    const firstUser = await user();
    const secondUser = await user();
    const billing = {
      db: admin(), rateLimitStore: new InMemoryRateLimitStore(), catalog,
    };
    const initial = createPostgresSelfSignupBillingProvisioner({
      ...billing, trial: { durationDays: 30, tier: 'pro', modules: ['dollhouse'] }, now: () => now,
    });
    const updated = createPostgresSelfSignupBillingProvisioner({
      ...billing, trial: { durationDays: 14, tier: 'team', modules: ['gateway'] },
      now: () => new Date(now.getTime() + 45 * 86_400_000),
    });

    await expect(initial.provisionInitialEntitlement({ userId: firstUser })).resolves.toMatchObject({
      effectiveTier: 'pro', grantKind: 'reverse_trial', snapshot: { policyDigest: catalogDigest(catalog) },
    });
    await expect(updated.provisionInitialEntitlement({ userId: firstUser })).resolves.toMatchObject({ grantKind: 'free' });
    await expect(updated.provisionInitialEntitlement({ userId: secondUser })).resolves.toMatchObject({
      effectiveTier: 'team', grantKind: 'reverse_trial',
    });
    const rows = await admin().select().from(b.promoRedemptions)
      .where(inArray(b.promoRedemptions.userId, [firstUser, secondUser]));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: firstUser, grantedTier: 'pro', grantedModules: ['dollhouse'] }),
      expect.objectContaining({ userId: secondUser, grantedTier: 'team', grantedModules: ['gateway'] }),
    ]));
  });
});

describe('self-signup reverse trial presentation (#3406)', () => {
  const provisioner = () => createPostgresSelfSignupBillingProvisioner({
    db: admin(), rateLimitStore: new InMemoryRateLimitStore(), catalog,
    trial: { durationDays: 14, tier: 'pro', modules: ['dollhouse', 'gateway'] }, now: () => now,
  });
  const at = (days: number) => new Date(now.getTime() + days * 86_400_000);

  it('reconciles a no-card reverse trial as trialing/trial with the grant expiry as the countdown end', async () => {
    if (!available) return; const u = await user();
    await provisioner().provisionInitialEntitlement({ userId: u });
    const state = await service().reconcile({ userId: u }, at(1));
    expect(state.effectiveTier).toBe('pro');
    expect(state.modules.map(m => [m.status, m.sourceType])).toEqual([['trialing', 'trial'], ['trialing', 'trial'], ['inactive', 'free']]);
    expect(state.modules[0].activeUntil).toEqual(at(14));
  });

  it('lets a paid subscription take over mid-trial and keeps the user on it after the trial would have ended', async () => {
    if (!available) return; const u = await user();
    await provisioner().provisionInitialEntitlement({ userId: u });
    expect((await service().reconcile({ userId: u }, at(1))).modules[1].sourceType).toBe('trial');
    const consoleAuthentication = { userId: u };
    const stripeCustomerId = `cus_${randomUUID().replaceAll('-', '')}`;
    ownedCustomers.push(stripeCustomerId);
    const fetchFn = jest.fn<StripeFetchFn>()
      .mockResolvedValueOnce(Response.json({ id: stripeCustomerId }))
      .mockResolvedValueOnce(Response.json({ id: 'cs_trial_upgrade', url: 'https://checkout.stripe.com/c/pay/cs_trial_upgrade' }));
    const billing = billingConsole(at(2), fetchFn);
    await expect(billing.getBilling({ consoleAuthentication })).resolves.toMatchObject({
      status: 200, body: { trial: { active: true, endsAt: at(14).toISOString() }, checkoutAvailable: true, subscriptionStatus: null },
    });
    expect(fetchFn).not.toHaveBeenCalled();
    const checkout = { consoleAuthentication, body: { plan: 'pro', interval: 'month', modules: ['dollhouse', 'gateway'] } };
    await expect(billing.createCheckout(checkout)).resolves.toMatchObject({ status: 200, body: { sessionId: 'cs_trial_upgrade' } });
    const form = new URLSearchParams(String(fetchFn.mock.calls[1][1]?.body));
    expect(form.get('customer')).toBe(stripeCustomerId);
    expect(form.get('mode')).toBe('subscription');
    expect(form.has('subscription_data[trial_end]')).toBe(false);
    expect(form.has('subscription_data[trial_period_days]')).toBe(false);

    await syncSubscription(admin(), { userId: u }, {
      subscription: { stripeSubscriptionId: `sub_${randomUUID()}`, tier: 'pro', billingInterval: 'month', status: 'active', seatQuantity: 1, currency: 'usd', currentPeriodStart: at(2), currentPeriodEnd: at(30) },
      items: (['dollhouse', 'gateway'] as const).map(module => ({ module, stripeItemId: 'si_bundle', stripePriceId: 'price_bundle' })), fetchedAt: at(2),
    });
    const mid = await service().reconcile({ userId: u }, at(2));
    expect(mid.modules[0]).toMatchObject({ status: 'active', sourceType: 'subscription' });
    expect(mid.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription' });
    await expect(billing.getBilling({ consoleAuthentication })).resolves.toMatchObject({
      status: 200, body: { trial: { active: false, endsAt: null }, subscriptionStatus: 'active' },
    });
    await expect(billing.createCheckout(checkout)).resolves.toMatchObject({ status: 409 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const afterTrial = await service().reconcile({ userId: u }, at(20));
    expect(afterTrial.effectiveTier).toBe('pro');
    expect(afterTrial.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription' });
  });
  it('returns an expired no-card trial to Free with no grace, no subscription and no billing customer', async () => {
    if (!available) return; const u = await user();
    await provisioner().provisionInitialEntitlement({ userId: u });
    await service().reconcile({ userId: u }, at(1));
    const fetchFn = jest.fn<StripeFetchFn>();
    await expect(billingConsole(at(14), fetchFn).getBilling({ consoleAuthentication: { userId: u } })).resolves.toMatchObject({
      status: 200, body: { effectiveTier: 'free', trial: { active: false, endsAt: null }, subscriptionStatus: null, portalAvailable: false },
    });
    expect(fetchFn).not.toHaveBeenCalled();
    const expired = await service().reconcile({ userId: u }, at(15));
    expect(expired.effectiveTier).toBe('free');
    expect(expired.modules.map(m => [m.status, m.sourceType, m.graceUntil])).toEqual([
      ['active', 'free', null], ['inactive', 'free', null], ['inactive', 'free', null],
    ]);
    const later = await service().reconcile({ userId: u }, at(60));
    expect(later.modules.map(m => m.status)).toEqual(['active', 'inactive', 'inactive']);
    expect(await admin().select().from(b.billingCustomers).where(eq(b.billingCustomers.userId, u))).toHaveLength(0);
  });
});

describe('usage cap and append-only ledger', () => {
  async function spend(userId: string, k: string, n = 1, cap = 3) { return admin().execute(sql`SELECT public.billing_spend_credits(${userId}::uuid,NULL,${k},${prior.toISOString()}::timestamptz,${later.toISOString()}::timestamptz,${n},'supervision',${cap}) AS used`); }
  it('enforces a cap under concurrency, scopes idempotency keys per principal, and keeps events append-only', async () => {
    if (!available) return; const u = await user(); const original = await service().reconcile({ userId: u });
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => spend(u, randomUUID())));
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of attempts) if (r.status === 'rejected') expect(getErrorCode(r.reason)).toBe('PB008');
    const events = await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId, u)); expect(events).toHaveLength(3);
    const replays = await Promise.all(Array.from({ length: 5 }, () => spend(u, events[0].idempotencyKey)));
    expect(replays.every(r => r[0].used === 3)).toBe(true);
    expect((await service().version({ userId: u }))?.version).toBe(original.authzVersion);
    // Same principal reusing a key with different parameters is rejected with PB009.
    await sqlCode(spend(u, events[0].idempotencyKey, 2), 'PB009');
    // A different principal using the exact same idempotency key is NOT blocked.
    const other = await user();
    const otherSpend = await spend(other, events[0].idempotencyKey, 1, 3);
    expect(otherSpend[0].used).toBe(1);
    await sqlCode(spend(other, events[0].idempotencyKey, 2, 3), 'PB009');
    const [org] = await admin().insert(b.organizations).values({}).returning(); ownedOrgs.push(org.id);
    const orgSpend = await admin().execute(sql`SELECT public.billing_spend_credits(NULL,${org.id}::uuid,${events[0].idempotencyKey},${prior.toISOString()}::timestamptz,${later.toISOString()}::timestamptz,1,'supervision',3) AS used`);
    expect(orgSpend[0].used).toBe(1);

    await sqlCode(admin().update(b.supervisionUsageEvents).set({ creditsDelta: 5 }).where(eq(b.supervisionUsageEvents.id, events[0].id)), 'PB011');
    await sqlCode(admin().delete(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.id, events[0].id)), 'PB011');
  });
  it('rejects expired non-Gateway grants before using their higher credit allowance', async () => {
    if (!available) return; const u = await user();
    const p = await promo({ durationDays: null }); await new PromoService(admin(), { consume: async () => true }).redeem({ userId: u }, p.code.code);
    const expiry = new Date(now.getTime() + 60_000);
    await admin().insert(b.adminComps).values({ userId: u, tier: 'enterprise', modules: ['adapters'], grantedBy: u, reason: 'expiry regression', expiresAt: expiry });
    expect((await service().reconcile({ userId: u }, now)).supervisionCreditsMonthly).toBe(40);
    const ledger = new UsageLedger(admin(), catalog, 1);
    expect((await ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 1, kind: 'llm' }, now)).status).toBe('spent');
    await expect(ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 20, kind: 'llm' }, expiry)).rejects.toThrow('Billing unavailable');
    expect((await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId, u)))).toHaveLength(1);
  });
  it('replays a lost response across an annual plan’s monthly reset without spending the new cap', async () => {
    if (!available) return; const u = await user(); const { input } = await subscription(u);
    const first = new Date('2030-01-31T12:00:00Z'), second = new Date('2030-02-28T12:00:00Z'), end = new Date('2031-01-31T12:00:00Z');
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, billingInterval: 'year', currentPeriodStart: first, currentPeriodEnd: end }, fetchedAt: new Date(now.getTime() + 1) });
    await service().reconcile({ userId: u }, first); const ledger = new UsageLedger(admin(), catalog, 1);
    const request = { idempotencyKey: randomUUID(), credits: 10, kind: 'llm' };
    const before = new Date(second.getTime() - 1);
    const budget = {
      includedCreditsMonthly: 10, totalCapCredits: 10, overLimitPolicy: 'human_confirm_fallback', monthlySpendCapCents: 0,
    };
    const usage = { periodStart: first, periodEnd: second, creditsUsed: 10 };
    const spent = { status: 'spent', replayed: false, creditsCharged: 10, thresholds: [80, 100], ...budget };
    expect(await ledger.spend({ userId: u }, request, before)).toEqual({ ...spent, ...usage });
    expect(await ledger.spend({ userId: u }, { ...request, idempotencyKey: randomUUID(), credits: 1 }, before))
      .toEqual({ status: 'human_confirmation_required', replayed: false, creditsCharged: 0, ...budget, ...usage });

    const retries = await Promise.all([u, u.toUpperCase(), u].map(userId => ledger.spend({ userId }, request, second)));
    expect(retries).toEqual(Array(3).fill({
      status: 'receipt', replayed: true, creditsCharged: 0, originalCredits: 10, ...usage,
    }));
    const mismatch = { status: 'conflict', reason: 'request_mismatch', replayed: false, creditsCharged: 0 };
    expect(await ledger.spend({ userId: u }, { ...request, kind: 'other' }, second)).toEqual(mismatch);
    expect(await ledger.spend({ userId: u }, { ...request, credits: 9 }, second)).toEqual(mismatch);
    // SQL callers supply an explicit period, so changing it remains a conflict.
    await sqlCode(admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${request.idempotencyKey},
      ${second.toISOString()}::timestamptz,${end.toISOString()}::timestamptz,10,'llm',10)`), 'PB009');
    const buckets = () => admin().select().from(b.supervisionUsagePeriods)
      .where(eq(b.supervisionUsagePeriods.userId, u)).orderBy(b.supervisionUsagePeriods.periodStart);
    expect(await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId, u)))
      .toMatchObject([{ idempotencyKey: request.idempotencyKey, periodStart: first, creditsDelta: 10 }]);
    expect(await buckets()).toMatchObject([{ periodStart: first, periodEnd: second, creditsUsed: 10 }]);

    expect(await ledger.spend({ userId: u }, { ...request, idempotencyKey: randomUUID() }, second))
      .toEqual({ ...spent, creditsUsed: 10, periodStart: second, periodEnd: new Date('2030-03-31T12:00:00Z') });
    expect(await buckets()).toMatchObject([
      { periodStart: first, periodEnd: second, creditsUsed: 10 },
      { periodStart: second, periodEnd: new Date('2030-03-31T12:00:00Z'), creditsUsed: 10 },
    ]);
  });
  it('scopes replays to the user or organization and returns the original bucket’s current total', async () => {
    if (!available) return;
    const userId = await user(), orgId = await organization();
    const { code } = await promo({ durationDays: null });
    const promos = new PromoService(admin(), { consume: async () => true });
    await promos.redeem({ userId }, code.code);
    await promos.redeem({ orgId }, code.code);
    await service().reconcile({ userId });
    await service().reconcile({ orgId });
    const ledger = new UsageLedger(admin(), catalog, 1);
    const request = { idempotencyKey: randomUUID(), credits: 2, kind: 'llm' };
    const orgRequest = { ...request, credits: 4 };
    const january = new Date('2030-01-15T00:00:00Z'), february = new Date('2030-02-01T00:00:00Z');
    const receipt = {
      status: 'receipt', replayed: true, creditsCharged: 0, periodStart: new Date('2030-01-01T00:00:00Z'), periodEnd: february,
    };
    expect(await ledger.spend({ userId }, request, january)).toMatchObject({ status: 'spent', replayed: false, creditsUsed: 2 });
    expect(await ledger.spend({ orgId }, orgRequest, january)).toMatchObject({ status: 'spent', replayed: false, creditsUsed: 4 });
    await ledger.spend({ orgId }, { ...request, idempotencyKey: randomUUID() }, january);
    expect(await ledger.spend({ orgId }, orgRequest, february)).toEqual({ ...receipt, creditsUsed: 6, originalCredits: 4 });
    expect(await ledger.spend({ userId }, request, february)).toEqual({ ...receipt, creditsUsed: 2, originalCredits: 2 });
    // Leave the org's identically dated bucket in place. It cannot repair a missing user bucket.
    await admin().delete(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId, userId));
    expect(await ledger.spend({ userId }, request, february)).toEqual({
      status: 'conflict', reason: 'missing_period', replayed: false, creditsCharged: 0,
    });
    expect(await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId, userId))).toHaveLength(0);
  });
  it('checks current paid access before replaying an existing event', async () => {
    if (!available) return;
    const userId = await user();
    const { input } = await subscription(userId);
    await service().reconcile({ userId }, now);
    const ledger = new UsageLedger(admin(), catalog, 1);
    const request = { idempotencyKey: randomUUID(), credits: 1, kind: 'llm' };
    await ledger.spend({ userId }, request, now);
    await expect(ledger.spend({ userId }, request, later)).rejects.toThrow('Billing unavailable');
    const stale = new UsageLedger(admin(), { ...catalog, currency: 'eur' }, 1);
    await expect(stale.spend({ userId }, request, now)).rejects.toThrow('Billing unavailable');
    const fetchedAt = new Date(now.getTime() + 1);
    await syncSubscription(admin(), { userId }, { ...input, subscription: { ...input.subscription, status: 'canceled' }, fetchedAt });
    await expect(ledger.spend({ userId }, request, fetchedAt)).rejects.toThrow('Billing unavailable');
    await service().reconcile({ userId }, fetchedAt);
    await expect(ledger.spend({ userId }, request, fetchedAt)).rejects.toThrow('Paid supervision unavailable');
    expect(await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId, userId))).toHaveLength(1);
  });
  it('prevents overlapping usage buckets on a mid-month grant-to-paid upgrade and rejects direct overlaps', async () => {
    if (!available) return;
    const u = await user();
    const jan5 = new Date('2031-01-05T12:00:00Z');
    const jan15 = new Date('2031-01-15T12:00:00Z');
    const jan16 = new Date('2031-01-16T12:00:00Z');
    const feb1 = new Date('2031-02-01T00:00:00Z');
    const feb15 = new Date('2031-02-15T12:00:00Z');
    const p = await promo({ durationDays: null });
    await new PromoService(admin(), { consume: async () => true }).redeem({ userId: u }, p.code.code);
    await service().reconcile({ userId: u }, jan5);
    const ledger = new UsageLedger(admin(), catalog, 1);
    expect(await ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 3, kind: 'llm' }, jan5)).toMatchObject({ status: 'spent', replayed: false, creditsUsed: 3 });

    // Upgrade mid-month to a paid monthly subscription starting Jan 15 -> Feb 15.
    await customer(u);
    await syncSubscription(admin(), { userId: u }, {
      subscription: { stripeSubscriptionId: `sub_${randomUUID()}`, tier: 'pro', billingInterval: 'month', status: 'active', seatQuantity: 1, currency: 'usd', currentPeriodStart: jan15, currentPeriodEnd: feb15 },
      items: [{ module: 'gateway', stripeItemId: 'si_gw', stripePriceId: 'price_gw' }],
      fetchedAt: jan15,
    });
    await service().reconcile({ userId: u }, jan16);
    expect(await ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 4, kind: 'llm' }, jan16)).toMatchObject({ status: 'spent', replayed: false, creditsUsed: 7 });
    // After the Jan calendar bucket ends on Feb 1, the remainder of the first Stripe cycle uses [Feb 1, Feb 15).
    expect(await ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 2, kind: 'llm' }, feb1)).toMatchObject({ status: 'spent', replayed: false, creditsUsed: 2 });

    const buckets = (await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId, u)))
      .sort((a, z) => a.periodStart.getTime() - z.periodStart.getTime());
    expect(buckets).toHaveLength(2);
    expect(buckets[0].periodEnd.getTime()).toBeLessThanOrEqual(buckets[1].periodStart.getTime());
    expect(buckets[0].creditsUsed).toBe(7);
    expect(buckets[1].periodStart).toEqual(feb1);
    expect(buckets[1].periodEnd).toEqual(feb15);

    // Direct RPC attempt with an overlapping window is rejected by the DB trigger (PB013).
    await sqlCode(
      admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},${jan15.toISOString()}::timestamptz,${feb15.toISOString()}::timestamptz,1,'llm',10)`),
      'PB013',
    );
  });
  it('refuses null caps and rolls the bucket back if an event fails validation', async () => {
    if (!available) return; const u = await user();
    await sqlCode(admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},NOW(),NOW()+INTERVAL '1 month',1,'llm',NULL)`), 'PB007');
    await sqlCode(admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},NOW(),NOW()+INTERVAL '1 month',1,'',10)`), '23514');
    expect(await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId, u))).toHaveLength(0);
  });
  it('deduplicates simultaneous first attempts atomically, including org periods', async () => {
    if (!available) return; const u = await user(), key = randomUUID(); await Promise.all(Array.from({ length: 6 }, () => spend(u, key, 2, 10)));
    expect(await admin().select().from(b.supervisionUsageEvents).where(eq(b.supervisionUsageEvents.userId, u))).toHaveLength(1);
    const [org] = await admin().insert(b.organizations).values({}).returning(); ownedOrgs.push(org.id);
    const k = randomUUID(); await admin().execute(sql`SELECT public.billing_spend_credits(NULL,${org.id}::uuid,${k},${prior.toISOString()}::timestamptz,${later.toISOString()}::timestamptz,2,'llm',2)`);
    const periods = await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.orgId, org.id)); expect(periods[0].creditsUsed).toBe(2);
  });
  it('uses configured cents, current Stripe periods and explicit fallback instead of a silent security downgrade', async () => {
    if (!available) return; const u = await user(); const { c } = await subscription(u); await admin().update(b.billingCustomers).set({ overLimitPolicy: 'metered_cap', monthlySpendCapCents: 6 }).where(eq(b.billingCustomers.id, c.id));
    await service().reconcile({ userId: u }); const ledger = new UsageLedger(admin(), catalog, 2);
    expect(await ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 13, kind: 'llm' })).toMatchObject({ status: 'spent', replayed: false, creditsUsed: 13 });
    expect(await ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 1, kind: 'llm' })).toMatchObject({ status: 'human_confirmation_required', creditsCharged: 0, creditsUsed: 13, totalCapCredits: 13 });
    const [period] = await admin().select().from(b.supervisionUsagePeriods).where(eq(b.supervisionUsagePeriods.userId, u)); expect(period.periodStart).toEqual(prior);
    await admin().update(b.billingCustomers).set({ monthlySpendCapCents: 0 }).where(eq(b.billingCustomers.id, c.id));
    await expect(ledger.spend({ userId: u }, { idempotencyKey: randomUUID(), credits: 1, kind: 'llm' })).rejects.toThrow('Billing unavailable');
  });
});

describe('idempotent reconciliation, invalidation and source sync', () => {
  it('is stable for Free and active subscription, invalidates immediately on change and restores after reconciliation', async () => {
    if (!available) return; const u = await user(); const s = service(); const free = await s.reconcile({ userId: u }); expect((await s.reconcile({ userId: u })).authzVersion).toBe(free.authzVersion);
    const { input } = await subscription(u); expect((await s.version({ userId: u }))?.dirty).toBe(true);
    const reader = new EntitlementReader(s); expect((await reader.read({ userId: u })).status).toBe('unavailable');
    const active = await s.reconcile({ userId: u }); expect(active.effectiveTier).toBe('pro'); expect((await reader.read({ userId: u })).paidModules).toContain('gateway');
    expect((await s.reconcile({ userId: u })).authzVersion).toBe(active.authzVersion);
    expect(await syncSubscription(admin(), { userId: u }, { ...input, fetchedAt: new Date(now.getTime() + 1) })).toBe('unchanged');
    expect((await s.version({ userId: u }))?.version).toBe(active.authzVersion);
    expect(await syncSubscription(admin(), { userId: u }, { ...input, fetchedAt: prior })).toBe('stale');
    await expect(syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, tier: 'enterprise' }, fetchedAt: new Date(now.getTime() + 1) })).rejects.toThrow('Conflicting snapshot');
    const laterSync = new Date(now.getTime() + 1000);
    await syncSubscription(admin(), { userId: u }, { ...input, items: input.items.filter(i => i.module !== 'gateway'), fetchedAt: laterSync });
    expect((await reader.read({ userId: u })).status).toBe('unavailable');
    const grace = await s.reconcile({ userId: u }, laterSync); expect(grace.modules[1].status).toBe('grace'); expect(grace.modules[0].status).toBe('active');
    expect((await s.reconcile({ userId: u }, new Date(laterSync.getTime() + 86_400_000))).modules[1].graceUntil).toEqual(grace.modules[1].graceUntil);
    expect((await s.reconcile({ userId: u }, new Date(laterSync.getTime() + 31 * 86_400_000))).modules[1].status).toBe('expired');
    const [identity] = await admin().select({ authzVersion: users.authzVersion }).from(users).where(eq(users.id, u)); expect(identity.authzVersion).toBe(1);
  });
  it('clears missing period data and compares projections independently of caller key order', async () => {
    if (!available) return; const u = await user(); const { input } = await subscription(u); const s = service(); await s.reconcile({ userId: u });
    const reordered = { ...input, subscription: Object.fromEntries(Object.entries(input.subscription).reverse()) as typeof input.subscription, fetchedAt: new Date(now.getTime() + 1) };
    expect(await syncSubscription(admin(), { userId: u }, reordered)).toBe('unchanged');
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, currentPeriodStart: undefined, currentPeriodEnd: undefined }, fetchedAt: new Date(now.getTime() + 2) });
    expect((await s.reconcile({ userId: u })).effectiveTier).toBe('free');
  });
  it.each(['incomplete', 'unpaid', 'paused'] as const)('does not grant first-time %s accounts paid-module grace', async status => {
    if (!available) return; const u = await user(); await customer(u);
    await syncSubscription(admin(), { userId: u }, { subscription: { stripeSubscriptionId: `sub_${randomUUID()}`, tier: 'pro', billingInterval: 'month', status, seatQuantity: 1, currency: 'usd', currentPeriodStart: prior, currentPeriodEnd: later }, items: [{ module: 'gateway', stripeItemId: 'si_test', stripePriceId: 'price_test' }], fetchedAt: now });
    const state = await service().reconcile({ userId: u }); expect(state.effectiveTier).toBe('free'); expect(state.modules[1].status).toBe('inactive');
  });
  it('keeps a past_due subscription fully entitled through Stripe dunning and recovers to active without ever entering grace', async () => {
    if (!available) return; const u = await user(); const { input } = await subscription(u);
    const at = (ms: number) => new Date(now.getTime() + ms);
    const status = (value: 'active' | 'past_due', ms: number) => syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: value }, fetchedAt: at(ms) });
    const inactiveSince = async () => (await admin().select().from(b.subscriptions).where(eq(b.subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId)))[0].inactiveSince;

    expect(await status('past_due', 1)).toBe('applied');
    const dunning = await service().reconcile({ userId: u }, at(1));
    expect(dunning.effectiveTier).toBe('pro');
    expect(dunning.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription', graceUntil: null });
    expect(await inactiveSince()).toBeNull();

    const consoleAuthentication = { userId: u };
    await expect(billingConsole(at(1)).getBilling({ consoleAuthentication })).resolves.toMatchObject({
      status: 200, body: { effectiveTier: 'pro', subscriptionStatus: 'past_due', portalAvailable: true },
    });
    const reader = new EntitlementReader(new UserScopedPostgresBillingReader(getTestDb(), catalog), () => at(1));
    expect((await reader.read({ userId: u })).paidModules).toEqual(['dollhouse', 'gateway']);

    expect(await status('active', 2)).toBe('applied');
    const recovered = await service().reconcile({ userId: u }, at(2));
    await expect(billingConsole(at(2)).getBilling({ consoleAuthentication })).resolves.toMatchObject({
      status: 200, body: { effectiveTier: 'pro', subscriptionStatus: 'active' },
    });
    expect(recovered.effectiveTier).toBe('pro');
    expect(recovered.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription', graceUntil: null });
    expect(await inactiveSince()).toBeNull();
  });
  it('repairs a legacy dunning timestamp even when Stripe repeats the same snapshot', async () => {
    if (!available) return;
    const userId = await user();
    const { input } = await subscription(userId);
    const subscriptionRow = eq(b.subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId);
    const replay = (ms: number) => syncSubscription(admin(), { userId }, {
      ...input, subscription: { ...input.subscription, status: 'past_due' }, fetchedAt: new Date(now.getTime() + ms),
    });
    await replay(1);
    await admin().update(b.subscriptions).set({ inactiveSince: prior }).where(subscriptionRow);
    expect(await replay(2)).toBe('applied');
    const [row] = await admin().select().from(b.subscriptions).where(subscriptionRow);
    expect(row.inactiveSince).toBeNull();
    const healed = await service().reconcile({ userId }, now);
    expect(await replay(3)).toBe('unchanged');
    expect((await service().version({ userId }))?.version).toBe(healed.authzVersion);
  });
  it.each([
    ['past_due', 'paused'], ['past_due', 'incomplete'], ['active', 'paused'], ['active', 'incomplete'],
  ] as const)('does not start paid grace on %s to %s', async (live, status) => {
    if (!available) {
      return;
    }
    const userId = await user();
    const { input } = await subscription(userId);
    await syncSubscription(admin(), { userId }, {
      ...input, subscription: { ...input.subscription, status: live }, fetchedAt: new Date(now.getTime() + 1),
    });
    const fetchedAt = new Date(now.getTime() + 2);
    await syncSubscription(admin(), { userId }, { ...input, subscription: { ...input.subscription, status }, fetchedAt });
    const [row] = await admin().select().from(b.subscriptions).where(eq(b.subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId));
    expect(row.inactiveSince).toBeNull();
    const snapshot = await service().reconcile({ userId }, fetchedAt);
    expect(snapshot.modules[1]).toMatchObject({ status: 'inactive', graceUntil: null });
  });
  it('reconciles a past_due subscriber whose snapshot was persisted under the previous policy (old digest, read-only grace)', async () => {
    if (!available) return; const u = await user(); const { input } = await subscription(u);
    const at = (ms: number) => new Date(now.getTime() + ms);
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: 'past_due' }, fetchedAt: at(1) });
    const s = service(); await s.reconcile({ userId: u }, at(1));
    expect((await s.readFreshSnapshot({ userId: u }, at(1)))?.effectiveTier).toBe('pro');

    // Emulate the row an older build persisted for this subscriber: policy-version-1 digest, free tier, modules in grace.
    const legacyDigest = createHash('sha256').update(JSON.stringify(['usd', (['free', 'pro', 'team', 'business', 'enterprise'] as const).map(tier => [tier, ...[
      catalog.tiers[tier].maxElements, catalog.tiers[tier].maxStorageBytes, catalog.tiers[tier].maxSessions, catalog.tiers[tier].retentionDays, catalog.tiers[tier].supervisionCreditsMonthly]])])).digest('hex');
    const [ent] = await admin().select().from(b.entitlements).where(eq(b.entitlements.userId, u));
    await admin().update(b.entitlements).set({ policyDigest: legacyDigest, effectiveTier: 'free' }).where(eq(b.entitlements.id, ent.id));
    await admin().update(b.moduleEntitlements).set({ status: 'grace', sourceType: 'subscription', graceUntil: at(30 * 86_400_000) })
      .where(eq(b.moduleEntitlements.entitlementId, ent.id));

    // The stale row is not served as fresh and the version probe shows the digest mismatch, so readers reconcile.
    expect(await s.readFreshSnapshot({ userId: u }, at(2))).toBeNull();
    expect((await s.version({ userId: u }))?.policyDigest).toBe(legacyDigest);
    expect(legacyDigest).not.toBe(s.policyDigest);

    const healed = await s.reconcile({ userId: u }, at(2));
    expect(healed.effectiveTier).toBe('pro');
    expect(healed.policyDigest).toBe(s.policyDigest);
    expect(healed.modules[1]).toMatchObject({ status: 'active', sourceType: 'subscription', graceUntil: null });
    expect((await s.readFreshSnapshot({ userId: u }, at(2)))?.effectiveTier).toBe('pro');
  });
  const terminalCases = (['active', 'past_due', 'trialing'] as const).flatMap(live =>
    (['canceled', 'unpaid', 'incomplete_expired'] as const).map(terminal => ({ live, terminal })));
  it.each(terminalCases)('anchors 30-day read-only grace once on $live to $terminal', async ({ live, terminal }) => {
    if (!available) {
      return;
    }
    const u = await user();
    const { input } = await subscription(u);
    const at = (ms: number) => new Date(now.getTime() + ms);
    const sync = (value: VerifiedSubscriptionSnapshot['subscription']['status'], ms: number) => syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: value }, fetchedAt: at(ms) });

    await sync(live, 1);
    expect((await service().reconcile({ userId: u }, at(1))).modules[1].status).toBe(live === 'trialing' ? 'trialing' : 'active');
    await sync(terminal, 1000);
    const grace = await service().reconcile({ userId: u }, at(1000));
    expect(grace.effectiveTier).toBe('free');
    expect(grace.modules[1]).toMatchObject({ status: 'grace', graceUntil: new Date(at(1000).getTime() + 30 * 86_400_000) });
    expect(await sync(terminal, 2000)).toBe('unchanged');
    await expect(billingConsole(at(2000)).getBilling({ consoleAuthentication: { userId: u } })).resolves.toMatchObject({
      status: 200, body: { effectiveTier: 'free', subscriptionStatus: null },
    });
    await sync('paused', 3000);
    const repeated = await service().reconcile({ userId: u }, at(3000));
    expect(repeated.modules[1].graceUntil).toEqual(grace.modules[1].graceUntil);
    const end = 1000 + 30 * 86_400_000;
    const reader = new EntitlementReader(new UserScopedPostgresBillingReader(getTestDb(), catalog), () => at(end - 1));
    await expect(reader.read({ userId: u })).resolves.toMatchObject({ paidModules: [], readExportModules: ['dollhouse', 'gateway'] });
    expect((await service().reconcile({ userId: u }, at(end))).modules[1].status).toBe('expired');
    await sync('active', end + 1);
    const [recovered] = await admin().select().from(b.subscriptions)
      .where(eq(b.subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId));
    expect(recovered.inactiveSince).toBeNull();
  });
  it('re-anchors grace at the real cancellation for a row an older build stamped when it entered past_due', async () => {
    if (!available) return; const u = await user(); const { input } = await subscription(u);
    const at = (ms: number) => new Date(now.getTime() + ms);
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: 'past_due' }, fetchedAt: at(1) });
    await admin().update(b.subscriptions).set({ inactiveSince: prior }).where(eq(b.subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId));
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: 'canceled' }, fetchedAt: at(2) });
    const [row] = await admin().select().from(b.subscriptions).where(eq(b.subscriptions.stripeSubscriptionId, input.subscription.stripeSubscriptionId));
    expect(row.inactiveSince).toEqual(at(2));
  });
  it('does not restart expired grace when a cancellation arrives after the paid period ended', async () => {
    if (!available) return;
    const userId = await user();
    const { input } = await subscription(userId);
    const expiry = new Date(later.getTime() + 30 * 86_400_000);
    const before = await service().reconcile({ userId }, new Date(expiry.getTime() - 1));
    expect(before.modules[1]).toMatchObject({ status: 'grace', activeUntil: later, graceUntil: expiry });
    expect((await service().reconcile({ userId }, expiry)).modules[1].status).toBe('expired');
    const fetchedAt = new Date(expiry.getTime() + 86_400_000);
    await syncSubscription(admin(), { userId }, {
      ...input, subscription: { ...input.subscription, status: 'canceled' }, fetchedAt,
    });
    const canceled = await service().reconcile({ userId }, fetchedAt);
    expect(canceled.modules[1]).toMatchObject({ status: 'expired', graceUntil: null });
    expect((await service().reconcile({ userId }, fetchedAt)).authzVersion).toBe(canceled.authzVersion);
  });
  it('handles trial and paused subscriptions, and refuses subscription or positive spend-cap currency ambiguity', async () => {
    if (!available) return; const u = await user(); const { c, input } = await subscription(u);
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: 'trialing' }, fetchedAt: new Date(now.getTime() + 1) });
    expect((await service().reconcile({ userId: u })).modules[1].status).toBe('trialing');
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, status: 'paused' }, fetchedAt: new Date(now.getTime() + 2) });
    const grace = await service().reconcile({ userId: u }, new Date(now.getTime() + 2)); expect(grace.modules[1].status).toBe('grace');
    await admin().update(b.billingCustomers).set({ monthlySpendCapCurrency: 'eur' }).where(eq(b.billingCustomers.id, c.id));
    await expect(service().reconcile({ userId: u })).resolves.toMatchObject({ currency: 'usd', monthlySpendCapCents: 0 });
    await admin().update(b.billingCustomers).set({ monthlySpendCapCents: 1 }).where(eq(b.billingCustomers.id, c.id));
    await expect(service().reconcile({ userId: u })).rejects.toThrow('Billing currency mismatch');
    await admin().update(b.billingCustomers).set({ monthlySpendCapCents: 0, monthlySpendCapCurrency: 'usd' }).where(eq(b.billingCustomers.id, c.id));
    await syncSubscription(admin(), { userId: u }, { ...input, subscription: { ...input.subscription, currency: 'eur' }, fetchedAt: new Date(now.getTime() + 3) });
    await expect(service().reconcile({ userId: u })).rejects.toThrow('Billing currency mismatch');
  });
  it.each(['user', 'org'] as const)('verifies the persisted %s comp grant and revocation HMACs', async kind => {
    if (!available) return;
    const actor = await user();
    const principal = kind === 'user' ? { userId: await user() } : { orgId: await organization() };
    const comps = new AdminComps(admin(), compAuditWriter());
    const grant = { tier: 'enterprise', modules: ['adapters'], reason: 'private grant reason' } satisfies AdminCompGrantInput;
    await expect(comps.grant(compAuditContext(actor), principal, grant)).rejects.toThrow('administrator');
    await admin().insert(userAdminRoles).values({ userId: actor, role: 'admin' });
    const id = await comps.grant(compAuditContext(actor), principal, grant, now);
    expect((await service().reconcile(principal)).effectiveTier).toBe('enterprise');
    await sqlCode(admin().update(b.adminComps).set({ tier: 'pro' }).where(eq(b.adminComps.id, id)), 'PB012');
    expect(await comps.revoke(compAuditContext(actor), id, new Date(now.getTime() + 1000))).toBe(true);
    expect(await comps.revoke(compAuditContext(actor), id, new Date(now.getTime() + 2000))).toBe(false);
    expect((await service().reconcile(principal)).effectiveTier).toBe('free');

    const audit = await compAuditRows(id);
    expect(audit.map(row => row.operation)).toEqual(['billing.comp.granted', 'billing.comp.revoked']);
    expect(JSON.stringify(audit)).not.toContain(grant.reason);
    const target = kind === 'org' ? { orgId: principal.orgId } : {};
    for (const row of audit) {
      expect(row.targetUserId).toBe(principal.userId ?? null);
      expect(row.argsRedacted).toMatchObject({ ...target, principalKind: kind, compId: id });
    }
    const [granted, revoked] = audit;
    expect(verifyAdminAuditRow(granted, auditKeyMaterial)).toEqual({ status: 'verified', reason: null });
    expect(verifyAdminAuditRow(revoked, auditKeyMaterial, granted.chainHmac, granted.sequenceId))
      .toEqual({ status: 'verified', reason: null });
  });
});

describe('account deletion and post-transaction cleanup', () => {
  it('purges every personal billing table and children while pinning retained tables on tombstone deletion', async () => {
    if (!available) return;
    const u = await user(), other = await user();
    const [org] = await admin().insert(b.organizations).values({}).returning(); ownedOrgs.push(org.id);
    const { c } = await subscription(u); await subscription(other);
    const [uSub] = await admin().select().from(b.subscriptions).where(eq(b.subscriptions.billingCustomerId, c.id));
    const uSnap = await service().reconcile({ userId: u }); expect(uSnap.effectiveTier).toBe('pro');
    const [uEnt] = await admin().select().from(b.entitlements).where(eq(b.entitlements.userId, u));
    await service().reconcile({ userId: other });
    const { row: promoRow, code } = await promo();
    await new PromoService(admin(), { consume: async () => true }).redeem({ userId: u }, code.code);
    await admin().execute(sql`SELECT public.billing_spend_credits(${u}::uuid,NULL,${randomUUID()},NOW(),NOW()+INTERVAL '1 month',1,'llm',1)`);
    await admin().insert(userAdminRoles).values({ userId: other, role: 'admin' });
    const compId = await new AdminComps(admin(), compAuditWriter()).grant(
      compAuditContext(other), { userId: u }, { tier: 'pro', modules: ['adapters'], reason: 'erase me' }, now,
    );
    const webhookId = `evt_${randomUUID().replaceAll('-', '')}`; ownedEvents.push(webhookId);
    await applyBillingEvent(admin(), { id: webhookId, type: 'customer.subscription.updated' }, async () => 'processed');

    const erased = await withSystemContext(admin(), tx => deleteConsolePrincipalWithTx(tx, { userId: u, deletedByUserId: other, deletedAt: now }));
    expect(erased?.outcome).toBe('anonymized');

    // All 6 directly-purged billing tables are empty for u.
    for (const table of [b.billingCustomers, b.entitlements, b.promoRedemptions, b.adminComps, b.supervisionUsageEvents, b.supervisionUsagePeriods]) {
      expect(await admin().select().from(table).where(eq(table.userId, u))).toHaveLength(0);
    }
    // All 3 via-parent cascade billing tables are empty for u's former customer/sub/entitlement.
    expect(await admin().select().from(b.subscriptions).where(eq(b.subscriptions.billingCustomerId, c.id))).toHaveLength(0);
    expect(await admin().select().from(b.subscriptionItems).where(eq(b.subscriptionItems.subscriptionId, uSub.id))).toHaveLength(0);
    expect(await admin().select().from(b.moduleEntitlements).where(eq(b.moduleEntitlements.entitlementId, uEnt.id))).toHaveLength(0);

    // Other users remain unaffected.
    expect(await admin().select().from(b.entitlements).where(eq(b.entitlements.userId, other))).toHaveLength(1);

    // All 4 retained billing tables + tamper-evident admin_audit_events survive intact with no user PII/reason.
    expect(await admin().select().from(b.organizations).where(eq(b.organizations.id, org.id))).toHaveLength(1);
    expect(await admin().select().from(b.promoCodes).where(eq(b.promoCodes.id, promoRow.id))).toHaveLength(1);
    expect(await admin().select().from(b.billingWebhookEvents).where(eq(b.billingWebhookEvents.stripeEventId, webhookId))).toHaveLength(1);
    const [job] = await admin().select().from(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId, c.stripeCustomerId));
    expect(job.stripeSubscriptionIds).toHaveLength(1);
    expect(JSON.stringify(job)).not.toContain(u);
    const audit = await admin().execute(sql`SELECT operation, args_redacted FROM admin_audit_events WHERE resource_id = ${compId}`);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('erase me');
  });
  it('captures external cleanup before the hard-delete savepoint and retries it outside the transaction', async () => {
    if (!available) return; const u = await user(); const { c } = await subscription(u);
    const outcome = await withSystemContext(admin(), tx => deleteConsolePrincipalWithTx(tx, { userId: u, deletedByUserId: u, deletedAt: now })); expect(outcome?.outcome).toBe('deleted');
    const jobs = await admin().select().from(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId, c.stripeCustomerId)); expect(jobs).toHaveLength(1);
    // Other tests can have queued jobs: fence only this owned fixture's jobs into the future.
    await admin().update(b.billingCleanupJobs).set({ availableAt: new Date(now.getTime() + 86_400_000) }).where(inArray(b.billingCleanupJobs.stripeCustomerId, ownedCustomers.filter(id => id !== c.stripeCustomerId)));
    await admin().update(b.billingCleanupJobs).set({ availableAt: now }).where(eq(b.billingCleanupJobs.stripeCustomerId, c.stripeCustomerId));
    let calls = 0; let idempotency = '';
    const worker = new BillingCleanup(admin(), {
      cancelAndDelete: async input => {
        // A second connection can lock the claimed row NOWAIT: no DB transaction remains open.
        await withSystemContext(admin(), tx => tx.execute(sql`SELECT id FROM billing_cleanup_jobs WHERE stripe_customer_id=${input.customerId} FOR UPDATE NOWAIT`));
        calls++; if (idempotency) expect(input.idempotencyKey).toBe(idempotency); idempotency = input.idempotencyKey;
        if (calls === 1) throw new Error('do not persist remote secret');
      },
    });
    expect(await worker.runOne(new Date(now.getTime() + 1000))).toBe('retry');
    expect(await worker.runOne(new Date(now.getTime() + 2000))).toBe('empty');
    expect(await worker.runOne(new Date(now.getTime() + 300_000))).toBe('completed'); expect(calls).toBe(2);
    expect(await admin().select().from(b.billingCleanupJobs).where(eq(b.billingCleanupJobs.stripeCustomerId, c.stripeCustomerId))).toHaveLength(0);
  });
});

describe('payload-free webhook ledger', () => {
  it('claims a Stripe delivery once and rolls back failed application for safe retry', async () => {
    if (!available) return; const id = `evt_${randomUUID().replaceAll('-', '')}`; ownedEvents.push(id); let applied = 0;
    await expect(applyBillingEvent(admin(), { id, type: 'customer.subscription.updated' }, async () => { throw new Error('failed'); })).rejects.toThrow('failed');
    const results = await Promise.all(Array.from({ length: 4 }, () => applyBillingEvent(admin(), { id, type: 'customer.subscription.updated' }, async () => { applied++; return 'processed'; })));
    expect(applied).toBe(1); expect(results.filter(r => r === 'processed')).toHaveLength(1);
    const [event] = await admin().select().from(b.billingWebhookEvents).where(eq(b.billingWebhookEvents.stripeEventId, id)); expect(event.status).toBe('processed'); expect(event.errorMessage).toBeNull();
  });
});

const jan1 = new Date('2030-01-01T00:00:00Z');
const jan15 = new Date('2030-01-15T12:00:00Z');
const jan31 = new Date('2030-01-31T12:00:00Z');
const feb1 = new Date('2030-02-01T00:00:00Z');
const feb15 = new Date('2030-02-15T12:00:00Z');
const mar15 = new Date('2030-03-15T12:00:00Z');
const creditRequest = (credits = 1, idempotencyKey: string = randomUUID()) => ({ credits, idempotencyKey, kind: 'llm' });
const consoleStore = () => new PostgresBillingConsoleStore(admin(), catalog, { consume: async () => true });
const periodsFor = (p: Principal) => admin().select().from(b.supervisionUsagePeriods)
  .where(principalWhere(b.supervisionUsagePeriods, p)).orderBy(b.supervisionUsagePeriods.periodStart);
const eventsFor = (p: Principal) => admin().select().from(b.supervisionUsageEvents)
  .where(principalWhere(b.supervisionUsageEvents, p)).orderBy(b.supervisionUsageEvents.id);

function gatewayPlan(overrides: Partial<VerifiedSubscriptionSnapshot['subscription']> = {}): VerifiedSubscriptionSnapshot {
  return {
    subscription: {
      stripeSubscriptionId: `sub_${randomUUID().replaceAll('-', '')}`, tier: 'pro', status: 'active', seatQuantity: 1,
      currency: 'usd', billingInterval: 'month', currentPeriodStart: jan15, currentPeriodEnd: feb15, ...overrides,
    },
    items: [{ module: 'gateway', stripeItemId: 'si_gateway', stripePriceId: 'price_gateway' }],
    fetchedAt: jan15,
  };
}

async function installPlan(p: Principal, input: VerifiedSubscriptionSnapshot) {
  const owner = await principalCustomer(p);
  await syncSubscription(admin(), p, input);
  await service().reconcile(p, input.fetchedAt);
  return owner;
}

async function billingState(userId: string) {
  const [owner] = await admin().select().from(b.billingCustomers).where(eq(b.billingCustomers.userId, userId));
  const [sub] = await admin().select().from(b.subscriptions).where(eq(b.subscriptions.billingCustomerId, owner.id));
  const items = await admin().select().from(b.subscriptionItems).where(eq(b.subscriptionItems.subscriptionId, sub.id));
  const [entitlement] = await admin().select().from(b.entitlements).where(eq(b.entitlements.userId, userId));
  const modules = await admin().select().from(b.moduleEntitlements)
    .where(eq(b.moduleEntitlements.entitlementId, entitlement.id)).orderBy(b.moduleEntitlements.module);
  return { owner, sub, items, entitlement, modules };
}

function signedDelivery(id: string, customerId: string, priceId: string, userId: string) {
  const eventId = `evt_${randomUUID().replaceAll('-', '')}`;
  ownedEvents.push(eventId);
  const secret = randomUUID();
  const object = { id, customer: customerId };
  const raw = Buffer.from(JSON.stringify({ id: eventId, type: 'customer.subscription.updated', data: { object } }));
  const signature = signStripeWebhookPayload(raw, secret, jan31.getTime() / 1000);
  const deliver = (currency?: string) => {
    const stripe = new StripeClient({
      secretKey: randomUUID(),
      fetchFn: async () => Response.json({
        ...object, currency, status: 'active', metadata: { userId },
        current_period_start: jan15.getTime() / 1000, current_period_end: feb15.getTime() / 1000,
        items: { data: [{ id: 'si_gateway', price: { id: priceId }, quantity: 1 }] },
      }),
    });
    return new StripeWebhookService({
      store: consoleStore(), stripe, webhookSecret: secret, now: () => jan31,
      priceCatalog: { entries: [{ stripePriceId: 'price_gateway', tier: 'pro', interval: 'month', modules: ['gateway'] }] },
    }).handleWebhook(raw, signature);
  };
  const claims = () => admin().select().from(b.billingWebhookEvents).where(eq(b.billingWebhookEvents.stripeEventId, eventId));
  const audits = () => admin().execute(sql`SELECT event_type FROM public.security_audit_events
    WHERE metadata->>'stripeEventId' = ${eventId}`);
  return { deliver, claims, audits };
}

describe('signed subscription currency and durable retry', () => {
  const currencies = [undefined, ' USD', 'EUR'];
  const cases = [0, 100].flatMap(cents => ['price_gateway', 'price_unknown']
    .flatMap(priceId => currencies.map(currency => ({ cents, priceId, currency }))));

  it.each(cases)('preserves paid state for $priceId with $currency and cap $cents', async ({ cents, priceId, currency }) => {
    if (!available) {
      return;
    }
    const userId = await user();
    const plan = gatewayPlan();
    const owner = await installPlan({ userId }, plan);
    await admin().update(b.billingCustomers).set({ monthlySpendCapCents: cents, overLimitPolicy: 'metered_cap' })
      .where(eq(b.billingCustomers.id, owner.id));
    await service().reconcile({ userId }, jan31);
    const before = await billingState(userId);
    const event = signedDelivery(plan.subscription.stripeSubscriptionId, owner.stripeCustomerId, priceId, userId);
    await expect(event.deliver(currency)).rejects.toMatchObject({
      status: 502, stripeCode: currency === 'EUR' ? 'subscription_currency_mismatch' : 'invalid_subscription_currency',
    });
    expect(await billingState(userId)).toEqual(before);
    expect(await event.claims()).toHaveLength(0);
    expect(await event.audits()).toHaveLength(0);
    expect((await consoleStore().readFreshSnapshot(userId, jan31))?.modules[1].status).toBe('active');
    expect(await event.deliver('uSd')).toEqual({ status: 200, body: { received: true, status: 'processed' } });
    expect(await event.deliver('usd')).toEqual({ status: 200, body: { received: true, status: 'duplicate' } });
    expect(await event.claims()).toMatchObject([{ status: 'processed' }]);
    expect(await event.audits()).toMatchObject([{ event_type: 'billing.webhook.processed' }]);
    const after = await billingState(userId);
    expect(after.items).toMatchObject([{ endedAt: priceId === 'price_unknown' ? jan31 : null }]);
  });

  it('rejects a mismatch before customer binding and ignores valid untracked prices', async () => {
    if (!available) {
      return;
    }
    const userId = await user();
    const customerId = `cus_${randomUUID().replaceAll('-', '')}`;
    const id = gatewayPlan().subscription.stripeSubscriptionId;
    const mapped = signedDelivery(id, customerId, 'price_gateway', userId);
    await expect(mapped.deliver('eur')).rejects.toMatchObject({ stripeCode: 'subscription_currency_mismatch' });
    expect(await mapped.claims()).toHaveLength(0);
    const other = signedDelivery(id, customerId, 'price_unknown', userId);
    expect(await other.deliver('USD')).toMatchObject({ status: 200, body: { status: 'ignored' } });
    expect(await consoleStore().getCustomerByUserId(userId)).toBeNull();
  });

  it('validates direct projections before computing a digest', async () => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    const owner = await principalCustomer(p);
    await expect(syncSubscription(admin(), p, gatewayPlan({ currency: 'u$d' }))).rejects.toBeInstanceOf(StripeSubscriptionCurrencyError);
    expect(await admin().select().from(b.subscriptions).where(eq(b.subscriptions.billingCustomerId, owner.id))).toHaveLength(0);
  });
});

async function assertNoOverlap(p: Principal) {
  const overlap = await admin().execute(sql`SELECT a.id FROM supervision_usage_periods a
    JOIN supervision_usage_periods z ON a.id <> z.id AND (a.user_id = z.user_id OR a.org_id = z.org_id)
    AND a.period_start < z.period_end AND z.period_start < a.period_end
    WHERE a.user_id = ${p.userId ?? null}::uuid OR a.org_id = ${p.orgId ?? null}::uuid`);
  expect(overlap).toHaveLength(0);
}

async function principalFor(kind: string): Promise<Principal> {
  return kind === 'user' ? { userId: await user() } : { orgId: await organization() };
}

async function calendarGrant(p: Principal, reverseTrial = false) {
  const campaignTag = reverseTrial ? REVERSE_TRIAL_CAMPAIGN_TAG : null;
  const { code } = await promo({ campaignTag, durationDays: null });
  await new PromoService(admin(), { consume: async () => true }).redeem(p, code.code);
  return service().reconcile(p, jan31);
}

async function renew(p: Principal, plan: VerifiedSubscriptionSnapshot) {
  await syncSubscription(admin(), p, {
    ...plan, fetchedAt: feb15,
    subscription: { ...plan.subscription, currentPeriodStart: feb15, currentPeriodEnd: mar15 },
  });
  await service().reconcile(p, feb15);
}

describe('credit windows during dunning', () => {
  const monthly = (['active', 'past_due'] as const).flatMap(status =>
    ['user', 'org'].map(kind => ({ kind, status, next: status === 'active' ? 'past_due' : 'active' } as const)));

  it.each(monthly)('keeps one $kind bucket across $status to $next', async ({ kind, status, next }) => {
    if (!available) {
      return;
    }
    const p = await principalFor(kind);
    const plan = gatewayPlan({ status });
    await installPlan(p, plan);
    const ledger = new UsageLedger(admin(), catalog, 10);
    const window = { periodStart: jan15, periodEnd: feb15 };
    if (p.userId) {
      expect(await consoleStore().getCurrentCreditUsage(p.userId, jan31)).toEqual({ ...window, creditsUsed: 0 });
    }
    expect(await periodsFor(p)).toHaveLength(0);
    expect(await ledger.spend(p, creditRequest(2), jan31)).toMatchObject({ ...window, creditsUsed: 2 });
    const changed = { ...plan, subscription: { ...plan.subscription, status: next }, fetchedAt: feb1 };
    await syncSubscription(admin(), p, changed);
    await service().reconcile(p, feb1);
    expect(await ledger.spend(p, creditRequest(3), feb1)).toMatchObject({ ...window, creditsUsed: 5 });
    await renew(p, changed);
    await ledger.spend(p, creditRequest(), feb15);
    expect(await periodsFor(p)).toMatchObject([
      { ...window, creditsUsed: 5 }, { periodStart: feb15, periodEnd: mar15, creditsUsed: 1 },
    ]);
    await assertNoOverlap(p);
  });

  it.each([2030, 2032])('preserves a January 31 annual anniversary through February %i', async year => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    const start = new Date(Date.UTC(year, 0, 31, 12));
    const end = new Date(Date.UTC(year + 1, 0, 31, 12));
    const boundary = new Date(Date.UTC(year, 2, 0, 12));
    const plan = gatewayPlan({ status: 'past_due', billingInterval: 'year', currentPeriodStart: start, currentPeriodEnd: end });
    await installPlan(p, { ...plan, fetchedAt: start });
    const ledger = new UsageLedger(admin(), catalog, 10);
    await ledger.spend(p, creditRequest(), start);
    await ledger.spend(p, creditRequest(), boundary);
    expect(await periodsFor(p)).toMatchObject([
      { periodStart: start, periodEnd: boundary }, { periodStart: boundary, periodEnd: new Date(Date.UTC(year, 2, 31, 12)) },
    ]);
    await assertNoOverlap(p);
  });

  it.each(['promo', 'admin_comp', 'trial'])('allows a calendar month for an independent %s grant', async source => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    if (source === 'admin_comp') {
      await admin().insert(b.adminComps).values({ ...p, tier: 'pro', modules: ['gateway'], grantedBy: p.userId, reason: 'calendar' });
    } else {
      await calendarGrant(p, source === 'trial');
    }
    expect((await service().reconcile(p, jan31)).modules[1].sourceType).toBe(source);
    expect(await new UsageLedger(admin(), catalog, 10).spend(p, creditRequest(), jan31))
      .toMatchObject({ status: 'spent', periodStart: jan1, periodEnd: feb1 });
  });

  it('rejects two current sources even for preview and writes no usage', async () => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    const ledger = new UsageLedger(admin(), catalog, 10);
    await installPlan(p, gatewayPlan());
    await syncSubscription(admin(), p, gatewayPlan({ status: 'past_due' }));
    await service().reconcile(p, jan31);
    await expect(consoleStore().getCurrentCreditUsage(p.userId, jan31)).rejects.toThrow('Ambiguous');
    await expect(ledger.spend(p, creditRequest(), jan31)).rejects.toThrow('Ambiguous');
    expect(await periodsFor(p)).toHaveLength(0);
    expect(await eventsFor(p)).toHaveLength(0);
  });

  it.each(['active', 'trialing'] as const)('does not invent a calendar month for %s without bounds', async status => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    const plan = gatewayPlan({ status });
    await installPlan(p, plan);
    // Model a stale projection that still claims a paid gateway despite missing bounds.
    await admin().update(b.subscriptions).set({ currentPeriodStart: null, currentPeriodEnd: null })
      .where(eq(b.subscriptions.stripeSubscriptionId, plan.subscription.stripeSubscriptionId));
    await admin().update(b.entitlements).set({ dirty: false }).where(eq(b.entitlements.userId, p.userId));
    await expect(new UsageLedger(admin(), catalog, 10).spend(p, creditRequest(), jan31)).rejects.toThrow('Current billing period');
    expect(await periodsFor(p)).toHaveLength(0);
    expect(await eventsFor(p)).toHaveLength(0);
  });
});

// The test admin pool has two connections. A third, independent connection holds
// the same period lock until both contenders have actually reached the barrier.
async function waitForContenders(tx: DrizzleTx, deadline: number): Promise<void> {
  const [row] = await tx.execute(sql`SELECT count(DISTINCT waiting.pid)::int AS count
    FROM pg_locks held JOIN pg_locks waiting USING (locktype, database, classid, objid, objsubid)
    WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory' AND held.granted AND NOT waiting.granted`);
  if (row.count === 2) {
    return;
  }
  if (Date.now() >= deadline) {
    throw new Error('Two credit writers did not reach the period lock');
  }
  await tx.execute(sql`SELECT pg_sleep(0.01)`);
  return waitForContenders(tx, deadline);
}

async function raceCredits<T>(p: Principal, first: () => Promise<T>, second: () => Promise<T>) {
  const barrier = createDatabaseConnection({ connectionUrl: TEST_DB_ADMIN_URL, poolSize: 1, ssl: 'disable' });
  try {
    const { pending } = await withSystemContext(barrier.db, async tx => {
      const key = `billing:usage-period:${principalKey(p).slice('billing:'.length)}`;
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`);
      const attempts = Promise.allSettled([first(), second()]);
      await waitForContenders(tx, Date.now() + 5000);
      return { pending: attempts };
    });
    return (await pending).map(result => {
      if (result.status === 'rejected') {
        throw result.reason;
      }
      return result.value;
    });
  } finally {
    await barrier.close();
  }
}

function markers(p: Principal, start: Date) {
  const ids = [thresholdAlertId(p, start, 80), thresholdAlertId(p, start, 100)];
  return admin().select().from(securityAuditEvents).where(inArray(securityAuditEvents.id, ids));
}

async function resetFixture(p: Principal, interval: string) {
  if (interval === 'calendar') {
    await calendarGrant(p);
    return { start: jan1, boundary: feb1 };
  }
  if (interval === 'annual') {
    const plan = gatewayPlan({
      billingInterval: 'year', currentPeriodStart: jan31, currentPeriodEnd: new Date('2031-01-31T12:00:00Z'),
    });
    await installPlan(p, { ...plan, fetchedAt: jan31 });
    return { start: jan31, boundary: new Date('2030-02-28T12:00:00Z') };
  }
  const plan = gatewayPlan();
  await installPlan(p, plan);
  return { start: jan15, boundary: feb15, plan };
}

function uppercase(p: Principal): Principal {
  return p.userId === undefined ? { orgId: p.orgId.toUpperCase() } : { userId: p.userId.toUpperCase() };
}

describe('principal-scoped receipts', () => {
  const resets = ['calendar', 'monthly', 'annual'].flatMap(interval => ['user', 'org'].map(kind => ({ interval, kind })));

  it.each(resets)('serializes $kind first attempts and replays over the $interval reset', async ({ interval, kind }) => {
    if (!available) {
      return;
    }
    const p = await principalFor(kind);
    const { start, boundary, plan } = await resetFixture(p, interval);
    const ledger = new UsageLedger(admin(), catalog, 10);
    const input = creditRequest(2);
    const before = new Date(boundary.getTime() - 1);
    const first = await raceCredits(p, () => ledger.spend(p, input, before), () => ledger.spend(uppercase(p), input, before));
    expect(first.map(r => r.status).sort()).toEqual(['receipt', 'spent']);
    expect(first.map(r => r.creditsCharged).sort((a, z) => a - z)).toEqual([0, 2]);
    await ledger.spend(p, creditRequest(3), before);
    const mismatch = { status: 'conflict', reason: 'request_mismatch', replayed: false, creditsCharged: 0 };
    expect(await ledger.spend(p, { ...input, kind: 'llm ' }, before)).toEqual(mismatch);
    expect(await ledger.spend(p, { ...input, credits: 3 }, before)).toEqual(mismatch);
    if (plan) {
      await renew(p, plan);
    }
    const after = new Date(boundary.getTime() + 1);
    const retries = await raceCredits(p, () => ledger.spend(uppercase(p), input, boundary), () => ledger.spend(p, input, after));
    const receipt = {
      status: 'receipt', replayed: true, originalCredits: 2, creditsCharged: 0, creditsUsed: 5, periodStart: start, periodEnd: boundary,
    };
    expect(retries).toEqual([receipt, receipt]);
    expect(await ledger.spend(p, { ...input, credits: 3 }, after)).toEqual(mismatch);
    expect(await ledger.spend(p, { ...input, kind: 'different' }, after)).toEqual(mismatch);
    expect(await periodsFor(p)).toMatchObject([{ periodStart: start, periodEnd: boundary, creditsUsed: 5 }]);
    expect(await eventsFor(p)).toHaveLength(2);
    expect(await markers(p, start)).toHaveLength(0);
    expect(await markers(p, boundary)).toHaveLength(0);
    expect(await ledger.spend(p, creditRequest(), after)).toMatchObject({ status: 'spent', creditsUsed: 1, periodStart: boundary });
    await assertNoOverlap(p);
  });

  it('owns the exact key, principal and clock before waiting and rejects revoked replay', async () => {
    if (!available) {
      return;
    }
    const userId = await user();
    const p = { userId };
    await calendarGrant(p);
    const ledger = new UsageLedger(admin(), catalog, 10);
    const at = new Date(jan31);
    const input = creditRequest(1, '  Exact Key  ');
    const pending = ledger.spend(p, input, at);
    input.idempotencyKey = 'changed';
    p.userId = randomUUID();
    at.setUTCMonth(5);
    expect(await pending).toMatchObject({ periodStart: jan1, creditsUsed: 1 });
    const original = creditRequest(1, '  Exact Key  ');
    expect(await eventsFor({ userId })).toMatchObject([{ idempotencyKey: original.idempotencyKey }]);
    await admin().update(b.promoRedemptions).set({ revokedAt: jan31 }).where(eq(b.promoRedemptions.userId, userId));
    await service().reconcile({ userId }, jan31);
    await expect(ledger.spend({ userId }, original, jan31)).rejects.toThrow('Paid supervision unavailable');
  });

  it('retains explicit SQL refusals for wrong end, cap and kind', async () => {
    if (!available) {
      return;
    }
    const u = await user();
    const input = creditRequest();
    const rpc = (key: string, end: Date, kind: string, cap: number) => admin().execute(sql`SELECT public.billing_spend_credits(
      ${u}::uuid,NULL,${key},${jan1.toISOString()}::timestamptz,${end.toISOString()}::timestamptz,1,${kind},${cap})`);
    await rpc(input.idempotencyKey, feb1, input.kind, 2);
    await sqlCode(rpc(randomUUID(), feb15, input.kind, 2), 'PB008');
    await sqlCode(rpc(randomUUID(), feb1, input.kind, 1), 'PB008');
    await sqlCode(rpc(input.idempotencyKey, feb1, 'other', 2), 'PB009');
    await sqlCode(rpc(input.idempotencyKey, feb15, input.kind, 2), 'PB009');
    expect(await periodsFor({ userId: u })).toMatchObject([{ creditsUsed: 1, periodEnd: feb1 }]);
  });
});

function paidEvaluator(plans: PlanCatalog, onAlert: (alert: SupervisionCreditAlert) => void) {
  const billing = new PostgresBilling(admin(), plans);
  const evaluator = new SupervisionCreditEvaluator({
    reader: new EntitlementReader(billing, () => jan31),
    ledger: new UsageLedger(admin(), plans, 10), creditPriceCents: 10, billingEnabled: true, onAlert,
  });
  return (principal: Principal, input = creditRequest(), at = jan31) => evaluator.evaluate({ principal, ...input, now: at });
}

async function paidFixture(included: number, overLimitPolicy: Snapshot['overLimitPolicy'], cents: number) {
  const p = { userId: await user() };
  const plans = structuredClone(catalog);
  plans.tiers.pro.supervisionCreditsMonthly = included;
  const plan = gatewayPlan();
  const owner = await installPlan(p, plan);
  const billing = new PostgresBilling(admin(), plans);
  const setCap = async (monthlySpendCapCents: number) => {
    await admin().update(b.billingCustomers).set({ overLimitPolicy, monthlySpendCapCents }).where(eq(b.billingCustomers.id, owner.id));
    return billing.reconcile(p, jan31);
  };
  const snapshot = await setCap(cents);
  const alerts: SupervisionCreditAlert[] = [];
  const collect = (alert: SupervisionCreditAlert) => { alerts.push(alert); };
  const evaluate = paidEvaluator(plans, collect);
  return { p, alerts, evaluate, setCap, snapshot, plans, collect, plan };
}

async function assertEmptyUsage(p: Principal) {
  expect(await periodsFor(p)).toHaveLength(0);
  expect(await eventsFor(p)).toHaveLength(0);
  expect(await markers(p, jan15)).toHaveLength(0);
}

describe('authoritative balances and durable threshold claims', () => {
  it.each([
    ['human_confirm_fallback', 'human_confirm_fallback'], ['metered_cap', 'metered_spend_cap_reached'],
  ] as const)('records no spend or false alerts for empty %s budgets', async (policy, reason) => {
    if (!available) {
      return;
    }
    const { p, alerts, evaluate } = await paidFixture(0, policy, 0);
    const refusal = await evaluate(p);
    expect(refusal).toMatchObject({
      decision: 'escalate_to_human_confirm', reason, creditsUsed: 0, creditsRemaining: 0, inOverage: false, alertsEmitted: [],
    });
    expect(await evaluate(p)).toEqual(refusal);
    await assertEmptyUsage(p);
    expect(alerts).toHaveLength(0);
  });

  it('returns a receipt but refuses new work after reducing metered capacity to zero', async () => {
    if (!available) {
      return;
    }
    const { p, alerts, evaluate, setCap } = await paidFixture(0, 'metered_cap', 25);
    const input = creditRequest(2);
    expect(await evaluate(p, input)).toMatchObject({ decision: 'allow', creditsUsed: 2, totalCapCredits: 2, alertsEmitted: [] });
    await setCap(0);
    expect(await evaluate(p, input)).toMatchObject({ decision: 'replay', originalCredits: 2, creditsUsed: 2, creditsCharged: 0 });
    expect(await evaluate(p)).toMatchObject({
      decision: 'escalate_to_human_confirm', creditsUsed: 2, totalCapCredits: 0, creditsRemaining: 0, inOverage: true,
    });
    expect(await periodsFor(p)).toMatchObject([{ creditsUsed: 2 }]);
    expect(await eventsFor(p)).toHaveLength(1);
    expect(await markers(p, jan15)).toHaveLength(0);
    expect(alerts).toHaveLength(0);
  });

  it('measures oversized misses without reserving any new capacity or inventing alerts', async () => {
    if (!available) {
      return;
    }
    const { p, alerts, evaluate } = await paidFixture(100, 'metered_cap', 0);
    expect(await evaluate(p, creditRequest(101))).toMatchObject({ creditsUsed: 0, creditsRemaining: 100 });
    await assertEmptyUsage(p);
    await evaluate(p, creditRequest(20));
    const before = await periodsFor(p);
    const refusal = await evaluate(p, creditRequest(81));
    expect(refusal).toMatchObject({ creditsUsed: 20, creditsRemaining: 80, inOverage: false, alertsEmitted: [] });
    expect(await evaluate(p, creditRequest(81))).toEqual(refusal);
    expect(await periodsFor(p)).toEqual(before);
    expect(await eventsFor(p)).toHaveLength(1);
    expect(alerts).toHaveLength(0);
    expect(await evaluate(p, creditRequest(60))).toMatchObject({ decision: 'allow', creditsUsed: 80, alertsEmitted: [80] });
    expect(await evaluate(p, creditRequest(20))).toMatchObject({ decision: 'allow', creditsUsed: 100, alertsEmitted: [100] });
    expect(alerts.map(a => a.thresholdPercent)).toEqual([80, 100]);
  });

  it('retains just the operator markers and keeps the true overage balance on repeated denial', async () => {
    if (!available) {
      return;
    }
    const { p, alerts, evaluate, snapshot } = await paidFixture(100, 'metered_cap', 250);
    const first = creditRequest(105);
    expect(await evaluate(p, first)).toMatchObject({ decision: 'allow', creditsUsed: 105, alertsEmitted: [80, 100] });
    await evaluate(p, creditRequest(20));
    expect(await evaluate(p, first)).toMatchObject({ decision: 'replay', creditsUsed: 125, originalCredits: 105, alertsEmitted: [] });
    const refusal = await evaluate(p);
    expect(refusal).toMatchObject({ creditsUsed: 125, creditsRemaining: 0, creditsCharged: 0, inOverage: true, alertsEmitted: [] });
    expect(await evaluate(p)).toEqual(refusal);
    expect((await service().version(p))?.version).toBe(snapshot.authzVersion);
    expect(await periodsFor(p)).toMatchObject([{ creditsUsed: 125 }]);
    expect(await eventsFor(p)).toHaveLength(2);
    expect(alerts.map(a => a.thresholdPercent)).toEqual([80, 100]);
    const rows = await markers(p, jan15);
    expect(rows).toHaveLength(2);
    for (const alert of alerts) {
      expect(rows).toContainEqual({
        id: alert.alertId, eventType: 'billing.supervision.threshold_crossed', actorId: null, targetId: null,
        metadata: { thresholdPercent: alert.thresholdPercent }, occurredAt: jan31,
      });
    }
    expect(await withUserContext(getTestDb(), p.userId, tx => tx.select().from(securityAuditEvents))).toHaveLength(0);
    await sqlCode(withUserContext(getTestDb(), p.userId, tx => tx.insert(securityAuditEvents)
      .values({ eventType: 'billing.supervision.threshold_crossed', metadata: { thresholdPercent: 80 } })), '42501');
  });

  it('serializes equal and distinct keys across both thresholds and the cap on two evaluators', async () => {
    if (!available) {
      return;
    }
    const { p, alerts, evaluate, plans, collect } = await paidFixture(100, 'human_confirm_fallback', 0);
    const other = paidEvaluator(plans, collect);
    await evaluate(p, creditRequest(79));
    const same = creditRequest();
    const at80 = await raceCredits(p, () => evaluate(p, same), () => other(p, same));
    expect(at80.map(d => d.decision).sort()).toEqual(['allow', 'replay']);
    const at100 = await raceCredits(p, () => evaluate(p, creditRequest(20)), () => other(p, creditRequest(20)));
    expect(at100.map(d => d.decision).sort()).toEqual(['allow', 'escalate_to_human_confirm']);
    expect(await periodsFor(p)).toMatchObject([{ creditsUsed: 100 }]);
    expect((await eventsFor(p)).reduce((sum, e) => sum + e.creditsDelta, 0)).toBe(100);
    expect(alerts.map(a => a.thresholdPercent)).toEqual([80, 100]);
    expect(await markers(p, jan15)).toHaveLength(2);
  });

  it('deduplicates recrossings after a tier change while keeping periods and principals independent', async () => {
    if (!available) {
      return;
    }
    const { p, alerts, evaluate, plans, collect, plan } = await paidFixture(10, 'human_confirm_fallback', 0);
    await evaluate(p, creditRequest(10));
    const upgrade = { ...plan, fetchedAt: feb1, subscription: { ...plan.subscription, tier: 'team' } } as const;
    await syncSubscription(admin(), p, upgrade);
    await service().reconcile(p, feb1);
    const next = paidEvaluator(plans, collect);
    expect(await next(p, creditRequest(10), feb1)).toMatchObject({ decision: 'allow', creditsUsed: 20, alertsEmitted: [] });
    expect(await markers(p, jan15)).toHaveLength(2);
    await renew(p, upgrade);
    expect(await next(p, creditRequest(20), feb15)).toMatchObject({ decision: 'allow', alertsEmitted: [80, 100] });
    const org = { orgId: await organization() };
    await installPlan(org, gatewayPlan());
    expect(await next(org, creditRequest(10))).toMatchObject({ decision: 'allow', alertsEmitted: [80, 100] });
    expect(new Set(alerts.map(a => a.alertId)).size).toBe(6);
    expect(alerts).toHaveLength(6);
  });

  it('rolls back on a blocked marker insert but keeps the charge on hook failure', async () => {
    if (!available) {
      return;
    }
    const { p, plans } = await paidFixture(10, 'human_confirm_fallback', 0);
    const writer = createDatabaseConnection({ connectionUrl: TEST_DB_ADMIN_URL, poolSize: 1, ssl: 'disable' });
    const input = creditRequest(10);
    try {
      await writer.db.execute(sql`SET lock_timeout = '250ms'`);
      await withSystemContext(admin(), async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        await tx.execute(sql`LOCK TABLE public.security_audit_events IN SHARE MODE`);
        const ledger = new UsageLedger(writer.db, plans, 10);
        await sqlCode(ledger.spend(p, input, jan31), '55P03');
      });
    } finally {
      await writer.close();
    }
    await assertEmptyUsage(p);
    const hook = jest.fn(() => { throw new Error('private hook error'); });
    const evaluate = paidEvaluator(plans, hook);
    expect(await evaluate(p, input)).toMatchObject({ decision: 'allow', creditsCharged: 10, alertsEmitted: [80, 100] });
    expect(await evaluate(p, input)).toMatchObject({ decision: 'replay', creditsCharged: 0, alertsEmitted: [] });
    expect(hook).toHaveBeenCalledTimes(2);
    expect(await markers(p, jan15)).toHaveLength(2);
    expect(await eventsFor(p)).toHaveLength(1);
    expect(await periodsFor(p)).toMatchObject([{ creditsUsed: 10 }]);
  });
});

describe('credit admission boundaries', () => {
  it.each([-1, 5])('anchors grace when cancellation arrives %i days after the verified end', async days => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    const plan = gatewayPlan();
    await installPlan(p, plan);
    const day = 86_400_000;
    const fetchedAt = new Date(feb15.getTime() + days * day);
    const loss = days < 0 ? fetchedAt : feb15;
    const cutoff = new Date(loss.getTime() + 30 * day);
    await syncSubscription(admin(), p, { ...plan, subscription: { ...plan.subscription, status: 'canceled' }, fetchedAt });
    const grace = await service().reconcile(p, fetchedAt);
    expect(grace.modules[1]).toMatchObject({ status: 'grace', activeUntil: loss, graceUntil: cutoff });
    const reader = new EntitlementReader(service(), () => new Date(cutoff.getTime() - 1));
    expect(await reader.read(p)).toMatchObject({ paidModules: [], readExportModules: ['dollhouse', 'gateway'] });
    expect((await service().reconcile(p, cutoff)).modules[1].status).toBe('expired');
  });

  it('rejects missing or oversized request fields and accepts the exact character limits', async () => {
    if (!available) {
      return;
    }
    const p = { userId: await user() };
    const ledger = new UsageLedger(admin(), catalog, 10);
    const request = { idempotencyKey: 'k'.repeat(200), kind: 'x'.repeat(100), credits: 1 };
    await calendarGrant(p);
    await expect(ledger.spend(p, request, new Date(Number.NaN))).rejects.toBeInstanceOf(TypeError);
    await expect(ledger.spend(p, { ...request, idempotencyKey: '' })).rejects.toThrow('Invalid credit request');
    await expect(ledger.spend(p, { ...request, kind: '' })).rejects.toThrow('Invalid credit request');
    await expect(ledger.spend(p, { ...request, kind: 'x'.repeat(101) })).rejects.toThrow('Invalid credit request');
    await expect(ledger.spend(p, { ...request, idempotencyKey: 'k'.repeat(201) })).rejects.toThrow('Invalid credit request');
    await expect(ledger.spend(p, { ...request, credits: 0 })).rejects.toThrow('Invalid credit amount');
    await expect(ledger.spend(p, { ...request, credits: 2_147_483_648 })).rejects.toThrow('Invalid credit amount');
    expect(await eventsFor(p)).toHaveLength(0);
    expect(await ledger.spend(p, request, jan31)).toMatchObject({ status: 'spent', creditsUsed: 1 });
  });

  it('saturates the SQL cap without overflowing the counter on a further debit', async () => {
    if (!available) {
      return;
    }
    const max = 2_147_483_647;
    const { p, evaluate } = await paidFixture(max, 'metered_cap', 100);
    expect(await evaluate(p, creditRequest(max))).toMatchObject({ decision: 'allow', creditsUsed: max, totalCapCredits: max });
    expect(await evaluate(p)).toMatchObject({ decision: 'escalate_to_human_confirm', creditsUsed: max, creditsRemaining: 0 });
    expect(await periodsFor(p)).toMatchObject([{ creditsUsed: max }]);
    expect(await eventsFor(p)).toMatchObject([{ creditsDelta: max }]);
  });
});
