import { env } from '../../../config/env.js';
import type { ConsoleAdminAuditEvent, ConsoleAdminAuditResult } from '../../audit/IAdminAuditWriter.js';
import { buildConsoleAdminAuditEvent } from '../../middleware/ConsoleAdminAudit.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandlerResult, ConsoleRequest, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import { isUuid } from '../../stores/ConsoleStoreValidation.js';
import type { IConsoleAccountAdminStore, IdentityLinkInput, IdentityLinkOutcome } from '../../stores/IConsoleAccountAdminStore.js';
import type { IAccountAdminMutationTransactionRunner } from './AccountAdminMutationTransaction.js';
import {
  serializeAccountIdentityList,
  serializeAccountIdentityMutation,
} from './AccountAdminIdentityDtos.js';

export interface AccountAdminIdentityServiceOptions {
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly transactionRunner: IAccountAdminMutationTransactionRunner;
  readonly now?: () => Date;
}

/**
 * Manage the many-logins-to-one-account mapping (`auth_accounts.user_id`):
 * list a user's linked provider logins, attach an unlinked login, or detach
 * one. This is the human-visible "4 machines, one identity" surface.
 */
export class AccountAdminIdentityService {
  constructor(private readonly options: AccountAdminIdentityServiceOptions) {}

  async listIdentities(userId: string): Promise<ConsoleHandlerResult> {
    const principal = await this.options.accountAdminStore.findPrincipal(userId);
    if (!principal) return problem(404, 'not_found', 'Not found', 'User principal was not found.');
    const identities = await this.options.accountAdminStore.listLinkedIdentities(userId);
    return { status: 200, body: serializeAccountIdentityList(userId, identities) };
  }

  async linkIdentity(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition,
    userId: string,
  ): Promise<ConsoleHandlerResult> {
    requireConsoleAuthentication(req);
    const sub = readSub(req.body);
    if (!sub) {
      return problem(400, 'invalid_request', 'Invalid request', 'sub is required.');
    }

    if (!isUuid(userId)) return problem(400, 'invalid_request', 'Invalid request', 'A valid user ID is required.');

    const input = { userId: userId.toLowerCase(), sub, linkedAt: this.now() };
    const outcome = await this.options.transactionRunner.run(async tx => {
      const decision = await tx.linkIdentity(input);
      await tx.writeAdminAuditEvent(buildLinkAuditEvent(req, route, input, decision));
      return decision;
    });
    return linkResponse(outcome);
  }

