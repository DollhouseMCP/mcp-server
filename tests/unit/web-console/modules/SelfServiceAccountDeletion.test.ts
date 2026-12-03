import { describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import type { AuditSink, DurableAuditEvent } from '../../../../src/security/auditSink.js';
import { createSelfServiceModule } from '../../../../src/web-console/modules/self-service/SelfServiceModule.js';
import { InMemoryConsoleAccountAdminStore } from '../../../../src/web-console/stores/InMemoryConsoleAccountAdminStore.js';
import { InMemoryConsoleSessionStore } from '../../../../src/web-console/stores/InMemoryConsoleSessionStore.js';
import type { ConsolePrincipalSummary } from '../../../../src/web-console/stores/IConsoleAccountAdminStore.js';
import type { ConsoleRequest, ConsoleRouteDefinition } from '../../../../src/web-console/platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../../../src/web-console/services/oauth/IConsoleOAuthGrantRevocationService.js';
import type { HookStore, PublicHookCredential } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import { InMemoryUserConfigStore } from '../../../../src/storage/userConfig/InMemoryUserConfigStore.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const PRIMARY_SUB = 'github_user-7';
const ACCOUNT_CORRELATION_ID = '7d0e5e89-52d0-4f88-a7bc-8f2f65a708b8';
const CORRELATION_ID = '9a0e5e89-52d0-4f88-a7bc-8f2f65a708b9';
const NOW = new Date('2026-12-03T12:00:00.000Z');
const SELF_CAPABILITY = 'console:self';
const DELETE_PATH = '/api/v1/me/account/delete';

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

function authenticatedRequest(body: unknown = { confirm: 'DELETE' }): ConsoleRequest {
  return {
    params: {},
    query: {},
    body,
    headers: {},
    consoleContext: {
      correlationId: CORRELATION_ID,
      receivedAt: NOW,
    },
    consoleAuthentication: {
      sessionIdHash: createHash('sha256').update('session-token-1').digest(),
      userId: USER_ID,
      authSub: PRIMARY_SUB,
      authzVersion: 3,
      grantedCapabilities: [SELF_CAPABILITY],
      elevation: null,
    },
  } as unknown as ConsoleRequest;
}

function findDeleteRoute(routes: readonly ConsoleRouteDefinition[]): ConsoleRouteDefinition {
  const route = routes.find(candidate => candidate.method === 'POST' && candidate.path === DELETE_PATH);
  if (!route) throw new Error(`Missing route POST ${DELETE_PATH}`);
  return route;
}

async function seedSession(sessionStore: InMemoryConsoleSessionStore, idSeed: string): Promise<Buffer> {
  const hash = createHash('sha256').update(idSeed).digest();
  await sessionStore.create({
    idHash: hash,
    userId: USER_ID,
    authSub: PRIMARY_SUB,
    csrfTokenHash: createHash('sha256').update(`csrf-${idSeed}`).digest(),
    grantedCapabilities: [SELF_CAPABILITY],
    elevation: null,
    createdAt: NOW,
    lastUsedAt: NOW,
    idleExpiresAt: new Date(NOW.getTime() + 86_400_000),
    absoluteExpiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
    revokedAt: null,
    lastIp: null,
    userAgent: null,
  });
  return hash;
}

function createFakeHookStore(credentials: PublicHookCredential[]): Pick<HookStore, 'list' | 'revoke' | 'revokeAllForUser'> & {
  revokedIds: string[];
} {
  const state = credentials.map(item => ({ ...item }));
  const revokedIds: string[] = [];
  return {
    revokedIds,
    list: async (userId: string) => state.filter(item => item.userId === userId),
    revoke: async (userId: string, id: string) => {
      const target = state.find(item => item.userId === userId && item.id === id && item.revokedAt === null);
      if (!target) return false;
      target.revokedAt = NOW;
      revokedIds.push(id);
      return true;
    },
    revokeAllForUser: async (userId: string, revokedAt = NOW) => {
      let count = 0;
      for (const item of state) {
        if (item.userId === userId && item.revokedAt === null) {
          item.revokedAt = revokedAt;
          revokedIds.push(item.id);
          count += 1;
        }
      }
      return count;
    },
  };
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

describe('Self-service account deletion (POST /api/v1/me/account/delete)', () => {
  it('requires explicit confirm: "DELETE" and rejects missing or mismatched confirmations', async () => {
    const accountAdminStore = new InMemoryConsoleAccountAdminStore([principalFixture()]);
    const cancelActiveSubscriptions = jest.fn(async () => ({ cancelledCount: 1 }));
    const module = createSelfServiceModule({
      accountAdminStore,
      userConfigStore: new InMemoryUserConfigStore(),
      cancelActiveSubscriptions,
      now: () => NOW,
    });
    const route = findDeleteRoute(module.routes);

    for (const invalidBody of [{}, { confirm: '' }, { confirm: 'delete' }, { confirm: 'YES' }, null]) {
      const result = await route.handler(authenticatedRequest(invalidBody));
      expect(result).toMatchObject({
        status: 400,
        body: { code: 'confirmation_required' },
      });
    }

    expect(cancelActiveSubscriptions).not.toHaveBeenCalled();
    expect(accountAdminStore.getDeletedAt(USER_ID)).toBeNull();
    expect(await accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
  });

  it('calls subscription cancellation BEFORE setting users.deleted_at, then revokes sessions, OAuth grants, dhk_ hooks, clears cookies, and logs security_audit_events', async () => {
    const callOrder: string[] = [];
    const baseAccountStore = new InMemoryConsoleAccountAdminStore([principalFixture()]);
    const originalSoftDelete = baseAccountStore.softDeletePrincipal.bind(baseAccountStore);
    baseAccountStore.softDeletePrincipal = async input => {
      callOrder.push('soft_delete_user');
      return originalSoftDelete(input);
    };

    const sessionStore = new InMemoryConsoleSessionStore();
    const sessionHash1 = await seedSession(sessionStore, 'session-1');
    const sessionHash2 = await seedSession(sessionStore, 'session-2');
    const originalRevokeForUser = sessionStore.revokeForUser.bind(sessionStore);
    sessionStore.revokeForUser = async (userId, at) => {
      callOrder.push('revoke_console_sessions');
      return originalRevokeForUser(userId, at);
    };

    const oauthGrantRevocationService: IOAuthGrantRevocationService = {
      revokePrincipalGrants: jest.fn<IOAuthGrantRevocationService['revokePrincipalGrants']>(async () => {
        callOrder.push('revoke_oauth_grants');
        return {
          linkedSubjectsProcessed: 1,
          oauthGrantFamiliesDiscovered: 2,
          oauthGrantFamiliesRevoked: 2,
        };
      }),
    };

    const hookStore = createFakeHookStore([
      hookCredentialFixture('33333333-3333-4333-8333-333333333331'),
      hookCredentialFixture('33333333-3333-4333-8333-333333333332'),
    ]);
    const originalRevokeAllHooks = hookStore.revokeAllForUser!.bind(hookStore);
    hookStore.revokeAllForUser = async (userId, at) => {
      callOrder.push('revoke_dhk_hooks');
      return originalRevokeAllHooks(userId, at);
    };

    const auditEvents: DurableAuditEvent[] = [];
    const securityAuditSink: AuditSink = {
      write: async event => {
        callOrder.push(`audit:${event.eventType}`);
        auditEvents.push(event);
      },
    };

    const cancelActiveSubscriptions = jest.fn(async (userId: string) => {
      expect(userId).toBe(USER_ID);
      // Prove users.deleted_at is NOT set yet when cancellation runs!
      expect(baseAccountStore.getDeletedAt(USER_ID)).toBeNull();
      callOrder.push('cancel_active_subscriptions');
      return { cancelledCount: 1 };
    });

    const module = createSelfServiceModule({
      accountAdminStore: baseAccountStore,
      userConfigStore: new InMemoryUserConfigStore(),
      sessionStore,
      oauthGrantRevocationService,
      hookStore,
      securityAuditSink,
      cancelActiveSubscriptions,
      now: () => NOW,
    });
    const route = findDeleteRoute(module.routes);

    const result = await route.handler(authenticatedRequest({ confirm: 'DELETE' }));

    expect(result.status).toBe(200);
    expect(result.headers).toEqual({ 'Cache-Control': 'no-store' });
    expect(result.cookies).toEqual([
      { operation: 'clear', name: 'dh_session' },
      { operation: 'clear', name: 'dh_csrf' },
      { operation: 'clear', name: 'dh_login_state' },
    ]);
    expect(result.body).toEqual({
      deleted: true,
      deleted_at: NOW.toISOString(),
      subscriptions_cancelled: 1,
      browser_sessions_revoked: 2,
      oauth_grants_revoked: 2,
      hook_credentials_revoked: 2,
    });

    // Strict execution order: cancel subscriptions -> soft-delete -> revoke credentials -> audit.
    expect(callOrder).toEqual([
      'cancel_active_subscriptions',
      'soft_delete_user',
      'revoke_console_sessions',
      'revoke_oauth_grants',
      'revoke_dhk_hooks',
      'audit:account.self_deleted',
    ]);

    // Verify state mutations persisted cleanly.
    expect(baseAccountStore.getDeletedAt(USER_ID)).toEqual(NOW);
    expect(await baseAccountStore.findPrincipal(USER_ID)).toBeNull();
    expect(await sessionStore.findActiveByIdHash(sessionHash1, NOW)).toBeNull();
    expect(await sessionStore.findActiveByIdHash(sessionHash2, NOW)).toBeNull();
    expect(hookStore.revokedIds).toEqual([
      '33333333-3333-4333-8333-333333333331',
      '33333333-3333-4333-8333-333333333332',
    ]);
    expect(auditEvents).toEqual([
      expect.objectContaining({
        eventType: 'account.self_deleted',
        actorId: USER_ID,
        targetId: USER_ID,
        occurredAt: NOW.getTime(),
        metadata: expect.objectContaining({
          correlationId: CORRELATION_ID,
          subscriptionsCancelled: 1,
          browserSessionsRevoked: 2,
          oauthGrantsRevoked: 2,
          hookCredentialsRevoked: 2,
          deletedAt: NOW.toISOString(),
        }),
      }),
    ]);

    // Verify privacy projector strips extraneous fields.
    const projected = route.privacyProjector?.({
      ...(result.body as Record<string, unknown>),
      stripe_customer_id: 'cus_secret',
    });
    expect(projected).not.toHaveProperty('stripe_customer_id');
    expect(projected).toEqual(result.body);
  });

  it('fails closed (503) if subscription cancellation throws, leaving users.deleted_at unset and credentials active', async () => {
    const accountAdminStore = new InMemoryConsoleAccountAdminStore([principalFixture()]);
    const sessionStore = new InMemoryConsoleSessionStore();
    const sessionHash = await seedSession(sessionStore, 'active-session');
    const oauthGrantRevocationService: IOAuthGrantRevocationService = {
      revokePrincipalGrants: jest.fn<IOAuthGrantRevocationService['revokePrincipalGrants']>(async () => ({
        linkedSubjectsProcessed: 0,
        oauthGrantFamiliesDiscovered: 0,
        oauthGrantFamiliesRevoked: 0,
      })),
    };
    const hookStore = createFakeHookStore([
      hookCredentialFixture('44444444-4444-4444-8444-444444444441'),
    ]);
    const auditEvents: DurableAuditEvent[] = [];
    const securityAuditSink: AuditSink = {
      write: async event => { auditEvents.push(event); },
    };
    const cancelActiveSubscriptions = jest.fn(async () => {
      throw new Error('Stripe API unreachable');
    });

    const module = createSelfServiceModule({
      accountAdminStore,
      userConfigStore: new InMemoryUserConfigStore(),
      sessionStore,
      oauthGrantRevocationService,
      hookStore,
      securityAuditSink,
      cancelActiveSubscriptions,
      now: () => NOW,
    });
    const route = findDeleteRoute(module.routes);

    const result = await route.handler(authenticatedRequest({ confirm: 'DELETE' }));

    expect(result).toMatchObject({
      status: 503,
      body: {
        code: 'subscription_cancellation_failed',
      },
    });
    expect(result.cookies).toBeUndefined();

    // Nothing was deleted or revoked!
    expect(accountAdminStore.getDeletedAt(USER_ID)).toBeNull();
    expect(await accountAdminStore.findPrincipal(USER_ID)).not.toBeNull();
    expect(await sessionStore.findActiveByIdHash(sessionHash, NOW)).not.toBeNull();
    expect(oauthGrantRevocationService.revokePrincipalGrants).not.toHaveBeenCalled();
    expect(hookStore.revokedIds).toEqual([]);

    // Failure was audited without leaking raw upstream error strings.
    expect(auditEvents).toEqual([
      expect.objectContaining({
        eventType: 'account.self_delete_failed',
        actorId: USER_ID,
        targetId: USER_ID,
        metadata: {
          correlationId: CORRELATION_ID,
          reason: 'subscription_cancellation_failed',
        },
      }),
    ]);
  });

  it('revokes dhk_ hooks via list+revoke fallback when hookStore does not implement revokeAllForUser', async () => {
    const accountAdminStore = new InMemoryConsoleAccountAdminStore([principalFixture()]);
    const fullStore = createFakeHookStore([
      hookCredentialFixture('55555555-5555-4555-8555-555555555551'),
    ]);
    const fallbackStore: Pick<HookStore, 'list' | 'revoke'> = {
      list: fullStore.list,
      revoke: fullStore.revoke,
    };

    const module = createSelfServiceModule({
      accountAdminStore,
      userConfigStore: new InMemoryUserConfigStore(),
      hookStore: fallbackStore,
      now: () => NOW,
    });
    const route = findDeleteRoute(module.routes);

    const result = await route.handler(authenticatedRequest({ confirm: 'DELETE' }));
    expect(result).toMatchObject({
      status: 200,
      body: {
        deleted: true,
        hook_credentials_revoked: 1,
      },
    });
    expect(fullStore.revokedIds).toEqual(['55555555-5555-4555-8555-555555555551']);
  });
});
