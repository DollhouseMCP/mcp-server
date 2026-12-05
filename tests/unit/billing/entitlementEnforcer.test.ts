import { describe, expect, it, jest } from '@jest/globals';

import {
  DETERMINISTIC_GATEKEEPER,
  LocalEntitlements,
  catalogDigest,
  deriveSnapshot,
  type Grant,
  type PlanCatalog,
  type Principal,
  type Snapshot,
} from '../../../src/billing/model.js';
import {
  EntitlementReader,
  createEntitlementReader,
  type EntitlementStore,
} from '../../../src/billing/EntitlementReader.js';
import {
  EntitlementEnforcer,
  type QuotaUsageCheck,
} from '../../../src/billing/EntitlementEnforcer.js';
import {
  SupervisionCreditEvaluator,
  type SupervisionCreditAlert,
  type SupervisionCreditLedger,
} from '../../../src/billing/SupervisionCreditEvaluator.js';
import { evaluatePermission } from '../../../src/handlers/mcp-aql/evaluatePermission.js';
import { classifyTool, evaluateCliToolPolicy } from '../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import { evaluateHostedHookPolicy } from '../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { RateLimiter } from '../../../src/utils/RateLimiter.js';

const PORTAL_URL = 'https://console.example.test/billing';
const NOW = new Date('2030-01-15T00:00:00Z');
const FUTURE = new Date('2030-02-01T00:00:00Z');
const PRINCIPAL: Principal = { userId: '00000000-0000-4000-8000-000000000042' };

const CATALOG: PlanCatalog = {
  currency: 'usd',
  tiers: {
    free: {
      maxElements: 10,
      maxStorageBytes: 10_000,
      maxSessions: 1,
      retentionDays: 7,
      supervisionCreditsMonthly: 0,
    },
    pro: {
      maxElements: 200,
      maxStorageBytes: 1_000_000,
      maxSessions: 10,
      retentionDays: 90,
      supervisionCreditsMonthly: 100,
    },
    team: {
      maxElements: 1000,
      maxStorageBytes: 10_000_000,
      maxSessions: 50,
      retentionDays: 180,
      supervisionCreditsMonthly: 500,
    },
    business: {
      maxElements: 5000,
      maxStorageBytes: 50_000_000,
      maxSessions: 200,
      retentionDays: 365,
      supervisionCreditsMonthly: 2000,
    },
    enterprise: {
      maxElements: 50_000,
      maxStorageBytes: 500_000_000,
      maxSessions: 2000,
      retentionDays: 3650,
      supervisionCreditsMonthly: 10_000,
    },
  },
};

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: 'grant-pro',
    tier: 'pro',
    modules: ['dollhouse', 'gateway'],
    source: 'subscription',
    activeUntil: FUTURE,
    ...overrides,
  };
}

function makeReader(snapshot: Snapshot | null, options: {
  dirty?: boolean;
  outage?: boolean;
  clock?: () => Date;
} = {}) {
  const digest = catalogDigest(CATALOG);
  const store: EntitlementStore = {
    policyDigest: digest,
    version: jest.fn<EntitlementStore['version']>().mockImplementation(async () => {
      if (options.outage) throw new Error('database unavailable');
      if (!snapshot) return null;
      return { version: 1, dirty: options.dirty ?? false, policyDigest: digest };
    }),
    snapshot: jest.fn<EntitlementStore['snapshot']>().mockResolvedValue(snapshot),
  };
  return {
    store,
    reader: new EntitlementReader(store, options.clock ?? (() => NOW)),
  };
}

class InMemoryCreditLedger implements SupervisionCreditLedger {
  public used = 0;
  public calls = 0;
  private readonly seenKeys = new Map<string, number>();

  constructor(private readonly cap: number, private readonly shouldFail = false) {}

  async spend(
    _principal: Principal,
    input: { idempotencyKey: string; credits: number; kind: string },
  ): Promise<{ status: 'spent'; creditsUsed: number; replayed: boolean } | { status: 'human_confirmation_required' }> {
    this.calls += 1;
    if (this.shouldFail) {
      throw new Error('Billing unavailable');
    }
    const replayed = this.seenKeys.get(input.idempotencyKey);
    if (replayed !== undefined) {
      return { status: 'spent', creditsUsed: replayed, replayed: true };
    }
    if (this.used + input.credits > this.cap) {
      return { status: 'human_confirmation_required' };
    }
    this.used += input.credits;
    this.seenKeys.set(input.idempotencyKey, this.used);
    return { status: 'spent', creditsUsed: this.used, replayed: false };
  }
}

