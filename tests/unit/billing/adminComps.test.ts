import { describe, expect, it, jest } from '@jest/globals';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import type { ConsoleAdminAuditEvent } from '../../../src/web-console/audit/IAdminAuditWriter.js';
import { computeAdminAuditChainHmac, verifyAdminAuditRow } from '../../../src/web-console/audit/AdminAuditChain.js';
import { AdminComps, type AdminCompAuditContext, type AdminCompAuditWriter } from '../../../src/billing/AdminComps.js';
import { adminComps } from '../../../src/database/schema/billing.js';

const ACTOR_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const ORG_ID = '00000000-0000-4000-8000-000000000003';
const COMP_ID = '00000000-0000-4000-8000-000000000004';
const CORRELATION_ID = '00000000-0000-4000-8000-000000000005';
const NOW = new Date('2030-05-01T12:00:00.000Z');
const EXPIRES = new Date('2030-06-01T12:00:00.000Z');

function auditContext(overrides: Partial<AdminCompAuditContext> = {}): AdminCompAuditContext {
  return {
    actorUserId: ACTOR_ID,
    actorSub: `admin:${ACTOR_ID}`,
    actorRole: 'admin',
    actorCapabilityRole: 'admin',
    actorConsoleSessionHash: Buffer.alloc(32, 7),
    capability: 'console:admin:accounts',
    elevationAcr: 'urn:dollhouse:acr:admin-mfa',
    elevationAmr: ['mfa', 'totp'],
    elevationAuthTime: NOW,
    correlationId: CORRELATION_ID,
    endpoint: 'POST /api/v1/admin/billing/comps',
    clientIp: '198.51.100.10',
    userAgent: 'unit-test',
    ...overrides,
  };
}

interface MockFixtureOptions {
  readonly isAdmin?: boolean;
  readonly existingComp?: {
    readonly id: string;
    readonly userId: string | null;
    readonly orgId: string | null;
    readonly revokedAt: Date | null;
  } | null;
  readonly updateRows?: readonly { readonly id: string }[];
}

function createDbFixture(options: MockFixtureOptions = {}) {
  const { isAdmin = true, existingComp = null, updateRows = [{ id: COMP_ID }] } = options;
  let selectCount = 0;
  const tx = {
    execute: jest.fn<() => Promise<Record<string, unknown>[]>>()
      .mockResolvedValueOnce([{ canBypassRls: true }])
      .mockResolvedValue([]),
    select: jest.fn(() => ({
      from: (table: unknown) => ({
        innerJoin: () => ({
          where: () => ({
            for: () => Promise.resolve(isAdmin ? [{ id: 'role-1' }] : []),
          }),
        }),
        where: () => {
          selectCount += 1;
          if (table === adminComps) {
            return Promise.resolve(existingComp ? [existingComp] : []);
          }
          return {
            for: () => Promise.resolve([{ id: USER_ID }]),
          };
        },
      }),
    })),
    insert: jest.fn(() => ({
      values: () => ({
        returning: () => Promise.resolve([{ id: COMP_ID }]),
      }),
    })),
    update: jest.fn(() => ({
      set: () => ({
        where: () => ({
          returning: () => Promise.resolve(updateRows),
        }),
      }),
    })),
  };
  const db = {
    transaction: async <T>(work: (innerTx: unknown) => Promise<T>): Promise<T> => work(tx),
  } as unknown as DatabaseInstance;
  const writeWithTx = jest.fn<AdminCompAuditWriter['writeWithTx']>().mockResolvedValue(undefined);
  return { db, tx, auditWriter: { writeWithTx }, writeWithTx, getSelectCount: () => selectCount };
}

