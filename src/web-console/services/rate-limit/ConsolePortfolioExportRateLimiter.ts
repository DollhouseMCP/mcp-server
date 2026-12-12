import { createHmac } from 'node:crypto';

import { InMemoryRateLimitStore } from '../../../auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { assertUuid, ConsoleStoreValidationError } from '../../stores/ConsoleStoreValidation.js';

// Full-portfolio exports read every element, so they are far more expensive
// than a normal page load. A small per-user budget stops a script (or a
// retry loop) from repeatedly forcing whole-portfolio reads and large buffers.
export const PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const PORTFOLIO_EXPORT_RATE_LIMIT_MAX = 5;
export const PORTFOLIO_IMPORT_RATE_LIMIT_MAX = 24;
export const PORTFOLIO_IMPORT_RATE_LIMIT_WINDOW_MS = 60 * 1000;

const EXPORT_POLICY = {
  action: 'export', max: PORTFOLIO_EXPORT_RATE_LIMIT_MAX, windowMs: PORTFOLIO_EXPORT_RATE_LIMIT_WINDOW_MS,
} as const;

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
  private readonly previewStore = new InMemoryRateLimitStore();
  private nextPreviewSweepAt = 0;

  constructor(private readonly options: ConsolePortfolioExportRateLimiterOptions) {
    if (options.selectorHmacKey.length < 32) {
      throw new ConsoleStoreValidationError('selectorHmacKey must contain at least 32 bytes');
    }
  }

  async consume(input: ConsolePortfolioExportRateLimitInput): Promise<ConsolePortfolioExportRateLimitResult> {
    return this.consumeBudget(input, EXPORT_POLICY, this.options.store);
  }

  async consumeImport(input: ConsolePortfolioExportRateLimitInput, commit: boolean): Promise<ConsolePortfolioExportRateLimitResult> {
    // Preview traffic cannot write to the durable rate-limit store.
    return this.consumeBudget(input, {
      action: commit ? 'import' : 'import-preview',
      max: PORTFOLIO_IMPORT_RATE_LIMIT_MAX,
      windowMs: PORTFOLIO_IMPORT_RATE_LIMIT_WINDOW_MS,
    }, commit ? this.options.store : this.previewStore);
  }

  private async consumeBudget(
    input: ConsolePortfolioExportRateLimitInput,
    policy: { readonly action: string; readonly max: number; readonly windowMs: number },
    store: IRateLimitStore,
  ): Promise<ConsolePortfolioExportRateLimitResult> {
    assertUuid(input.userId, 'userId');
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    let result: ConsolePortfolioExportRateLimitResult | undefined;
    try {
      if (store === this.previewStore && nowMs >= this.nextPreviewSweepAt) {
        this.nextPreviewSweepAt = nowMs + PORTFOLIO_IMPORT_RATE_LIMIT_WINDOW_MS;
        await this.previewStore.sweep();
      }
      const update = await store.update<ExportWindowState, ConsolePortfolioExportRateLimitResult>(
        `console:portfolio:${policy.action}:user`,
        this.selector(input.userId, policy.action),
        prev => step(prev, nowMs, policy),
        { expiresAt: nowMs + policy.windowMs * 2 },
      );
      result = update.result;
    } catch (error) {
      throw new ConsolePortfolioExportRateLimitDependencyError(
        'portfolio rate-limit store unavailable',
        { cause: error },
      );
    }
    if (!result) {
      throw new ConsolePortfolioExportRateLimitDependencyError('portfolio rate-limit store returned no result');
    }
    if (!result.allowed) {
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'LOW',
        source: 'web-console',
        details: 'Portfolio request budget exhausted',
        ip: normalizeIp(input.ip?.trim() || 'unknown'),
        additionalData: { policy: `portfolio_${policy.action}` },
      });
    }
    return result;
  }

  private selector(userId: string, action: string): string {
    return createHmac('sha256', this.options.selectorHmacKey)
      .update(`console-portfolio-${action}-rate-limit-v1`)
      .update('\0')
      .update(userId)
      .digest('base64url');
  }
}

function step(
  prev: ExportWindowState | null,
  nowMs: number,
  policy: { readonly max: number; readonly windowMs: number },
): { state: ExportWindowState; result: ConsolePortfolioExportRateLimitResult } {
  const inWindow = prev !== null && nowMs - prev.windowStartedAt < policy.windowMs;
  const state: ExportWindowState = inWindow
    ? { windowStartedAt: prev.windowStartedAt, attempts: prev.attempts + 1 }
    : { windowStartedAt: nowMs, attempts: 1 };
  const resetMs = state.windowStartedAt + policy.windowMs;
  const allowed = state.attempts <= policy.max;
  return {
    state,
    result: {
      allowed,
      windowResetsAt: new Date(resetMs),
      retryAfterSeconds: allowed ? null : Math.max(0, Math.ceil((resetMs - nowMs) / 1000)),
    },
  };
}
