import { AsyncKeyedLock } from '../utils/AsyncKeyedLock.js';
import { logger } from '../utils/logger.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getValidatedLockTimeout } from '../config/performance-constants.js';

/**
 * FileLockManager - Prevents race conditions in concurrent file operations
 *
 * Features:
 * - Resource-based locking with automatic cleanup
 * - Configurable timeouts to prevent deadlocks
 * - Atomic file operations with write-rename pattern
 * - Lock queueing for concurrent requests
 * - Comprehensive error handling and logging
 * - Performance metrics tracking
 *
 * CONCURRENCY CONTRACT: When a timeout fires, the CALLER gets an error
 * immediately, but the lock stays in the map until the underlying operation
 * actually completes. Subsequent callers queue behind the real operation,
 * preventing zombie races. See #1874.
 */

/** A written file's (mtime, size), as observed by the write itself. */
export interface WrittenFileVersion {
  mtimeMs: number;
  sizeBytes: number;
}

export class FileLockManager {
  private static readonly MAX_WAIT_TIME_SAMPLES_PER_RESOURCE = 100;
  private static readonly MAX_TRACKED_WAIT_TIME_RESOURCES = 500;

  private readonly nameLocks = new AsyncKeyedLock();

  /** Serialize name availability checks together with their publication. */
  withNameLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.nameLocks.runExclusive(key, operation);
  }

  // Per-resource tail queue backed by AsyncKeyedLock
  private readonly locks = new AsyncKeyedLock();

  // Lock acquisition metrics for monitoring
  private metrics = {
    totalLockRequests: 0,
    lockWaitTime: new Map<string, number[]>(),
    lockTimeouts: 0,
    concurrentWaits: 0
  };

  private logListener?: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;

  addLogListener(fn: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void): () => void {
    this.logListener = fn;
    return () => { this.logListener = undefined; };
  }

  // Default timeout for lock operations - using centralized configuration
  private readonly DEFAULT_TIMEOUT_MS = getValidatedLockTimeout();

  // Temporary file directory
  private readonly TEMP_DIR = '.tmp';

  /**
   * Execute an operation with exclusive lock on a resource.
   *
   * The lock stays in the map until the operation actually completes —
   * NOT until the caller's timeout fires. This prevents zombie operations
   * from racing with subsequent callers.
   *
   * @param resource - Unique identifier for the resource (e.g., 'element:/path/to/file')
   * @param operation - Async function to execute while holding the lock
   * @param options - Lock options including timeout
   * @returns Result of the operation
   */
  async withLock<T>(
    resource: string,
    operation: () => Promise<T>,
    options: { timeout?: number } = {}
  ): Promise<T> {
    const startTime = Date.now();
    this.metrics.totalLockRequests++;

    // Step 1: Claim our tail slot synchronously before any await so 3+ waiters
    // form a strict FIFO chain rather than all waking behind the same holder.
    // If anything throws before the operation starts (e.g. a throwing log listener),
    // release the lease immediately so later waiters do not hang.
    const lease = this.locks.acquire(resource);
    try {
      if (lease.contended) {
        this.metrics.concurrentWaits++;
        const shortResource = path.basename(resource);
        logger.debug(`Lock contention on: ${shortResource}`, { resource });
        this.logListener?.('debug', 'Detect lock contention', { resource });

        await lease.ready;
      }
    } catch (error) {
      lease.release();
      throw error;
    }

    // Step 2: Start the real operation once we hold the lock.
    // Invoking through an async wrapper runs synchronously up to the first await
    // while converting any synchronous throw into a rejection so release always runs.
    const operationPromise = (async () => operation())();

    // Step 3: Release our tail slot when the real operation finishes — NOT when
    // the caller's timeout fires. .catch(() => {}) prevents unhandled rejection
    // if the operation rejects after the caller has timed out.
    void operationPromise.catch(() => {}).finally(lease.release);

    // Step 4: Race against timeout for the CALLER's benefit only.
    // If timeout fires, the caller gets an error, but the lock stays
    // held until the real operation completes (step 3).
    const timeout = options.timeout ?? this.DEFAULT_TIMEOUT_MS;
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        this.metrics.lockTimeouts++;
        this.logListener?.('warn', 'Lock acquisition times out', { resource, timeoutMs: timeout });
        reject(Object.assign(new Error(`Lock operation timeout for resource: ${resource}`), {
          code: 'ETIMEDOUT',
          ...(resource.startsWith('file:') ? { path: resource.slice('file:'.length) } : {}),
        }));
      }, timeout);
    });

    try {
      const result = await Promise.race([operationPromise, timeoutPromise]);
      clearTimeout(timeoutHandle);

      // Record metrics on success (timeout path doesn't reach here)
      const waitTime = Date.now() - startTime;
      this.recordWaitTime(resource, waitTime);

      if (waitTime > 5) {
        const shortResource = path.basename(resource);
        logger.debug(`Slow lock: ${shortResource} (${waitTime}ms)`);
      }

      return result;
    } catch (error) {
      clearTimeout(timeoutHandle);
      // Do NOT delete the lock — the operation may still be running.
      // The step 3 release handles the queue tail and map cleanup.
      throw error;
    }
  }

  /**
   * Perform atomic file write operation
   * Writes to temporary file then renames to ensure atomicity. Returns the written file's
   * (mtime, size), observed on the private temporary file before the rename (which keeps both), so
   * no other writer can stand between the write and that observation.
   */
  async atomicWriteFile(
    filePath: string,
    content: string,
    options?: { encoding?: BufferEncoding }
  ): Promise<WrittenFileVersion> {
    const tempPath = await this.getTempFilePath(filePath);
    const dir = path.dirname(tempPath);

    try {
      // Ensure temp directory exists
      await fs.mkdir(dir, { recursive: true });

      // Write to temporary file
      await fs.writeFile(tempPath, content, options);
      const written = await fs.stat(tempPath);

      // Atomic rename (on same filesystem)
      await fs.rename(tempPath, filePath);
      return { mtimeMs: written.mtimeMs, sizeBytes: written.size };

    } catch (error) {
      // Clean up temp file on error
      try {
        await fs.unlink(tempPath);
        logger.debug(`Cleaned up temp file after error: ${tempPath}`);
      } catch (unlinkError) {
        // Log cleanup failure but don't throw - original error is more important
        logger.warn(`Failed to clean up temp file ${tempPath}: ${unlinkError}`);
      }
      throw error;
    }
  }

  /**
   * Perform atomic file read with lock
   */
  async atomicReadFile(
    filePath: string,
    options?: { encoding?: BufferEncoding }
  ): Promise<string> {
    return this.withLock(`file:${filePath}`, async () => {
      const content = await fs.readFile(filePath, options);
      return content.toString();
    });
  }

  /**
   * Generate temporary file path for atomic operations
   */
  private getTempFilePath(originalPath: string): Promise<string> {
    const dir = path.dirname(originalPath);
    const basename = path.basename(originalPath);
    const random = randomBytes(8).toString('hex');
    return Promise.resolve(path.join(dir, this.TEMP_DIR, `${basename}.${random}.tmp`));
  }

  /**
   * Record a wait-time sample while bounding both samples per resource and
   * total tracked resources (evicting the least-recently-used resource).
   */
  private recordWaitTime(resource: string, waitTime: number): void {
    const existing = this.metrics.lockWaitTime.get(resource);
    if (existing) {
      this.metrics.lockWaitTime.delete(resource);
      this.metrics.lockWaitTime.set(resource, existing);
      existing.push(waitTime);
      if (existing.length > FileLockManager.MAX_WAIT_TIME_SAMPLES_PER_RESOURCE) {
        existing.shift();
      }
      return;
    }

    if (this.metrics.lockWaitTime.size >= FileLockManager.MAX_TRACKED_WAIT_TIME_RESOURCES) {
      const oldestResource = this.metrics.lockWaitTime.keys().next().value;
      if (oldestResource !== undefined) {
        this.metrics.lockWaitTime.delete(oldestResource);
      }
    }
    this.metrics.lockWaitTime.set(resource, [waitTime]);
  }

  /**
   * Get lock metrics for monitoring
   */
  getMetrics() {
    const avgWaitTimes = new Map<string, number>();
    for (const [resource, times] of this.metrics.lockWaitTime.entries()) {
      if (times.length > 0) {
        const avg = times.reduce((a, b) => a + b, 0) / times.length;
        avgWaitTimes.set(resource, Math.round(avg));
      }
    }

    return {
      totalRequests: this.metrics.totalLockRequests,
      activeLocksCount: this.locks.size,
      timeouts: this.metrics.lockTimeouts,
      concurrentWaits: this.metrics.concurrentWaits,
      avgWaitTimeByResource: Object.fromEntries(avgWaitTimes),
      activeLocks: Array.from(this.locks.keys())
    };
  }

  /**
   * Clear all locks (use with caution — mainly for testing/recovery).
   * Only call when no operation holds or waits on a lock: clearing during active
   * work lets a new caller on the same key run concurrently with existing holders,
   * and pre-clear leases still wake pre-clear waiters on release while their map
   * cleanup becomes a no-op.
   */
  clearAllLocks(): void {
    this.locks.clear();
    logger.warn('All file locks cleared - use only for testing/recovery');
  }

  /**
   * Reset metrics
   */
  resetMetrics(): void {
    this.metrics = {
      totalLockRequests: 0,
      lockWaitTime: new Map<string, number[]>(),
      lockTimeouts: 0,
      concurrentWaits: 0
    };
  }
}
