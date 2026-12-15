import { describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import type { DurableAuditEvent } from '../../../../src/security/auditSink.js';
import { DatabaseMemoryLegacyPermissionError } from '../../../../src/storage/DatabaseMemoryLegacyMutationGuard.js';
import { createSelfServiceModule } from '../../../../src/web-console/modules/self-service/SelfServiceModule.js';
import { SelfDeletionReauthGuard } from '../../../../src/web-console/modules/self-service/SelfServiceDeletionReauth.js';
import type { AccountDeletionBillingOptions } from '../../../../src/web-console/modules/account-admin/AccountAdminDeletionService.js';
import type { IAccountAdminMutationTransactionRunner } from '../../../../src/web-console/modules/account-admin/AccountAdminMutationTransaction.js';
import { InMemoryConsoleAccountAdminStore } from '../../../../src/web-console/stores/InMemoryConsoleAccountAdminStore.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import { InMemoryUserIntegrationStore } from '../../../../src/web-console/stores/InMemoryUserIntegrationStore.js';
import {
  WouldOrphanAccountsAdminError,
  type ConsolePrincipalSummary,
  type PrincipalDeletionInput,
} from '../../../../src/web-console/stores/IConsoleAccountAdminStore.js';
import {
  CONSOLE_ADMIN_STEPUP_ACR,
  type ConsoleRequest,
  type ConsoleRouteDefinition,
} from '../../../../src/web-console/platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../../../src/web-console/services/oauth/IConsoleOAuthGrantRevocationService.js';
import type { RuntimeTerminationAckResult } from '../../../../src/web-console/services/runtime/IRuntimeSessionControlStore.js';
import { InMemoryRuntimeSessionControlStore } from '../../../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import type { HookStore, PublicHookCredential } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import { WebConsoleRegistrar } from '../../../../src/web-console/WebConsoleRegistrar.js';
import type { DiContainerFacade } from '../../../../src/di/DiContainerFacade.js';
import { InMemoryUserConfigStore } from '../../../../src/storage/userConfig/InMemoryUserConfigStore.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const PRIMARY_SUB = 'github_user-7';
const ACCOUNT_CORRELATION_ID = '7d0e5e89-52d0-4f88-a7bc-8f2f65a708b8';
const CORRELATION_ID = '9a0e5e89-52d0-4f88-a7bc-8f2f65a708b9';
const RUNTIME_REPLICA_ID = 'replica-self-delete-1';
const NOW = new Date('2026-12-03T12:00:00.000Z');
const SELF_CAPABILITY = 'console:self';
const DELETE_PATH = '/api/v1/me/account/delete';
const SESSION_ID_SEED = 'session-token-1';
const ADMIN_ACR = CONSOLE_ADMIN_STEPUP_ACR;

class AckingRuntimeSessionControlStore extends InMemoryRuntimeSessionControlStore {
  constructor(
    private readonly ackForSession: (sessionId: string) => {
      readonly result: RuntimeTerminationAckResult;
      readonly errorCode?: string;
    },
  ) {
    super();
  }

  override async createTerminationCommand(
    input: Parameters<InMemoryRuntimeSessionControlStore['createTerminationCommand']>[0],
  ): ReturnType<InMemoryRuntimeSessionControlStore['createTerminationCommand']> {
    const command = await super.createTerminationCommand(input);
    const ack = this.ackForSession(command.sessionId);
    await this.acknowledgeCommand({
      commandId: command.commandId,
      replicaId: command.targetReplicaId,
      acknowledgedAt: NOW,
      result: ack.result,
      ...(ack.errorCode ? { errorCode: ack.errorCode } : {}),
    });
    return command;
  }
}

async function seedRuntimePresence(
  store: InMemoryRuntimeSessionControlStore,
  sessionId = 'mcp-session-1',
): Promise<void> {
  await store.registerPresence({
    sessionId,
    userId: USER_ID,
    accountCorrelationId: ACCOUNT_CORRELATION_ID,
    replicaId: RUNTIME_REPLICA_ID,
    transport: 'streamable-http',
    clientInfo: { name: 'claude-code', version: '1.0.0' },
    startedAt: new Date(NOW.getTime() - 60_000),
    lastActiveAt: NOW,
    leaseUntil: new Date(NOW.getTime() + 60_000),
  });
}

function principalFixture(overrides: Partial<ConsolePrincipalSummary> = {}): ConsolePrincipalSummary {
  return {
    userId: USER_ID,
    primarySub: PRIMARY_SUB,
    username: 'alice',
    displayName: 'Alice Example',
    email: 'alice@example.test',
    emailVerified: true,
    authMethods: ['github'],
    roles: [],
    disabledAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    lastLoginAt: NOW,
    adminFactorEnrolled: false,
    accountCorrelationId: ACCOUNT_CORRELATION_ID,
    authzVersion: 3,
    ...overrides,
  };
}

function sessionHash(seed = SESSION_ID_SEED): Buffer {
  return createHash('sha256').update(seed).digest();
}

function authenticatedRequest(
  body: unknown = { confirm: 'DELETE' },
  elevation: unknown = null,
): ConsoleRequest {
  return {
    params: {},
    query: {},
    body,
    headers: {},
    consoleContext: { correlationId: CORRELATION_ID, receivedAt: NOW },
    consoleAuthentication: {
      sessionIdHash: sessionHash(),
      userId: USER_ID,
      authSub: PRIMARY_SUB,
      authzVersion: 3,
      grantedCapabilities: [SELF_CAPABILITY],
      elevation,
    },
  } as unknown as ConsoleRequest;
}

function findDeleteRoute(routes: readonly ConsoleRouteDefinition[]): ConsoleRouteDefinition {
  const route = routes.find(candidate => candidate.method === 'POST' && candidate.path === DELETE_PATH);
  if (!route) throw new Error(`Missing route POST ${DELETE_PATH}`);
  return route;
}

async function seedSession(
  sessionStore: InMemoryConsoleSessionStore,
  seed = SESSION_ID_SEED,
  createdAt = NOW,
  authTime: Date | null = NOW,
  reauthProof: { acr: string; amr: readonly string[]; authTime: Date } | null = null,
): Promise<Buffer> {
  const hash = sessionHash(seed);
  await sessionStore.create({
    idHash: hash,
    userId: USER_ID,
    authSub: PRIMARY_SUB,
    csrfTokenHash: createHash('sha256').update(`csrf-${seed}`).digest(),
    grantedCapabilities: [SELF_CAPABILITY],
    elevation: null,
    authTime,
    reauthProof,
    createdAt,
    lastUsedAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 86_400_000),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
    revokedAt: null,
    lastIp: null,
    userAgent: null,
  });
  return hash;
}

