import { logger } from '../../../utils/logger.js';
import type { BillingSubscriptionCancellationHook } from '../../../billing/BillingBootstrap.js';
import type { DatabaseMemoryAccountDeletionBoundary } from '../../../storage/DatabaseMemoryAccountDeletionBoundary.js';
import { DatabaseMemoryLegacyPermissionError } from '../../../storage/DatabaseMemoryLegacyMutationGuard.js';
import type { ConsoleAdminAuditResult } from '../../audit/IAdminAuditWriter.js';
import { buildConsoleAdminAuditEvent } from '../../middleware/ConsoleAdminAudit.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandlerResult, ConsoleRequest, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../services/oauth/IConsoleOAuthGrantRevocationService.js';
import type { IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';
import {
  WouldOrphanAccountsAdminError,
  type IConsoleAccountAdminStore,
  type PrincipalDeletionOutcome,
} from '../../stores/IConsoleAccountAdminStore.js';
import type { IUserIntegrationStore } from '../../stores/IUserIntegrationStore.js';
import type {
  AccountAdminMutationTransactionContext,
  IAccountAdminMutationTransactionRunner,
} from './AccountAdminMutationTransaction.js';
import { serializeAccountDeletion, type AccountDeletionDto } from './AccountAdminDtos.js';
import {
  emptyRuntimeTerminationSummary,
  runtimeTerminationErrorCode,
  type AccountAdminRuntimeTerminationService,
  type AccountRuntimeTerminationSummary,
} from './AccountAdminRuntimeTerminationService.js';

const INTEGRATION_CREDENTIAL_CLEANUP_OVERRIDE = 'abandon_unrevoked_provider_credentials';

/** Who is deleting the account: an administrator (any other user) or the user themself. */
export type AccountDeletionMode = 'admin' | 'self';

/** Billing guarantees for account deletion (single owner: the #3396 Billing DI core). */
export interface AccountDeletionBillingOptions {
  /**
   * Hosted billing is enabled. Deletion then fails closed (503) when no
   * cancellation hook is wired, instead of silently treating it as "0 canceled".
   */
  readonly required: boolean;
  /** `BillingSubscriptionCancellationHook` registered by `BillingServiceRegistrar`. */
  readonly cancellationHook?: BillingSubscriptionCancellationHook | null;
  /**
   * Optional immediate drain of the billing cleanup worker. Runs only AFTER the deletion
   * transaction commits; the cancellation job itself is enqueued atomically inside that
   * transaction, so eventual Stripe cancellation never depends on this call succeeding.
   */
  readonly drainCleanup?: (() => Promise<unknown>) | null;
}

export interface AccountAdminDeletionServiceOptions {
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly memoryDeletionBoundary?: DatabaseMemoryAccountDeletionBoundary;
  readonly sessionStore: IConsoleSessionStore;
  readonly oauthGrantRevocationService: IOAuthGrantRevocationService | null;
  readonly transactionRunner: IAccountAdminMutationTransactionRunner;
  readonly runtimeTerminationService?: Pick<AccountAdminRuntimeTerminationService, 'terminatePrincipalSessions'> | null;
  readonly integrationStore?: IUserIntegrationStore | null;
  readonly billing?: AccountDeletionBillingOptions;
  /** Revokes the user's `dhk_` hook credentials before the identity is removed. */
  readonly revokeHookCredentials?: ((userId: string, revokedAt: Date) => Promise<number>) | null;
  readonly now?: () => Date;
}

export interface AccountDeletionExecution {
  readonly userId: string;
  readonly occurredAt: Date;
  readonly outcome: PrincipalDeletionOutcome;
  readonly browserSessionsRevoked: number;
  readonly oauthGrantsRevoked: number;
  readonly hookCredentialsRevoked: number;
  readonly runtimeSummary: AccountRuntimeTerminationSummary;
}

export type AccountDeletionResult =
  | { readonly ok: true; readonly execution: AccountDeletionExecution }
  | { readonly ok: false; readonly blockedResult: ConsoleHandlerResult };

/**
 * Single account-deletion pipeline shared by administrator deletion (`mode: 'admin'`) and
 * self-serve deletion (`mode: 'self'`, via a thin facade). The account is always fully
 * removed (login records, factors, roles, sessions, OAuth grants); the `users` row is then
 * either hard-deleted or — when an audit/authorship RESTRICT reference forbids that —
 * scrubbed to a PII-free tombstone that anchors the tamper-evident audit chain.
 *
 * Ordering guarantees (identical for both modes):
 * 1. Every refusal (principal, last-admin, billing wiring, memory boundary, integration
 *    credential cleanup) happens before any irreversible side effect.
 * 2. Credentials and runtime sessions are revoked before the identity is removed.
 * 3. The database transaction atomically deletes the account, enqueues the Stripe
 *    cancellation job (`billing_cleanup_jobs`), appends the invalidation event, and
 *    writes the audit record. Stripe is NEVER contacted before this commit, so a
 *    rolled-back or failed deletion can never cancel a live subscription.
 * 4. After commit, an optional immediate cleanup drain is best-effort only.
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

  /** Administrator deletion of another principal (`DELETE /api/v1/admin/accounts/users/:user_id`). */
  async deletePrincipal(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition,
    userId: string,
  ): Promise<ConsoleHandlerResult> {
    const result = await this.execute(req, route, userId, 'admin');
    if (!result.ok) return result.blockedResult;
    return this.buildAdminDeletionResult(result.execution);
  }

  /**
   * Runs the full deletion pipeline and returns the raw execution summary so callers
   * (admin handler, self-serve facade) only differ in how they render the response.
   */
  async execute(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition | null,
    userId: string,
    mode: AccountDeletionMode,
  ): Promise<AccountDeletionResult> {
    const actor = requireConsoleAuthentication(req);
    const baseContext: PrincipalDeletionContext = {
      req,
      route,
      mode,
      userId,
      actorUserId: actor.userId,
      occurredAt: this.now(),
      cleanupOverrideApplied: false,
    };

    const precondition = await this.validateDeletionPreconditions(baseContext);
    if (!precondition.ok) return precondition;

    const memoryBoundaryError = await this.checkMemoryDeletionBoundary(baseContext);
    if (memoryBoundaryError) return { ok: false, blockedResult: memoryBoundaryError };

    const cleanupPreparation = await this.prepareIntegrationCredentialDeletion(baseContext);
    if (cleanupPreparation.blockedResult) return { ok: false, blockedResult: cleanupPreparation.blockedResult };
    const context: PrincipalDeletionContext = {
      ...baseContext,
      cleanupOverrideApplied: cleanupPreparation.overrideApplied,
    };

    const revocation = await this.revokePrincipalCredentials(context, precondition.oauthGrantRevocationService);
    if (!revocation.ok) return revocation;

    const runtimeBlock = await this.refuseOnRuntimeTerminationFailure(context, revocation.runtimeSummary);
    if (runtimeBlock) return { ok: false, blockedResult: runtimeBlock };

    // Hook credentials are revoked only AFTER runtime termination has been accepted, so a 503
    // acknowledgement timeout never needlessly revokes them while leaving the account alive.
    const hooks = await this.revokeHookCredentials(context);
    if (!hooks.ok) return hooks;
    const summary: RevocationSummary = { ...revocation, hookCredentialsRevoked: hooks.revoked };

    const deletion = await this.executeDeletionTransaction(context, summary);
    if (!deletion.ok) return deletion;

    this.drainBillingCleanup();
    return {
      ok: true,
      execution: {
        userId,
        occurredAt: context.occurredAt,
        outcome: deletion.outcome,
        browserSessionsRevoked: revocation.browserSessionsRevoked,
        oauthGrantsRevoked: revocation.oauthGrantsRevoked,
        hookCredentialsRevoked: summary.hookCredentialsRevoked,
        runtimeSummary: revocation.runtimeSummary,
      },
    };
  }

  private async validateDeletionPreconditions(
    context: PrincipalDeletionContext,
  ): Promise<
    | { readonly ok: true; readonly oauthGrantRevocationService: IOAuthGrantRevocationService }
    | { readonly ok: false; readonly blockedResult: ConsoleHandlerResult }
  > {
    const { userId, actorUserId, mode } = context;
    const before = await this.options.accountAdminStore.findPrincipal(userId);
    if (!before) {
      await this.writeAttemptAudit(context, 'failed', 'not_found', {});
      return { ok: false, blockedResult: problem(404, 'not_found', 'Not found', 'User principal was not found.') };
    }
    if (mode === 'admin' && userId === actorUserId) {
      await this.writeAttemptAudit(context, 'rejected', 'cannot_delete_self', {});
      return {
        ok: false,
        blockedResult: problem(422, 'cannot_delete_self', 'Validation failed', 'You cannot delete the account you are signed in as.'),
      };
    }
    if (mode === 'self' && before.disabledAt) {
      await this.writeAttemptAudit(context, 'rejected', 'principal_disabled', {});
      return { ok: false, blockedResult: problem(403, 'principal_disabled', 'Forbidden', 'User principal is disabled.') };
    }
    const wiringFailure = await this.checkServiceWiring(context);
    if (wiringFailure) return { ok: false, blockedResult: wiringFailure.blockedResult };
    const targetIsAccountsAdmin = before.roles.includes('admin') || before.roles.includes('account_admin');
    if (targetIsAccountsAdmin && await this.options.accountAdminStore.countEnabledAccountsAdmins() <= 1) {
      return { ok: false, blockedResult: await this.orphanedAdminRefusal(context) };
    }
    return { ok: true, oauthGrantRevocationService: this.options.oauthGrantRevocationService! };
  }

  /** Refuses deletion when a required collaborator (OAuth revocation, billing cancellation) is not wired. */
  private async checkServiceWiring(
    context: PrincipalDeletionContext,
  ): Promise<{ readonly blockedResult: ConsoleHandlerResult } | null> {
    if (!this.options.oauthGrantRevocationService) {
      await this.writeAttemptAudit(context, 'failed', 'service_unavailable', { dependency: 'oauth_grant_revocation' });
      return {
        blockedResult: problem(503, 'service_unavailable', 'Service unavailable', 'OAuth grant revocation service is unavailable.'),
      };
    }
    const billing = this.options.billing;
    if (billing?.required && !billing.cancellationHook) {
      // Fail closed: with hosted billing enabled, a missing cancellation hook must never be
      // read as "0 subscriptions canceled" — that could orphan a paying Stripe subscription.
      await this.writeAttemptAudit(context, 'failed', 'billing_cancellation_unavailable', { dependency: 'billing_cancellation' });
      return {
        blockedResult: problem(
          503,
          'billing_cancellation_unavailable',
          'Service unavailable',
          'Billing is enabled but subscription cancellation is unavailable, so the account was not deleted.',
        ),
      };
    }
    return null;
  }

  private async orphanedAdminRefusal(context: PrincipalDeletionContext): Promise<ConsoleHandlerResult> {
    await this.writeAttemptAudit(context, 'rejected', 'would_orphan_accounts_admin', {});
    return problem(
      422,
      'would_orphan_accounts_admin',
      'Validation failed',
      context.mode === 'self'
        ? 'Deleting this account would leave zero enabled account administrators.'
        : 'Deleting this principal would leave zero enabled account administrators.',
    );
  }

  private async checkMemoryDeletionBoundary(context: PrincipalDeletionContext): Promise<ConsoleHandlerResult | null> {
    try {
      await this.options.memoryDeletionBoundary?.checkBeforeAuthMutation(context.userId);
      return null;
    } catch (cause) {
      // A failed refusal audit must not replace the original check/transport cause.
      try {
        await this.writeAttemptAudit(context, this.memoryDeletionAuditResult(cause), 'memory_deletion_unavailable', {});
      } catch {
        throw cause;
      }
      if (!(cause instanceof DatabaseMemoryLegacyPermissionError)) throw cause;
      return memoryDeletionUnavailable();
    }
  }

  private async revokePrincipalCredentials(
    context: PrincipalDeletionContext,
    oauthGrantRevocationService: IOAuthGrantRevocationService,
  ): Promise<
    | {
        readonly ok: true;
        readonly browserSessionsRevoked: number;
        readonly oauthGrantsRevoked: number;
        readonly runtimeSummary: AccountRuntimeTerminationSummary;
      }
    | { readonly ok: false; readonly blockedResult: ConsoleHandlerResult }
  > {
    // Revoke sessions/grants/runtime BEFORE removing the identity: grant
    // revocation resolves the user's auth_accounts subjects, which the delete
    // then removes. A failure here aborts before any destructive write.
    try {
      const browserSessionsRevoked = await this.options.sessionStore.revokeForUser(context.userId, context.occurredAt);
      const oauthSummary = await oauthGrantRevocationService.revokePrincipalGrants({
        userId: context.userId,
        revokedAt: context.occurredAt,
      });
      const runtimeSummary = await this.terminateRuntimeSessions(context);
      return {
        ok: true,
        browserSessionsRevoked,
        oauthGrantsRevoked: oauthSummary.oauthGrantFamiliesRevoked,
        runtimeSummary,
      };
    } catch {
      await this.writeAttemptAudit(context, 'failed', 'service_unavailable', {
        phase: 'pre_delete_revocation',
        ...cleanupOverrideAuditArgs(context.cleanupOverrideApplied),
      });
      return {
        ok: false,
        blockedResult: problem(503, 'service_unavailable', 'Service unavailable', 'Credential revocation failed before the account was removed.'),
      };
    }
  }

  private async revokeHookCredentials(
    context: PrincipalDeletionContext,
  ): Promise<
    | { readonly ok: true; readonly revoked: number }
    | { readonly ok: false; readonly blockedResult: ConsoleHandlerResult }
  > {
    try {
      const revoked = await this.options.revokeHookCredentials?.(context.userId, context.occurredAt) ?? 0;
      return { ok: true, revoked };
    } catch {
      await this.writeAttemptAudit(context, 'failed', 'service_unavailable', { phase: 'pre_delete_hook_revocation' });
      return {
        ok: false,
        blockedResult: problem(503, 'service_unavailable', 'Service unavailable', 'Hook credential revocation failed before the account was removed.'),
      };
    }
  }

  /**
   * Self-serve deletion fails closed when an active MCP runtime did not acknowledge termination,
   * so runtime presence stays discoverable and no active runtime work survives a reported
   * success. Administrator deletion proceeds and reports the incomplete termination (503) after.
   */
  private async refuseOnRuntimeTerminationFailure(
    context: PrincipalDeletionContext,
    summary: AccountRuntimeTerminationSummary,
  ): Promise<ConsoleHandlerResult | null> {
    if (context.mode !== 'self') return null;
    const errorCode = runtimeTerminationErrorCode(summary);
    if (!errorCode) return null;
    await this.writeAttemptAudit(context, 'failed', errorCode, {
      runtimeSessionsRequested: summary.requested,
      runtimeSessionsAcknowledged: summary.acknowledged,
      runtimeSessionsTerminated: summary.terminated + summary.alreadyAbsent,
      runtimeSessionsFailed: summary.failed,
      runtimeSessionsTimedOut: summary.timedOut,
    });
    const detail = errorCode === 'runtime_termination_ack_timeout'
      ? 'Active MCP runtime sessions did not acknowledge termination in time. Your account was not deleted; please retry or contact support.'
      : 'Could not terminate active MCP runtime sessions. Your account was not deleted; please retry or contact support.';
    return problem(503, errorCode, 'Service unavailable', detail);
  }

  private async executeDeletionTransaction(
    context: PrincipalDeletionContext,
    revocation: RevocationSummary,
  ): Promise<
    | { readonly ok: true; readonly outcome: PrincipalDeletionOutcome }
    | { readonly ok: false; readonly blockedResult: ConsoleHandlerResult }
  > {
    const { userId, actorUserId, occurredAt, mode } = context;
    try {
      const outcome = await this.options.transactionRunner.run(async tx => {
        const result = await tx.deletePrincipal({
          userId,
          deletedByUserId: actorUserId,
          deletedAt: occurredAt,
          // GDPR Art. 17: self-serve erasure retains no plaintext allowlist deny tombstones.
          createAllowlistDenyTombstone: mode === 'admin',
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
            reason: mode === 'self' ? 'self_account_deleted' : 'account_admin_principal_deleted',
            payload: { revokedGrants: true, authzVersionBumped: true },
            createdAt: occurredAt,
            createdByUserId: actorUserId,
          });
        }
        await this.writeApprovedAudit(tx, context, result, revocation);
        return result;
      });
      return { ok: true, outcome };
    } catch (error) {
      const refusal = await this.mapTransactionFailure(context, error);
      if (refusal) return { ok: false, blockedResult: refusal };
      throw error;
    }
  }

  private async mapTransactionFailure(
    context: PrincipalDeletionContext,
    error: unknown,
  ): Promise<ConsoleHandlerResult | null> {
    if (error instanceof PrincipalVanishedError) {
      await this.writeAttemptAudit(context, 'failed', 'not_found', {});
      return problem(404, 'not_found', 'Not found', 'User principal was not found.');
    }
    if (error instanceof WouldOrphanAccountsAdminError) {
      return this.orphanedAdminRefusal(context);
    }
    if (error instanceof DatabaseMemoryLegacyPermissionError) {
      await this.writeAttemptAudit(context, 'rejected', 'memory_deletion_unavailable', {});
      return memoryDeletionUnavailable();
    }
    return null;
  }

  private async writeApprovedAudit(
    tx: AccountAdminMutationTransactionContext,
    context: PrincipalDeletionContext,
    result: PrincipalDeletionOutcome,
    revocation: RevocationSummary,
  ): Promise<void> {
    const { route, req, userId, actorUserId, occurredAt, cleanupOverrideApplied, mode } = context;
    if (mode === 'self' || !route) {
      await tx.writeSecurityAuditEvent({
        eventType: 'account.self_deleted',
        actorId: actorUserId,
        targetId: userId,
        metadata: {
          correlationId: req.consoleContext?.correlationId ?? null,
          outcome: result.outcome,
          browserSessionsRevoked: revocation.browserSessionsRevoked,
          oauthGrantsRevoked: revocation.oauthGrantsRevoked,
          hookCredentialsRevoked: revocation.hookCredentialsRevoked,
          mcpSessionsTerminated: revocation.runtimeSummary.terminated + revocation.runtimeSummary.alreadyAbsent,
          runtimeSessionsRequested: revocation.runtimeSummary.requested,
          runtimeSessionsAcknowledged: revocation.runtimeSummary.acknowledged,
          deletedAt: occurredAt.toISOString(),
        },
        occurredAt: occurredAt.getTime(),
      });
      return;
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
  }

  /**
   * Fire-and-forget: the cancellation job was already enqueued atomically in the deletion transaction,
   * so Stripe API latency (or failure) must never block or fail the committed delete response.
   * `BillingCleanupScheduler` retries the persisted job regardless of this nudge.
   */
  private drainBillingCleanup(): void {
    const drain = this.options.billing?.drainCleanup;
    if (!drain) return;
    const report = (error: unknown): void => {
      logger.warn('[AccountDeletion] post-commit billing cleanup drain failed; the persisted job will be retried', {
        error: error instanceof Error ? error.message : String(error),
      });
    };
    try {
      void drain().catch(report);
    } catch (error) {
      report(error);
    }
  }

  private memoryDeletionAuditResult(cause: unknown): ConsoleAdminAuditResult {
    return cause instanceof DatabaseMemoryLegacyPermissionError ? 'rejected' : 'failed';
  }

  private buildAdminDeletionResult(execution: AccountDeletionExecution): ConsoleHandlerResult {
    const { runtimeSummary, outcome } = execution;
    const runtimeFailed = runtimeSummary.timedOut > 0 || runtimeSummary.failed > 0;
    const body: AccountDeletionDto = serializeAccountDeletion({
      userId: execution.userId,
      outcome: outcome.outcome,
      deletedAt: execution.occurredAt,
      revocationSummary: {
        browser_sessions_revoked: execution.browserSessionsRevoked,
        mcp_oauth_grants_revoked: execution.oauthGrantsRevoked,
        mcp_sessions_terminated: runtimeSummary.terminated + runtimeSummary.alreadyAbsent,
        mcp_sessions_termination_requested: runtimeSummary.requested,
        mcp_sessions_termination_acknowledged: runtimeSummary.acknowledged,
        mcp_sessions_termination_failed: runtimeSummary.failed,
        mcp_sessions_termination_timed_out: runtimeSummary.timedOut,
        authz_version_bumped: outcome.outcome === 'anonymized',
        new_authz_version: outcome.authzVersion ?? undefined,
      },
    });
    return { status: runtimeFailed ? 503 : 200, body };
  }

  private async terminateRuntimeSessions(context: PrincipalDeletionContext): Promise<AccountRuntimeTerminationSummary> {
    if (!this.options.runtimeTerminationService) return emptyRuntimeTerminationSummary();
    try {
      return await this.options.runtimeTerminationService.terminatePrincipalSessions({
        userId: context.userId,
        requestedByUserId: context.actorUserId,
        requestedByKind: context.mode === 'self' ? 'self' : undefined,
        reason: 'credential_revoked',
      });
    } catch {
      return { ...emptyRuntimeTerminationSummary(), failed: 1 };
    }
  }

  private async prepareIntegrationCredentialDeletion(
    context: PrincipalDeletionContext,
  ): Promise<{ readonly blockedResult: ConsoleHandlerResult | null; readonly overrideApplied: boolean }> {
    const { userId, req, mode } = context;
    const store = this.options.integrationStore;
    if (!store || !await store.hasBlockingCredentialMaterial(userId)) {
      return { blockedResult: null, overrideApplied: false };
    }
    // Only an administrator can knowingly abandon provider credentials; self-serve never can.
    const abandoned = mode === 'admin' && requestsIntegrationCredentialCleanupOverride(req)
      ? await store.abandonCredentialCleanupForUser({ userId })
      : [];
    const overrideApplied = abandoned.length > 0;
    if (!await store.hasBlockingCredentialMaterial(userId)) {
      return { blockedResult: null, overrideApplied };
    }
    await this.writeAttemptAudit(
      context,
      'rejected',
      'integration_credential_cleanup_pending',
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
    context: PrincipalDeletionContext,
    result: ConsoleAdminAuditResult,
    errorCode: string | null,
    argsRedacted: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const { route, req, userId, mode } = context;
    if (mode === 'self' || !route) {
      // A refusal audit must never mask the self-serve refusal itself.
      try {
        await this.options.transactionRunner.run(tx => tx.writeSecurityAuditEvent({
          eventType: result === 'failed' ? 'account.self_delete_failed' : 'account.self_delete_rejected',
          actorId: userId,
          targetId: userId,
          metadata: {
            correlationId: req.consoleContext?.correlationId ?? null,
            reason: errorCode,
            ...argsRedacted,
          },
          occurredAt: this.now().getTime(),
        }));
      } catch {
        // best effort for self-serve refusals
      }
      return;
    }
    await this.options.transactionRunner.run(tx => tx.writeAdminAuditEvent(buildDeletionAuditEvent({
      route,
      req,
      result,
      errorCode,
      occurredAt: this.now(),
      targetUserId: userId,
      resourceId: userId,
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

function memoryDeletionUnavailable(): ConsoleHandlerResult {
  return problem(409, 'memory_deletion_unavailable', 'Conflict', 'Account deletion is unavailable for this memory storage mode.');
}

interface PrincipalDeletionContext {
  readonly req: ConsoleRequest;
  /** Null only for self-serve deletion, which has no admin route/audit operation. */
  readonly route: ConsoleRouteDefinition | null;
  readonly mode: AccountDeletionMode;
  readonly userId: string;
  readonly actorUserId: string;
  readonly occurredAt: Date;
  readonly cleanupOverrideApplied: boolean;
}

interface RevocationSummary {
  readonly browserSessionsRevoked: number;
  readonly oauthGrantsRevoked: number;
  readonly hookCredentialsRevoked: number;
  readonly runtimeSummary: AccountRuntimeTerminationSummary;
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
