/**
 * Unit tests for MemorySaveHandler's failure-ledger retry guard (#2329,
 * Codex review on PR #2336, hardened per Codex P1 on PR #2337).
 *
 * The ledger retains the failing Memory instance so recovery can re-save the
 * exact state that was lost. But bookkeeping keys are session-scoped: if a
 * DIFFERENT session (sharing the same portfolio) deletes the memory, this
 * session's ledger entry survives — and a blind retry at flush would re-save
 * the retained instance, resurrecting the deleted memory.
 *
 * The guard must fail closed (Codex P1): the ledger holds the LAST copy of
 * unpersisted entries, so it is dropped only on a storage-confirmed deletion
 * (manager.isMemoryDeleted() === true). Ambiguous lookups (probe throws)
 * retry the save rather than drop.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { refusedElementContent } from '../../../../src/services/validation/ElementRequestValidationError.js';
import { MemorySaveHandler } from '../../../../src/handlers/mcp-aql/MemorySaveHandler.js';
import type { HandlerRegistry } from '../../../../src/handlers/mcp-aql/MCPAQLHandler.js';

function makeMemory(name: string) {
  const memory = {
    metadata: { name },
    addEntry: jest.fn(() => Promise.resolve({
      id: 'entry-1',
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      trustLevel: 'untrusted',
    })),
    removeEntry: jest.fn(() => true),
    getEntries: jest.fn(() => new Map()),
    getPolicyRemovedCount: jest.fn(() => 0),
    clearAll: jest.fn(() => Promise.resolve()),
    captureAppendState: jest.fn(() => ({ fingerprint: 'unchanged' })),
    createAppendCandidate: jest.fn(),
    commitAppendCandidate: jest.fn(() => true),
  };
  memory.createAppendCandidate.mockImplementation(() => memory);
  return memory;
}

describe('MemorySaveHandler failure-ledger retry guard (#2329)', () => {
  let memory: ReturnType<typeof makeMemory>;
  let manager: {
    find: jest.Mock;
    save: jest.Mock;
    assertPersistable: jest.Mock;
    isMemoryDeletedAt: jest.Mock;
    getMemoryProbeToken: jest.Mock;
  };
  let handler: MemorySaveHandler;

  beforeEach(() => {
    memory = makeMemory('doomed-memory');
    manager = {
      find: jest.fn(() => Promise.resolve(memory)),
      save: jest.fn(() => Promise.resolve()),
      assertPersistable: jest.fn(() => Promise.resolve()),
      isMemoryDeletedAt: jest.fn(() => Promise.resolve(false)),
      getMemoryProbeToken: jest.fn(() => '/portfolio/users/a/memories/doomed-memory.yaml'),
    };
    handler = new MemorySaveHandler(
      { memoryManager: manager } as unknown as HandlerRegistry,
      (name) => `session-a:${name}`,
    );
  });

  it.each(['flush', 'timer', 'clear'])('keeps the first pending append when the second fails before %s', async action => {
    jest.useFakeTimers();
    try {
      const params = {element_name: 'doomed-memory', content: 'First note'};
      await handler.dispatch('addEntry', params);
      const pending = [...handler['pendingSaves'].values()][0];
      expect(pending).toBeDefined();
      manager.assertPersistable.mockRejectedValueOnce(refusedElementContent({
        path: 'metadata.maxEntries', message: 'Invalid maxEntries', reason: 'definition_invalid',
      }));
      await expect(handler.dispatch('addEntry', {...params, content: 'Second note'})).rejects.toThrow('maxEntries');
      expect([...handler['pendingSaves'].values()][0]).toBe(pending);
      expect(memory.commitAppendCandidate).toHaveBeenCalledTimes(1);
      expect(handler['failedMemorySaves'].size).toBe(0);
      if (action === 'timer') await jest.runOnlyPendingTimersAsync();
      if (action === 'clear') await handler.dispatch('clear', {element_name: params.element_name});
      await handler.flushPendingSaves();
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(handler.hasRetainedMemoryWork()).toBe(false);
    } finally { jest.useRealTimers(); }
  });

  it('leaves a pending timer intact when clear requires repair', async () => {
    jest.useFakeTimers();
    try {
      await handler.dispatch('addEntry', {element_name: 'doomed-memory', content: 'First note'});
      const pending = [...handler['pendingSaves'].values()][0];
      expect(pending.memory).toBe(memory);
      Object.assign(memory.metadata, {priority: 0});
      await expect(handler.dispatch('clear', {element_name: 'doomed-memory'})).rejects.toThrow('priority');
      expect(memory.clearAll).not.toHaveBeenCalled();
      expect([...handler['pendingSaves'].values()][0]).toBe(pending);
      Object.assign(memory.metadata, {priority: 1});
      await jest.runOnlyPendingTimersAsync();
      expect(manager.save).toHaveBeenCalledWith(memory);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not retry a late value refusal on the next drain', async () => {
    const refusal = refusedElementContent({path: 'metadata.maxEntries', message: 'Invalid maxEntries', reason: 'definition_invalid'});
    await handler.dispatch('addEntry', {element_name: 'doomed-memory', content: 'First note'});
    manager.save.mockRejectedValueOnce(refusal);
    await handler.flushPendingSaves();
    const retained = [...handler['failedMemorySaves'].values()][0];
    expect(retained.memory).toBe(memory);
    expect(retained.error).toBe(refusal);
    await expect(handler.flushPendingSaves()).rejects.toBe(refusal);
    expect(manager.save).toHaveBeenCalledTimes(1);
    const repaired = makeMemory('doomed-memory');
    manager.find.mockResolvedValue(repaired);
    await manager.save(repaired);
    await expect(handler.flushPendingSaves()).rejects.toBe(refusal);
    await expect(handler.dispatch('addEntry', {element_name: 'doomed-memory', content: 'Another note'})).rejects.toBe(refusal);
    expect(manager.save.mock.calls.map(([candidate]) => candidate)).toEqual([memory, repaired]);
    expect(handler.hasRetainedMemoryWork()).toBe(true);
  });

  async function seedFailedSave() {
    // addEntry succeeds (pre-flight passes), then the deferred save fails at flush.
    await handler.dispatch('addEntry', { element_name: 'doomed-memory', content: 'entry content' });
    manager.save.mockRejectedValueOnce(new Error('EIO: simulated disk failure'));
    await handler.flushPendingSaves();
    expect(manager.save).toHaveBeenCalledTimes(1);
  }

  it('drops the ledger entry instead of retrying when deletion is storage-confirmed', async () => {
    await seedFailedSave();

    // Codex P1 (PR #2337): the probe target must have been resolved when the
    // failure was RECORDED (session context live), not at retry time — and the
    // retry must probe that captured token.
    expect(manager.getMemoryProbeToken).toHaveBeenCalledWith(memory);

    // Another session (same portfolio) deleted the memory: storage confirms ENOENT.
    manager.isMemoryDeletedAt.mockResolvedValue(true);
    manager.save.mockClear();

    await handler.flushPendingSaves();
    expect(manager.isMemoryDeletedAt).toHaveBeenCalledWith('/portfolio/users/a/memories/doomed-memory.yaml');
    // No resurrection: the retained instance must NOT be re-saved.
    expect(manager.save).not.toHaveBeenCalled();

    // Ledger cleared: a further flush does nothing either.
    await handler.flushPendingSaves();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('retries and recovers when the memory still exists', async () => {
    await seedFailedSave();
    manager.save.mockClear();

    await handler.flushPendingSaves();
    expect(manager.save).toHaveBeenCalledTimes(1);
    expect(manager.save).toHaveBeenCalledWith(memory);

    // Success cleared the ledger — nothing left to retry.
    manager.save.mockClear();
    await handler.flushPendingSaves();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('fails closed and retries when the deletion probe throws (Codex P1: transient lookup failures must not drop the last copy)', async () => {
    await seedFailedSave();
    manager.isMemoryDeletedAt.mockRejectedValue(new Error('transient storage read failure'));
    manager.save.mockClear();

    await handler.flushPendingSaves();
    expect(manager.save).toHaveBeenCalledTimes(1);
    expect(manager.save).toHaveBeenCalledWith(memory);
  });

  it('applies the same guard during session cleanup', async () => {
    await seedFailedSave();
    manager.isMemoryDeletedAt.mockResolvedValue(true);
    manager.save.mockClear();

    handler.cleanupSession('session-a');
    // cleanupSession fires asynchronously; give the microtask queue a turn.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('retains a failed cleanup retry for the shutdown flush', async () => {
    await seedFailedSave();
    manager.save.mockClear();
    manager.save.mockRejectedValueOnce(new Error('cleanup retry still unavailable'));

    handler.cleanupSession('session-a');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(manager.save).toHaveBeenCalledTimes(1);

    manager.save.mockClear();
    await handler.flushPendingSaves();
    expect(manager.save).toHaveBeenCalledTimes(1);
    expect(manager.save).toHaveBeenCalledWith(memory);

    manager.save.mockClear();
    await handler.flushPendingSaves();
    expect(manager.save).not.toHaveBeenCalled();
  });
});
