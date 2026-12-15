import { describe, expect, it, jest } from '@jest/globals';
import type { DrizzleTx } from '../../../../src/database/db-utils.js';
import {
  LocalEntitlements,
  catalogDigest,
  deriveSnapshot,
  type Grant,
  type PlanCatalog,
  type Snapshot,
} from '../../../../src/billing/model.js';
import { EntitlementReader, type EntitlementStore } from '../../../../src/billing/EntitlementReader.js';
import { EntitlementEnforcer } from '../../../../src/billing/EntitlementEnforcer.js';
import { createStoreBackedUsageProvider } from '../../../../src/web-console/middleware/entitlementEnforcement.js';
import { EntitlementDeniedError } from '../../../../src/billing/EntitlementDeniedError.js';
import { createStreamableHttpRuntime } from '../../../../src/server/StreamableHttpServer.js';
import { randomUUID } from 'node:crypto';

const {
  InMemoryRuntimeSessionControlStore,
  RuntimeMcpSessionControlService,
  runtimePresenceLeaseMsFor,
  DEFAULT_RUNTIME_SESSION_LEASE_MS,
  RUNTIME_PRESENCE_LEASE_GRACE_MS,
} = await import('../../../../src/web-console/services/runtime/index.js');

const PORTAL_URL = '/ui?tab=billing';
const FUTURE = new Date('2026-07-01T00:00:00.000Z');
const SESSION_CATALOG: PlanCatalog = {
  currency: 'usd',
  tiers: {
    free: { maxElements: 25, maxStorageBytes: 50_000, maxSessions: 1, retentionDays: 7, supervisionCreditsMonthly: 0 },
    pro: { maxElements: 100, maxStorageBytes: 500_000, maxSessions: 3, retentionDays: 90, supervisionCreditsMonthly: 100 },
    team: { maxElements: 500, maxStorageBytes: 5_000_000, maxSessions: 10, retentionDays: 180, supervisionCreditsMonthly: 500 },
    business: { maxElements: 2000, maxStorageBytes: 50_000_000, maxSessions: 50, retentionDays: 365, supervisionCreditsMonthly: 2000 },
    enterprise: { maxElements: 10_000, maxStorageBytes: 500_000_000, maxSessions: 500, retentionDays: 3650, supervisionCreditsMonthly: 10_000 },
  },
};

function entitlementReaderFor(snapshot: Snapshot | null, options: { outage?: boolean } = {}): EntitlementReader {
  const digest = catalogDigest(SESSION_CATALOG);
  const store: EntitlementStore = {
    policyDigest: digest,
    version: async () => {
      if (options.outage) throw new Error('billing db unavailable');
      if (!snapshot) return null;
      return { version: 1, dirty: false, policyDigest: digest };
    },
    snapshot: async () => snapshot,
  };
  return new EntitlementReader(store, () => T0);
}

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const ACCOUNT_CORRELATION_ID = '7e5355c1-bc0d-4bb8-a806-53bd05e44727';
const SESSION_ID = 'mcp-session-1';
const COMMAND_ID = '7257f15c-0f26-4cfc-a578-4dbbf60dc723';
const T0 = new Date('2026-05-28T12:00:00.000Z');

