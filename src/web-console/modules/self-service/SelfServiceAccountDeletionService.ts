import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import {
  CONSOLE_CSRF_COOKIE,
  CONSOLE_LOGIN_STATE_COOKIE,
  CONSOLE_SESSION_COOKIE,
} from '../../middleware/ConsoleCookies.js';
import type { ConsoleHandlerResult, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import type { HookStore } from '../hooks/HookTypes.js';
import type { AccountAdminDeletionService } from '../account-admin/AccountAdminDeletionService.js';
import type { SelfDeletionReauthGuard } from './SelfServiceDeletionReauth.js';
import { serializeSelfAccountDeletion } from './SelfServiceDtos.js';

export const SELF_DELETE_CONFIRMATION_VALUE = 'DELETE';

export type RevokeHookCredentialsHook = (
  userId: string,
  revokedAt: Date,
) => Promise<number>;

export interface SelfServiceAccountDeletionServiceOptions {
  /** The single shared deletion pipeline (`mode: 'self'`); no second copy of the logic lives here. */
  readonly deletionService: Pick<AccountAdminDeletionService, 'execute'>;
  readonly reauthGuard: Pick<SelfDeletionReauthGuard, 'check'>;
  /** Hosted billing is enabled, so Stripe cancellation was queued atomically with the deletion. */
  readonly billingCancellationScheduled?: boolean;
}

/**
 * Thin self-serve facade over the shared account-deletion pipeline
 * (`POST /api/v1/me/account/delete`). It owns only what is specific to self-service:
 * the typed `{ confirm: "DELETE" }` confirmation, the re-authentication gate, and the
 * response (DTO + cookie clearing). Everything destructive runs in `AccountAdminDeletionService`
 * with `mode: 'self'` so self-delete inherits every admin-path guarantee.
 */
export class SelfServiceAccountDeletionService {
  constructor(private readonly options: SelfServiceAccountDeletionServiceOptions) {}

  async deleteAccount(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);

    if (!hasValidConfirmation(req.body)) {
      return problem(
        400,
        'confirmation_required',
        'Confirmation required',
        'Explicit confirmation ({ "confirm": "DELETE" }) is required to delete your account.',
      );
    }

    const reauthFailure = await this.options.reauthGuard.check(req);
    if (reauthFailure) return reauthFailure;

    const result = await this.options.deletionService.execute(req, null, actor.userId, 'self');
    if (!result.ok) return result.blockedResult;

    const { execution } = result;
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      cookies: [
        { operation: 'clear', name: CONSOLE_SESSION_COOKIE },
        { operation: 'clear', name: CONSOLE_CSRF_COOKIE },
        { operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE },
      ],
      body: serializeSelfAccountDeletion({
        deletedAt: execution.occurredAt,
        billingCancellationScheduled: this.options.billingCancellationScheduled === true,
        browserSessionsRevoked: execution.browserSessionsRevoked,
        oauthGrantsRevoked: execution.oauthGrantsRevoked,
        hookCredentialsRevoked: execution.hookCredentialsRevoked,
        mcpSessionsTerminated: execution.runtimeSummary.terminated + execution.runtimeSummary.alreadyAbsent,
      }),
    };
  }
}

/** Builds the `dhk_` hook-credential revoker, preferring a bulk revoke and falling back to list+revoke. */
export function createHookCredentialRevoker(
  store: Pick<HookStore, 'list' | 'revoke' | 'revokeAllForUser'> | null | undefined,
): RevokeHookCredentialsHook | null {
  if (!store) return null;
  return async (userId, revokedAt) => {
    if (store.revokeAllForUser) return store.revokeAllForUser(userId, revokedAt);
    const credentials = await store.list(userId);
    const active = credentials.filter(credential => credential.revokedAt === null);
    const results = await Promise.all(active.map(credential => store.revoke(userId, credential.id)));
    return results.filter(Boolean).length;
  };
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
