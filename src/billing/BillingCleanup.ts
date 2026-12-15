import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import { withSystemContext } from '../database/admin.js';
import { logger } from '../utils/logger.js';
import { MAX_TIMER_DELAY_MS } from '../utils/timers.js';

export const DEFAULT_BILLING_CLEANUP_INTERVAL_MS = 60_000;
export const DEFAULT_BILLING_CLEANUP_BATCH_SIZE = 10;
export const MAX_BILLING_CLEANUP_BATCH_SIZE = 100;
export const BILLING_CLEANUP_TASK_LABEL = 'billing.cleanupWorker';

export type BillingCleanupOutcome = 'empty' | 'completed' | 'retry' | 'expired';

/** Implement in the Stripe integration, using the supplied idempotency key for
 * every cancellation/deletion. Already-absent Stripe resources count as success.
 */
export interface StripeCleanup {
  cancelAndDelete(input: { customerId: string; subscriptionIds: string[]; idempotencyKey: string }): Promise<void>;
}

export interface BillingCleanupRunner {
  runOne(now?: Date): Promise<BillingCleanupOutcome>;
}

export interface BillingCleanupLifecycle {
  registerPeriodicTask(intervalMs: number, task: () => Promise<void>, label: string): unknown;
  unregisterPeriodicTask?(timer: NodeJS.Timeout): void;
  registerCleanup?(cleanup: () => void): void;
}

export interface BillingCleanupBatchResult {
  readonly processed: number;
  readonly completed: number;
  readonly retried: number;
  readonly expired: number;
  readonly errors: number;
}

export interface BillingCleanupSchedulerOptions {
  readonly worker: BillingCleanupRunner;
  /** Polling interval in ms. Defaults to 60_000 ms; 0 disables scheduled background execution. */
  readonly intervalMs?: number;
  /** Maximum number of cleanup jobs drained per tick. Defaults to 10 (bounded to 1..100). */
  readonly batchSize?: number;
  readonly now?: () => Date;
  readonly reportError?: (error: unknown) => void;
  readonly onExpired?: (count: number) => void;
}

export class BillingCleanup implements BillingCleanupRunner {
  constructor(private readonly db: DatabaseInstance, private readonly stripe: StripeCleanup) {}
  async runOne(now = new Date()): Promise<BillingCleanupOutcome> {
    const lease = randomUUID();
    const rows = await withSystemContext(this.db, tx => tx.execute(sql`
      UPDATE billing_cleanup_jobs SET lease_id=${lease}::uuid,lease_until=${new Date(now.getTime()+300_000).toISOString()}::timestamptz,attempts=attempts+1
      WHERE id=(SELECT id FROM billing_cleanup_jobs WHERE available_at<=${now.toISOString()}::timestamptz
      AND (lease_until IS NULL OR lease_until<=${now.toISOString()}::timestamptz) ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id,stripe_customer_id,stripe_subscription_ids,attempts,expires_at`));
    const job = rows[0];
    if (!job) return 'empty';
    if (new Date(String(job.expires_at)) <= now) {
      // Do not silently discard uncompleted cancellation. An expired lease job is
      // retained for operator escalation; the service must alert on this outcome.
      await withSystemContext(this.db, tx => tx.execute(sql`UPDATE billing_cleanup_jobs SET available_at='infinity'::timestamptz,lease_until=NULL,lease_id=NULL WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid`));
      return 'expired';
    }
    try {
      // Claim transaction is committed. A crash after the remote call is safe:
      // another worker reuses this stable external idempotency key after expiry.
      await this.stripe.cancelAndDelete({ customerId: String(job.stripe_customer_id),
        subscriptionIds: job.stripe_subscription_ids as string[], idempotencyKey: `billing-delete:${job.id}` });
    } catch {
      const delay = Math.min(86_400_000, 60_000 * 2 ** Math.min(10, Number(job.attempts)));
      await withSystemContext(this.db, tx => tx.execute(sql`UPDATE billing_cleanup_jobs SET lease_id=NULL,lease_until=NULL,available_at=${new Date(now.getTime()+delay).toISOString()}::timestamptz WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid`));
      return 'retry';
    }
    const completed = await withSystemContext(this.db, tx => tx.execute(sql`DELETE FROM billing_cleanup_jobs WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid RETURNING id`));
    if (!completed.length) return 'retry';
    return 'completed';
  }
}

/**
 * Periodic non-overlapping runner for `BillingCleanup`.
 *
 * Drains up to `batchSize` queued `billing_cleanup_jobs` per tick, prevents
 * overlapping executions via an in-flight guard, catches/logs errors safely
 * without crashing the process, `.unref()`s its timer so it never blocks Node
 * exit, and exposes an idempotent `stop()` / `dispose()` shutdown hook.
 */
