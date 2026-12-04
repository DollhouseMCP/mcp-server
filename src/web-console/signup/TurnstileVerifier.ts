import { logger } from '../../utils/logger.js';

export const CLOUDFLARE_TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const DEFAULT_TURNSTILE_ACTION = 'signup';
const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const DEFAULT_TURNSTILE_TIMEOUT_MS = 10_000;

export interface TurnstileVerificationRequest {
  readonly token: string | undefined;
  readonly remoteIp?: string;
  readonly expectedAction?: string;
}

export type TurnstileFailureReason =
  | 'secret_missing'
  | 'hostname_not_configured'
  | 'missing_or_invalid_token'
  | 'siteverify_unavailable'
  | 'challenge_failed'
  | 'action_mismatch'
  | 'hostname_mismatch';

export type TurnstileVerificationResult =
  | { readonly ok: true; readonly hostname: string; readonly action?: string }
  | {
    readonly ok: false;
    readonly reason: TurnstileFailureReason;
    readonly errorCodes?: readonly string[];
  };

export interface ITurnstileVerifier {
  verify(input: TurnstileVerificationRequest): Promise<TurnstileVerificationResult>;
}

export interface CloudflareTurnstileVerifierOptions {
  readonly secretKey: string | undefined;
  readonly expectedHostnames: readonly string[];
  readonly expectedAction?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly siteverifyUrl?: string;
}

interface SiteverifyResponseBody {
  readonly success?: unknown;
  readonly hostname?: unknown;
  readonly action?: unknown;
  readonly 'error-codes'?: unknown;
}

/**
 * Canonical server-side Cloudflare Turnstile verifier.
 *
 * Uses native `fetch` POST to `https://challenges.cloudflare.com/turnstile/v0/siteverify`.
 * Always fails closed on missing secret, invalid/empty tokens, network errors,
 * non-2xx responses, non-JSON payloads, action mismatch, or hostname mismatch.
 */
export class CloudflareTurnstileVerifier implements ITurnstileVerifier {
  private readonly secretKey: string | undefined;
  private readonly expectedHostnames: ReadonlySet<string>;
  private readonly defaultExpectedAction: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly siteverifyUrl: string;

  constructor(options: CloudflareTurnstileVerifierOptions) {
    this.secretKey = options.secretKey?.trim() || undefined;
    this.expectedHostnames = new Set(
      options.expectedHostnames.map(host => host.trim().toLowerCase()).filter(Boolean),
    );
    this.defaultExpectedAction = options.expectedAction ?? DEFAULT_TURNSTILE_ACTION;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TURNSTILE_TIMEOUT_MS;
    this.siteverifyUrl = options.siteverifyUrl ?? CLOUDFLARE_TURNSTILE_SITEVERIFY_URL;
  }

  async verify(input: TurnstileVerificationRequest): Promise<TurnstileVerificationResult> {
    if (!this.secretKey) {
      logger.warn('[TurnstileVerifier] Turnstile secret key is missing; failing closed');
      return { ok: false, reason: 'secret_missing' };
    }
    if (this.expectedHostnames.size === 0) {
      logger.warn('[TurnstileVerifier] No expected Turnstile hostnames configured; failing closed');
      return { ok: false, reason: 'hostname_not_configured' };
    }

    const token = typeof input.token === 'string' ? input.token.trim() : '';
    if (token.length === 0 || token.length > MAX_TURNSTILE_TOKEN_LENGTH) {
      return { ok: false, reason: 'missing_or_invalid_token' };
    }

    const body = await this.fetchSiteverifyBody(this.secretKey, token, input.remoteIp);
    if (!body) {
      return { ok: false, reason: 'siteverify_unavailable' };
    }

    const expectedAction = input.expectedAction ?? this.defaultExpectedAction;
    return this.validateSiteverifyBody(body, expectedAction);
  }

  private async fetchSiteverifyBody(
    secretKey: string,
    token: string,
    remoteIp: string | undefined,
  ): Promise<SiteverifyResponseBody | null> {
    const formBody = new URLSearchParams({
      secret: secretKey,
      response: token,
    });
    const trimmedIp = remoteIp?.trim();
    if (trimmedIp) {
      formBody.set('remoteip', trimmedIp);
    }

    try {
      const response = await this.fetchImpl(this.siteverifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: formBody,
      });
      if (!response.ok) {
        logger.warn('[TurnstileVerifier] siteverify returned non-2xx status', {
          status: response.status,
        });
        return null;
      }
      const parsed: unknown = await response.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      return parsed as SiteverifyResponseBody;
    } catch (error) {
      logger.warn('[TurnstileVerifier] siteverify request failed; failing closed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private validateSiteverifyBody(
    body: SiteverifyResponseBody,
    expectedAction: string,
  ): TurnstileVerificationResult {
    const errorCodes = Array.isArray(body['error-codes'])
      ? body['error-codes'].filter((entry): entry is string => typeof entry === 'string')
      : undefined;

    if (body.success !== true) {
      return { ok: false, reason: 'challenge_failed', errorCodes };
    }

    const returnedHostname = typeof body.hostname === 'string'
      ? body.hostname.trim().toLowerCase()
      : '';
    if (!returnedHostname || !this.expectedHostnames.has(returnedHostname)) {
      logger.warn('[TurnstileVerifier] Turnstile hostname mismatch', {
        returnedHostname: returnedHostname || null,
      });
      return { ok: false, reason: 'hostname_mismatch' };
    }

    const returnedAction = typeof body.action === 'string' ? body.action.trim() : undefined;
    if (expectedAction && returnedAction !== expectedAction) {
      logger.warn('[TurnstileVerifier] Turnstile action mismatch', {
        expectedAction,
        returnedAction: returnedAction ?? null,
      });
      return { ok: false, reason: 'action_mismatch' };
    }

    return { ok: true, hostname: returnedHostname, action: returnedAction };
  }
}