function hookCredentialFixture(id: string): PublicHookCredential {
  return {
    id,
    userId: USER_ID,
    installationId: '22222222-2222-4222-8222-222222222222',
    hostPlatform: 'claude-code',
    scope: 'permission:evaluate',
    version: 1,
    pinnedSessionId: null,
    bindingMode: 'host-strictest-union',
    zeroSessionPolicy: 'unavailable',
    baselineElements: [],
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
    revokedAt: null,
    lastUsedAt: null,
  };
}

function createFakeHookStore(order: string[]): Pick<HookStore, 'list' | 'revoke' | 'revokeAllForUser'> {
  const credentials = [hookCredentialFixture('33333333-3333-4333-8333-333333333331')];
  return {
    list: async () => credentials,
    revoke: async () => true,
    revokeAllForUser: async () => {
      order.push('revoke_dhk_hooks');
      return credentials.length;
    },
  };
}

interface HarnessOptions {
  readonly principal?: ConsolePrincipalSummary;
  readonly totpEnrolled?: boolean;
  /** AS primary-authentication time stored on the session (the console session itself is always created "now"). */
  readonly authTime?: Date | null;
  readonly reauthProof?: { acr: string; amr: readonly string[]; authTime: Date } | null;
  readonly seedSessionRecord?: boolean;
  readonly billing?: AccountDeletionBillingOptions;
  readonly failTransaction?: Error;
  readonly runtimeStore?: InMemoryRuntimeSessionControlStore;
  readonly integrationStore?: InMemoryUserIntegrationStore;
  readonly memoryBoundaryError?: Error;
}

