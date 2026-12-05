import { createHmac } from 'node:crypto';

import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { assertUuid, ConsoleStoreValidationError } from '../../stores/ConsoleStoreValidation.js';

// Full-portfolio exports read every element, so they are far more expensive
// than a normal page load. A small per-user budget stops a script (or a
// retry loop) from repeatedly forcing whole-portfolio reads and large buffers.
export const PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const PORTFOLIO_EXPORT_RATE_LIMIT_MAX = 5;
const SELECTOR_PREFIX = 'console-portfolio-export-rate-limit-v1';
const STORE_SCOPE = 'console:portfolio:export:user';

export interface ConsolePortfolioExportRateLimitInput {
  readonly userId: string;
  readonly ip: string | null | undefined;
}

export interface ConsolePortfolioExportRateLimitResult {
  readonly allowed: boolean;
  readonly windowResetsAt: Date;
  readonly retryAfterSeconds: number | null;
}

export interface ConsolePortfolioExportRateLimiterOptions {
  readonly store: IRateLimitStore;
  readonly selectorHmacKey: Buffer;
  readonly now?: () => Date;
}

interface ExportWindowState {
  readonly windowStartedAt: number;
  readonly attempts: number;
}

export class ConsolePortfolioExportRateLimitDependencyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConsolePortfolioExportRateLimitDependencyError';
  }
}

/**
 * Per-user budget for the portfolio export route, backed by the shared
 * `IRateLimitStore` so multi-replica deployments enforce one budget.
 */
export class ConsolePortfolioExportRateLimiter {
  constructor(private readonly options: ConsolePortfolioExportRateLimiterOptions) {
    if (options.selectorHmacKey.length < 32) {
      throw new ConsoleStoreValidationError('selectorHmacKey must contain at least 32 bytes');
    }
  }

  async consume(input: ConsolePortfolioExportRateLimitInput): Promise<ConsolePortfolioExportRateLimitResult> {
    assertUuid(input.userId, 'userId');
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    let result: ConsolePortfolioExportRateLimitResult | undefined;
    try {
      const update = await this.options.store.update<ExportWindowState, ConsolePortfolioExportRateLimitResult>(
        STORE_SCOPE,
        this.selector(input.userId),
        prev => step(prev, nowMs),
        { expiresAt: nowMs + PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS * 2 },
      );
      result = update.result;
    } catch (error) {
      throw new ConsolePortfolioExportRateLimitDependencyError(
        'portfolio export rate-limit store unavailable',
        { cause: error },
      );
    }
    if (!result) {
      throw new ConsolePortfolioExportRateLimitDependencyError('portfolio export rate-limit store returned no result');
    }
    if (!result.allowed) {
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'LOW',
        source: 'web-console',
        details: 'Portfolio export budget exhausted',
        ip: normalizeIp(input.ip?.trim() || 'unknown'),
        additionalData: { policy: 'portfolio_export' },
      });
    }
    return result;
  }

  private selector(userId: string): string {
    return createHmac('sha256', this.options.selectorHmacKey)
      .update(SELECTOR_PREFIX)
      .update('\0')
      .update(userId)
      .digest('base64url');
  }
}

function step(
  prev: ExportWindowState | null,
  nowMs: number,
): { state: ExportWindowState; result: ConsolePortfolioExportRateLimitResult } {
  const inWindow = prev !== null && nowMs - prev.windowStartedAt < PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS;
  const state: ExportWindowState = inWindow
    ? { windowStartedAt: prev.windowStartedAt, attempts: prev.attempts + 1 }
    : { windowStartedAt: nowMs, attempts: 1 };
  const resetMs = state.windowStartedAt + PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS;
  const allowed = state.attempts <= PORTFOLIO_EXPORT_RATE_LIMIT_MAX;
  return {
    state,
    result: {
      allowed,
      windowResetsAt: new Date(resetMs),
      retryAfterSeconds: allowed ? null : Math.max(0, Math.ceil((resetMs - nowMs) / 1000)),
    },
  };
}
