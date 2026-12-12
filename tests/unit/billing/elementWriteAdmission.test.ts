import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import {
  DETERMINISTIC_GATEKEEPER,
  catalogDigest,
  deriveSnapshot,
  type Grant,
  type PlanCatalog,
  type Snapshot,
} from '../../../src/billing/model.js';
import { DEFAULT_BILLING_PLAN_CATALOG } from '../../../src/billing/BillingConfig.js';
import { EntitlementReader, type EntitlementStore } from '../../../src/billing/EntitlementReader.js';
import { EntitlementEnforcer } from '../../../src/billing/EntitlementEnforcer.js';
import { EntitlementElementWriteAdmission } from '../../../src/billing/EntitlementElementWriteAdmission.js';
import { EntitlementDeniedError, createEntitlementUnavailableError, isEntitlementDeniedError } from '../../../src/billing/EntitlementDeniedError.js';
import { NOOP_ELEMENT_WRITE_ADMISSION } from '../../../src/billing/ElementWriteAdmissionPort.js';
import { measureElementStorageUsage, measureElementWriteDelta } from '../../../src/storage/ElementStorageUsageReporter.js';

const PORTAL_URL = '/ui?tab=billing';
const NOW = new Date('2030-01-15T00:00:00Z');
const FUTURE = new Date('2030-02-01T00:00:00Z');
const USER = '00000000-0000-4000-8000-000000000042';

const CATALOG: PlanCatalog = {
  currency: 'usd',
  tiers: {
    free: { maxElements: 10, maxStorageBytes: 10_000, maxSessions: 1, retentionDays: 7, supervisionCreditsMonthly: 0 },
    pro: { maxElements: 200, maxStorageBytes: 1_000_000, maxSessions: 10, retentionDays: 90, supervisionCreditsMonthly: 100 },
    team: { maxElements: 1000, maxStorageBytes: 10_000_000, maxSessions: 50, retentionDays: 180, supervisionCreditsMonthly: 500 },
    business: { maxElements: 5000, maxStorageBytes: 50_000_000, maxSessions: 200, retentionDays: 365, supervisionCreditsMonthly: 2000 },
    enterprise: { maxElements: 50_000, maxStorageBytes: 500_000_000, maxSessions: 2000, retentionDays: 3650, supervisionCreditsMonthly: 10_000 },
  },
};

function enforcerFor(snapshot: Snapshot | null, options: { outage?: boolean } = {}) {
  const digest = snapshot?.policyDigest ?? catalogDigest(CATALOG);
  const store: EntitlementStore = {
    policyDigest: digest,
    version: jest.fn<EntitlementStore['version']>().mockImplementation(async () => {
      if (options.outage) throw new Error('database unavailable');
      return snapshot ? { version: 1, dirty: false, policyDigest: digest } : null;
    }),
    snapshot: jest.fn<EntitlementStore['snapshot']>().mockResolvedValue(snapshot),
  };
  return new EntitlementEnforcer({
    reader: new EntitlementReader(store, () => NOW),
    billingEnabled: true,
    portalUrl: PORTAL_URL,
  });
}

const FREE = deriveSnapshot(CATALOG, [], [], NOW);
const PRO_GRANT: Grant = { id: 'grant-pro', tier: 'pro', modules: ['dollhouse'], source: 'subscription', activeUntil: FUTURE };

/**
 * A drizzle-shaped transaction. `usage` answers the totals query and `existing`
 * answers the per-element query, in the order the admission asks for them.
 */
function fakeTransaction(
  events: string[],
  answers: { usage: { elementCount: number; storageBytes: number }; existing: { existingBytes: number } | null },
) {
  const queue: unknown[][] = [[answers.usage], answers.existing ? [answers.existing] : []];
  const select = jest.fn(() => {
    events.push('measure');
    const rows = queue.shift() ?? [];
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => Promise.resolve(rows);
    return chain;
  });
  const execute = jest.fn(async () => {
    events.push('lock');
    return [];
  });
  return { execute, select } as never;
}

const WRITE = { userId: USER, elementType: 'skills', elementName: 'quota skill', byteSize: 500 };

