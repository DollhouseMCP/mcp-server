import type { AuditSink } from '../../../security/auditSink.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { DatabaseMemoryAccountDeletionBoundary } from '../../../storage/DatabaseMemoryAccountDeletionBoundary.js';
import { DatabaseMemoryLegacyPermissionError } from '../../../storage/DatabaseMemoryLegacyMutationGuard.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import {
  CONSOLE_CSRF_COOKIE,
  CONSOLE_LOGIN_STATE_COOKIE,
  CONSOLE_SESSION_COOKIE,
} from '../../middleware/ConsoleCookies.js';
import type { ConsoleHandlerResult, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../services/oauth/IConsoleOAuthGrantRevocationService.js';
import {
  WouldOrphanAccountsAdminError,
  type IConsoleAccountAdminStore,
  type PrincipalSoftDeletionOutcome,
} from '../../stores/IConsoleAccountAdminStore.js';
import type { IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';
import type { IUserIntegrationStore } from '../../stores/IUserIntegrationStore.js';
import type { HookStore } from '../hooks/HookTypes.js';
import {
  emptyRuntimeTerminationSummary,
  runtimeTerminationErrorCode,
  type AccountAdminRuntimeTerminationService,
  type AccountRuntimeTerminationSummary,
} from '../account-admin/AccountAdminRuntimeTerminationService.js';
import { serializeSelfAccountDeletion } from './SelfServiceDtos.js';

export const SELF_DELETE_CONFIRMATION_VALUE = 'DELETE';

export interface SubscriptionCancellationResult {
  readonly canceledSubscriptionIds?: readonly string[];
  readonly cancelledCount?: number;
}

/**
 * Optional billing hook invoked before any destructive write during self-serve
 * account deletion. Must throw if cancelling an active subscription fails so
 * deletion fails closed without leaving an active recurring subscription behind.
 */
export type CancelActiveSubscriptionsHook = (
  userId: string,
) => Promise<SubscriptionCancellationResult | void>;

export type RevokeHookCredentialsHook = (
  userId: string,
  revokedAt: Date,
) => Promise<number>;

export type PurgeUserDataHook = (
  userId: string,
  deletedAt: Date,
) => Promise<void>;

export interface SelfServiceAccountDeletionServiceOptions {
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly memoryDeletionBoundary?: Pick<DatabaseMemoryAccountDeletionBoundary, 'checkBeforeAuthMutation'> | null;
  readonly integrationStore?: Pick<IUserIntegrationStore, 'hasBlockingCredentialMaterial'> | null;
  readonly sessionStore?: IConsoleSessionStore | null;
  readonly oauthGrantRevocationService?: IOAuthGrantRevocationService | null;
  readonly runtimeTerminationService?: Pick<AccountAdminRuntimeTerminationService, 'terminatePrincipalSessions'> | null;
  readonly hookStore?: Pick<HookStore, 'list' | 'revoke' | 'revokeAllForUser'> | null;
  readonly revokeHookCredentials?: RevokeHookCredentialsHook | null;
  readonly purgeUserData?: PurgeUserDataHook | null;
  readonly securityAuditSink?: AuditSink | null;
  readonly cancelActiveSubscriptions?: CancelActiveSubscriptionsHook | null;
  readonly now?: () => Date;
}

/**
 * Self-serve account deletion (`POST /api/v1/me/account/delete`).
 *
 * Execution order is strictly enforced:
 * 1. Validate explicit confirmation (`{ confirm: "DELETE" }`), last-enabled
 *    account-admin guard, memory-deletion boundary preflight, and integration
 *    credential cleanup prerequisite BEFORE any irreversible side effect.
 * 2. Cancel active billing subscriptions via the injectable hook (fail closed).
 * 3. Revoke active console sessions, OAuth grants (while `auth_accounts` still
 *    resolves linked subjects), and `dhk_` hook credentials.
 * 4. Terminate active MCP runtime sessions via `terminatePrincipalSessions` and
 *    verify replica acknowledgements BEFORE `softDeletePrincipal` /
 *    `purgeUserScopedData` purges `runtime_session_presence` (fail closed on
 *    timeout or failure so active runtimes are never orphaned without presence).
 * 5. Atomically soft-delete `users.deleted_at`, re-verify the last-admin guard
 *    and memory-deletion boundary, scrub PII, and purge user-scoped personal
 *    data (including registered billing purge hooks).
 * 6. Record a `security_audit_events` entry and clear browser session cookies.
 */
export class SelfServiceAccountDeletionService {
  constructor(private readonly options: SelfServiceAccountDeletionServiceOptions) {
    if (options.memoryDeletionBoundary instanceof DatabaseMemoryAccountDeletionBoundary) {
      if (!options.accountAdminStore.requireMemoryDeletionBoundary) {
        throw new Error('Protected self-service account deletion requires matching store memory deletion boundary');
      }
      options.accountAdminStore.requireMemoryDeletionBoundary(options.memoryDeletionBoundary);
    }
  }

  async deleteAccount(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    const occurredAt = this.now();
    const correlationId = req.consoleContext?.correlationId ?? null;

    if (!hasValidConfirmation(req.body)) {
      return problem(
        400,
        'confirmation_required',
        'Confirmation required',
        'Explicit confirmation ({ "confirm": "DELETE" }) is required to delete your account.',
      );
    }

    const preflightFailure = await this.preflightDeletion(actor.userId, correlationId, occurredAt);
    if (preflightFailure) return preflightFailure;

    const subscriptionResult = await this.cancelSubscriptions(actor.userId, correlationId, occurredAt);
    if (subscriptionResult.failureResult) return subscriptionResult.failureResult;

    const credentials = await this.revokeCredentials(actor.userId, occurredAt);

    // Terminate active MCP runtimes and await replica acknowledgements BEFORE
    // softDeletePrincipal invokes purgeUserScopedData (which deletes
    // runtime_session_presence rows). Fail closed if any termination fails or
    // times out so runtime presence remains discoverable and no active runtime
    // work survives after reporting deletion success.
    const runtimeResult = await this.terminateActiveRuntimeSessions(actor.userId, correlationId, occurredAt);
    if (runtimeResult.failureResult) return runtimeResult.failureResult;

    const softDeleteResult = await this.performSoftDelete(actor.userId, occurredAt);
    if (softDeleteResult.failureResult) return softDeleteResult.failureResult;
    const softDeleted = softDeleteResult.outcome;

    await this.options.purgeUserData?.(actor.userId, occurredAt);

    const mcpSessionsTerminated = runtimeResult.summary.terminated + runtimeResult.summary.alreadyAbsent;
    await this.options.securityAuditSink?.write({
      eventType: 'account.self_deleted',
      actorId: actor.userId,
      targetId: actor.userId,
      metadata: {
        correlationId,
        subscriptionsCancelled: subscriptionResult.subscriptionsCancelled,
        browserSessionsRevoked: credentials.browserSessionsRevoked,
        oauthGrantsRevoked: credentials.oauthGrantsRevoked,
        hookCredentialsRevoked: credentials.hookCredentialsRevoked,
        mcpSessionsTerminated,
        runtimeSessionsRequested: runtimeResult.summary.requested,
        runtimeSessionsAcknowledged: runtimeResult.summary.acknowledged,
        deletedAt: softDeleted.deletedAt.toISOString(),
      },
      occurredAt: occurredAt.getTime(),
    });

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      cookies: [
        { operation: 'clear', name: CONSOLE_SESSION_COOKIE },
        { operation: 'clear', name: CONSOLE_CSRF_COOKIE },
        { operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE },
      ],
      body: serializeSelfAccountDeletion({
        deletedAt: softDeleted.deletedAt,
        subscriptionsCancelled: subscriptionResult.subscriptionsCancelled,
        browserSessionsRevoked: credentials.browserSessionsRevoked,
        oauthGrantsRevoked: credentials.oauthGrantsRevoked,
        hookCredentialsRevoked: credentials.hookCredentialsRevoked,
        mcpSessionsTerminated,
      }),
    };
  }

  private async preflightDeletion(
    userId: string,
    correlationId: string | null,
    occurredAt: Date,
  ): Promise<ConsoleHandlerResult | null> {
    const principalFailure = await this.preflightPrincipal(userId);
    if (principalFailure) return principalFailure;

    const memoryFailure = await this.preflightMemoryDeletionBoundary(userId, correlationId, occurredAt);
    if (memoryFailure) return memoryFailure;

    return this.preflightIntegrationCleanup(userId, correlationId, occurredAt);
  }

  private async preflightPrincipal(userId: string): Promise<ConsoleHandlerResult | null> {
    const principal = await this.options.accountAdminStore.findPrincipal(userId);
    if (!principal) {
      return problem(404, 'not_found', 'Not found', 'User principal was not found.');
    }
    if (principal.disabledAt) {
      return problem(403, 'principal_disabled', 'Forbidden', 'User principal is disabled.');
    }
    if (!this.options.accountAdminStore.softDeletePrincipal) {
      return problem(
        503,
        'service_unavailable',
        'Service unavailable',
        'Self-service account deletion is not available in this deployment.',
      );
    }

    // Preserve the last-enabled-account-administrator invariant BEFORE cancelling
    // any subscriptions or revoking credentials; also enforced atomically inside
    // softDeletePrincipal to prevent concurrent admin deletion races.
    const isAccountsAdmin = principal.roles.includes('admin') || principal.roles.includes('account_admin');
    if (isAccountsAdmin && await this.options.accountAdminStore.countEnabledAccountsAdmins() <= 1) {
      return problem(
        422,
        'would_orphan_accounts_admin',
        'Validation failed',
        'Deleting this account would leave zero enabled account administrators.',
      );
    }
    return null;
  }

  private async preflightMemoryDeletionBoundary(
    userId: string,
    correlationId: string | null,
    occurredAt: Date,
  ): Promise<ConsoleHandlerResult | null> {
    if (!this.options.memoryDeletionBoundary) return null;
    try {
      await this.options.memoryDeletionBoundary.checkBeforeAuthMutation(userId);
      return null;
    } catch (cause) {
      await this.writeAuditBestEffort({
        eventType: cause instanceof DatabaseMemoryLegacyPermissionError
          ? 'account.self_delete_rejected'
          : 'account.self_delete_failed',
        actorId: userId,
        targetId: userId,
        metadata: {
          correlationId,
          reason: 'memory_deletion_unavailable',
        },
        occurredAt: occurredAt.getTime(),
      });
      if (!(cause instanceof DatabaseMemoryLegacyPermissionError)) throw cause;
      return problem(
        409,
        'memory_deletion_unavailable',
        'Conflict',
        'Account deletion is unavailable for this memory storage mode.',
      );
    }
  }

  private async preflightIntegrationCleanup(
    userId: string,
    correlationId: string | null,
    occurredAt: Date,
  ): Promise<ConsoleHandlerResult | null> {
    if (!this.options.integrationStore || !await this.options.integrationStore.hasBlockingCredentialMaterial(userId)) {
      return null;
    }
    await this.writeAuditBestEffort({
      eventType: 'account.self_delete_rejected',
      actorId: userId,
      targetId: userId,
      metadata: {
        correlationId,
        reason: 'integration_credential_cleanup_pending',
      },
      occurredAt: occurredAt.getTime(),
    });
    return problem(
      409,
      'integration_credential_cleanup_pending',
      'Conflict',
      'Provider credentials must be disconnected and remotely revoked before deleting this account.',
    );
  }

  private async cancelSubscriptions(
    userId: string,
    correlationId: string | null,
    occurredAt: Date,
  ): Promise<{ readonly subscriptionsCancelled: number; readonly failureResult: ConsoleHandlerResult | null }> {
    if (!this.options.cancelActiveSubscriptions) {
      return { subscriptionsCancelled: 0, failureResult: null };
    }
    // Fail closed if cancelling any active subscription fails: never soft-delete,
    // purge data, or revoke credentials while a recurring subscription could keep billing.
    try {
      const result = await this.options.cancelActiveSubscriptions(userId);
      const subscriptionsCancelled = extractCancelledSubscriptionCount(result);
      return { subscriptionsCancelled, failureResult: null };
    } catch {
      await this.writeAuditBestEffort({
        eventType: 'account.self_delete_failed',
        actorId: userId,
        targetId: userId,
        metadata: {
          correlationId,
          reason: 'subscription_cancellation_failed',
        },
        occurredAt: occurredAt.getTime(),
      });
      return {
        subscriptionsCancelled: 0,
        failureResult: problem(
          503,
          'subscription_cancellation_failed',
          'Subscription cancellation failed',
          'Could not cancel your active subscription. Your account was not deleted; please retry or contact support.',
        ),
      };
    }
  }

  private async revokeCredentials(
    userId: string,
    occurredAt: Date,
  ): Promise<{
    readonly browserSessionsRevoked: number;
    readonly oauthGrantsRevoked: number;
    readonly hookCredentialsRevoked: number;
  }> {
    // Revoke OAuth grants, console sessions, and dhk_ hooks before softDeletePrincipal
    // removes auth_accounts and hook_credentials rows during user-data purge.
    const browserSessionsRevoked = this.options.sessionStore
      ? await this.options.sessionStore.revokeForUser(userId, occurredAt)
      : 0;

    let oauthGrantsRevoked = 0;
    if (this.options.oauthGrantRevocationService) {
      const oauthSummary = await this.options.oauthGrantRevocationService.revokePrincipalGrants({
        userId,
        revokedAt: occurredAt,
      });
      oauthGrantsRevoked = oauthSummary.oauthGrantFamiliesRevoked;
    }

    const hookCredentialsRevoked = await this.revokeHookCredentials(userId, occurredAt);
    return { browserSessionsRevoked, oauthGrantsRevoked, hookCredentialsRevoked };
  }

  private async terminateActiveRuntimeSessions(
    userId: string,
    correlationId: string | null,
    occurredAt: Date,
  ): Promise<{ readonly summary: AccountRuntimeTerminationSummary; readonly failureResult: ConsoleHandlerResult | null }> {
    const summary = await this.terminateRuntimeSessions(userId);
    const errorCode = runtimeTerminationErrorCode(summary);
    if (!errorCode) {
      return { summary, failureResult: null };
    }

    await this.writeAuditBestEffort({
      eventType: 'account.self_delete_failed',
      actorId: userId,
      targetId: userId,
      metadata: {
        correlationId,
        reason: errorCode,
        runtimeSessionsRequested: summary.requested,
        runtimeSessionsAcknowledged: summary.acknowledged,
        runtimeSessionsTerminated: summary.terminated + summary.alreadyAbsent,
        runtimeSessionsFailed: summary.failed,
        runtimeSessionsTimedOut: summary.timedOut,
      },
      occurredAt: occurredAt.getTime(),
    });
    const detail = errorCode === 'runtime_termination_ack_timeout'
      ? 'Active MCP runtime sessions did not acknowledge termination in time. Your account was not deleted; please retry or contact support.'
      : 'Could not terminate active MCP runtime sessions. Your account was not deleted; please retry or contact support.';
    return {
      summary,
      failureResult: problem(503, errorCode, 'Service unavailable', detail),
    };
  }

  private async terminateRuntimeSessions(userId: string): Promise<AccountRuntimeTerminationSummary> {
    if (!this.options.runtimeTerminationService) return emptyRuntimeTerminationSummary();
    try {
      return await this.options.runtimeTerminationService.terminatePrincipalSessions({
        userId,
        requestedByUserId: userId,
        requestedByKind: 'self',
        reason: 'credential_revoked',
      });
    } catch {
      return { ...emptyRuntimeTerminationSummary(), failed: 1 };
    }
  }

  private async performSoftDelete(
    userId: string,
    occurredAt: Date,
  ): Promise<
    | { readonly outcome: PrincipalSoftDeletionOutcome; readonly failureResult: null }
    | { readonly outcome: null; readonly failureResult: ConsoleHandlerResult }
  > {
    let softDeleted: PrincipalSoftDeletionOutcome | null;
    try {
      softDeleted = await this.options.accountAdminStore.softDeletePrincipal!({
        userId,
        deletedAt: occurredAt,
        createAllowlistDenyTombstone: false,
      });
    } catch (error) {
      if (error instanceof WouldOrphanAccountsAdminError) {
        return {
          outcome: null,
          failureResult: problem(
            422,
            'would_orphan_accounts_admin',
            'Validation failed',
            'Deleting this account would leave zero enabled account administrators.',
          ),
        };
      }
      if (error instanceof DatabaseMemoryLegacyPermissionError) {
        return {
          outcome: null,
          failureResult: problem(
            409,
            'memory_deletion_unavailable',
            'Conflict',
            'Account deletion is unavailable for this memory storage mode.',
          ),
        };
      }
      throw error;
    }
    if (!softDeleted) {
      return {
        outcome: null,
        failureResult: problem(404, 'not_found', 'Not found', 'User principal was not found.'),
      };
    }
    return { outcome: softDeleted, failureResult: null };
  }

  private async revokeHookCredentials(userId: string, revokedAt: Date): Promise<number> {
    if (this.options.revokeHookCredentials) {
      return this.options.revokeHookCredentials(userId, revokedAt);
    }
    const store = this.options.hookStore;
    if (!store) return 0;
    if (store.revokeAllForUser) {
      return store.revokeAllForUser(userId, revokedAt);
    }
    const credentials = await store.list(userId);
    const activeCredentials = credentials.filter(credential => credential.revokedAt === null);
    const results = await Promise.all(
      activeCredentials.map(credential => store.revoke(userId, credential.id)),
    );
    return results.filter(Boolean).length;
  }

  private async writeAuditBestEffort(event: Parameters<AuditSink['write']>[0]): Promise<void> {
    if (!this.options.securityAuditSink) return;
    try {
      await this.options.securityAuditSink.write(event);
    } catch {
      // Never mask the fail-closed subscription cancellation error.
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function extractCancelledSubscriptionCount(result: SubscriptionCancellationResult | void): number {
  let rawCount = 0;
  if (Array.isArray(result?.canceledSubscriptionIds)) {
    rawCount = result.canceledSubscriptionIds.length;
  } else if (typeof result?.cancelledCount === 'number') {
    rawCount = result.cancelledCount;
  }
  return Number.isFinite(rawCount) ? Math.max(0, Math.trunc(rawCount)) : 0;
}

function hasValidConfirmation(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const confirm = (body as Record<string, unknown>).confirm;
  if (typeof confirm !== 'string') return false;
  const normalized = UnicodeValidator.normalize(confirm);
  return normalized.isValid && normalized.normalizedContent === SELF_DELETE_CONFIRMATION_VALUE;
}

function problem(status: number, code: string, title: string, detail: string): ConsoleHandlerResult {
  return {
    status,
    body: {
      type: 'about:blank',
      title,
      status,
      code,
      detail,
    },
  };
}