async function buildHarness(options: HarnessOptions = {}) {
  const order: string[] = [];
  const accountAdminStore = new InMemoryConsoleAccountAdminStore([options.principal ?? principalFixture()]);
  const sessionStore = new InMemoryConsoleSessionStore();
  if (options.seedSessionRecord !== false) {
    await seedSession(
      sessionStore,
      SESSION_ID_SEED,
      NOW,
      options.authTime === undefined ? NOW : options.authTime,
      options.reauthProof ?? null,
    );
  }
  const originalRevokeForUser = sessionStore.revokeForUser.bind(sessionStore);
  sessionStore.revokeForUser = async (userId, at) => {
    order.push('revoke_console_sessions');
    return originalRevokeForUser(userId, at);
  };
  const oauthGrantRevocationService: IOAuthGrantRevocationService = {
    revokePrincipalGrants: jest.fn<IOAuthGrantRevocationService['revokePrincipalGrants']>(async () => {
      order.push('revoke_oauth_grants');
      return { linkedSubjectsProcessed: 1, oauthGrantFamiliesDiscovered: 2, oauthGrantFamiliesRevoked: 2 };
    }),
  };

  const securityEvents: DurableAuditEvent[] = [];
  const deleteInputs: PrincipalDeletionInput[] = [];
  const transactionRunner: IAccountAdminMutationTransactionRunner = {
    requireMemoryDeletionBoundary: jest.fn(),
    run: async operation => operation({
      deletePrincipal: async input => {
        order.push('tx:delete_principal');
        if (options.failTransaction) throw options.failTransaction;
        deleteInputs.push(input);
        return accountAdminStore.deletePrincipal(input);
      },
      appendSecurityInvalidationEvent: async () => {
        order.push('tx:invalidation');
        return {} as never;
      },
      writeAdminAuditEvent: async () => undefined,
      writeSecurityAuditEvent: async event => {
        order.push(`tx:audit:${event.eventType}`);
        securityEvents.push(event);
      },
    } as never),
  };

  const memoryDeletionBoundary = options.memoryBoundaryError
    ? {
        checkBeforeAuthMutation: jest.fn(async () => { throw options.memoryBoundaryError; }),
      }
    : undefined;
  if (memoryDeletionBoundary) {
    (accountAdminStore as unknown as { requireMemoryDeletionBoundary: () => void }).requireMemoryDeletionBoundary = jest.fn();
  }

  const cancellationHook = jest.fn(async () => {
    order.push('stripe_cancel_hook');
    return { canceledSubscriptionIds: ['sub_1'] };
  });
  const drainCleanup = jest.fn(async () => {
    order.push('drain_billing_cleanup');
  });
  const billing = options.billing === undefined
    ? { required: true, cancellationHook, drainCleanup }
    : options.billing;

  const module = createSelfServiceModule({
    accountAdminStore,
    userConfigStore: new InMemoryUserConfigStore(),
    sessionStore,
    oauthGrantRevocationService,
    runtimeSessionControlStore: options.runtimeStore ?? null,
    runtimeTerminationAcknowledgementTimeoutMs: 1,
    integrationStore: options.integrationStore,
    hookStore: createFakeHookStore(order),
    accountAdminMutationTransactionRunner: transactionRunner,
    factorStore: {
      getTotpStatus: async () => ({
        enrolled: options.totpEnrolled === true,
        factorType: options.totpEnrolled ? 'totp' : null,
        enrolledAt: null,
        disabledAt: null,
        lastUsedAt: null,
        backupCodesRemaining: 0,
      }),
    },
    billing,
    memoryDeletionBoundary: memoryDeletionBoundary as never,
    now: () => NOW,
  });
  return {
    route: findDeleteRoute(module.routes),
    order,
    accountAdminStore,
    sessionStore,
    oauthGrantRevocationService,
    securityEvents,
    deleteInputs,
    cancellationHook,
    drainCleanup,
  };
}

