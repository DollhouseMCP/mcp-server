import { createHash } from 'node:crypto';
import type { IRateLimitStore } from '../../auth/embedded-as/storage/IRateLimitStore.js';
import { normalizeIp } from '../../auth/embedded-as/rateLimit.js';

export const SIGNUP_IP_RATE_LIMIT_SCOPE = 'self_signup:ip:v1';
export const SIGNUP_EMAIL_RATE_LIMIT_SCOPE = 'self_signup:email:v1';

export interface SignupRateLimiterOptions {
  readonly store: IRateLimitStore;
  readonly windowMs: number;
  readonly maxPerIp: number;
  readonly maxPerEmail: number;
  readonly now?: () => number;
}

export interface SignupRateLimitDecision {
  readonly allowed: boolean;
  readonly exceededScope?: 'ip' | 'email';
  readonly retryAfterSeconds: number | null;
}

interface FixedWindowState {
  start: number;
  count: number;
}

export class SignupRateLimitDependencyError extends Error {
  constructor(message = 'Signup rate-limit store unavailable', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SignupRateLimitDependencyError';
  }
}

/**
 * Per-IP and per-email throttling for `/signup`, backed by `IRateLimitStore`
 * (`PostgresRateLimitStore` in multi-replica hosted deployments).
 *
 * Email keys are SHA-256 hashed before storage so raw email addresses are never
 * stored in rate-limit state keys. Fails closed on backing store errors.
 */
export class SignupRateLimiter {
  private readonly store: IRateLimitStore;
  private readonly windowMs: number;
  private readonly maxPerIp: number;
  private readonly maxPerEmail: number;
  private readonly now: () => number;

  constructor(options: SignupRateLimiterOptions) {
    this.store = options.store;
    this.windowMs = options.windowMs;
    this.maxPerIp = options.maxPerIp;
    this.maxPerEmail = options.maxPerEmail;
    this.now = options.now ?? Date.now;
  }

  async consume(input: { readonly ip: string; readonly email?: string }): Promise<SignupRateLimitDecision> {
    const normalizedIp = normalizeIp(input.ip || 'unknown');
    const ipResult = await this.consumeBucket(SIGNUP_IP_RATE_LIMIT_SCOPE, normalizedIp, this.maxPerIp);
    if (!ipResult.allowed) {
      return {
        allowed: false,
        exceededScope: 'ip',
        retryAfterSeconds: ipResult.retryAfterSeconds,
      };
    }

    if (input.email) {
      const emailKey = hashEmailKey(input.email);
      const emailResult = await this.consumeBucket(
        SIGNUP_EMAIL_RATE_LIMIT_SCOPE,
        emailKey,
        this.maxPerEmail,
      );
      if (!emailResult.allowed) {
        return {
          allowed: false,
          exceededScope: 'email',
          retryAfterSeconds: emailResult.retryAfterSeconds,
        };
      }
    }

    return { allowed: true, retryAfterSeconds: null };
  }

  private async consumeBucket(
    scope: string,
    key: string,
    limit: number,
  ): Promise<{ readonly allowed: boolean; readonly retryAfterSeconds: number | null }> {
    const at = this.now();
    try {
      const updated = await this.store.update<
        FixedWindowState,
        { allowed: boolean; windowEndsAt: number }
      >(
        scope,
        key,
        previous => {
          const active = previous && previous.start <= at && at - previous.start < this.windowMs
            ? { ...previous }
            : { start: at, count: 0 };
          const allowed = active.count < limit;
          if (allowed) {
            active.count += 1;
          }
          return {
            state: active,
            result: { allowed, windowEndsAt: active.start + this.windowMs },
          };
        },
        { expiresAt: at + this.windowMs * 2 },
      );

      if (updated.result?.allowed === true) {
        return { allowed: true, retryAfterSeconds: null };
      }
      const windowEndsAt = updated.result?.windowEndsAt ?? (at + this.windowMs);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((windowEndsAt - at) / 1000)),
      };
    } catch (error) {
      throw new SignupRateLimitDependencyError('Failed to evaluate signup rate limit', { cause: error });
    }
  }
}

export function hashEmailKey(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}
