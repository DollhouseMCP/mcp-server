import { expect, it, jest } from '@jest/globals';
import { MemorySearchIndex } from '../../../../src/elements/memories/MemorySearchIndex.js';
import type { MemoryEntry } from '../../../../src/elements/memories/types.js';
import { logger } from '../../../../src/utils/logger.js';

it('keeps linear search available when deserialization and the fallback rebuild fail', async () => {
  const index = new MemorySearchIndex({ indexThreshold: 1 });
  const original: MemoryEntry = { id: 'old', timestamp: new Date(), content: 'old content' };
  await index.buildIndex(new Map([[original.id, original]]));

  const current: MemoryEntry = { id: 'new', timestamp: new Date(), content: 'current content' };
  const entries = new Map([[current.id, current]]);
  const failure = new Error('Rebuild failed');
  const rebuild = jest.spyOn(index, 'buildIndex').mockRejectedValueOnce(failure);
  const warning = jest.spyOn(logger, 'warn').mockImplementation(() => {});

  try {
    index.deserialize('invalid JSON', entries);
    expect(rebuild).toHaveBeenCalledWith(entries);
    await Promise.resolve();
    expect(warning).toHaveBeenCalledWith(
      'Memory index rebuild failed, using linear search', { error: failure }
    );
    expect(index.isIndexed).toBe(false);
    expect(index.search({}, entries).map(result => result.entry.id)).toEqual(['new']);
  } finally {
    warning.mockRestore();
    rebuild.mockRestore();
  }
});