function otpElevation(authTime: Date) {
  return {
    capabilities: [SELF_CAPABILITY] as const,
    expiresAt: new Date(NOW.getTime() + 600_000),
    acr: CONSOLE_ADMIN_STEPUP_ACR,
    amr: ['pwd', 'otp'],
    authTime,
  };
}

describe('Self-service account deletion (POST /api/v1/me/account/delete) via the unified pipeline', () => {
  it('requires explicit confirm: "DELETE" and rejects missing or mismatched confirmations', async () => {
    const harness = await buildHarness();
    for (const invalidBody of [{}, { confirm: '' }, { confirm: 'delete' }, { confirm: 'YES' }, null]) {
      const result = await harness.route.handler(authenticatedRequest(invalidBody));
      expect(result).toMatchObject({ status: 400, body: { code: 'confirmation_required' } });
    }
    expect(harness.order).toEqual([]);
    expect(await harness.accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
  });

  describe('re-authentication for the irreversible delete', () => {
    const REAUTH_URL = '/api/v1/auth/reauth';

    it('rejects a FRESH console session whose AS auth_time is stale (silent SSO) with recent_login_required, before any side effect', async () => {
      // createdAt = now, but the AS authenticated the user 10 minutes ago: a silent SSO redirect minted this session.
      const harness = await buildHarness({ authTime: new Date(NOW.getTime() - 10 * 60_000) });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({
        status: 401,
        body: {
          code: 'recent_login_required',
          extensions: { login_url: REAUTH_URL, max_auth_age_seconds: 300, purpose: 'self_account_deletion' },
        },
      });
      expect(harness.order).toEqual([]);
      expect(await harness.accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
    });

    it('fails closed when auth_time is missing or in the future', async () => {
      for (const authTime of [null, new Date(NOW.getTime() + 60_000)]) {
        const harness = await buildHarness({ authTime });
        expect(await harness.route.handler(authenticatedRequest()))
          .toMatchObject({ status: 401, body: { code: 'recent_login_required' } });
        expect(harness.order).toEqual([]);
      }
    });

    it('accepts a stale login that completed a fresh forced re-auth (proof-only marker)', async () => {
      const harness = await buildHarness({
        authTime: new Date(NOW.getTime() - 3_600_000),
        reauthProof: { acr: 'urn:dollhouse:acr:reauth', amr: ['pwd'], authTime: NOW },
      });
      expect(await harness.route.handler(authenticatedRequest())).toMatchObject({ status: 200, body: { deleted: true } });
    });

    it('rejects an un-proven TOTP-enrolled user with step_up_required pointing at the proof-only re-auth flow', async () => {
      const harness = await buildHarness({ totpEnrolled: true });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({
        status: 401,
        body: {
          code: 'step_up_required',
          extensions: { purpose: 'self_account_deletion', step_up_url: REAUTH_URL },
        },
      });
      // Never the administrative step-up flow, and never an admin capability.
      expect(JSON.stringify((result as { body: unknown }).body)).not.toContain('console:admin');
      expect(JSON.stringify((result as { body: unknown }).body)).not.toContain('/auth/step-up');
      expect(harness.order).toEqual([]);
    });

    it('rejects a TOTP-enrolled user whose proof is stale, password-only, or carries the wrong ACR', async () => {
      const stale = { acr: ADMIN_ACR, amr: ['pwd', 'otp'], authTime: new Date(NOW.getTime() - 3_600_000) };
      const noOtp = { acr: ADMIN_ACR, amr: ['pwd'], authTime: NOW };
      const wrongAcr = { acr: 'urn:dollhouse:acr:reauth', amr: ['pwd', 'otp'], authTime: NOW };
      for (const reauthProof of [stale, noOtp, wrongAcr]) {
        const harness = await buildHarness({ totpEnrolled: true, reauthProof });
        expect(await harness.route.handler(authenticatedRequest()))
          .toMatchObject({ status: 401, body: { code: 'step_up_required' } });
        expect(harness.order).toEqual([]);
      }
    });

    it('accepts a TOTP-enrolled user holding a fresh OTP re-auth proof', async () => {
      const harness = await buildHarness({
        totpEnrolled: true,
        reauthProof: { acr: ADMIN_ACR, amr: ['pwd', 'otp'], authTime: NOW },
      });
      expect(await harness.route.handler(authenticatedRequest())).toMatchObject({ status: 200, body: { deleted: true } });
    });

    it('also accepts an existing fresh admin OTP step-up elevation as the OTP proof', async () => {
      const harness = await buildHarness({ totpEnrolled: true });
      const result = await harness.route.handler(authenticatedRequest({ confirm: 'DELETE' }, otpElevation(NOW)));
      expect(result).toMatchObject({ status: 200, body: { deleted: true } });
    });

    it('fails closed (503) when re-authentication dependencies are not wired', async () => {
      const guard = new SelfDeletionReauthGuard({ factorStore: null, sessionStore: null, now: () => NOW });
      await expect(guard.check(authenticatedRequest())).resolves.toMatchObject({
        status: 503,
        body: { code: 'reauthentication_unavailable' },
      });
    });
  });

  it('runs every fallible step before Stripe, enqueues cancellation in-transaction, and only nudges cleanup after commit', async () => {
    const harness = await buildHarness();
    const result = await harness.route.handler(authenticatedRequest());

    expect(result).toMatchObject({
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: {
        deleted: true,
        billing_cancellation_scheduled: true,
        browser_sessions_revoked: 1,
        oauth_grants_revoked: 2,
        hook_credentials_revoked: 1,
        mcp_sessions_terminated: 0,
      },
    });
    expect((result as { cookies: Array<{ operation: string }> }).cookies.map(cookie => cookie.operation))
      .toEqual(['clear', 'clear', 'clear']);
    expect(harness.order).toEqual([
      'revoke_console_sessions',
      'revoke_oauth_grants',
      'revoke_dhk_hooks',
      'tx:delete_principal',
      'tx:audit:account.self_deleted',
      'drain_billing_cleanup',
    ]);
    // The user-scoped cancellation hook can no longer see billing rows once the transaction purges them,
    // so Stripe is only ever reached through the cleanup job enqueued atomically with the delete.
    expect(harness.cancellationHook).not.toHaveBeenCalled();
    expect(await harness.accountAdminStore.findPrincipal(USER_ID)).toBeNull();
  });

  it('keeps GDPR Art. 17 semantics: self-serve passes createAllowlistDenyTombstone=false and audits in-transaction', async () => {
    const harness = await buildHarness();
    await harness.route.handler(authenticatedRequest());
    expect(harness.deleteInputs).toEqual([
      expect.objectContaining({ userId: USER_ID, deletedByUserId: USER_ID, createAllowlistDenyTombstone: false }),
    ]);
    expect(harness.securityEvents).toEqual([
      expect.objectContaining({
        eventType: 'account.self_deleted',
        actorId: USER_ID,
        targetId: USER_ID,
        metadata: expect.objectContaining({ oauthGrantsRevoked: 2, hookCredentialsRevoked: 1 }),
      }),
    ]);
  });

  it('never cancels Stripe nor reports success when the deletion transaction fails', async () => {
    const harness = await buildHarness({ failTransaction: new Error('serialization failure') });
    await expect(harness.route.handler(authenticatedRequest())).rejects.toThrow('serialization failure');
    expect(harness.cancellationHook).not.toHaveBeenCalled();
    expect(harness.drainCleanup).not.toHaveBeenCalled();
    expect(harness.order).not.toContain('tx:audit:account.self_deleted');
    expect(await harness.accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
  });

  it('does not fail a committed deletion when the post-commit billing drain throws', async () => {
    const drainCleanup = jest.fn(async () => { throw new Error('stripe unavailable'); });
    const harness = await buildHarness({
      billing: { required: true, cancellationHook: jest.fn(async () => ({ canceledSubscriptionIds: [] })), drainCleanup },
    });
    const result = await harness.route.handler(authenticatedRequest());
    expect(result).toMatchObject({ status: 200, body: { deleted: true } });
    expect(drainCleanup).toHaveBeenCalledTimes(1);
  });

  it('does not let a slow Stripe cleanup drain block the committed delete response (fire-and-forget)', async () => {
    const drainCleanup = jest.fn(() => new Promise<void>(() => undefined)); // never settles
    const harness = await buildHarness({
      billing: { required: true, cancellationHook: jest.fn(async () => ({ canceledSubscriptionIds: [] })), drainCleanup },
    });
    const result = await harness.route.handler(authenticatedRequest());
    expect(result).toMatchObject({ status: 200, body: { deleted: true } });
    expect(drainCleanup).toHaveBeenCalledTimes(1);
  });

  describe('billing fail-closed', () => {
    it('refuses (503 billing_cancellation_unavailable) when billing is enabled but no cancellation hook is wired', async () => {
      const harness = await buildHarness({ billing: { required: true, cancellationHook: null } });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({ status: 503, body: { code: 'billing_cancellation_unavailable' } });
      expect(harness.order).toEqual(['tx:audit:account.self_delete_failed']);
      expect(harness.deleteInputs).toEqual([]);
      expect(await harness.accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
    });

    it('skips Stripe cleanly when billing is disabled and no hook exists', async () => {
      const harness = await buildHarness({ billing: { required: false } });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({ status: 200, body: { deleted: true, billing_cancellation_scheduled: false } });
    });
  });

  it('refuses a disabled principal before any side effect', async () => {
    const harness = await buildHarness({ principal: principalFixture({ disabledAt: NOW }) });
    const result = await harness.route.handler(authenticatedRequest());
    expect(result).toMatchObject({ status: 403, body: { code: 'principal_disabled' } });
    expect(harness.order).not.toContain('revoke_console_sessions');
  });

  it('rejects the sole enabled account administrator BEFORE revoking credentials, and maps a concurrent race to 422', async () => {
    for (const adminRole of ['admin', 'account_admin'] as const) {
      const harness = await buildHarness({ principal: principalFixture({ roles: [adminRole] }) });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({ status: 422, body: { code: 'would_orphan_accounts_admin' } });
      expect(harness.order).not.toContain('revoke_console_sessions');
      expect(await harness.accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
    }

    const racing = await buildHarness({ failTransaction: new WouldOrphanAccountsAdminError() });
    expect(await racing.route.handler(authenticatedRequest()))
      .toMatchObject({ status: 422, body: { code: 'would_orphan_accounts_admin' } });
    expect(racing.cancellationHook).not.toHaveBeenCalled();
    expect(racing.drainCleanup).not.toHaveBeenCalled();
  });

  it('preflights the memory-deletion boundary (409 memory_deletion_unavailable) before revoking credentials', async () => {
    const harness = await buildHarness({
      memoryBoundaryError: new DatabaseMemoryLegacyPermissionError('memory deletion unavailable'),
    });
    const result = await harness.route.handler(authenticatedRequest());
    expect(result).toMatchObject({ status: 409, body: { code: 'memory_deletion_unavailable' } });
    expect(harness.order).not.toContain('revoke_console_sessions');
    expect(harness.drainCleanup).not.toHaveBeenCalled();
  });

  it('rejects (409 integration_credential_cleanup_pending) before revoking credentials when provider credentials remain, ignoring any admin override', async () => {
    const integrationStore = new InMemoryUserIntegrationStore();
    jest.spyOn(integrationStore, 'hasBlockingCredentialMaterial').mockResolvedValue(true);
    const abandon = jest.spyOn(integrationStore, 'abandonCredentialCleanupForUser');
    const harness = await buildHarness({ integrationStore });
    const result = await harness.route.handler(authenticatedRequest({
      confirm: 'DELETE',
      integration_credential_cleanup_override: 'abandon_unrevoked_provider_credentials',
    }));
    expect(result).toMatchObject({ status: 409, body: { code: 'integration_credential_cleanup_pending' } });
    expect(abandon).not.toHaveBeenCalled();
    expect(harness.order).not.toContain('revoke_console_sessions');
  });

  describe('runtime termination before presence purge', () => {
    it('fails closed (503 runtime_termination_ack_timeout) before deleting when an MCP runtime does not acknowledge', async () => {
      const runtimeStore = new InMemoryRuntimeSessionControlStore();
      await seedRuntimePresence(runtimeStore);
      const harness = await buildHarness({ runtimeStore });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({ status: 503, body: { code: 'runtime_termination_ack_timeout' } });
      expect(harness.deleteInputs).toEqual([]);
      // A 503 ack timeout must not needlessly revoke dhk_ hook credentials while the account stays alive.
      expect(harness.order).not.toContain('revoke_dhk_hooks');
      expect(harness.cancellationHook).not.toHaveBeenCalled();
      expect(harness.drainCleanup).not.toHaveBeenCalled();
      expect(await harness.accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
      await expect(runtimeStore.listPendingCommandsForReplica(RUNTIME_REPLICA_ID)).resolves.toEqual([
        expect.objectContaining({ requestedBy: { kind: 'self', userId: USER_ID } }),
      ]);
    });

    it('fails closed (503 runtime_termination_failed) when a replica reports a failed termination', async () => {
      const runtimeStore = new AckingRuntimeSessionControlStore(() => ({ result: 'failed', errorCode: 'terminate_failed' }));
      await seedRuntimePresence(runtimeStore);
      const harness = await buildHarness({ runtimeStore });
      const result = await harness.route.handler(authenticatedRequest());
      expect(result).toMatchObject({ status: 503, body: { code: 'runtime_termination_failed' } });
      expect(harness.deleteInputs).toEqual([]);
    });

    it('treats both terminated and already_absent acknowledgements as success before deleting', async () => {
      for (const ack of ['terminated', 'already_absent'] as const) {
        const runtimeStore = new AckingRuntimeSessionControlStore(() => ({ result: ack }));
        await seedRuntimePresence(runtimeStore);
        const harness = await buildHarness({ runtimeStore });
        const result = await harness.route.handler(authenticatedRequest());
        expect(result).toMatchObject({ status: 200, body: { deleted: true, mcp_sessions_terminated: 1 } });
        expect(harness.order.indexOf('tx:delete_principal')).toBeGreaterThan(harness.order.indexOf('revoke_dhk_hooks'));
      }
    });
  });

  it('wires the unified pipeline, re-auth guard and billing options through WebConsoleRegistrar', async () => {
    const factories = new Map<string, () => unknown>();
    const values = new Map<string, unknown>();
    const container: DiContainerFacade = {
      register<T>(name: string, factory: () => T): void {
        factories.set(name, factory);
      },
      resolve<T>(name: string): T {
        if (values.has(name)) return values.get(name) as T;
        const factory = factories.get(name);
        if (!factory) throw new Error(`Missing service: ${name}`);
        const value = factory();
        values.set(name, value);
        return value as T;
      },
      scopeOf: () => undefined,
      hasRegistration(name: string): boolean {
        return values.has(name) || factories.has(name);
      },
    };

    const registrar = new WebConsoleRegistrar({
      registerCleanup: false,
      opaqueValueHmacKey: Buffer.alloc(32, 7),
      runtimeTerminationAcknowledgementTimeoutMs: 1,
      now: () => NOW,
    });
    const composition = await registrar.bootstrapAndRegister(container);
    const selfServiceModule = composition.registry.getModules().find(mod => mod.id === 'selfService');
    if (!selfServiceModule) throw new Error('Missing selfService module');
    const route = findDeleteRoute(selfServiceModule.routes);

    // No console session exists for the synthetic request, so the wired re-auth guard must refuse it.
    const result = await route.handler(authenticatedRequest({ confirm: 'DELETE' }));
    expect(result).toMatchObject({ status: 401, body: { code: 'recent_login_required' } });
  });
});