describe('EntitlementEnforcer', () => {
  describe('local open-source AGPL mode and billing-disabled pass-through', () => {
    it('completely bypasses all entitlement and quota enforcement in local mode with zero DB dependency', async () => {
      const forbiddenStore = jest.fn<() => EntitlementStore>(() => {
        throw new Error('Database store must never be constructed in local mode');
      });
      const reader = createEntitlementReader('file', forbiddenStore);
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const resolveQuotas = jest.fn<() => Promise<readonly QuotaUsageCheck[]>>(async () => {
        throw new Error('Usage queries must never run in local mode');
      });

      for (const module of ['dollhouse', 'gateway', 'adapters'] as const) {
        const result = await enforcer.check({
          principal: PRINCIPAL,
          module,
          operation: 'write',
          resource: 'elements',
          requirePaidModule: true,
          resolveQuotas,
        });
        expect(result).toMatchObject({
          allowed: true,
          reason: 'local_mode',
          gatekeeper: DETERMINISTIC_GATEKEEPER,
        });
      }

      const toggle = await enforcer.checkModuleToggle(PRINCIPAL, 'adapters', true);
      expect(toggle).toMatchObject({ allowed: true, reason: 'local_mode' });
      expect(forbiddenStore).not.toHaveBeenCalled();
      expect(resolveQuotas).not.toHaveBeenCalled();
    });

    it('passes through every request untouched when DOLLHOUSE_BILLING_ENABLED=false', async () => {
      const { store, reader } = makeReader(null, { outage: true });
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: false,
        portalUrl: PORTAL_URL,
      });
      const resolveQuotas = jest.fn<() => Promise<readonly QuotaUsageCheck[]>>();

      const result = await enforcer.check({
        principal: PRINCIPAL,
        module: 'adapters',
        operation: 'write',
        resource: 'module_access',
        requirePaidModule: true,
        resolveQuotas,
      });

      expect(result).toEqual({
        allowed: true,
        reason: 'billing_disabled',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      });
      expect(store.version).not.toHaveBeenCalled();
      expect(resolveQuotas).not.toHaveBeenCalled();
    });
  });

  describe('deterministic Gatekeeper unlimited guarantee', () => {
    it('never blocks deterministic Gatekeeper checks even during billing outage, grace, or expired states', async () => {
      const { store, reader } = makeReader(null, { outage: true });
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      expect(enforcer.evaluateDeterministicGatekeeper()).toEqual({
        allowed: true,
        reason: 'deterministic_gatekeeper_unlimited',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
        creditsCharged: 0,
      });

      const decision = await enforcer.check({
        principal: PRINCIPAL,
        module: 'gateway',
        operation: 'deterministic_gatekeeper',
        resource: 'deterministic_gatekeeper',
      });
      expect(decision).toEqual({
        allowed: true,
        reason: 'deterministic_gatekeeper_unlimited',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      });
      expect(store.version).not.toHaveBeenCalled();
    });

    it('allows real evaluatePermission and evaluateHostedHookPolicy calls with 0 credits even at 0 credits / grace / expired', async () => {
      const lapsedSnapshot = deriveSnapshot(
        CATALOG,
        [makeGrant({ modules: ['gateway'], endedAt: NOW })],
        [],
        NOW,
      );
      const { reader } = makeReader(lapsedSnapshot);
      const ledger = new InMemoryCreditLedger(0);
      const evaluator = new SupervisionCreditEvaluator({
        reader,
        ledger,
        creditPriceCents: 10,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      // Paid LLM supervision escalates to human confirmation when gateway is in grace / 0 credits.
      const paidDecision = await evaluator.evaluate({
        principal: PRINCIPAL,
        idempotencyKey: 'paid-check-1',
        credits: 1,
        kind: 'llm_supervision',
      });
      expect(paidDecision.decision).toBe('escalate_to_human_confirm');
      expect(paidDecision.creditsCharged).toBe(0);

      // Deterministic Gatekeeper check is unlimited (0 credits) and never calls the ledger.
      const deterministicDecision = await evaluator.evaluate({
        principal: PRINCIPAL,
        idempotencyKey: 'det-check-1',
        kind: 'deterministic_gatekeeper',
        deterministic: true,
      });
      expect(deterministicDecision).toMatchObject({
        decision: 'allow',
        deterministic: true,
        creditsCharged: 0,
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      });
      expect(ledger.calls).toBe(0);

      // Real evaluatePermission and evaluateHostedHookPolicy evaluate deterministically with 0 billing impact.
      const permResult = await evaluatePermission(
        { tool_name: 'Read', input: { file_path: 'README.md' }, platform: 'claude_code' },
        {
          permissionPromptLimiter: new RateLimiter({ maxRequests: 10, windowMs: 1000 }),
          classifyTool,
          evaluateCliToolPolicy,
          getActiveElements: async () => [],
        },
      );
      expect(permResult).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: 'allow',
        },
      });

      const hostedResult = await evaluateHostedHookPolicy(
        { tool_name: 'Read', input: { file_path: 'README.md' } },
        [],
      );
      expect(hostedResult).toEqual({ decision: 'allow' });
      expect(ledger.calls).toBe(0);
    });
  });

  describe('hosted tier limits and fail-closed unavailable handling', () => {
    it('fails closed with HTTP 503 on mutating writes when entitlement status is unavailable', async () => {
      const { reader } = makeReader(null, { outage: true });
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      const writeDecision = await enforcer.check({
        principal: PRINCIPAL,
        module: 'dollhouse',
        operation: 'write',
        resource: 'elements',
        quotas: [{ resource: 'elements', current: 1, delta: 1 }],
      });

      expect(writeDecision).toMatchObject({
        allowed: false,
        status: 503,
        payload: {
          error: {
            code: 'ENTITLEMENT_UNAVAILABLE',
            module: 'dollhouse',
            resource: 'elements',
            limit: null,
            current: null,
            portalUrl: PORTAL_URL,
          },
        },
      });
    });

    it('fails closed with HTTP 503 when lazy usage measurement throws during a hosted write', async () => {
      const snapshot = deriveSnapshot(CATALOG, [makeGrant({ modules: ['dollhouse'] })], [], NOW);
      const { reader } = makeReader(snapshot);
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      const decision = await enforcer.check({
        principal: PRINCIPAL,
        module: 'dollhouse',
        operation: 'write',
        resource: 'elements',
        resolveQuotas: async () => {
          throw new Error('storage metric store offline');
        },
      });

      expect(decision).toMatchObject({
        allowed: false,
        status: 503,
        payload: {
          error: {
            code: 'ENTITLEMENT_UNAVAILABLE',
            module: 'dollhouse',
            resource: 'elements',
            portalUrl: PORTAL_URL,
          },
        },
      });
    });

    it('enforces maxElements, maxStorageBytes, maxSessions and returns structured HTTP 402 upgrade payload', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const { reader } = makeReader(freeSnapshot);
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      // Within Free limits -> allowed
      expect(await enforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'elements', current: 9, delta: 1 },
        { resource: 'storage_bytes', current: 9000, delta: 1000 },
        { resource: 'sessions', current: 1, delta: 0 },
      ])).toMatchObject({ allowed: true, reason: 'entitled' });

      // Exceeds maxElements -> 402 ENTITLEMENT_LIMIT_EXCEEDED
      expect(await enforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'elements', current: 10, delta: 1 },
      ])).toMatchObject({
        allowed: false,
        status: 402,
        payload: {
          error: {
            code: 'ENTITLEMENT_LIMIT_EXCEEDED',
            module: 'dollhouse',
            resource: 'elements',
            limit: 10,
            current: 10,
            portalUrl: PORTAL_URL,
          },
        },
      });

      // Exceeds maxStorageBytes -> 402 ENTITLEMENT_LIMIT_EXCEEDED
      expect(await enforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'storage_bytes', current: 9500, delta: 1000 },
      ])).toMatchObject({
        allowed: false,
        status: 402,
        payload: {
          error: {
            code: 'ENTITLEMENT_LIMIT_EXCEEDED',
            module: 'dollhouse',
            resource: 'storage_bytes',
            limit: 10_000,
            current: 9500,
            portalUrl: PORTAL_URL,
          },
        },
      });

      // Exceeds maxSessions -> 402 ENTITLEMENT_LIMIT_EXCEEDED
      expect(await enforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'sessions', current: 1, delta: 1 },
      ])).toMatchObject({
        allowed: false,
        status: 402,
        payload: {
          error: {
            code: 'ENTITLEMENT_LIMIT_EXCEEDED',
            module: 'dollhouse',
            resource: 'sessions',
            limit: 1,
            current: 1,
            portalUrl: PORTAL_URL,
          },
        },
      });
    });

    it('only refuses a write that grows usage: delta < 0 and delta === 0 stay allowed while over the limit, delta > 0 is refused', async () => {
      // Downgraded / expired-trial account: usage already exceeds the Free limits.
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const { reader } = makeReader(freeSnapshot);
      const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true, portalUrl: PORTAL_URL });
      const overLimit = (delta: number, resource: 'elements' | 'storage_bytes' | 'sessions', current: number) =>
        enforcer.checkQuota(PRINCIPAL, 'dollhouse', [{ resource, current, delta }]);

      for (const [resource, current] of [['elements', 25], ['storage_bytes', 50_000], ['sessions', 5]] as const) {
        expect(await overLimit(-1, resource, current)).toMatchObject({ allowed: true, reason: 'entitled' });
        expect(await overLimit(0, resource, current)).toMatchObject({ allowed: true, reason: 'entitled' });
        expect(await overLimit(1, resource, current)).toMatchObject({
          allowed: false,
          status: 402,
          payload: { error: { code: 'ENTITLEMENT_LIMIT_EXCEEDED', resource, current } },
        });
      }

      // A mixed write (new element, but smaller overall storage) is refused only for the growing resource.
      expect(await enforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'elements', current: 25, delta: 0 },
        { resource: 'storage_bytes', current: 50_000, delta: -2_000 },
      ])).toMatchObject({ allowed: true, reason: 'entitled' });
      expect(await enforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'elements', current: 25, delta: 0 },
        { resource: 'storage_bytes', current: 50_000, delta: 10 },
      ])).toMatchObject({ allowed: false, payload: { error: { resource: 'storage_bytes' } } });
    });

    it('answers reads, exports, and deletes without any billing database round-trip', async () => {
      const read = jest.fn<() => Promise<never>>(async () => {
        throw new Error('billing must not be consulted for reads, exports, or deletes');
      });
      const enforcer = new EntitlementEnforcer({ reader: { read }, billingEnabled: true, portalUrl: PORTAL_URL });

      expect(await enforcer.check({ principal: PRINCIPAL, module: 'dollhouse', operation: 'read' }))
        .toMatchObject({ allowed: true, reason: 'read_export_always_allowed' });
      expect(await enforcer.check({ principal: PRINCIPAL, module: 'dollhouse', operation: 'export' }))
        .toMatchObject({ allowed: true, reason: 'read_export_always_allowed' });
      expect(await enforcer.check({ principal: PRINCIPAL, module: 'dollhouse', operation: 'delete' }))
        .toMatchObject({ allowed: true, reason: 'delete_always_allowed' });
      expect(read).not.toHaveBeenCalled();
    });

    it('returns HTTP 403 MODULE_NOT_ENTITLED for unentitled paid module writes and module toggles', async () => {
      const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
      const { reader } = makeReader(freeSnapshot);
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      for (const module of ['gateway', 'adapters'] as const) {
        const toggleEnable = await enforcer.checkModuleToggle(PRINCIPAL, module, true);
        expect(toggleEnable).toMatchObject({
          allowed: false,
          status: 403,
          payload: {
            error: {
              code: 'MODULE_NOT_ENTITLED',
              module,
              resource: 'module_access',
              limit: 0,
              current: null,
              portalUrl: PORTAL_URL,
            },
          },
        });

        // Disabling a module and reading/exporting always succeed on FreeHosted.
        expect(await enforcer.checkModuleToggle(PRINCIPAL, module, false)).toMatchObject({ allowed: true });
        expect(await enforcer.check({ principal: PRINCIPAL, module, operation: 'read' })).toMatchObject({ allowed: true });
        expect(await enforcer.check({ principal: PRINCIPAL, module, operation: 'export' })).toMatchObject({ allowed: true });
      }
    });
  });

  describe('per-module 30-day GraceReadOnly enforcement', () => {
    it('blocks mutating writes above Free limits in GraceReadOnly with portalUrl while reads, exports, and deletes succeed', async () => {
      // Pro Dollhouse subscription ended today -> 30-day GraceReadOnly with Free limits (10 elements).
      const graceSnapshot = deriveSnapshot(
        CATALOG,
        [makeGrant({ modules: ['dollhouse'], endedAt: NOW })],
        [],
        NOW,
      );
      expect(graceSnapshot.modules.find(m => m.module === 'dollhouse')?.status).toBe('grace');
      expect(graceSnapshot.effectiveTier).toBe('free');

      const { reader } = makeReader(graceSnapshot);
      const enforcer = new EntitlementEnforcer({
        reader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      // Creating an element above Free limit (current 25 > limit 10) -> 402 MODULE_IN_GRACE_READ_ONLY
      const overLimitCreate = await enforcer.check({
        principal: PRINCIPAL,
        module: 'dollhouse',
        operation: 'write',
        resource: 'elements',
        quotas: [{ resource: 'elements', current: 25, delta: 1 }],
      });
      expect(overLimitCreate).toMatchObject({
        allowed: false,
        status: 402,
        payload: {
          error: {
            code: 'MODULE_IN_GRACE_READ_ONLY',
            module: 'dollhouse',
            resource: 'elements',
            limit: 10,
            current: 25,
            portalUrl: PORTAL_URL,
            graceUntil: '2030-02-14T00:00:00.000Z',
          },
        },
      });

      // Editing in place while over Free limits (delta 0) stays allowed so the account can edit its way back under.
      expect(await enforcer.check({
        principal: PRINCIPAL,
        module: 'dollhouse',
        operation: 'write',
        resource: 'elements',
        quotas: [{ resource: 'elements', current: 25, delta: 0 }],
      })).toMatchObject({ allowed: true, reason: 'entitled' });

      // Reads, exports, and deletes (to free up space) all remain 100% accessible!
      expect(await enforcer.check({ principal: PRINCIPAL, module: 'dollhouse', operation: 'read' })).toMatchObject({
        allowed: true,
        reason: 'read_export_always_allowed',
      });
      expect(await enforcer.check({ principal: PRINCIPAL, module: 'dollhouse', operation: 'export' })).toMatchObject({
        allowed: true,
        reason: 'read_export_always_allowed',
      });
      expect(await enforcer.check({ principal: PRINCIPAL, module: 'dollhouse', operation: 'delete' })).toMatchObject({
        allowed: true,
        reason: 'delete_always_allowed',
      });
    });

    it('places ONLY the dropped/lapsed module (gateway or adapters) into grace while keeping remaining active modules 100% unaffected', async () => {
      // User keeps dollhouse + adapters active on Pro, drops ONLY gateway.
      const snapshotGatewayDropped = deriveSnapshot(
        CATALOG,
        [
          makeGrant({ id: 'sub-dh', modules: ['dollhouse', 'adapters'] }),
          makeGrant({ id: 'sub-gw', modules: ['gateway'], endedAt: NOW }),
        ],
        [],
        NOW,
      );
      expect(snapshotGatewayDropped.modules.map(m => [m.module, m.status])).toEqual([
        ['dollhouse', 'active'],
        ['gateway', 'grace'],
        ['adapters', 'active'],
      ]);

      const { reader: gwReader } = makeReader(snapshotGatewayDropped);
      const gwEnforcer = new EntitlementEnforcer({
        reader: gwReader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      // Gateway writes are blocked in grace with MODULE_IN_GRACE_READ_ONLY.
      expect(await gwEnforcer.check({
        principal: PRINCIPAL,
        module: 'gateway',
        operation: 'write',
        resource: 'module_access',
        requirePaidModule: true,
      })).toMatchObject({
        allowed: false,
        status: 402,
        payload: {
          error: {
            code: 'MODULE_IN_GRACE_READ_ONLY',
            module: 'gateway',
            resource: 'module_access',
            limit: 0,
            portalUrl: PORTAL_URL,
          },
        },
      });

      // Gateway reads & audit exports still succeed.
      expect(await gwEnforcer.check({ principal: PRINCIPAL, module: 'gateway', operation: 'read' })).toMatchObject({ allowed: true });
      expect(await gwEnforcer.check({ principal: PRINCIPAL, module: 'gateway', operation: 'export' })).toMatchObject({ allowed: true });

      // Remaining active modules (dollhouse at Pro limits, adapters) are 100% unaffected!
      expect(await gwEnforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'elements', current: 150, delta: 1 },
      ])).toMatchObject({ allowed: true, reason: 'entitled' });
      expect(await gwEnforcer.check({
        principal: PRINCIPAL,
        module: 'adapters',
        operation: 'write',
        resource: 'module_access',
        requirePaidModule: true,
      })).toMatchObject({ allowed: true, reason: 'entitled' });

      // Now test the symmetric case: drop ONLY adapters while dollhouse + gateway remain active.
      const snapshotAdaptersDropped = deriveSnapshot(
        CATALOG,
        [
          makeGrant({ id: 'sub-core', modules: ['dollhouse', 'gateway'] }),
          makeGrant({ id: 'sub-adp', modules: ['adapters'], endedAt: NOW }),
        ],
        [],
        NOW,
      );
      const { reader: adpReader } = makeReader(snapshotAdaptersDropped);
      const adpEnforcer = new EntitlementEnforcer({
        reader: adpReader,
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });

      expect(await adpEnforcer.check({
        principal: PRINCIPAL,
        module: 'adapters',
        operation: 'write',
        resource: 'module_access',
        requirePaidModule: true,
      })).toMatchObject({
        allowed: false,
        status: 402,
        payload: {
          error: {
            code: 'MODULE_IN_GRACE_READ_ONLY',
            module: 'adapters',
            portalUrl: PORTAL_URL,
          },
        },
      });
      // Adapter export still works!
      expect(await adpEnforcer.check({ principal: PRINCIPAL, module: 'adapters', operation: 'export' })).toMatchObject({ allowed: true });
      // Dollhouse and Gateway remain 100% unaffected!
      expect(await adpEnforcer.checkQuota(PRINCIPAL, 'dollhouse', [
        { resource: 'elements', current: 199, delta: 1 },
      ])).toMatchObject({ allowed: true });
      expect(await adpEnforcer.check({
        principal: PRINCIPAL,
        module: 'gateway',
        operation: 'write',
        resource: 'module_access',
        requirePaidModule: true,
      })).toMatchObject({ allowed: true });
    });
  });
});