describe('EntitlementElementWriteAdmission', () => {
  it.each([
    { tier: 'free', bytes: 50 * 1024 ** 2, elementCount: 5_001 },
    { tier: 'pro', bytes: 1024 ** 3, elementCount: 100_001 },
    { tier: 'team', bytes: 10 * 1024 ** 3, elementCount: 1_000_001 },
    { tier: 'business', bytes: 10 * 1024 ** 3, elementCount: 1_000_001 },
  ] as const)('admits $tier writes by storage bytes at any element count', async ({ tier, bytes, elementCount }) => {
    const grants = tier === 'free' ? [] : [{ ...PRO_GRANT, tier }];
    const snapshot = deriveSnapshot(DEFAULT_BILLING_PLAN_CATALOG, grants, [], NOW);
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(snapshot)).prepare(USER);
    const storageBytes = bytes - WRITE.byteSize;

    await expect(prepared!.admit(fakeTransaction([], {
      usage: { elementCount, storageBytes },
      existing: null,
    }), WRITE)).resolves.toBeUndefined();

    await expect(prepared!.admit(fakeTransaction([], {
      usage: { elementCount, storageBytes: storageBytes + 1 },
      existing: null,
    }), WRITE)).rejects.toMatchObject({
      decision: { status: 402, payload: {
        error: { code: 'ENTITLEMENT_LIMIT_EXCEEDED', resource: 'storage_bytes', limit: bytes, current: storageBytes + 1 },
      } },
    });
  });

  it('is unmetered (null) when billing is disabled or the principal is local', async () => {
    const disabled = new EntitlementEnforcer({ reader: { read: jest.fn() as never }, billingEnabled: false });
    expect(await new EntitlementElementWriteAdmission(disabled).prepare(USER)).toBeNull();

    const local = new EntitlementEnforcer({
      reader: { read: async () => ({ status: 'local', paidModules: [], readExportModules: [], limits: 'unlimited', gatekeeper: DETERMINISTIC_GATEKEEPER }) },
      billingEnabled: true,
    });
    expect(await new EntitlementElementWriteAdmission(local).prepare(USER)).toBeNull();
    expect(await NOOP_ELEMENT_WRITE_ADMISSION.prepare(USER)).toBeNull();
  });

  it('takes the principal advisory lock before measuring usage, then allows a write under the limit', async () => {
    const events: string[] = [];
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE)).prepare(USER);
    const tx = fakeTransaction(events, { usage: { elementCount: 3, storageBytes: 1_000 }, existing: null });

    await expect(prepared!.admit(tx, WRITE)).resolves.toBeUndefined();

    expect(events[0]).toBe('lock');
    expect(events.slice(1)).toEqual(['measure', 'measure']);
  });

  it('refuses a new element that would exceed the element limit, with the structured 402 payload', async () => {
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE)).prepare(USER);
    const tx = fakeTransaction([], { usage: { elementCount: 10, storageBytes: 1_000 }, existing: null });

    const denied = await prepared!.admit(tx, WRITE).catch((error: unknown) => error);

    expect(isEntitlementDeniedError(denied)).toBe(true);
    expect((denied as EntitlementDeniedError).decision).toMatchObject({
      allowed: false,
      status: 402,
      payload: { error: { code: 'ENTITLEMENT_LIMIT_EXCEEDED', resource: 'elements', limit: 10, current: 10, portalUrl: PORTAL_URL } },
    });
  });

  it('refuses a write whose net storage growth crosses the storage limit', async () => {
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE)).prepare(USER);
    // Replacing a 100-byte element with 500 bytes adds 400 bytes to a 9,800-byte account.
    const tx = fakeTransaction([], { usage: { elementCount: 5, storageBytes: 9_800 }, existing: { existingBytes: 100 } });

    const denied = await prepared!.admit(tx, WRITE).catch((error: unknown) => error);

    expect((denied as EntitlementDeniedError).decision.payload.error).toMatchObject({
      resource: 'storage_bytes',
      limit: 10_000,
      current: 9_800,
    });
  });

  it('lets an over-limit account edit in place and shrink, but never grow', async () => {
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE)).prepare(USER);
    const overLimit = { elementCount: 25, storageBytes: 50_000 };

    // Same size (delta 0) and smaller (delta < 0) replacements stay allowed.
    await expect(prepared!.admit(fakeTransaction([], { usage: overLimit, existing: { existingBytes: 500 } }), WRITE)).resolves.toBeUndefined();
    await expect(prepared!.admit(fakeTransaction([], { usage: overLimit, existing: { existingBytes: 900 } }), WRITE)).resolves.toBeUndefined();
    // A bigger replacement (delta > 0) is refused.
    await expect(prepared!.admit(fakeTransaction([], { usage: overLimit, existing: { existingBytes: 100 } }), WRITE))
      .rejects.toBeInstanceOf(EntitlementDeniedError);
    // A brand-new element is always growth.
    await expect(prepared!.admit(fakeTransaction([], { usage: overLimit, existing: null }), WRITE))
      .rejects.toBeInstanceOf(EntitlementDeniedError);
  });

  it('allows a higher-tier account the same write the free tier refuses', async () => {
    const pro = deriveSnapshot(CATALOG, [PRO_GRANT], [], NOW);
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(pro)).prepare(USER);
    const tx = fakeTransaction([], { usage: { elementCount: 10, storageBytes: 9_800 }, existing: null });

    await expect(prepared!.admit(tx, WRITE)).resolves.toBeUndefined();
  });

  it('revalidates entitlements after acquiring the advisory lock so a mid-flight downgrade is enforced', async () => {
    const pro = deriveSnapshot(CATALOG, [PRO_GRANT], [], NOW);
    const events: string[] = [];
    let current = pro;
    let currentVersion = 1;
    const reader = new EntitlementReader({
      policyDigest: FREE.policyDigest,
      version: async () => ({ version: currentVersion, dirty: false, policyDigest: current.policyDigest }),
      snapshot: async (_p, expectedVersion) => (expectedVersion === currentVersion ? current : null),
      versionWithTx: async () => {
        events.push('readWithTx:version');
        return { version: currentVersion, dirty: false, policyDigest: current.policyDigest };
      },
      snapshotWithTx: async (_tx, _p, expectedVersion) => {
        events.push('readWithTx:snapshot');
        return expectedVersion === currentVersion ? current : null;
      },
    }, () => NOW);
    const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true, portalUrl: PORTAL_URL });

    // prepare() reads Pro (limit 200 elements) before the write transaction opens.
    const prepared = await new EntitlementElementWriteAdmission(enforcer).prepare(USER);

    // Reconciliation downgrades the account to Free (limit 10 elements) before admit() acquires the lock.
    current = FREE;
    currentVersion = 2;

    const tx = fakeTransaction(events, { usage: { elementCount: 10, storageBytes: 9_800 }, existing: null });
    const denied = await prepared!.admit(tx, WRITE).catch((error: unknown) => error);

    expect(denied).toBeInstanceOf(EntitlementDeniedError);
    expect((denied as EntitlementDeniedError).decision.payload.error).toMatchObject({
      code: 'ENTITLEMENT_LIMIT_EXCEEDED',
      resource: 'elements',
      limit: 10,
      current: 10,
    });
    // Lock MUST be taken before the transaction-scoped entitlement revalidation.
    expect(events[0]).toBe('lock');
    expect(events.indexOf('readWithTx:version')).toBeGreaterThan(0);
    expect(events.indexOf('readWithTx:snapshot')).toBeGreaterThan(events.indexOf('readWithTx:version'));
  });

  it('fails closed with 503 when entitlements cannot be read', async () => {
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE, { outage: true })).prepare(USER);
    const tx = fakeTransaction([], { usage: { elementCount: 0, storageBytes: 0 }, existing: null });

    const denied = await prepared!.admit(tx, WRITE).catch((error: unknown) => error);

    expect((denied as EntitlementDeniedError).decision).toMatchObject({
      status: 503,
      payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE' } },
    });
  });

  it('fails closed with 503 when the advisory lock cannot be taken, before measuring anything', async () => {
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE)).prepare(USER);
    const measure = jest.fn();
    const tx = { execute: jest.fn(async () => { throw new Error('lock unavailable'); }), select: measure } as never;

    const denied = await prepared!.admit(tx, WRITE).catch((error: unknown) => error);

    expect((denied as EntitlementDeniedError).decision).toMatchObject({ status: 503, payload: { error: { resource: 'elements' } } });
    expect(measure).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when usage cannot be measured', async () => {
    const prepared = await new EntitlementElementWriteAdmission(enforcerFor(FREE)).prepare(USER);
    const tx = {
      execute: jest.fn(async () => []),
      select: jest.fn(() => { throw new Error('measurement failed'); }),
    } as never;

    const denied = await prepared!.admit(tx, WRITE).catch((error: unknown) => error);

    expect((denied as EntitlementDeniedError).decision).toMatchObject({ status: 503, payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE' } } });
  });
});

