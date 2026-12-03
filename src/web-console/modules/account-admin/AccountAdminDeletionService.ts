import type { DatabaseMemoryAccountDeletionBoundary } from '../../../storage/DatabaseMemoryAccountDeletionBoundary.js';
import { DatabaseMemoryLegacyPermissionError } from '../../../storage/DatabaseMemoryLegacyMutationGuard.js';
import type { ConsoleAdminAuditResult } from '../../audit/IAdminAuditWriter.js';
import { buildConsoleAdminAuditEvent } from '../../middleware/ConsoleAdminAudit.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandlerResult, ConsoleRequest, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../services/oauth/IConsoleOAuthGrantRevocationService.js';
import type { IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';
import type { IConsoleAccountAdminStore, PrincipalDeletionOutcome } from '../../stores/IConsoleAccountAdminStore.js';
import type { IUserIntegrationStore } from '../../stores/IUserIntegrationStore.js';
import type { IAccountAdminMutationTransactionRunner } from './AccountAdminMutationTransaction.js';
import { serializeAccountDeletion, type AccountDeletionDto } from './AccountAdminDtos.js';
import {
  emptyRuntimeTerminationSummary,
  type AccountAdminRuntimeTerminationService,
  type AccountRuntimeTerminationSummary,
} from './AccountAdminRuntimeTerminationService.js';

const INTEGRATION_CREDENTIAL_CLEANUP_OVERRIDE = 'abandon_unrevoked_provider_credentials';

export interface AccountAdminDeletionServiceOptions {
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly memoryDeletionBoundary?: DatabaseMemoryAccountDeletionBoundary;
  readonly sessionStore: IConsoleSessionStore;
  readonly oauthGrantRevocationService: IOAuthGrantRevocationService | null;
  readonly transactionRunner: IAccountAdminMutationTransactionRunner;
  readonly runtimeTerminationService?: AccountAdminRuntimeTerminationService | null;
  readonly integrationStore?: IUserIntegrationStore | null;
  /** Optional billing hook to cancel active Stripe subscriptions before destructive deletion (fail-closed). */
  readonly cancelActiveSubscriptionsForUser?: (
    userId: string,
  ) => Promise<{ readonly canceledSubscriptionIds: readonly string[] }>;
  readonly now?: () => Date;
}

/**
 * Hard account deletion. The account is always fully removed (login records,
 * factors, roles, sessions, OAuth grants); the `users` row is then either
 * hard-deleted or — when an audit/authorship RESTRICT reference forbids that —
 * scrubbed to a PII-free tombstone that anchors the tamper-evident audit chain.
 */
export class AccountAdminDeletionService {
  constructor(private readonly options: AccountAdminDeletionServiceOptions) {
    if (options.memoryDeletionBoundary) {
      if (!options.accountAdminStore.requireMemoryDeletionBoundary || !options.transactionRunner.requireMemoryDeletionBoundary) {
        throw new Error('Protected account deletion requires matching store and transaction runner boundaries');
      }
      options.accountAdminStore.requireMemoryDeletionBoundary(options.memoryDeletionBoundary);
      options.transactionRunner.requireMemoryDeletionBoundary(options.memoryDeletionBoundary);
    }
  }

  async deletePrincipal(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition,
    userId: string,
  ): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    const occurredAt = this.now();

    const before = await this.options.accountAdminStore.findPrincipal(userId);
    if (!before) {
      await this.writeAttemptAudit(req, route, 'failed', 'not_found', userId, {});
      return problem(404, 'not_found', 'Not found', 'User principal was not found.');
    }
    if (userId === actor.userId) {
      await this.writeAttemptAudit(req, route, 'rejected', 'cannot_delete_self', userId, {});
      return problem(422, 'cannot_delete_self', 'Validation failed', 'You cannot delete the account you are signed in as.');
    }
    if (!this.options.oauthGrantRevocationService) {
      await this.writeAttemptAudit(req, route, 'failed', 'service_unavailable', userId, {
        dependency: 'oauth_grant_revocation',
      });
      return problem(503, 'service_unavailable', 'Service unavailable', 'OAuth grant revocation service is unavailable.');
    }
    const targetIsAccountsAdmin = before.roles.includes('admin') || before.roles.includes('account_admin');
    if (targetIsAccountsAdmin && await this.options.accountAdminStore.countEnabledAccountsAdmins() <= 1) {
      await this.writeAttemptAudit(req, route, 'rejected', 'would_orphan_accounts_admin', userId, {});
      return problem(
        422,
        'would_orphan_accounts_admin',
        'Validation failed',
        'Deleting this principal would leave zero enabled account administrators.',
      );
    }
    try {
      await this.options.memoryDeletionBoundary?.checkBeforeAuthMutation(userId);
    } catch (cause) {
      // A failed refusal audit must not replace the original check/transport cause.
      try { await this.writeAttemptAudit(req, route, this.memoryDeletionAuditResult(cause), 'memory_deletion_unavailable', userId, {}); }
      catch { throw cause; }
      if (!(cause instanceof DatabaseMemoryLegacyPermissionError)) throw cause;
      return problem(409, 'memory_deletion_unavailable', 'Conflict', 'Account deletion is unavailable for this memory storage mode.');
    }
    const cleanupPreparation = await this.prepareIntegrationCredentialDeletion(req, route, userId);
    if (cleanupPreparation.blockedResult) return cleanupPreparation.blockedResult;
    const cleanupOverrideApplied = cleanupPreparation.overrideApplied;

    // Cancel active Stripe subscriptions BEFORE revoking credentials or deleting
    // the billing customer row. Fail closed so an active paying subscription is
    // never orphaned if Stripe cancellation fails or Stripe is unavailable.
    if (this.options.cancelActiveSubscriptionsForUser) {
      try {
        await this.options.cancelActiveSubscriptionsForUser(userId);
      } catch {
        await this.writeAttemptAudit(req, route, 'failed', 'billing_cancellation_failed', userId, {
          phase: 'pre_delete_billing_cancellation',
          ...cleanupOverrideAuditArgs(cleanupOverrideApplied),
        });
        return problem(
          503,
          'billing_cancellation_failed',
          'Service unavailable',
          'Active billing subscriptions could not be canceled before deleting the account.',
        );
      }
    }

    // Revoke sessions/grants/runtime BEFORE removing the identity: grant
    // revocation resolves the user's auth_accounts subjects, which the delete
    // then removes. A failure here aborts before any destructive write.
    let browserSessionsRevoked = 0;
    let oauthGrantsRevoked = 0;
    let runtimeSummary: AccountRuntimeTerminationSummary;
    try {
      browserSessionsRevoked = await this.options.sessionStore.revokeForUser(userId, occurredAt);
      const oauthSummary = await this.options.oauthGrantRevocationService.revokePrincipalGrants({
        userId,
        revokedAt: occurredAt,
      });
      oauthGrantsRevoked = oauthSummary.oauthGrantFamiliesRevoked;
      runtimeSummary = await this.terminateRuntimeSessions(userId, actor.userId);
    } catch {
      await this.writeAttemptAudit(req, route, 'failed', 'service_unavailable', userId, {
        phase: 'pre_delete_revocation',
        ...cleanupOverrideAuditArgs(cleanupOverrideApplied),
      });
      return problem(503, 'service_unavailable', 'Service unavailable', 'Credential revocation failed before the account was removed.');
    }

    let deletion: PrincipalDeletionOutcome;
    try {
      deletion = await this.options.transactionRunner.run(async tx => {
        const result = await tx.deletePrincipal({
          userId,
          deletedByUserId: actor.userId,
          deletedAt: occurredAt,
        });
        if (!result) throw new PrincipalVanishedError();
        // The tombstone row still exists and can anchor an acknowledged
        // invalidation; a hard-deleted user has nothing left to invalidate.
        if (result.outcome === 'anonymized') {
          await tx.appendSecurityInvalidationEvent({
            kind: 'principal_credentials_revoked',
            urgency: 'acknowledged',
            userId,
            authzVersion: result.authzVersion ?? undefined,
            reason: 'account_admin_principal_deleted',
            payload: { revokedGrants: true, authzVersionBumped: true },
            createdAt: occurredAt,
            createdByUserId: actor.userId,
          });
        }
        await tx.writeAdminAuditEvent(buildDeletionAuditEvent({
          route,
          req,
          result: 'approved',
          errorCode: null,
          occurredAt,
          // A hard-deleted row cannot be FK-referenced as the target; record it
          // via the (FK-free) resourceId text field instead.
          targetUserId: result.outcome === 'anonymized' ? userId : null,
          resourceId: userId,
          argsRedacted: {
            operation: 'delete',
            outcome: result.outcome,
            ...cleanupOverrideAuditArgs(cleanupOverrideApplied),
          },
          resultDetailRedacted: { outcome: result.outcome, new_authz_version: result.authzVersion },
        }));
        return result;
      });
    } catch (error) {
      if (error instanceof PrincipalVanishedError) {
        await this.writeAttemptAudit(req, route, 'failed', 'not_found', userId, {});
        return problem(404, 'not_found', 'Not found', 'User principal was not found.');
      }
      throw error;
    }

    return this.buildDeletionResult(userId, occurredAt, deletion, browserSessionsRevoked, oauthGrantsRevoked, runtimeSummary);
  }

  private memoryDeletionAuditResult(cause: unknown): ConsoleAdminAuditResult {
    return cause instanceof DatabaseMemoryLegacyPermissionError ? 'rejected' : 'failed';
  }

  private buildDeletionResult(
    userId: string,
    occurredAt: Date,
    deletion: PrincipalDeletionOutcome,
    browserSessionsRevoked: number,
    oauthGrantsRevoked: number,
    runtimeSummary: AccountRuntimeTerminationSummary,
  ): ConsoleHandlerResult {
    const runtimeFailed = runtimeSummary.timedOut > 0 || runtimeSummary.failed > 0;
    const body: AccountDeletionDto = serializeAccountDeletion({
      userId,
      outcome: deletion.outcome,
      deletedAt: occurredAt,
      revocationSummary: {
        browser_sessions_revoked: browserSessionsRevoked,
        mcp_oauth_grants_revoked: oauthGrantsRevoked,
        mcp_sessions_terminated: runtimeSummary.terminated + runtimeSummary.alreadyAbsent,
        mcp_sessions_termination_requested: runtimeSummary.requested,
        mcp_sessions_termination_acknowledged: runtimeSummary.acknowledged,
        mcp_sessions_termination_failed: runtimeSummary.failed,
        mcp_sessions_termination_timed_out: runtimeSummary.timedOut,
        authz_version_bumped: deletion.outcome === 'anonymized',
        new_authz_version: deletion.authzVersion ?? undefined,
      },
    });
    return { status: runtimeFailed ? 503 : 200, body };
  }

  private async terminateRuntimeSessions(
    userId: string,
    actorUserId: string,
  ): Promise<AccountRuntimeTerminationSummary> {
    if (!this.options.runtimeTerminationService) return emptyRuntimeTerminationSummary();
    try {
      return await this.options.runtimeTerminationService.terminatePrincipalSessions({
        userId,
        requestedByUserId: actorUserId,
        reason: 'credential_revoked',
      });
    } catch {
      return { ...emptyRuntimeTerminationSummary(), failed: 1 };
    }
  }

  private async prepareIntegrationCredentialDeletion(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition,
    userId: string,
  ): Promise<{ readonly blockedResult: ConsoleHandlerResult | null; readonly overrideApplied: boolean }> {
    const store = this.options.integrationStore;
    if (!store || !await store.hasBlockingCredentialMaterial(userId)) {
      return { blockedResult: null, overrideApplied: false };
    }
    const abandoned = requestsIntegrationCredentialCleanupOverride(req)
      ? await store.abandonCredentialCleanupForUser({ userId })
      : [];
    const overrideApplied = abandoned.length > 0;
    if (!await store.hasBlockingCredentialMaterial(userId)) {
      return { blockedResult: null, overrideApplied };
    }
    await this.writeAttemptAudit(
      req,
      route,
      'rejected',
      'integration_credential_cleanup_pending',
      userId,
      cleanupOverrideAuditArgs(overrideApplied),
    );
    return {
      blockedResult: problem(
        409,
        'integration_credential_cleanup_pending',
        'Conflict',
        'Provider credentials must be disconnected and remotely revoked before deleting this account.',
      ),
      overrideApplied,
    };
  }

  private async writeAttemptAudit(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition,
    result: ConsoleAdminAuditResult,
    errorCode: string | null,
    targetUserId: string,
    argsRedacted: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    await this.options.transactionRunner.run(tx => tx.writeAdminAuditEvent(buildDeletionAuditEvent({
      route,
      req,
      result,
      errorCode,
      occurredAt: this.now(),
      targetUserId,
      resourceId: targetUserId,
      argsRedacted: { operation: 'delete', ...argsRedacted },
      resultDetailRedacted: null,
    })));
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function requestsIntegrationCredentialCleanupOverride(req: ConsoleRequest): boolean {
  return req.body.integration_credential_cleanup_override === INTEGRATION_CREDENTIAL_CLEANUP_OVERRIDE;
}

function cleanupOverrideAuditArgs(applied: boolean): Readonly<Record<string, unknown>> {
  return applied ? { integrationCredentialCleanupOverride: true } : {};
}

interface DeletionAuditEventInput {
  readonly route: ConsoleRouteDefinition;
  readonly req: ConsoleRequest;
  readonly result: ConsoleAdminAuditResult;
  readonly errorCode: string | null;
  readonly occurredAt: Date;
  readonly targetUserId: string | null;
  readonly resourceId: string;
  readonly argsRedacted: Readonly<Record<string, unknown>>;
  readonly resultDetailRedacted: Readonly<Record<string, unknown>> | null;
}

function buildDeletionAuditEvent(input: DeletionAuditEventInput) {
  const { route, req, result, errorCode, occurredAt, targetUserId, resourceId, argsRedacted, resultDetailRedacted } = input;
  return buildConsoleAdminAuditEvent(route, route.auditOperation ?? '', req, result, errorCode, occurredAt, {
    resourceKind: 'account_principal',
    resourceId,
    targetUserId,
    argsRedacted,
    resultDetailRedacted,
  });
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

class PrincipalVanishedError extends Error {
  constructor() {
    super('user principal disappeared during deletion');
    this.name = 'PrincipalVanishedError';
  }
}