describe('SupervisionCreditEvaluator', () => {
  it('emits 80% and 100% alert hooks and enforces human_confirm_fallback without silently allowing on exhaustion', async () => {
    const snapshot = deriveSnapshot(
      CATALOG,
      [makeGrant({ modules: ['dollhouse', 'gateway'] })],
      [],
      NOW,
      { overLimitPolicy: 'human_confirm_fallback', monthlySpendCapCents: 0, monthlySpendCapCurrency: 'usd' },
    );
    const { reader } = makeReader(snapshot);
    const ledger = new InMemoryCreditLedger(100);
    const alerts: SupervisionCreditAlert[] = [];
    const evaluator = new SupervisionCreditEvaluator({
      reader,
      ledger,
      creditPriceCents: 10,
      billingEnabled: true,
      portalUrl: PORTAL_URL,
      onAlert: alert => { alerts.push(alert); },
      clock: () => NOW,
    });

    // 70 / 100 (70%) -> allowed, no alert
    const first = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'k1', credits: 70, kind: 'llm' });
    expect(first).toMatchObject({
      decision: 'allow',
      creditsCharged: 70,
      creditsUsed: 70,
      creditsRemaining: 30,
      inOverage: false,
      alertsEmitted: [],
    });
    expect(alerts).toHaveLength(0);

    // 80 / 100 (80%) -> allowed, emits 80% alert once
    const second = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'k2', credits: 10, kind: 'llm' });
    expect(second).toMatchObject({
      decision: 'allow',
      creditsUsed: 80,
      creditsRemaining: 20,
      alertsEmitted: [80],
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      thresholdPercent: 80,
      utilizationPercent: 80,
      creditsUsed: 80,
      includedCreditsMonthly: 100,
      inOverage: false,
      portalUrl: PORTAL_URL,
    });

    // Replaying k2 (same idempotency key) must NOT re-emit the 80% alert or invoke onAlert again
    const replayedSecond = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'k2', credits: 10, kind: 'llm' });
    expect(replayedSecond).toMatchObject({
      decision: 'allow',
      creditsUsed: 80,
      creditsRemaining: 20,
      alertsEmitted: [],
    });
    expect(alerts).toHaveLength(1);

    // 90 / 100 (90%) -> allowed, does NOT re-emit 80% alert
    const third = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'k3', credits: 10, kind: 'llm' });
    expect(third).toMatchObject({ decision: 'allow', creditsUsed: 90, alertsEmitted: [] });
    expect(alerts).toHaveLength(1);

    // 100 / 100 (100%) -> allowed, emits 100% alert
    const fourth = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'k4', credits: 10, kind: 'llm' });
    expect(fourth).toMatchObject({
      decision: 'allow',
      creditsUsed: 100,
      creditsRemaining: 0,
      alertsEmitted: [100],
    });
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ thresholdPercent: 100, utilizationPercent: 100, creditsUsed: 100 });

    // Exhausted (0 remaining) -> MUST return explicit escalate_to_human_confirm, NEVER allow!
    const exhausted = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'k5', credits: 1, kind: 'llm' });
    expect(exhausted).toMatchObject({
      decision: 'escalate_to_human_confirm',
      deterministic: false,
      creditsCharged: 0,
      creditsRemaining: 0,
      overLimitPolicy: 'human_confirm_fallback',
      reason: 'human_confirm_fallback',
      portalUrl: PORTAL_URL,
    });
  });

  it('enforces metered_cap up to monthlySpendCapCents and escalates to human confirm once spend cap is reached', async () => {
    // Pro includes 100 credits + $2.50 spend cap at 10 cents/credit = 25 overage credits -> total cap 125.
    const snapshot = deriveSnapshot(
      CATALOG,
      [makeGrant({ modules: ['dollhouse', 'gateway'] })],
      [],
      NOW,
      { overLimitPolicy: 'metered_cap', monthlySpendCapCents: 250, monthlySpendCapCurrency: 'usd' },
    );
    const { reader } = makeReader(snapshot);
    const ledger = new InMemoryCreditLedger(125);
    const alerts: SupervisionCreditAlert[] = [];
    const evaluator = new SupervisionCreditEvaluator({
      reader,
      ledger,
      creditPriceCents: 10,
      billingEnabled: true,
      portalUrl: PORTAL_URL,
      onAlert: alert => { alerts.push(alert); },
      clock: () => NOW,
    });

    // Single spend jumping from 0 -> 105 crosses both 80% and 100% and enters metered overage within cap.
    const overage = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'm1', credits: 105, kind: 'llm' });
    expect(overage).toMatchObject({
      decision: 'allow',
      creditsCharged: 105,
      creditsUsed: 105,
      creditsRemaining: 20,
      includedCreditsMonthly: 100,
      totalCapCredits: 125,
      overLimitPolicy: 'metered_cap',
      inOverage: true,
      alertsEmitted: [80, 100],
      reason: 'metered_overage_within_cap',
    });
    expect(alerts.map(a => a.thresholdPercent)).toEqual([80, 100]);

    // Spending remaining 20 overage credits succeeds up to exact monthlySpendCapCents limit.
    const atCap = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'm2', credits: 20, kind: 'llm' });
    expect(atCap).toMatchObject({
      decision: 'allow',
      creditsUsed: 125,
      creditsRemaining: 0,
      inOverage: true,
      reason: 'metered_overage_within_cap',
    });

    // Next credit exceeds monthlySpendCapCents -> MUST escalate to human confirmation, NEVER silently allow!
    const pastCap = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'm3', credits: 1, kind: 'llm' });
    expect(pastCap).toMatchObject({
      decision: 'escalate_to_human_confirm',
      creditsCharged: 0,
      creditsRemaining: 0,
      overLimitPolicy: 'metered_cap',
      reason: 'metered_spend_cap_reached',
      portalUrl: PORTAL_URL,
    });
  });

  it('escalates safely to human confirm on billing/ledger errors and tolerates alert hook failures', async () => {
    const snapshot = deriveSnapshot(CATALOG, [makeGrant({ modules: ['dollhouse', 'gateway'] })], [], NOW);
    const { reader } = makeReader(snapshot);
    const failingLedger = new InMemoryCreditLedger(100, true);
    const evaluator = new SupervisionCreditEvaluator({
      reader,
      ledger: failingLedger,
      creditPriceCents: 10,
      billingEnabled: true,
      portalUrl: PORTAL_URL,
    });

    const onLedgerError = await evaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'err-1', credits: 1, kind: 'llm' });
    expect(onLedgerError).toMatchObject({
      decision: 'escalate_to_human_confirm',
      creditsCharged: 0,
      reason: 'billing_unavailable',
    });

    // Alert hook throwing never turns an escalation into an allow or crashes evaluation.
    const workingLedger = new InMemoryCreditLedger(100);
    const throwingAlertEvaluator = new SupervisionCreditEvaluator({
      reader,
      ledger: workingLedger,
      creditPriceCents: 10,
      billingEnabled: true,
      portalUrl: PORTAL_URL,
      onAlert: () => { throw new Error('alert webhook down'); },
    });
    const spent = await throwingAlertEvaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'ok-1', credits: 85, kind: 'llm' });
    expect(spent).toMatchObject({ decision: 'allow', creditsUsed: 85, alertsEmitted: [80] });
    const escalated = await throwingAlertEvaluator.evaluate({ principal: PRINCIPAL, idempotencyKey: 'ok-2', credits: 20, kind: 'llm' });
    expect(escalated).toMatchObject({ decision: 'escalate_to_human_confirm', creditsCharged: 0 });
  });

  it('bypasses metering completely in local mode and when DOLLHOUSE_BILLING_ENABLED=false', async () => {
    const ledger = new InMemoryCreditLedger(0);

    const localEval = new SupervisionCreditEvaluator({
      reader: new LocalEntitlements(),
      ledger,
      creditPriceCents: 10,
      billingEnabled: true,
    });
    expect(await localEval.evaluate({
      principal: PRINCIPAL,
      idempotencyKey: 'local-1',
      credits: 5,
      kind: 'llm',
    })).toMatchObject({
      decision: 'allow',
      creditsCharged: 0,
      reason: 'local_mode',
    });

    const disabledEval = new SupervisionCreditEvaluator({
      reader: makeReader(null, { outage: true }).reader,
      ledger,
      creditPriceCents: 10,
      billingEnabled: false,
    });
    expect(await disabledEval.evaluate({
      principal: PRINCIPAL,
      idempotencyKey: 'disabled-1',
      credits: 5,
      kind: 'llm',
    })).toMatchObject({
      decision: 'allow',
      creditsCharged: 0,
      reason: 'billing_disabled',
    });
    expect(ledger.calls).toBe(0);
  });
});