describe('AdminComps HMAC audit chain integration', () => {
  it('records fixed metadata on user comp grant in the same tx and omits free-text reason', async () => {
    const fixture = createDbFixture();
    const comps = new AdminComps(fixture.db, fixture.auditWriter);
    const id = await comps.grant(
      auditContext(),
      { userId: USER_ID },
      { tier: 'enterprise', modules: ['gateway', 'adapters'], reason: 'sensitive private reason', expiresAt: EXPIRES },
      NOW,
    );

    expect(id).toBe(COMP_ID);
    expect(fixture.writeWithTx).toHaveBeenCalledTimes(1);
    const [txArg, event] = fixture.writeWithTx.mock.calls[0] as [unknown, ConsoleAdminAuditEvent];
    expect(txArg).toBe(fixture.tx);
    expect(event).toMatchObject({
      occurredAt: NOW,
      actorUserId: ACTOR_ID,
      actorSub: `admin:${ACTOR_ID}`,
      actorRole: 'admin',
      actorCapabilityRole: 'admin',
      capability: 'console:admin:accounts',
      operation: 'billing.comp.granted',
      resourceKind: 'billing_admin_comp',
      resourceId: COMP_ID,
      targetUserId: USER_ID,
      result: 'approved',
      errorCode: null,
      resultDetailRedacted: null,
      argsRedacted: {
        compId: COMP_ID,
        principalKind: 'user',
        tier: 'enterprise',
        modules: ['gateway', 'adapters'],
        expiresAt: EXPIRES.toISOString(),
      },
    });
    expect(JSON.stringify(event)).not.toContain('sensitive private reason');
    expect(event.argsRedacted).not.toHaveProperty('reason');
    // Keys must match Postgres JSONB canonical order (length asc, then ASCII asc) so HMAC verifies after DB roundtrip.
    const keys = Object.keys(event.argsRedacted);
    const jsonbOrdered = [...keys].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    expect(keys).toEqual(jsonbOrdered);
    const keyMaterial = { keyId: 'unit-key', key: Buffer.alloc(32, 3) };
    const hmac = computeAdminAuditChainHmac(event, keyMaterial.key, null);
    expect(verifyAdminAuditRow({ ...event, chainKeyId: keyMaterial.keyId, chainPrev: null, chainHmac: hmac }, keyMaterial))
      .toEqual({ status: 'verified', reason: null });
  });

  it('records org-scoped comp grant with null targetUserId and orgId in fixed metadata', async () => {
    const fixture = createDbFixture();
    const comps = new AdminComps(fixture.db, fixture.auditWriter);
    await comps.grant(
      auditContext({ actorRole: null }),
      { orgId: ORG_ID },
      { tier: 'team', modules: ['dollhouse'], reason: 'org private reason' },
      NOW,
    );

    expect(fixture.writeWithTx).toHaveBeenCalledTimes(1);
    const [, event] = fixture.writeWithTx.mock.calls[0] as [unknown, ConsoleAdminAuditEvent];
    expect(event.actorRole).toBe('admin');
    expect(event.targetUserId).toBeNull();
    expect(event.argsRedacted).toEqual({
      compId: COMP_ID,
      principalKind: 'org',
      orgId: ORG_ID,
      tier: 'team',
      modules: ['dollhouse'],
      expiresAt: null,
    });
    expect(JSON.stringify(event)).not.toContain('org private reason');
  });

  it('records fixed metadata on comp revoke and skips audit if already revoked or missing', async () => {
    const activeFixture = createDbFixture({
      existingComp: { id: COMP_ID, userId: USER_ID, orgId: null, revokedAt: null },
    });
    const activeComps = new AdminComps(activeFixture.db, activeFixture.auditWriter);
    expect(await activeComps.revoke(auditContext(), COMP_ID, NOW)).toBe(true);
    expect(activeFixture.writeWithTx).toHaveBeenCalledTimes(1);
    const [, revokeEvent] = activeFixture.writeWithTx.mock.calls[0] as [unknown, ConsoleAdminAuditEvent];
    expect(revokeEvent).toMatchObject({
      operation: 'billing.comp.revoked',
      resourceKind: 'billing_admin_comp',
      resourceId: COMP_ID,
      targetUserId: USER_ID,
      argsRedacted: { compId: COMP_ID, principalKind: 'user' },
    });

    const alreadyRevoked = createDbFixture({
      existingComp: { id: COMP_ID, userId: USER_ID, orgId: null, revokedAt: NOW },
    });
    expect(await new AdminComps(alreadyRevoked.db, alreadyRevoked.auditWriter).revoke(auditContext(), COMP_ID, NOW)).toBe(false);
    expect(alreadyRevoked.writeWithTx).not.toHaveBeenCalled();
  });

  it('rejects non-admin actors without writing an audit event', async () => {
    const fixture = createDbFixture({ isAdmin: false });
    const comps = new AdminComps(fixture.db, fixture.auditWriter);
    await expect(comps.grant(auditContext(), { userId: USER_ID }, { tier: 'pro', modules: ['gateway'], reason: 'nope' }, NOW))
      .rejects.toThrow('Active billing administrator required');
    expect(fixture.writeWithTx).not.toHaveBeenCalled();
  });
});