describe('RuntimeMcpSessionControlService', () => {
  it('registers presence and heartbeats replica-owned request counters', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    let now = T0;
    const service = new RuntimeMcpSessionControlService({
      store,
      replicaId: 'replica-a',
      now: () => now,
      leaseDurationMs: 45_000,
    });

    await service.registerSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    now = new Date('2026-05-28T12:00:15.000Z');

    await expect(service.recordActivity(SESSION_ID)).resolves.toMatchObject({
      kind: 'updated',
      presence: {
        sessionId: SESSION_ID,
        requestCount: 1,
        errorCount: 0,
        leaseUntil: new Date('2026-05-28T12:01:00.000Z'),
      },
    });
    await expect(store.findPresence(SESSION_ID, now)).resolves.toMatchObject({
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
  });

  it('keeps an idle-but-connected session visible across the transport lifetime', async () => {
    // Regression: the lease was 45s and gated visibility, so an idle agent that
    // had not sent a request in 45s vanished from /me/sessions even though its
    // streamable-http session was still alive. The lease now tracks the idle
    // timeout, so presence stays listed until the transport actually closes.
    const store = new InMemoryRuntimeSessionControlStore();
    let now = T0;
    const service = new RuntimeMcpSessionControlService({
      store,
      replicaId: 'replica-a',
      now: () => now,
      leaseDurationMs: runtimePresenceLeaseMsFor(15 * 60_000),
    });
    await service.registerSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
      clientInfo: { name: 'Claude Code', version: '1.0.0' },
    });

    // Five minutes of inactivity — well past the old 45s lease.
    now = new Date(T0.getTime() + 5 * 60_000);
    await expect(store.listPresenceByUser(USER_ID, { now })).resolves.toHaveLength(1);

    // Once the transport disposes the session it is no longer visible.
    await service.markSessionDisposed(SESSION_ID);
    await expect(store.listPresenceByUser(USER_ID, { now })).resolves.toHaveLength(0);
  });

  it('sizes the presence lease from the transport idle timeout', () => {
    expect(runtimePresenceLeaseMsFor(15 * 60_000)).toBe(15 * 60_000 + RUNTIME_PRESENCE_LEASE_GRACE_MS);
    // Idle expiry disabled (0) falls back to the default lease window + grace.
    expect(runtimePresenceLeaseMsFor(0)).toBe(DEFAULT_RUNTIME_SESSION_LEASE_MS + RUNTIME_PRESENCE_LEASE_GRACE_MS);
  });

  it('removes local ownership when heartbeat reports a replica mismatch', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const service = new RuntimeMcpSessionControlService({
      store,
      replicaId: 'replica-a',
      now: () => T0,
    });
    await service.registerSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
    });
    await store.registerPresence({
      sessionId: SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
      replicaId: 'replica-b',
      transport: 'streamable-http',
      startedAt: T0,
      lastActiveAt: T0,
      leaseUntil: new Date(T0.getTime() + 45_000),
    });

    await expect(service.recordActivity(SESSION_ID)).resolves.toEqual({
      kind: 'lost',
      reason: 'replica_mismatch',
    });
    expect(service.getLocalSessionCount()).toBe(0);
  });

  it('reports missing presence without recreating a potentially revoked row', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const service = new RuntimeMcpSessionControlService({ store, replicaId: 'replica-a', now: () => T0, leaseDurationMs: 45_000 });
    await service.registerSession({ sessionId: SESSION_ID, userId: USER_ID, accountCorrelationId: ACCOUNT_CORRELATION_ID });
    await store.sweepStalePresence(new Date(T0.getTime() + 60_000));
    await expect(service.recordActivity(SESSION_ID)).resolves.toEqual({ kind: 'lost', reason: 'missing' });
    await service.markSessionDisposed(SESSION_ID);
    expect(service.getLocalSessionCount()).toBe(0);
    await expect(store.findPresence(SESSION_ID, T0)).resolves.toBeNull();
  });

  it('terminates pending local commands and records already-absent acknowledgements', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const service = new RuntimeMcpSessionControlService({
      store,
      replicaId: 'replica-a',
      now: () => T0,
    });
    await service.registerSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
      accountCorrelationId: ACCOUNT_CORRELATION_ID,
    });
    await store.createTerminationCommand({
      commandId: COMMAND_ID,
      sessionId: SESSION_ID,
      targetReplicaId: 'replica-a',
      reason: 'admin_terminated',
      requestedAt: T0,
      requestedBy: { kind: 'admin', userId: USER_ID },
    });

    const terminateLocalSession = jest.fn(() => Promise.resolve('terminated' as const));
    await expect(service.reconcilePendingCommands({ terminateLocalSession })).resolves.toBe(1);

    expect(terminateLocalSession).toHaveBeenCalledWith(SESSION_ID);
    await expect(store.getCommandAck(COMMAND_ID)).resolves.toMatchObject({
      commandId: COMMAND_ID,
      replicaId: 'replica-a',
      result: 'terminated',
    });

    await expect(service.reconcilePendingCommands({
      terminateLocalSession: jest.fn(() => Promise.resolve('already_absent' as const)),
    })).resolves.toBe(0);
  });

  it('acknowledges local termination failures with a bounded error code', async () => {
    const store = new InMemoryRuntimeSessionControlStore();
    const service = new RuntimeMcpSessionControlService({
      store,
      replicaId: 'replica-a',
      now: () => T0,
    });
    await store.createTerminationCommand({
      commandId: COMMAND_ID,
      sessionId: SESSION_ID,
      targetReplicaId: 'replica-a',
      reason: 'operator_terminated',
      requestedAt: T0,
      requestedBy: { kind: 'operator', userId: USER_ID },
    });

    await expect(service.reconcilePendingCommands({
      terminateLocalSession: jest.fn(() => Promise.reject(new Error('transport close failed with sensitive detail'))),
    })).resolves.toBe(1);

    await expect(store.getCommandAck(COMMAND_ID)).resolves.toMatchObject({
      result: 'failed',
      errorCode: 'local_termination_failed',
    });
  });

  describe('P2 regression: hosted session admission enforces maxSessions quota', () => {
    it('enforces maxSessions at registerSession, allows idempotent re-registration, and admits after disposal', async () => {
      const store = new InMemoryRuntimeSessionControlStore();
      const freeSnapshot = deriveSnapshot(SESSION_CATALOG, [], [], T0);
      const enforcer = new EntitlementEnforcer({
        reader: entitlementReaderFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const service = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        leaseDurationMs: 45_000,
        entitlementEnforcement: {
          enforcer,
          usageProvider: createStoreBackedUsageProvider({ runtimeStore: store, now: () => T0 }),
        },
      });

      expect(service.enforceSessionAdmission()).toBe(true);

      // First session admitted (0 + 1 <= maxSessions=1).
      await service.registerSession({
        sessionId: 'mcp-session-1',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      });
      expect(service.getLocalSessionCount()).toBe(1);
      expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);

      // Idempotent re-registration of the already-active session ID succeeds (delta=0).
      await expect(service.registerSession({
        sessionId: 'mcp-session-1',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      })).resolves.toBeUndefined();
      expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);

      // Second distinct session exceeds maxSessions=1 -> rejected BEFORE registering presence.
      let deniedError: unknown;
      try {
        await service.registerSession({
          sessionId: 'mcp-session-2',
          userId: USER_ID,
          accountCorrelationId: ACCOUNT_CORRELATION_ID,
        });
      } catch (error) {
        deniedError = error;
      }
      expect(deniedError).toBeInstanceOf(EntitlementDeniedError);
      expect((deniedError as EntitlementDeniedError).decision).toMatchObject({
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
      expect(service.getLocalSessionCount()).toBe(1);
      expect(await store.findPresence('mcp-session-2', T0)).toBeNull();
      expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);

      // Disposing the first session frees the slot so the second session is now admitted.
      await service.markSessionDisposed('mcp-session-1');
      await expect(service.registerSession({
        sessionId: 'mcp-session-2',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      })).resolves.toBeUndefined();
      expect(service.getLocalSessionCount()).toBe(1);
      expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);
    });

    it('serializes concurrent session admission attempts atomically inside the presence store', async () => {
      const store = new InMemoryRuntimeSessionControlStore();
      const originalRegister = store.registerPresence.bind(store);
      jest.spyOn(store, 'registerPresence').mockImplementation(async (input, admission) => {
        await new Promise(resolve => setTimeout(resolve, 15));
        return originalRegister(input, admission);
      });

      const freeSnapshot = deriveSnapshot(SESSION_CATALOG, [], [], T0);
      const enforcer = new EntitlementEnforcer({
        reader: entitlementReaderFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const service = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        leaseDurationMs: 45_000,
        entitlementEnforcement: {
          enforcer,
          usageProvider: createStoreBackedUsageProvider({ runtimeStore: store, now: () => T0 }),
        },
      });

      const results = await Promise.allSettled([
        service.registerSession({ sessionId: 'race-s1', userId: USER_ID, accountCorrelationId: ACCOUNT_CORRELATION_ID }),
        service.registerSession({ sessionId: 'race-s2', userId: USER_ID, accountCorrelationId: ACCOUNT_CORRELATION_ID }),
        service.registerSession({ sessionId: 'race-s3', userId: USER_ID, accountCorrelationId: ACCOUNT_CORRELATION_ID }),
      ]);

      const fulfilled = results.filter(r => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(2);
      for (const failure of rejected) {
        expect(failure.reason).toBeInstanceOf(EntitlementDeniedError);
        expect((failure.reason as EntitlementDeniedError).decision.status).toBe(402);
        expect((failure.reason as EntitlementDeniedError).decision.payload.error.code).toBe('ENTITLEMENT_LIMIT_EXCEEDED');
      }
      expect(service.getLocalSessionCount()).toBe(1);
      expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);
    });

    it('fails closed on billing unavailability and enforces GraceReadOnly, while passing through in local mode', async () => {
      const store = new InMemoryRuntimeSessionControlStore();
      const outageService = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        entitlementEnforcement: {
          enforcer: new EntitlementEnforcer({
            reader: entitlementReaderFor(null, { outage: true }),
            billingEnabled: true,
            portalUrl: PORTAL_URL,
          }),
          usageProvider: createStoreBackedUsageProvider({ runtimeStore: store, now: () => T0 }),
        },
      });

      await expect(outageService.registerSession({
        sessionId: 'outage-session',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      })).rejects.toMatchObject({
        decision: {
          status: 503,
          payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE', resource: 'sessions' } },
        },
      });
      expect(await store.findPresence('outage-session', T0)).toBeNull();

      // GraceReadOnly: existing 1 session at Free limit (1) blocks opening a 2nd session with MODULE_IN_GRACE_READ_ONLY.
      const graceGrant: Grant = {
        id: 'ended-pro',
        tier: 'pro',
        modules: ['dollhouse'],
        source: 'subscription',
        activeUntil: FUTURE,
        endedAt: T0,
      };
      const graceSnapshot = deriveSnapshot(SESSION_CATALOG, [graceGrant], [], T0);
      const graceService = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        entitlementEnforcement: {
          enforcer: new EntitlementEnforcer({
            reader: entitlementReaderFor(graceSnapshot),
            billingEnabled: true,
            portalUrl: PORTAL_URL,
          }),
          usageProvider: createStoreBackedUsageProvider({ runtimeStore: store, now: () => T0 }),
        },
      });
      await graceService.registerSession({
        sessionId: 'grace-s1',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      });
      await expect(graceService.registerSession({
        sessionId: 'grace-s2',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      })).rejects.toMatchObject({
        decision: {
          status: 402,
          payload: { error: { code: 'MODULE_IN_GRACE_READ_ONLY', resource: 'sessions', limit: 1, current: 1 } },
        },
      });

      // Local AGPL mode is never gated.
      const localService = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        entitlementEnforcement: {
          enforcer: new EntitlementEnforcer({
            reader: new LocalEntitlements(),
            billingEnabled: true,
            portalUrl: PORTAL_URL,
          }),
        },
      });
      await expect(localService.registerSession({
        sessionId: 'local-s2',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      })).resolves.toBeUndefined();
    });

    it('rejects excess MCP initialize requests in StreamableHttpServer with HTTP 402 structured entitlement error', async () => {
      const store = new InMemoryRuntimeSessionControlStore();
      const freeSnapshot = deriveSnapshot(SESSION_CATALOG, [], [], T0);
      const enforcer = new EntitlementEnforcer({
        reader: entitlementReaderFor(freeSnapshot),
        billingEnabled: true,
        portalUrl: PORTAL_URL,
      });
      const control = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-http',
        now: () => T0,
        leaseDurationMs: 60_000,
        entitlementEnforcement: {
          enforcer,
          usageProvider: createStoreBackedUsageProvider({ runtimeStore: store, now: () => T0 }),
        },
      });

      // Pre-seed 1 active session for USER_ID so Free maxSessions=1 is already reached.
      await control.registerSession({
        sessionId: 'existing-mcp-session',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      });

      const disposeAttachment = jest.fn(async () => undefined);
      const runtime = await createStreamableHttpRuntime(async () => ({
        contextSessionId: randomUUID(),
        runtimeSession: {
          userId: USER_ID,
          accountCorrelationId: ACCOUNT_CORRELATION_ID,
          clientInfo: { name: 'test-mcp-client', version: '1.0' },
        },
        dispose: disposeAttachment,
      }), {
        host: '127.0.0.1',
        port: 0,
        runtimeSessionControl: control,
        sessionPoolSize: 0,
      });

      try {
        const response = await fetch(runtime.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 42,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'test-mcp-client', version: '1.0' },
            },
          }),
        });
        expect(response.status).toBe(402);
        expect(response.headers.get('mcp-session-id')).toBeNull();
        expect(await response.json()).toMatchObject({
          jsonrpc: '2.0',
          id: 42,
          error: {
            code: -32000,
            data: {
              code: 'ENTITLEMENT_LIMIT_EXCEEDED',
              module: 'dollhouse',
              resource: 'sessions',
              limit: 1,
              current: 1,
              portalUrl: PORTAL_URL,
            },
          },
        });
        expect(disposeAttachment).toHaveBeenCalledTimes(1);
        expect(runtime.activeSessionCount()).toBe(0);
        expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);
      } finally {
        await runtime.close();
      }
    });

    it('revalidates entitlements via the registration tx after acquiring the lock so a mid-flight downgrade is enforced', async () => {
      const store = new InMemoryRuntimeSessionControlStore();
      const proGrant: Grant = {
        id: 'pro-sub',
        tier: 'pro',
        modules: ['dollhouse'],
        source: 'subscription',
        activeUntil: FUTURE,
      };
      const proSnapshot = deriveSnapshot(SESSION_CATALOG, [proGrant], [], T0);
      const freeSnapshot = deriveSnapshot(SESSION_CATALOG, [], [], T0);

      let currentSnapshot: Snapshot = proSnapshot;
      let currentVersion = 1;
      const events: string[] = [];
      const fakeTx = { tag: 'registration-tx' } as unknown as DrizzleTx;

      const version = jest.fn<EntitlementStore['version']>(() => {
        events.push('pool:version');
        return Promise.resolve({ version: currentVersion, dirty: false, policyDigest: currentSnapshot.policyDigest });
      });
      const snapshot = jest.fn<EntitlementStore['snapshot']>((_p, expectedVersion) => {
        events.push('pool:snapshot');
        return Promise.resolve(expectedVersion === currentVersion ? currentSnapshot : null);
      });
      const versionWithTx = jest.fn<NonNullable<EntitlementStore['versionWithTx']>>((tx) => {
        events.push('tx:version');
        expect(tx).toBe(fakeTx);
        return Promise.resolve({ version: currentVersion, dirty: false, policyDigest: currentSnapshot.policyDigest });
      });
      const snapshotWithTx = jest.fn<NonNullable<EntitlementStore['snapshotWithTx']>>((tx, _p, expectedVersion) => {
        events.push('tx:snapshot');
        expect(tx).toBe(fakeTx);
        return Promise.resolve(expectedVersion === currentVersion ? currentSnapshot : null);
      });
      const ensureSnapshot = jest.fn(() => Promise.resolve(true));

      const reader = new EntitlementReader(
        { policyDigest: freeSnapshot.policyDigest, version, snapshot, versionWithTx, snapshotWithTx },
        () => T0,
        { ensureSnapshot },
      );
      const enforcer = new EntitlementEnforcer({ reader, billingEnabled: true, portalUrl: PORTAL_URL });

      // Seed 1 active session so Free (maxSessions=1) is already at capacity while Pro (maxSessions=3) has room.
      const originalRegister = store.registerPresence.bind(store);
      let simulateDowngradeOnLock = false;
      jest.spyOn(store, 'registerPresence').mockImplementation((input, admission) => {
        if (!admission) return originalRegister(input);
        return originalRegister(input, {
          now: admission.now,
          admit: async context => {
            events.push('lock');
            if (simulateDowngradeOnLock) {
              // Concurrent reconciliation commits a downgrade to Free before this transaction takes the lock.
              currentSnapshot = freeSnapshot;
              currentVersion = 2;
            }
            await admission.admit({ ...context, tx: fakeTx });
          },
        });
      });

      const service = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        leaseDurationMs: 45_000,
        entitlementEnforcement: {
          enforcer,
          usageProvider: createStoreBackedUsageProvider({ runtimeStore: store, now: () => T0 }),
        },
      });

      await service.registerSession({
        sessionId: 'mcp-session-1',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      });

      // Reset call tracking and trigger a mid-flight downgrade between pre-tx read (Pro) and post-lock admit (Free).
      events.length = 0;
      version.mockClear();
      snapshot.mockClear();
      versionWithTx.mockClear();
      snapshotWithTx.mockClear();
      ensureSnapshot.mockClear();
      simulateDowngradeOnLock = true;

      const denied = await service.registerSession({
        sessionId: 'mcp-session-2',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      }).catch((error: unknown) => error);

      expect(denied).toBeInstanceOf(EntitlementDeniedError);
      expect((denied as EntitlementDeniedError).decision).toMatchObject({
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
      // Pre-tx read used the pool once; post-lock admission revalidated strictly on tx without borrowing another pooled connection.
      expect(events).toEqual(['pool:version', 'lock', 'tx:version', 'tx:snapshot']);
      expect(version).toHaveBeenCalledTimes(1);
      expect(snapshot).not.toHaveBeenCalled();
      expect(versionWithTx).toHaveBeenCalledTimes(1);
      expect(snapshotWithTx).toHaveBeenCalledTimes(1);
      expect(ensureSnapshot).not.toHaveBeenCalled();
      expect(await store.findPresence('mcp-session-2', T0)).toBeNull();
      expect(await store.countActivePresenceByUser(USER_ID, T0)).toBe(1);
      expect(service.getLocalSessionCount()).toBe(1);
    });

    it('fails closed with 503 without in-tx reconciliation when post-lock tx snapshot is dirty or missing', async () => {
      const store = new InMemoryRuntimeSessionControlStore();
      const freeSnapshot = deriveSnapshot(SESSION_CATALOG, [], [], T0);
      const fakeTx = { tag: 'registration-tx' } as unknown as DrizzleTx;
      let dirty = false;

      const ensureSnapshot = jest.fn(() => Promise.resolve(true));
      const versionWithTx = jest.fn<NonNullable<EntitlementStore['versionWithTx']>>((tx) => {
        expect(tx).toBe(fakeTx);
        return Promise.resolve({ version: 1, dirty, policyDigest: freeSnapshot.policyDigest });
      });
      const snapshotWithTx = jest.fn<NonNullable<EntitlementStore['snapshotWithTx']>>(() => Promise.resolve(freeSnapshot));
      const reader = new EntitlementReader(
        {
          policyDigest: freeSnapshot.policyDigest,
          version: () => Promise.resolve({ version: 1, dirty, policyDigest: freeSnapshot.policyDigest }),
          snapshot: () => Promise.resolve(freeSnapshot),
          versionWithTx,
          snapshotWithTx,
        },
        () => T0,
        { ensureSnapshot },
      );

      const originalRegister = store.registerPresence.bind(store);
      jest.spyOn(store, 'registerPresence').mockImplementation((input, admission) => {
        if (!admission) return originalRegister(input);
        return originalRegister(input, {
          now: admission.now,
          admit: async context => {
            dirty = true;
            await admission.admit({ ...context, tx: fakeTx });
          },
        });
      });

      const service = new RuntimeMcpSessionControlService({
        store,
        replicaId: 'replica-a',
        now: () => T0,
        entitlementEnforcement: {
          enforcer: new EntitlementEnforcer({ reader, billingEnabled: true, portalUrl: PORTAL_URL }),
        },
      });

      await expect(service.registerSession({
        sessionId: 'dirty-post-lock-session',
        userId: USER_ID,
        accountCorrelationId: ACCOUNT_CORRELATION_ID,
      })).rejects.toMatchObject({
        decision: {
          status: 503,
          payload: { error: { code: 'ENTITLEMENT_UNAVAILABLE', resource: 'sessions' } },
        },
      });
      expect(versionWithTx).toHaveBeenCalledTimes(1);
      expect(ensureSnapshot).not.toHaveBeenCalled();
      expect(await store.findPresence('dirty-post-lock-session', T0)).toBeNull();
    });
  });
});