  async unlinkIdentity(
    req: ConsoleRequest,
    route: ConsoleRouteDefinition,
    userId: string,
  ): Promise<ConsoleHandlerResult> {
    requireConsoleAuthentication(req);
    const sub = readSub(req.body);
    if (!sub) {
      return problem(400, 'invalid_request', 'Invalid request', 'sub is required.');
    }

    const occurredAt = this.now();
    const outcome = await this.options.transactionRunner.run(async tx => {
      // A policy rejection is a committed audit outcome, not a database error.
      const decision = await tx.unlinkIdentity({ userId, sub, unlinkedAt: occurredAt })
        .then(unlinkOutcome, (error: unknown) => {
          if (error instanceof LastUsableLoginError) {
            return { result: 'rejected', errorCode: 'cannot_unlink_last_identity', provider: error.provider } as const;
          }
          throw error;
        });
      await tx.writeAdminAuditEvent(buildIdentityAuditEvent({
        route, req, occurredAt, sub,
        // A missing principal cannot be referenced by the audit foreign key.
        userId: decision.result === 'failed' ? null : userId,
        result: decision.result,
        errorCode: decision.errorCode,
        argsRedacted: { operation: 'unlink', provider: decision.provider, userId, sub },
        resultDetailRedacted: { unlinked: decision.result === 'approved' },
      }));
      return decision;
    });
    if (outcome.result === 'rejected') {
      return problem(422, outcome.errorCode, 'Validation failed', 'You cannot unlink the last usable login on an account.');
    }
    if (outcome.result === 'failed') {
      return problem(404, outcome.errorCode, 'Not found', 'That login is not linked to this account.');
    }
    return { status: 200, body: serializeAccountIdentityMutation(userId, sub, false) };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

interface LinkPresentation {
  status: number;
  code: string | null;
  result: ConsoleAdminAuditResult;
}

const LINK_PRESENTATION = {
  linked: { status: 200, code: null, result: 'approved' },
  principal_missing: { status: 404, code: 'not_found', result: 'failed' },
  identity_missing: { status: 404, code: 'not_found', result: 'failed' },
  already_linked: { status: 409, code: 'already_linked', result: 'conflict' },
  linked_elsewhere: { status: 409, code: 'linked_elsewhere', result: 'conflict' },
  policy_denied: { status: 422, code: 'identity_link_not_allowed', result: 'rejected' },
  link_conflict: { status: 409, code: 'link_conflict', result: 'conflict' },
} satisfies Record<IdentityLinkOutcome['kind'], LinkPresentation>;

function linkResponse(outcome: IdentityLinkOutcome): ConsoleHandlerResult {
  if (outcome.kind === 'linked') {
    return {
      status: LINK_PRESENTATION.linked.status,
      body: serializeAccountIdentityMutation(outcome.linkedUserId, outcome.sub, true),
    };
  }
  const { status, code } = LINK_PRESENTATION[outcome.kind];
  switch (outcome.kind) {
    case 'principal_missing':
    case 'identity_missing':
      return problem(status, code, 'Not found', 'The account or login was not found.');
    case 'already_linked':
      return problem(status, code, 'Conflict', 'That login is already linked to this account.');
    case 'linked_elsewhere':
      return problem(status, code, 'Conflict', 'That login is linked to another account. Unlink it there first.');
    case 'policy_denied':
      return problem(status, code, 'Validation failed', 'This login cannot be linked.');
    case 'link_conflict':
      return problem(status, code, 'Conflict', 'The login changed. Refresh and retry.');
  }
}

function buildLinkAuditEvent(
  req: ConsoleRequest, route: ConsoleRouteDefinition, input: IdentityLinkInput, outcome: IdentityLinkOutcome,
): ConsoleAdminAuditEvent {
  const linked = outcome.kind === 'linked';
  return buildConsoleAdminAuditEvent(
    route, 'accounts.identities.link', req, LINK_PRESENTATION[outcome.kind].result,
    linked ? null : outcome.kind, input.linkedAt, {
      resourceKind: 'account_identity',
      resourceId: null,
      targetUserId: outcome.kind === 'principal_missing' ? null : input.userId,
      argsRedacted: { operation: 'link' },
      resultDetailRedacted: { linked },
    },
  );
}

function unlinkOutcome(identity: { sub: string; provider?: string } | null) {
  if (!identity) {
    return { result: 'failed', errorCode: 'not_found', provider: null } as const;
  }
  return { result: 'approved', errorCode: null, provider: identity.provider ?? null } as const;
}

class LastUsableLoginError extends Error {
  constructor(readonly provider: string) {
    super('Cannot unlink the last usable login');
  }
}

interface LoginMethod {
  readonly sub: string;
  readonly provider: string;
  readonly hasPassword?: boolean;
  readonly allowed?: boolean;
}

function usableLogin(identity: LoginMethod): boolean {
  if (!env.DOLLHOUSE_AUTH_ENABLED || env.DOLLHOUSE_AUTH_PROVIDER !== 'embedded' || identity.allowed === false) {
    return false;
  }
  const enabled = env.DOLLHOUSE_AUTH_METHODS ?? [];
  switch (identity.provider) {
    case 'local':
      return identity.hasPassword === true && enabled.includes('local-password');
    case 'google':
    case 'microsoft':
    case 'apple':
    case 'github':
    case 'magic-link':
      return enabled.includes(identity.provider);
    default:
      return false;
  }
}

/** Both stores call this on a stable, principal-scoped snapshot immediately before detaching. */
export function checkIdentityUnlink(identities: readonly LoginMethod[], sub: string): LoginMethod | undefined {
  const target = identities.find(identity => identity.sub === sub);
  if (target && !identities.some(identity => identity.sub !== sub && usableLogin(identity))) {
    throw new LastUsableLoginError(target.provider);
  }
  return target;
}

interface IdentityAuditEventInput {
  readonly route: ConsoleRouteDefinition;
  readonly req: ConsoleRequest;
  readonly result: ConsoleAdminAuditResult;
  readonly errorCode: string | null;
  readonly occurredAt: Date;
  readonly userId: string | null;
  readonly sub: string;
  readonly argsRedacted: Readonly<Record<string, unknown>>;
  readonly resultDetailRedacted: Readonly<Record<string, unknown>> | null;
}

function buildIdentityAuditEvent(input: IdentityAuditEventInput) {
  const { route, req, result, errorCode, occurredAt, userId, sub, argsRedacted, resultDetailRedacted } = input;
  return buildConsoleAdminAuditEvent(route, route.auditOperation ?? '', req, result, errorCode, occurredAt, {
    resourceKind: 'account_identity',
    resourceId: sub,
    targetUserId: userId,
    argsRedacted,
    resultDetailRedacted,
  });
}

function readSub(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>).sub;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 320 ? trimmed : null;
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
