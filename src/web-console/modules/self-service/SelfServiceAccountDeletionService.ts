import type { AuditSink } from '../../../security/auditSink.js';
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
import { serializeSelfAccountDeletion } from './SelfServiceDtos.js';

export const SELF_DELETE_CONFIRMATION_VALUE = 'DELETE';

export interface SubscriptionCancellationResult {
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
 * 4. Atomically soft-delete `users.deleted_at`, re-verify the last-admin guard
 *    and memory-deletion boundary, scrub PII, and purge user-scoped personal
 *    data (including registered billing purge hooks).
 * 5. Record a `security_audit_events` entry and clear browser session cookies.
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

    const principal = await this.options.accountAdminStore.findPrincipal(actor.userId);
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

    // Preflight memory-deletion boundary BEFORE cancelling subscriptions or
    // revoking credentials so a 409 refusal never causes irreversible side effects.
    if (this.options.memoryDeletionBoundary) {
      try {
        await this.options.memoryDeletionBoundary.checkBeforeAuthMutation(actor.userId);
      } catch (cause) {
        await this.writeAuditBestEffort({
          eventType: cause instanceof DatabaseMemoryLegacyPermissionError
            ? 'account.self_delete_rejected'
            : 'account.self_delete_failed',
          actorId: actor.userId,
          targetId: actor.userId,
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

    // Preserve integration credential cleanup prerequisite BEFORE cancelling
    // subscriptions, revoking sessions, or purging user_integrations.
    if (this.options.integrationStore && await this.options.integrationStore.hasBlockingCredentialMaterial(actor.userId)) {
      await this.writeAuditBestEffort({
        eventType: 'account.self_delete_rejected',
        actorId: actor.userId,
        targetId: actor.userId,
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

    // Fail closed if cancelling any active subscription fails: never soft-delete,
    // purge data, or revoke credentials while a recurring subscription could keep billing.
    let subscriptionsCancelled = 0;
    if (this.options.cancelActiveSubscriptions) {
      try {
        const result = await this.options.cancelActiveSubscriptions(actor.userId);
        subscriptionsCancelled = typeof result?.cancelledCount === 'number' && Number.isFinite(result.cancelledCount)
          ? Math.max(0, Math.trunc(result.cancelledCount))
          : 0;
      } catch {
        await this.writeAuditBestEffort({
          eventType: 'account.self_delete_failed',
          actorId: actor.userId,
          targetId: actor.userId,
          metadata: {
            correlationId,
            reason: 'subscription_cancellation_failed',
          },
          occurredAt: occurredAt.getTime(),
        });
        return problem(
          503,
          'subscription_cancellation_failed',
          'Subscription cancellation failed',
          'Could not cancel your active subscription. Your account was not deleted; please retry or contact support.',
        );
      }
    }

    // Revoke OAuth grants, console sessions, and dhk_ hooks before softDeletePrincipal
    // removes auth_accounts and hook_credentials rows during user-data purge.
    const browserSessionsRevoked = this.options.sessionStore
      ? await this.options.sessionStore.revokeForUser(actor.userId, occurredAt)
      : 0;

    let oauthGrantsRevoked = 0;
    if (this.options.oauthGrantRevocationService) {
      const oauthSummary = await this.options.oauthGrantRevocationService.revokePrincipalGrants({
        userId: actor.userId,
        revokedAt: occurredAt,
      });
      oauthGrantsRevoked = oauthSummary.oauthGrantFamiliesRevoked;
    }

    const hookCredentialsRevoked = await this.revokeHookCredentials(actor.userId, occurredAt);

    let softDeleted: PrincipalSoftDeletionOutcome | null;
    try {
      softDeleted = await this.options.accountAdminStore.softDeletePrincipal({
        userId: actor.userId,
        deletedAt: occurredAt,
      });
    } catch (error) {
      if (error instanceof WouldOrphanAccountsAdminError) {
        return problem(
          422,
          'would_orphan_accounts_admin',
          'Validation failed',
          'Deleting this account would leave zero enabled account administrators.',
        );
      }
      if (error instanceof DatabaseMemoryLegacyPermissionError) {
        return problem(
          409,
          'memory_deletion_unavailable',
          'Conflict',
          'Account deletion is unavailable for this memory storage mode.',
        );
      }
      throw error;
    }
    if (!softDeleted) {
      return problem(404, 'not_found', 'Not found', 'User principal was not found.');
    }

    await this.options.purgeUserData?.(actor.userId, occurredAt);

    await this.options.securityAuditSink?.write({
      eventType: 'account.self_deleted',
      actorId: actor.userId,
      targetId: actor.userId,
      metadata: {
        correlationId,
        subscriptionsCancelled,
        browserSessionsRevoked,
        oauthGrantsRevoked,
        hookCredentialsRevoked,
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
        subscriptionsCancelled,
        browserSessionsRevoked,
        oauthGrantsRevoked,
        hookCredentialsRevoked,
      }),
    };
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
    let revoked = 0;
    for (const credential of credentials) {
      if (credential.revokedAt === null) {
        const ok = await store.revoke(userId, credential.id);
        if (ok) revoked += 1;
      }
    }
    return revoked;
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

function hasValidConfirmation(body: unknown): boolean {
  return Boolean(body) && typeof body === 'object' && !Array.isArray(body)
    && (body as Record<string, unknown>).confirm === SELF_DELETE_CONFIRMATION_VALUE;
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
