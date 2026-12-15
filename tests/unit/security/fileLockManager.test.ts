import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { assertTiming } from '../../helpers/timing-thresholds.js';
import * as path from 'node:path';

describe('FileLockManager', () => {
  let fileLockManager: FileLockManager;

  beforeEach(() => {
    fileLockManager = new FileLockManager();
  });

  afterEach(() => {
    // Cleanup any lingering locks
  });

  describe('withLock', () => {
    test.each([true, false])('classifies timeout errors for a file resource: %s', async fileResource => {
      const filePath = path.resolve('locked.yaml');
      const resource = fileResource ? `file:${filePath}` : 'logical-resource';
      let finish!: () => void;
      const operation = new Promise<void>(resolve => { finish = resolve; });
      try {
        const error = await fileLockManager.withLock(resource, () => operation, { timeout: 1 }).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ name: 'Error', code: 'ETIMEDOUT', message: `Lock operation timeout for resource: ${resource}` });
        if (fileResource) expect(error).toHaveProperty('path', filePath);
        else expect(error).not.toHaveProperty('path');
      } finally { finish(); await operation; }
    });

    test('should execute operations sequentially for same resource', async () => {
      const results: number[] = [];
      const delays = [50, 30, 40]; // Different delays to test ordering
      
      // Start multiple operations on same resource
      const promises = delays.map((delay, index) => 
        fileLockManager.withLock('test-resource', async () => {
          await new Promise(resolve => setTimeout(resolve, delay));
          results.push(index);
          return index;
        })
      );
      
      // Wait for all to complete
      const returnValues = await Promise.all(promises);
      
      // Results should be in order despite different delays
      expect(results).toEqual([0, 1, 2]);
      expect(returnValues).toEqual([0, 1, 2]);
    });

    test('should execute operations in parallel for different resources', async () => {
      const startTime = Date.now();

      // Start operations on different resources
      const promises = [
        fileLockManager.withLock('resource-1', async () => {
          await new Promise(resolve => setTimeout(resolve, 50));
          return 1;
        }),
        fileLockManager.withLock('resource-2', async () => {
          await new Promise(resolve => setTimeout(resolve, 50));
          return 2;
        }),
        fileLockManager.withLock('resource-3', async () => {
          await new Promise(resolve => setTimeout(resolve, 50));
          return 3;
        })
      ];

      const results = await Promise.all(promises);
      const duration = Date.now() - startTime;

      // Should complete in ~50ms (parallel) not ~150ms (sequential)
      // Environment-specific thresholds: strict locally, lenient in CI
      const threshold = assertTiming(duration, 'parallel-operations', 'FileLockManager');
      expect(duration).toBeLessThan(threshold);
      expect(results).toEqual([1, 2, 3]);
    });

    test('should handle errors in locked operations', async () => {
      const error = new Error('Operation failed');
      
      // First operation fails
      const promise1 = fileLockManager.withLock('error-resource', async () => {
        throw error;
      });
      
      // Second operation should still run
      const promise2 = fileLockManager.withLock('error-resource', async () => {
        return 'success';
      });
      
      await expect(promise1).rejects.toThrow('Operation failed');
      await expect(promise2).resolves.toBe('success');
    });

    test('should timeout long-running operations', async () => {
      const promise = fileLockManager.withLock(
        'timeout-resource',
        async () => {
          await new Promise(resolve => setTimeout(resolve, 200));
          return 'should not reach';
        },
        { timeout: 100 }
      );
      
      await expect(promise).rejects.toThrow('Lock operation timeout for resource: timeout-resource');
      
      // Metrics should reflect timeout
      const metrics = fileLockManager.getMetrics();
      expect(metrics.timeouts).toBe(1);
    });

    test('should track concurrent waits', async () => {
      // First operation holds lock
      const promise1 = fileLockManager.withLock('wait-test', async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        return 1;
      });
      
      // Second operation waits
      const promise2 = fileLockManager.withLock('wait-test', async () => {
        return 2;
      });
      
      await Promise.all([promise1, promise2]);
      
      const metrics = fileLockManager.getMetrics();
      expect(metrics.concurrentWaits).toBeGreaterThan(0);
    });
  });

  describe('metrics', () => {
    test('should track lock metrics', async () => {
      // Perform some operations
      await fileLockManager.withLock('metric-test-1', async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      
      await fileLockManager.withLock('metric-test-2', async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
      });
      
      const metrics = fileLockManager.getMetrics();
      
      expect(metrics.totalRequests).toBe(2);
      expect(metrics.activeLocksCount).toBe(0);
      expect(metrics.avgWaitTimeByResource['metric-test-1']).toBeGreaterThan(0);
      expect(metrics.avgWaitTimeByResource['metric-test-2']).toBeGreaterThan(0);
    });

    test('should reset metrics', () => {
      // Create a new instance to get fresh metrics
      fileLockManager = new FileLockManager();
      const metrics = fileLockManager.getMetrics();
      
      expect(metrics.totalRequests).toBe(0);
      expect(metrics.timeouts).toBe(0);
      expect(metrics.concurrentWaits).toBe(0);
      expect(metrics.avgWaitTimeByResource).toEqual({});
    });

    test('should cap retained wait-time samples per resource and average only the retained window', async () => {
      let clock = 1000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock);

      try {
        for (let i = 0; i < 50; i++) {
          await fileLockManager.withLock('bounded-samples', async () => {
            clock += 200;
          });
        }
        for (let i = 0; i < 100; i++) {
          await fileLockManager.withLock('bounded-samples', async () => {
            clock += 10;
          });
        }
      } finally {
        nowSpy.mockRestore();
      }

      const metrics = fileLockManager.getMetrics();
      expect(metrics.totalRequests).toBe(150);
      expect(metrics.avgWaitTimeByResource['bounded-samples']).toBe(10);
    });

    test('should cap tracked resources and evict the least-recently-used resource', async () => {
      await fileLockManager.withLock('hot-resource', async () => {});
      await fileLockManager.withLock('lru-resource', async () => {});
      for (let i = 0; i < 498; i++) {
        await fileLockManager.withLock(`resource-${i}`, async () => {});
      }

      // Refresh hot-resource so lru-resource becomes the least recently used entry.
      await fileLockManager.withLock('hot-resource', async () => {});
      await fileLockManager.withLock('newest-resource', async () => {});

      const metrics = fileLockManager.getMetrics();
      expect(metrics.totalRequests).toBe(502);
      expect(Object.keys(metrics.avgWaitTimeByResource)).toHaveLength(500);
      expect(metrics.avgWaitTimeByResource['hot-resource']).toBeDefined();
      expect(metrics.avgWaitTimeByResource['newest-resource']).toBeDefined();
      expect(metrics.avgWaitTimeByResource['lru-resource']).toBeUndefined();
    });
  });

  describe('race condition prevention', () => {
    test('should prevent concurrent writes to same file', async () => {
      const operations: string[] = [];
      
      // Simulate concurrent write attempts
      const write1 = fileLockManager.withLock('file:test.txt', async () => {
        operations.push('write1-start');
        await new Promise(resolve => setTimeout(resolve, 50));
        operations.push('write1-end');
        return 'write1';
      });
      
      const write2 = fileLockManager.withLock('file:test.txt', async () => {
        operations.push('write2-start');
        await new Promise(resolve => setTimeout(resolve, 30));
        operations.push('write2-end');
        return 'write2';
      });
      
      await Promise.all([write1, write2]);
      
      // Operations should not interleave
      expect(operations).toEqual([
        'write1-start',
        'write1-end',
        'write2-start',
        'write2-end'
      ]);
    });

    test('should handle high concurrency gracefully', async () => {
      const concurrency = 10;
      const results: number[] = [];
      
      // Create many concurrent operations
      const promises = Array.from({ length: concurrency }, (_, i) =>
        fileLockManager.withLock('high-concurrency', async () => {
          await new Promise(resolve => setTimeout(resolve, Math.random() * 10));
          results.push(i);
          return i;
        })
      );
      
      const returnValues = await Promise.all(promises);
      
      // All operations should complete
      expect(results).toHaveLength(concurrency);
      expect(returnValues).toHaveLength(concurrency);
      
      // Each number should appear exactly once (no duplicates)
      const uniqueResults = new Set(results);
      expect(uniqueResults.size).toBe(concurrency);
      
      // All numbers 0-9 should be present
      for (let i = 0; i < concurrency; i++) {
        expect(results).toContain(i);
      }
    });

    test('should maintain lock until operation completes even after caller timeout', async () => {
      const results: string[] = [];

      const promise1 = fileLockManager.withLock(
        'deadlock-test',
        async () => {
          results.push('op1-start');
          await new Promise(resolve => setTimeout(resolve, 150));
          results.push('op1-end');
          return 'op1';
        },
        { timeout: 100 }
      );

      const promise2 = fileLockManager.withLock(
        'deadlock-test',
        async () => {
          results.push('op2-start');
          return 'op2';
        }
      );

      // Caller gets timeout error
      await expect(promise1).rejects.toThrow('Lock operation timeout');

      // Second waits for real operation to finish, then succeeds
      await expect(promise2).resolves.toBe('op2');

      // Under the fix: op1 runs to completion before op2 starts
      expect(results).toContain('op1-start');
      expect(results).toContain('op1-end');
      expect(results).toContain('op2-start');
      expect(results.indexOf('op1-end')).toBeLessThan(results.indexOf('op2-start'));
    });

    test('should prevent zombie operations from racing with new callers after timeout', async () => {
      const concurrentOps: string[] = [];

      const promise1 = fileLockManager.withLock(
        'zombie-test',
        async () => {
          concurrentOps.push('op1-running');
          await new Promise(resolve => setTimeout(resolve, 200));
          concurrentOps.push('op1-done');
        },
        { timeout: 50 }
      );

      const promise2 = fileLockManager.withLock(
        'zombie-test',
        async () => {
          concurrentOps.push('op2-running');
        }
      );

      await expect(promise1).rejects.toThrow('Lock operation timeout');
      await promise2;

      // op2 must not start until op1 actually finishes
      const op1DoneIdx = concurrentOps.indexOf('op1-done');
      const op2RunningIdx = concurrentOps.indexOf('op2-running');
      expect(op1DoneIdx).toBeGreaterThan(-1);
      expect(op2RunningIdx).toBeGreaterThan(op1DoneIdx);
    });

    test('should report activeLocksCount 0 after timed-out operation completes', async () => {
      let resolveOp!: () => void;
      const opFinished = new Promise<void>(resolve => { resolveOp = resolve; });

      const promise = fileLockManager.withLock(
        'cleanup-test',
        async () => { await opFinished; },
        { timeout: 50 }
      );

      await expect(promise).rejects.toThrow('Lock operation timeout');

      // Lock still held while operation runs
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(1);

      // Release the zombie operation
      resolveOp();
      await new Promise(resolve => setImmediate(resolve));

      // Lock cleaned up
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
    });

    test('should serialize 3+ queued waiters in strict arrival order with max concurrency 1', async () => {
      const resource = `file:${path.resolve('three-waiters.yaml')}`;
      const events: string[] = [];
      let running = 0;
      let maxRunning = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

      const run = (label: string, gate?: Promise<void>) =>
        fileLockManager.withLock(resource, async () => {
          running++;
          maxRunning = Math.max(maxRunning, running);
          events.push(`${label}-start`);
          if (gate) {
            await gate;
          } else {
            await new Promise(resolve => setImmediate(resolve));
          }
          events.push(`${label}-end`);
          running--;
          return label;
        });

      const first = run('first', firstGate);
      const second = run('second');
      const third = run('third');
      const fourth = run('fourth');

      expect(events).toEqual(['first-start']);
      releaseFirst();

      const results = await Promise.all([first, second, third, fourth]);
      expect(results).toEqual(['first', 'second', 'third', 'fourth']);
      expect(maxRunning).toBe(1);
      expect(events).toEqual([
        'first-start', 'first-end',
        'second-start', 'second-end',
        'third-start', 'third-end',
        'fourth-start', 'fourth-end',
      ]);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
      expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
    });

    test('should keep queued waiters blocked after holder timeout until holder finishes', async () => {
      const resource = `file:${path.resolve('timeout-queue.yaml')}`;
      const events: string[] = [];
      let running = 0;
      let maxRunning = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

      const first = fileLockManager.withLock(resource, async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        events.push('first-start');
        await firstGate;
        events.push('first-end');
        running--;
        return 'first';
      }, { timeout: 25 });

      const runQueued = (label: string) =>
        fileLockManager.withLock(resource, async () => {
          running++;
          maxRunning = Math.max(maxRunning, running);
          events.push(`${label}-start`);
          await new Promise(resolve => setImmediate(resolve));
          events.push(`${label}-end`);
          running--;
          return label;
        });

      const second = runQueued('second');
      const third = runQueued('third');

      await expect(first).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      expect(events).toEqual(['first-start']);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(1);

      releaseFirst();
      await expect(Promise.all([second, third])).resolves.toEqual(['second', 'third']);
      expect(maxRunning).toBe(1);
      expect(events).toEqual([
        'first-start', 'first-end',
        'second-start', 'second-end',
        'third-start', 'third-end',
      ]);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
      expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
    });

    test('should release queued waiter without unhandled rejection when timed-out holder later rejects', async () => {
      const resource = `file:${path.resolve('timeout-then-reject.yaml')}`;
      const events: string[] = [];
      const unhandled: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      let rejectFirst!: (error: Error) => void;
      const firstGate = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });

      try {
        const first = fileLockManager.withLock(resource, async () => {
          events.push('first-start');
          await firstGate;
          return 'first';
        }, { timeout: 25 });

        const second = fileLockManager.withLock(resource, async () => {
          events.push('second-start');
          return 'second';
        });

        await expect(first).rejects.toMatchObject({ code: 'ETIMEDOUT' });
        expect(events).toEqual(['first-start']);
        expect(fileLockManager.getMetrics().activeLocksCount).toBe(1);

        rejectFirst(new Error('late holder failure'));

        await expect(second).resolves.toBe('second');
        await new Promise(resolve => setImmediate(resolve));
        expect(events).toEqual(['first-start', 'second-start']);
        expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
        expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    });

    test('should continue draining queue after a rejected operation in the middle', async () => {
      const resource = `file:${path.resolve('middle-reject.yaml')}`;
      const events: string[] = [];
      let running = 0;
      let maxRunning = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

      const first = fileLockManager.withLock(resource, async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        events.push('first-start');
        await firstGate;
        events.push('first-end');
        running--;
        return 'first';
      });

      const second = fileLockManager.withLock(resource, async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        events.push('second-start');
        await new Promise(resolve => setImmediate(resolve));
        events.push('second-fail');
        running--;
        throw new Error('middle-failure');
      });

      const third = fileLockManager.withLock(resource, async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        events.push('third-start');
        await new Promise(resolve => setImmediate(resolve));
        events.push('third-end');
        running--;
        return 'third';
      });

      const fourth = fileLockManager.withLock(resource, async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        events.push('fourth-start');
        await new Promise(resolve => setImmediate(resolve));
        events.push('fourth-end');
        running--;
        return 'fourth';
      });

      releaseFirst();

      await expect(first).resolves.toBe('first');
      await expect(second).rejects.toThrow('middle-failure');
      await expect(third).resolves.toBe('third');
      await expect(fourth).resolves.toBe('fourth');
      expect(maxRunning).toBe(1);
      expect(events).toEqual([
        'first-start', 'first-end',
        'second-start', 'second-fail',
        'third-start', 'third-end',
        'fourth-start', 'fourth-end',
      ]);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
      expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
    });

    test('should allow different resources to hold locks concurrently', async () => {
      const resourceA = `file:${path.resolve('parallel-a.yaml')}`;
      const resourceB = `file:${path.resolve('parallel-b.yaml')}`;
      let running = 0;
      let maxRunning = 0;
      let bothInside!: () => void;
      const enteredBoth = new Promise<void>(resolve => { bothInside = resolve; });

      const hold = (resource: string) =>
        fileLockManager.withLock(resource, async () => {
          running++;
          maxRunning = Math.max(maxRunning, running);
          if (running === 2) bothInside();
          await enteredBoth;
          running--;
          return resource;
        });

      await expect(Promise.all([hold(resourceA), hold(resourceB)])).resolves.toEqual([resourceA, resourceB]);
      expect(maxRunning).toBe(2);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
      expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
    });

    test('should release the queue when a queued operation throws synchronously', async () => {
      const resource = `file:${path.resolve('sync-throw.yaml')}`;
      const events: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

      const first = fileLockManager.withLock(resource, async () => {
        events.push('first-start');
        await firstGate;
        events.push('first-end');
        return 'first';
      });

      const syncThrow = (() => {
        events.push('second-throw');
        throw new Error('sync-failure');
      }) as () => Promise<string>;
      const second = fileLockManager.withLock(resource, syncThrow);

      const third = fileLockManager.withLock(resource, async () => {
        events.push('third-start');
        return 'third';
      });

      releaseFirst();

      await expect(first).resolves.toBe('first');
      await expect(second).rejects.toThrow('sync-failure');
      await expect(third).resolves.toBe('third');
      expect(events).toEqual(['first-start', 'first-end', 'second-throw', 'third-start']);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
      expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
    });

    test('should release the lease if a log listener throws before the operation starts', async () => {
      const resource = `file:${path.resolve('listener-throw.yaml')}`;
      const events: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

      const removeListener = fileLockManager.addLogListener((_level, message) => {
        if (message === 'Detect lock contention') {
          throw new Error('log listener failure');
        }
      });

      const first = fileLockManager.withLock(resource, async () => {
        events.push('first-start');
        await firstGate;
        events.push('first-end');
        return 'first';
      });

      let third: Promise<string>;
      try {
        const second = fileLockManager.withLock(resource, async () => {
          events.push('second-start');
          return 'second';
        });
        await expect(second).rejects.toThrow('log listener failure');
      } finally {
        removeListener();
      }

      third = fileLockManager.withLock(resource, async () => {
        events.push('third-start');
        return 'third';
      });

      releaseFirst();
      await expect(first).resolves.toBe('first');
      await expect(third).resolves.toBe('third');
      expect(events).toEqual(['first-start', 'first-end', 'third-start']);
      expect(fileLockManager.getMetrics().activeLocksCount).toBe(0);
      expect(fileLockManager.getMetrics().activeLocks).toEqual([]);
    });
  });
});