export class BillingCleanupScheduler {
  readonly intervalMs: number;
  readonly batchSize: number;
  private readonly worker: BillingCleanupRunner;
  private readonly now: () => Date;
  private readonly reportError?: (error: unknown) => void;
  private readonly onExpired?: (count: number) => void;
  private timer: NodeJS.Timeout | null = null;
  private lifecycle: BillingCleanupLifecycle | null = null;
  private started = false;
  private running = false;

  constructor(options: BillingCleanupSchedulerOptions) {
    const intervalMs = options.intervalMs ?? DEFAULT_BILLING_CLEANUP_INTERVAL_MS;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > MAX_TIMER_DELAY_MS) {
      throw new Error(
        `Billing cleanup interval must be 0 or a positive integer up to ${MAX_TIMER_DELAY_MS} milliseconds`,
      );
    }
    const batchSize = options.batchSize ?? DEFAULT_BILLING_CLEANUP_BATCH_SIZE;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BILLING_CLEANUP_BATCH_SIZE) {
      throw new Error(
        `Billing cleanup batch size must be an integer between 1 and ${MAX_BILLING_CLEANUP_BATCH_SIZE}`,
      );
    }
    this.worker = options.worker;
    this.intervalMs = intervalMs;
    this.batchSize = batchSize;
    this.now = options.now ?? (() => new Date());
    this.reportError = options.reportError;
    this.onExpired = options.onExpired;
  }

  isStarted(): boolean {
    return this.started;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Register the periodic cleanup loop with a `LifecycleService`-compatible owner.
   * Returns `false` when scheduling is disabled (`intervalMs === 0`) or already started.
   */
  register(lifecycle: BillingCleanupLifecycle): boolean {
    if (this.intervalMs === 0 || this.started) return false;
    this.started = true;
    this.lifecycle = lifecycle;
    const handle = lifecycle.registerPeriodicTask(
      this.intervalMs,
      async () => {
        if (!this.started) return;
        await this.runBatch();
      },
      BILLING_CLEANUP_TASK_LABEL,
    );
    if (handle !== undefined && handle !== null) {
      this.timer = handle as NodeJS.Timeout;
    }
    lifecycle.registerCleanup?.(() => {
      this.stop();
    });
    return true;
  }

  /**
   * Start an internal `.unref()`'d interval timer directly (for standalone use
   * without a `LifecycleService`). Returns `false` when disabled or already started.
   */
  start(): boolean {
    if (this.intervalMs === 0 || this.started) return false;
    this.started = true;
    const timer = setInterval(() => {
      if (!this.started) return;
      void this.runBatch();
    }, this.intervalMs);
    timer.unref();
    this.timer = timer;
    return true;
  }

  /** Clear any active periodic timer. Idempotent and safe to call on shutdown. */
  stop(): void {
    this.started = false;
    const timer = this.timer;
    this.timer = null;
    if (timer !== null) {
      clearInterval(timer);
      this.lifecycle?.unregisterPeriodicTask?.(timer);
    }
    this.lifecycle = null;
  }

  /** DI container disposal hook alias for `stop()`. */
  dispose(): void {
    this.stop();
  }

  /**
   * Drain up to `batchSize` ready cleanup jobs. Returns `null` if a previous run
   * is still in flight. Never throws — errors are reported and stop the current tick.
   */
  async runBatch(): Promise<BillingCleanupBatchResult | null> {
    if (this.running) return null;
    this.running = true;
    let processed = 0;
    let completed = 0;
    let retried = 0;
    let expired = 0;
    let errors = 0;

    try {
      for (let i = 0; i < this.batchSize; i += 1) {
        let outcome: BillingCleanupOutcome;
        try {
          outcome = await this.worker.runOne(this.now());
        } catch (error) {
          errors += 1;
          this.handleError(error);
          break;
        }
        if (outcome === 'empty') {
          break;
        }
        processed += 1;
        if (outcome === 'completed') {
          completed += 1;
        } else if (outcome === 'retry') {
          retried += 1;
        } else if (outcome === 'expired') {
          expired += 1;
          this.handleExpired(1);
        }
      }
      return { processed, completed, retried, expired, errors };
    } finally {
      this.running = false;
    }
  }

  private handleError(error: unknown): void {
    if (this.reportError) {
      this.reportError(error);
      return;
    }
    logger.error('[BillingCleanup] Cleanup worker tick failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private handleExpired(count: number): void {
    if (this.onExpired) {
      this.onExpired(count);
      return;
    }
    logger.error('[BillingCleanup] Expired billing cleanup job retained for operator escalation', {
      count,
    });
  }
}