describe('EntitlementReader lazy snapshot provisioning', () => {
  it('reconciles a brand-new user missing an entitlement row and grants FreeHosted access instead of 503', async () => {
    const freeSnapshot = deriveSnapshot(CATALOG, [], [], NOW);
    const digest = catalogDigest(CATALOG);
    let stored: Snapshot | null = null;
    const ensureSnapshot = jest.fn(async () => {
      stored = freeSnapshot;
    });
    const store: EntitlementStore = {
      policyDigest: digest,
      version: jest.fn<EntitlementStore['version']>().mockImplementation(async () => (
        stored ? { version: 1, dirty: false, policyDigest: digest } : null
      )),
      snapshot: jest.fn<EntitlementStore['snapshot']>().mockImplementation(async () => stored),
    };
    const reader = new EntitlementReader(store, () => NOW, { ensureSnapshot });
    const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true, portalUrl: PORTAL_URL });

    const first = await enforcer.check({
      principal: PRINCIPAL,
      module: 'dollhouse',
      operation: 'write',
      resource: 'elements',
      quotas: [{ resource: 'elements', current: 0, delta: 1 }],
    });
    expect(first).toMatchObject({ allowed: true, reason: 'entitled' });
    expect(first.access).toMatchObject({ status: 'available', effectiveTier: 'free' });
    expect(ensureSnapshot).toHaveBeenCalledTimes(1);
    expect(ensureSnapshot).toHaveBeenCalledWith(PRINCIPAL, NOW);

    // Hot-path follow-up read sees the fresh snapshot and never invokes reconciliation again.
    const second = await enforcer.check({
      principal: PRINCIPAL,
      module: 'dollhouse',
      operation: 'write',
      resource: 'sessions',
      quotas: [{ resource: 'sessions', current: 0, delta: 1 }],
    });
    expect(second).toMatchObject({ allowed: true, reason: 'entitled' });
    expect(ensureSnapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps readWithTx strictly read-only without invoking ensureSnapshot inside a caller transaction', async () => {
    const digest = catalogDigest(CATALOG);
    const ensureSnapshot = jest.fn(async () => undefined);
    const store: EntitlementStore = {
      policyDigest: digest,
      version: jest.fn<EntitlementStore['version']>().mockResolvedValue(null),
      snapshot: jest.fn<EntitlementStore['snapshot']>().mockResolvedValue(null),
      versionWithTx: jest.fn<NonNullable<EntitlementStore['versionWithTx']>>().mockResolvedValue(null),
      snapshotWithTx: jest.fn<NonNullable<EntitlementStore['snapshotWithTx']>>().mockResolvedValue(null),
    };
    const reader = new EntitlementReader(store, () => NOW, { ensureSnapshot });

    const access = await reader.readWithTx({} as never, PRINCIPAL);
    expect(access.status).toBe('unavailable');
    expect(ensureSnapshot).not.toHaveBeenCalled();
    expect(store.versionWithTx).toHaveBeenCalledTimes(1);
    expect(store.version).not.toHaveBeenCalled();
  });

  it('still fails closed with 503 on real database errors and failed reconciliations', async () => {
    const digest = catalogDigest(CATALOG);

    // Real DB outage on version read: fail closed immediately without invoking reconciliation.
    const outageReconcile = jest.fn(async () => undefined);
    const outageReader = new EntitlementReader({
      policyDigest: digest,
      version: jest.fn<EntitlementStore['version']>().mockRejectedValue(new Error('connection refused')),
      snapshot: jest.fn<EntitlementStore['snapshot']>().mockResolvedValue(null),
    }, () => NOW, { ensureSnapshot: outageReconcile });
    const outageEnforcer = new EntitlementEnforcer({ reader: outageReader, billingEnabled: true, portalUrl: PORTAL_URL });
    const outageDecision = await outageEnforcer.check({
      principal: PRINCIPAL,
      module: 'dollhouse',
      operation: 'write',
      resource: 'sessions',
      quotas: [{ resource: 'sessions', current: 0, delta: 1 }],
    });
    expect(outageDecision).toMatchObject({
      allowed: false,
      status: 503,
      payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE' } },
    });
    expect(outageReconcile).not.toHaveBeenCalled();

    // Missing/deleted principal or reconciliation error: fail closed with 503.
    const failedReconcile = jest.fn(async () => {
      throw new Error('Billing principal unavailable');
    });
    const failedReader = new EntitlementReader({
      policyDigest: digest,
      version: jest.fn<EntitlementStore['version']>().mockResolvedValue(null),
      snapshot: jest.fn<EntitlementStore['snapshot']>().mockResolvedValue(null),
    }, () => NOW, { ensureSnapshot: failedReconcile });
    const failedEnforcer = new EntitlementEnforcer({ reader: failedReader, billingEnabled: true, portalUrl: PORTAL_URL });
    const failedDecision = await failedEnforcer.check({
      principal: PRINCIPAL,
      module: 'dollhouse',
      operation: 'write',
      resource: 'elements',
      quotas: [{ resource: 'elements', current: 0, delta: 1 }],
    });
    expect(failedDecision).toMatchObject({
      allowed: false,
      status: 503,
      payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE' } },
    });
    expect(failedReconcile).toHaveBeenCalledTimes(1);
  });
});
