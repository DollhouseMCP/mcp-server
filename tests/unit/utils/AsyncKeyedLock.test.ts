import { AsyncKeyedLock } from '../../../src/utils/AsyncKeyedLock.js';

describe('AsyncKeyedLock', () => {
  it('serializes operations sharing a key', async () => {
    const lock = new AsyncKeyedLock();
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];

    const first = lock.runExclusive('agent', async () => {
      order.push('first-start');
      await firstBlocked;
      order.push('first-end');
    });
    const second = lock.runExclusive('agent', async () => {
      order.push('second');
    });

    await Promise.resolve();
    expect(order).toEqual(['first-start']);
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });

  it('releases the next operation after a failure', async () => {
    const lock = new AsyncKeyedLock();
    const failure = lock.runExclusive('agent', async () => {
      throw new Error('failed operation');
    });
    const next = lock.runExclusive('agent', async () => 'completed');

    await expect(failure).rejects.toThrow('failed operation');
    await expect(next).resolves.toBe('completed');
  });

  it('releases the next operation and removes the key when an operation throws synchronously', async () => {
    const lock = new AsyncKeyedLock();
    const syncThrow = (() => {
      throw new Error('sync');
    }) as unknown as () => Promise<string>;

    const failure = lock.runExclusive('agent', syncThrow);
    const next = lock.runExclusive('agent', async () => 'completed');

    await expect(failure).rejects.toThrow('sync');
    await expect(next).resolves.toBe('completed');
    expect(lock.size).toBe(0);
    expect(Array.from(lock.keys())).toEqual([]);
  });

  it('allows different keys to run concurrently', async () => {
    const lock = new AsyncKeyedLock();
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let secondStarted = false;

    const first = lock.runExclusive('agent-a', () => firstBlocked);
    const second = lock.runExclusive('agent-b', async () => {
      secondStarted = true;
    });

    await second;
    expect(secondStarted).toBe(true);
    releaseFirst?.();
    await first;
  });

  describe('acquire', () => {
    it('serializes 3+ acquirers strictly in arrival order and removes key only on last tail release', async () => {
      const lock = new AsyncKeyedLock();
      const first = lock.acquire('resource');
      const second = lock.acquire('resource');
      const third = lock.acquire('resource');

      expect(first.contended).toBe(false);
      expect(second.contended).toBe(true);
      expect(third.contended).toBe(true);
      expect(lock.size).toBe(1);
      expect(Array.from(lock.keys())).toEqual(['resource']);

      const order: string[] = [];
      let secondReady = false;
      let thirdReady = false;

      const waitSecond = second.ready.then(() => {
        secondReady = true;
        order.push('second');
      });
      const waitThird = third.ready.then(() => {
        thirdReady = true;
        order.push('third');
      });

      await first.ready;
      order.push('first');
      await Promise.resolve();
      expect(secondReady).toBe(false);
      expect(thirdReady).toBe(false);

      first.release();
      // Releasing an earlier holder must not remove the key while later tails remain.
      expect(lock.size).toBe(1);
      await waitSecond;
      expect(thirdReady).toBe(false);

      second.release();
      expect(lock.size).toBe(1);
      await waitThird;

      third.release();
      expect(order).toEqual(['first', 'second', 'third']);
      expect(lock.size).toBe(0);
      expect(Array.from(lock.keys())).toEqual([]);

      // Next acquirer after drain sees uncontended state.
      const fresh = lock.acquire('resource');
      expect(fresh.contended).toBe(false);
      fresh.release();
      expect(lock.size).toBe(0);
    });

    it('preserves ordering and cleans up without leaking when a queued lease releases out of order', async () => {
      const lock = new AsyncKeyedLock();
      const first = lock.acquire('resource');
      const second = lock.acquire('resource');
      const third = lock.acquire('resource');

      let thirdReady = false;
      const waitThird = third.ready.then(() => {
        thirdReady = true;
      });

      // Middle waiter releases before first finishes: third must still wait on first.
      second.release();
      await Promise.resolve();
      expect(thirdReady).toBe(false);
      expect(lock.size).toBe(1);

      // Last tail releases while first still holds: key must stay present so a 4th caller cannot bypass first.
      third.release();
      await Promise.resolve();
      expect(lock.size).toBe(1);

      const fourth = lock.acquire('resource');
      expect(fourth.contended).toBe(true);
      let fourthReady = false;
      const waitFourth = fourth.ready.then(() => {
        fourthReady = true;
      });
      await Promise.resolve();
      expect(fourthReady).toBe(false);

      first.release();
      await waitThird;
      await waitFourth;
      expect(thirdReady).toBe(true);
      expect(fourthReady).toBe(true);
      expect(lock.size).toBe(1);

      fourth.release();
      expect(lock.size).toBe(0);
      expect(Array.from(lock.keys())).toEqual([]);
    });

    it('makes release idempotent and supports clear without stale cleanup', async () => {
      const lock = new AsyncKeyedLock();
      const first = lock.acquire('resource');
      first.release();
      expect(lock.size).toBe(0);

      const second = lock.acquire('resource');
      // Calling first.release() again must not remove second's tail.
      first.release();
      expect(lock.size).toBe(1);

      lock.clear();
      expect(lock.size).toBe(0);

      const third = lock.acquire('resource');
      expect(third.contended).toBe(false);
      second.release();
      expect(lock.size).toBe(1);

      third.release();
      expect(lock.size).toBe(0);
    });

    it('drains the deferred cleanup when no later waiter arrives', async () => {
      const lock = new AsyncKeyedLock();
      const first = lock.acquire('resource');
      const second = lock.acquire('resource');

      second.release();
      expect(lock.size).toBe(1);

      first.release();
      await second.ready;
      await new Promise(resolve => setImmediate(resolve));
      expect(lock.size).toBe(0);
      expect(Array.from(lock.keys())).toEqual([]);
    });

    it('does not let an older out-of-order deferred cleanup evict a newer arrival', async () => {
      const lock = new AsyncKeyedLock();
      const first = lock.acquire('resource');
      const second = lock.acquire('resource');

      // Second releases out of order while first still holds -> schedules deferred tail.then(cleanup).
      second.release();
      expect(lock.size).toBe(1);

      // First releases, queuing second's deferred cleanup; third arrives immediately before cleanup runs.
      first.release();
      const third = lock.acquire('resource');
      expect(third.contended).toBe(true);

      await second.ready;
      await third.ready;
      await new Promise(resolve => setImmediate(resolve));

      // Deferred cleanup from second must not have evicted third's tail.
      expect(lock.size).toBe(1);
      expect(Array.from(lock.keys())).toEqual(['resource']);

      const fourth = lock.acquire('resource');
      expect(fourth.contended).toBe(true);

      third.release();
      await fourth.ready;
      expect(lock.size).toBe(1);

      fourth.release();
      expect(lock.size).toBe(0);
      expect(Array.from(lock.keys())).toEqual([]);
    });
  });
});
