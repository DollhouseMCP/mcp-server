import { ErrorHandler } from '../../../src/utils/ErrorHandler.js';
import { describe, expect, it, jest } from '@jest/globals';
import { CollectionBrowser } from '../../../src/collection/CollectionBrowser.js';
import type { GitHubClient } from '../../../src/collection/GitHubClient.js';
import type { CollectionCache } from '../../../src/cache/CollectionCache.js';
import type { CollectionIndexManager } from '../../../src/collection/CollectionIndexManager.js';

describe('CollectionBrowser subdirectories', () => {
  const browser = new CollectionBrowser({} as GitHubClient, {} as CollectionCache, {} as CollectionIndexManager);

  it('keeps the listing available when path validation unexpectedly fails', () => {
    const check = jest.spyOn(ErrorHandler, 'createError').mockImplementationOnce(() => {
      throw new Error('Unexpected path error');
    });
    try {
      const entry = { name: 'writer', path: 'library/personas/invalid?.md' };
      const text = browser.formatBrowseResults([entry], [], 'library');
      expect(check).toHaveBeenCalledTimes(1);
      expect(text).toContain('get_collection_content');
      expect(text).not.toContain('install_collection_content');
    } finally {
      check.mockRestore();
    }
  });

  it.each([
    ['showcase', 'showcase/personas/writer.md', false],
    ['catalog', 'catalog/personas/writer.md', false],
    ['library', 'library/unknown/writer.md', false],
    ['library', 'library/memories/notes.md', false],
    ['library', 'library/memories/notes.yaml', true],
    ['library', 'library/personas/writer.md', true],
  ] as const)('shows installation only for supported paths in %s (%s)', (section, path, installable) => {
    const text = browser.formatBrowseResults([{ name: 'entry', path }], [], section);
    expect(text.includes('install_collection_content')).toBe(installable);
    expect(text).toContain('get_collection_content');
  });

  it.each(['showcase', 'catalog'])('lists %s subdirectories without unsupported navigation', section => {
    const text = browser.formatBrowseResults([], [{ name: 'featured' }, { name: 'latest' }], section);
    expect(text).toContain('**featured**');
    expect(text).toContain('**latest**');
    expect(text).not.toContain('browse_collection');
  });
});
