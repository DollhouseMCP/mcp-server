import { expect, it, jest } from '@jest/globals';
import { PersistQueue } from '../../../src/state/PersistQueue.js';
import { DB_PERSIST_MAX_RETRIES } from '../../../src/state/db-persistence-utils.js';

it('rejects the failed write and drains the latest coalesced write', async () => {
  const queue = new PersistQueue({ storeName: 'test', stateType: 'test', sessionId: 'test' });
  const failure = new Error('write failed');
  const first = jest.fn<() => Promise<void>>().mockRejectedValue(failure);
  const replaced = jest.fn<() => Promise<void>>().mockResolvedValue();
  const latest = jest.fn<() => Promise<void>>().mockResolvedValue();

  const rejected = expect(queue.enqueue(first)).rejects.toBe(failure);
  const pending = queue.enqueue(replaced);
  const final = queue.enqueue(latest);
  await Promise.all([rejected, pending, final, queue.awaitPending()]);

  expect(first).toHaveBeenCalledTimes(DB_PERSIST_MAX_RETRIES + 1);
  expect(replaced).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
});