describe('ElementStorageUsageReporter', () => {
  const txReturning = (...answers: unknown[][]) => {
    const queue = [...answers];
    return {
      select: () => {
        const chain: Record<string, unknown> = {};
        chain.from = () => chain;
        chain.where = () => Promise.resolve(queue.shift() ?? []);
        return chain;
      },
    } as never;
  };

  it('reports totals from a single measurement and coerces bigint strings', async () => {
    expect(await measureElementStorageUsage(txReturning([{ elementCount: '4', storageBytes: '1234' }]), USER))
      .toEqual({ elementCount: 4, storageBytes: 1234 });
    expect(await measureElementStorageUsage(txReturning([]), USER)).toEqual({ elementCount: 0, storageBytes: 0 });
  });

  it('rejects an unmeasurable total instead of treating it as zero', async () => {
    await expect(measureElementStorageUsage(txReturning([{ elementCount: 'NaN', storageBytes: 1 }]), USER)).rejects.toThrow('could not be measured');
  });

  it('measures a write delta against the stored row: new rows add an element, replacements add net bytes', async () => {
    const target = { userId: USER, elementType: 'skills', elementName: 'a' };
    expect(await measureElementWriteDelta(txReturning([]), target, 700)).toEqual({ elementDelta: 1, storageDeltaBytes: 700 });
    expect(await measureElementWriteDelta(txReturning([{ existingBytes: '300' }]), target, 700)).toEqual({ elementDelta: 0, storageDeltaBytes: 400 });
    expect(await measureElementWriteDelta(txReturning([{ existingBytes: '900' }]), target, 700)).toEqual({ elementDelta: 0, storageDeltaBytes: -200 });
  });

  it('queries by (id, userId, elementType) when existingElementId is provided and fails closed when no matching row exists', async () => {
    const dialect = new PgDialect();
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const txCapturingWhere = (...answers: unknown[][]) => {
      const queue = [...answers];
      return {
        select: () => {
          const chain: Record<string, unknown> = {};
          chain.from = () => chain;
          chain.where = (predicate: SQL) => {
            capturedQueries.push(dialect.sqlToQuery(predicate));
            return Promise.resolve(queue.shift() ?? []);
          };
          return chain;
        },
      } as never;
    };

    const existingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const byIdTarget = {
      userId: USER,
      elementType: 'memories',
      elementName: 'unused-new-name',
      existingElementId: existingId,
    };

    // Matching existing row by ID yields elementDelta = 0 and signed byte delta.
    expect(await measureElementWriteDelta(txCapturingWhere([{ existingBytes: '500' }]), byIdTarget, 350))
      .toEqual({ elementDelta: 0, storageDeltaBytes: -150 });
    expect(capturedQueries[0]?.sql).toContain('"elements"."user_id"');
    expect(capturedQueries[0]?.sql).toContain('"elements"."element_type"');
    expect(capturedQueries[0]?.sql).toContain('"elements"."id"');
    expect(capturedQueries[0]?.sql).not.toContain('"elements"."name"');
    expect(capturedQueries[0]?.params).toEqual([USER, 'memories', existingId]);

    // Missing or wrong-tenant/wrong-type row fails closed (never under-charges).
    expect(await measureElementWriteDelta(txCapturingWhere([]), byIdTarget, 350))
      .toEqual({ elementDelta: 1, storageDeltaBytes: 350 });

    // Without existingElementId, lookup continues by (userId, elementType, name).
    const byNameTarget = { userId: USER, elementType: 'memories', elementName: 'lookup-by-name' };
    expect(await measureElementWriteDelta(txCapturingWhere([{ existingBytes: '200' }]), byNameTarget, 250))
      .toEqual({ elementDelta: 0, storageDeltaBytes: 50 });
    expect(capturedQueries[2]?.sql).toContain('"elements"."name"');
    expect(capturedQueries[2]?.sql).not.toContain('"elements"."id"');
    expect(capturedQueries[2]?.params).toEqual([USER, 'memories', 'lookup-by-name']);
  });
});

describe('EntitlementDeniedError', () => {
  it('carries the decision, and the unavailable factory builds a fail-closed 503', () => {
    const error = createEntitlementUnavailableError(PORTAL_URL, 'dollhouse', 'sessions', 'paused');
    expect(error).toBeInstanceOf(EntitlementDeniedError);
    expect(error.message).toBe('paused');
    expect(error.decision).toMatchObject({ status: 503, payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE', portalUrl: PORTAL_URL } } });
    expect(isEntitlementDeniedError(new Error('x'))).toBe(false);
  });
});
