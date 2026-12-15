import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import {
  CONSOLE_ADMIN_STEPUP_ACR,
  elevationPolicySeconds,
  type ConsoleAuthenticatedContext,
  type ConsoleHandlerResult,
  type ConsoleRequest,
} from '../../platform/ConsolePlatformTypes.js';
import type { IConsoleFactorStore } from '../../stores/IConsoleFactorStore.js';
import type { ConsoleSessionRecord, IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';

/**
 * Proof-only re-authentication endpoint (`GET /api/v1/auth/reauth`). It forces the authorization server
 * to re-authenticate (`prompt=login`, `max_age=0`), requires the OTP step when TOTP is enrolled, and
 * records a marker on the console session. It never elevates or grants any capability, so it is safe for
 * ordinary users (unlike the administrative step-up flow).
 */
const REAUTH_PATH = '/api/v1/auth/reauth';
const STEP_UP_PURPOSE = 'self_account_deletion';
export interface SelfDeletionReauthOptions {
  readonly factorStore?: Pick<IConsoleFactorStore, 'getTotpStatus'> | null;
  readonly sessionStore?: Pick<IConsoleSessionStore, 'findActiveByIdHash'> | null;
  /** Proof freshness window. Defaults to the console's `admin_5m` freshness (5 minutes). */
  readonly freshnessSeconds?: number;
  readonly now?: () => Date;
}

/**
 * Re-authentication gate for the irreversible self-serve account deletion. A live session, CSRF token and
 * typed confirmation are NOT sufficient on their own:
 *  - a user with TOTP enrolled must hold a fresh OTP proof: a proof-only re-auth marker, or an existing
 *    admin step-up elevation, carrying the admin step-up ACR + `otp` AMR + an `authTime` inside the window;
 *  - a user without TOTP must hold a fresh primary-authentication `auth_time` (from the AS, captured at
 *    login or by the proof-only re-auth). The console session's `createdAt` is deliberately NOT used: a
 *    silent SSO redirect mints a brand-new session with no credential re-entry.
 * Missing, stale, or future-dated proof fails closed. Returns `null` when satisfied, otherwise the refusal.
 */
export class SelfDeletionReauthGuard {
  private readonly freshnessSeconds: number;

  constructor(private readonly options: SelfDeletionReauthOptions) {
    this.freshnessSeconds = options.freshnessSeconds ?? elevationPolicySeconds('admin_5m');
  }

  async check(req: ConsoleRequest): Promise<ConsoleHandlerResult | null> {
    const authentication = requireConsoleAuthentication(req);
    const { factorStore, sessionStore } = this.options;
    if (!factorStore || !sessionStore) return reauthUnavailable();
    const now = this.now();
    const [totp, session] = await Promise.all([
      factorStore.getTotpStatus(authentication.userId),
      sessionStore.findActiveByIdHash(authentication.sessionIdHash, now),
    ]);
    if (totp.enrolled) {
      return this.hasFreshOtpProof(authentication, session, now) ? null : this.stepUpRequired();
    }
    return this.hasFreshAuthTime(session, now) ? null : this.recentLoginRequired();
  }

  private hasFreshOtpProof(
    authentication: ConsoleAuthenticatedContext,
    session: ConsoleSessionRecord | null,
    now: Date,
  ): boolean {
    const proof = session?.reauthProof;
    if (proof && this.isOtpProof(proof, now)) return true;
    const elevation = authentication.elevation;
    return !!elevation && elevation.expiresAt > now && this.isOtpProof(elevation, now);
  }

  private isOtpProof(proof: { acr: string; amr: readonly string[]; authTime: Date }, now: Date): boolean {
    return proof.acr === CONSOLE_ADMIN_STEPUP_ACR && proof.amr.includes('otp') && this.isFresh(proof.authTime, now);
  }

  private hasFreshAuthTime(session: ConsoleSessionRecord | null, now: Date): boolean {
    const candidates = [session?.authTime, session?.reauthProof?.authTime].filter((value): value is Date => !!value);
    return candidates.some(authTime => this.isFresh(authTime, now));
  }

  private isFresh(authenticatedAt: Date, now: Date): boolean {
    const ageMs = now.getTime() - new Date(authenticatedAt).getTime();
    return ageMs >= 0 && ageMs < this.freshnessSeconds * 1000;
  }

  private stepUpRequired(): ConsoleHandlerResult {
    return problem(
      401,
      'step_up_required',
      'Confirmation required',
      'Deleting your account requires a fresh one-time-code (TOTP) confirmation. Verify with your authenticator, then try again.',
      {
        purpose: STEP_UP_PURPOSE,
        max_auth_age_seconds: this.freshnessSeconds,
        step_up_url: REAUTH_PATH,
      },
    );
  }

  private recentLoginRequired(): ConsoleHandlerResult {
    return problem(
      401,
      'recent_login_required',
      'Recent sign-in required',
      'Deleting your account requires a recent sign-in. Sign in again, then retry within a few minutes.',
      {
        purpose: STEP_UP_PURPOSE,
        max_auth_age_seconds: this.freshnessSeconds,
        login_url: REAUTH_PATH,
      },
    );
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function reauthUnavailable(): ConsoleHandlerResult {
  return problem(
    503,
    'reauthentication_unavailable',
    'Service unavailable',
    'Re-authentication is unavailable in this deployment, so the account was not deleted.',
  );
}

function problem(
  status: number,
  code: string,
  title: string,
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ConsoleHandlerResult {
  return {
    status,
    body: {
      type: 'about:blank',
      title,
      status,
      code,
      detail,
      ...(extensions ? { extensions } : {}),
    },
  };
}
