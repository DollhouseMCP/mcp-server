import type { AuditSink } from '../../../security/auditSink.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import {
  CONSOLE_CSRF_COOKIE,
  CONSOLE_LOGIN_STATE_COOKIE,
  CONSOLE_SESSION_COOKIE,
} from '../../middleware/ConsoleCookies.js';
import type { ConsoleHandlerResult, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../services/oauth/IConsoleOAuthGrantRevocationService.js';
import type { IConsoleAccountAdminStore } from '../../stores/IConsoleAccountAdminStore.js';
import type { IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';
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

export interface SelfServiceAccountDeletionServiceOptions {
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly sessionStore?: IConsoleSessionStore | null;
  readonly oauthGrantRevocationService?: IOAuthGrantRevocationService | null;
  readonly hookStore?: Pick<HookStore, 'list' | 'revoke' | 'revokeAllForUser'> | null;
  readonly revokeHookCredentials?: RevokeHookCredentialsHook | null;
  readonly securityAuditSink?: AuditSink | null;
  readonly cancelActiveSubscriptions?: CancelActiveSubscriptionsHook | null;
  readonly now?: () => Date;
}

/**
 * Self-serve account deletion (`POST /api/v1/me/account/delete`).
 *
 * Execution order is strictly enforced:
 * 1. Validate explicit confirmation (`{ confirm: "DELETE" }`).
 * 2. Cancel active billing subscriptions via the injectable hook FIRST (fail closed).
 * 3. Soft-delete `users.deleted_at` (aligned with async billing/data purge hooks).
 * 4. Revoke active console sessions, OAuth grants, and `dhk_` hook credentials.
 * 5. Record a `security_audit_events` entry and clear browser session cookies.
 */
export class SelfServiceAccountDeletionService {
  constructor(private readonly options: SelfServiceAccountDeletionServiceOptions) {}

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

    // Fail closed if cancelling any active subscription fails: never soft-delete
    // or revoke credentials while a recurring subscription could keep billing.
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

    const softDeleted = await this.options.accountAdminStore.softDeletePrincipal({
      userId: actor.userId,
      deletedAt: occurredAt,
    });
    if (!softDeleted) {
      return problem(404, 'not_found', 'Not found', 'User principal was not found.');
    }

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
