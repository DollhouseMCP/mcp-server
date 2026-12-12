import {describe, expect, it} from '@jest/globals';
import {EnsembleOperationQueue} from '../../../src/state/EnsembleOperationQueue.js';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return {promise, release};
}

describe('EnsembleOperationQueue', () => {
  it('serializes one identity while other identities and sessions progress', async () => {
    const queue = new EnsembleOperationQueue();
    const entered = barrier();
    const blocked = barrier();
    const events: string[] = [];
    const first = queue.run('outer', undefined, async () => { entered.release(); await blocked.promise; events.push('first'); });
    await entered.promise;
    const second = queue.run('outer', undefined, async () => { events.push('second'); });
    await queue.run('other', undefined, async () => { events.push('other'); });
    await new EnsembleOperationQueue().run('outer', undefined, async () => { events.push('session'); });
    expect(events).toEqual(['other', 'session']);
    blocked.release();
    await Promise.all([first, second]);
    expect(events).toEqual(['other', 'session', 'first', 'second']);
  });

  it('cancels a waiter without allowing later waiters to overtake the holder', async () => {
    const queue = new EnsembleOperationQueue();
    const entered = barrier(), blocked = barrier();
    const events: string[] = [];
    const first = queue.run('inner', undefined, async () => { entered.release(); await blocked.promise; events.push('first'); });
    await entered.promise;
    const cancellation = new AbortController();
    const cancelled = queue.run('inner', 'outer', async () => { events.push('cancelled'); }, cancellation.signal);
    const rejected = expect(cancelled).rejects.toThrow('cancelled');
    const last = queue.run('inner', undefined, async () => { events.push('last'); });
    cancellation.abort();
    try {
      await Promise.race([rejected, new Promise((_, reject) => setTimeout(() => reject(new Error('Waiter did not cancel')), 200))]);
      expect(queue['children'].size).toBe(0);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(events).toEqual([]);
    } finally { blocked.release(); await Promise.all([first, last]); }
    expect(events).toEqual(['first', 'last']);
  });

  it('rejects cross-root lock cycles and releases locks after failure', async () => {
    const queue = new EnsembleOperationQueue();
    const entered = barrier();
    const tryOuter = barrier();
    const inner = queue.run('inner', undefined, async () => {
      entered.release();
      await tryOuter.promise;
      await expect(queue.run('outer', 'inner', async () => {})).rejects.toThrow('Ensemble operation cycle');
    });
    await entered.promise;
    const outer = queue.run('outer', undefined, async () => {
      const waiting = queue.run('inner', 'outer', async () => {});
      tryOuter.release();
      await waiting;
      throw new Error('Owner failed');
    });
    await expect(outer).rejects.toThrow('Owner failed');
    await inner;
    await expect(queue.run('outer', undefined, async () => 'released')).resolves.toBe('released');
    expect(queue['tails'].size).toBe(0);
    expect(queue['children'].size).toBe(0);
  });
});
