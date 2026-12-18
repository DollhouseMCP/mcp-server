/**
 * Tests for Unified Index Manager
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { UnifiedIndexManager, DuplicateInfo } from '../../../src/portfolio/UnifiedIndexManager.js';
import { PortfolioIndexManager, IndexEntry, SearchResult } from '../../../src/portfolio/PortfolioIndexManager.js';
import { GitHubPortfolioIndexer, GitHubIndexEntry, GitHubPortfolioIndex } from '../../../src/portfolio/GitHubPortfolioIndexer.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { CollectionIndexCache } from '../../../src/cache/CollectionIndexCache.js';
import { PerformanceMonitor } from '../../../src/utils/PerformanceMonitor.js';
import { ElementSource } from '../../../src/config/sourcePriority.js';
import { ElementUnreadableError, GuardedReadConflict } from '../../../src/elements/base/ElementReadError.js';

describe('UnifiedIndexManager', () => {
  let unifiedManager: UnifiedIndexManager;
  let mockLocalIndexManager: jest.Mocked<PortfolioIndexManager>;
  let mockGitHubIndexer: jest.Mocked<GitHubPortfolioIndexer>;
  let mockCollectionIndexCache: jest.Mocked<CollectionIndexCache>;
  let mockPerformanceMonitor: jest.Mocked<PerformanceMonitor>;

  beforeEach(() => {
    // Create mocks
    mockLocalIndexManager = {
      search: jest.fn().mockResolvedValue([]),
      searchReport: jest.fn(async (query, options) => ({ items: await mockLocalIndexManager.search(query, options), failures: [], complete: true })),
      findByName: jest.fn(),
      getElementsByType: jest.fn(),
      getStats: jest.fn(),
      rebuildIndex: jest.fn(),
      getIndex: jest.fn().mockResolvedValue({ byName: new Map(), byType: new Map() })
    } as any;

    mockGitHubIndexer = {
      getIndex: jest.fn(),
      getIndexReport: jest.fn(async () => ({ items: [await mockGitHubIndexer.getIndex()], failures: [], complete: true })),
      invalidateAfterAction: jest.fn(),
      clearCache: jest.fn(),
      getCacheStats: jest.fn()
    } as any;

    mockCollectionIndexCache = {
      getIndex: jest.fn(),
      getIndexReport: jest.fn(async () => ({ items: [await mockCollectionIndexCache.getIndex()], failures: [], complete: true })),
      getCacheStats: jest.fn(),
      clearCache: jest.fn(),
      clear: jest.fn()
    } as any;

    mockPerformanceMonitor = {
      recordSearch: jest.fn(),
      recordCachePerformance: jest.fn(),
      getSearchStats: jest.fn().mockReturnValue({ averageTime: 0, cacheHitRate: 0 }),
      getMemoryStats: jest.fn().mockReturnValue({}),
      analyzeTrends: jest.fn().mockReturnValue({}),
      reset: jest.fn(),
      startMonitoring: jest.fn(),
      stopMonitoring: jest.fn()
    } as any;

    // Set up default collection mocks
    const defaultCollectionIndex = {
      version: '1.0.0',
      generated: new Date().toISOString(),
      total_elements: 0,
      index: {},
      metadata: {
        build_time_ms: 0,
        file_count: 0,
        skipped_files: 0,
        categories: 0,
        nodejs_version: process.version,
        builder_version: '1.0.0'
      }
    };

    const defaultCollectionCacheStats = {
      isValid: true,
      age: 0,
      hasCache: true,
      elements: 0,
      memoryCache: {},
      performanceMetrics: {
        averageResponseTime: 0,
        cacheHitRate: 0
      }
    };

    mockCollectionIndexCache.getIndex.mockResolvedValue(defaultCollectionIndex);
    mockCollectionIndexCache.getCacheStats.mockReturnValue(defaultCollectionCacheStats);
    mockCollectionIndexCache.clearCache.mockResolvedValue();

    // Ensure rebuildIndex returns a Promise
    mockLocalIndexManager.rebuildIndex.mockResolvedValue(undefined);

    // Create unified manager with DI
    unifiedManager = new UnifiedIndexManager({
      portfolioIndexManager: mockLocalIndexManager,
      githubIndexer: mockGitHubIndexer,
      collectionIndexCache: mockCollectionIndexCache,
      performanceMonitor: mockPerformanceMonitor
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Instance Creation', () => {
    it('should create separate instances', () => {
      const instance1 = new UnifiedIndexManager({
        portfolioIndexManager: mockLocalIndexManager,
        githubIndexer: mockGitHubIndexer,
        performanceMonitor: mockPerformanceMonitor
      });
      const instance2 = new UnifiedIndexManager({
        portfolioIndexManager: mockLocalIndexManager,
        githubIndexer: mockGitHubIndexer,
        performanceMonitor: mockPerformanceMonitor
      });

      expect(instance1).not.toBe(instance2);
    });
  });

  describe('Unified Search', () => {
    it.each(['network', 'http'] as const)('carries consulted GitHub file failures through unified search (%s)', async failure => {
      const repo = {
        acquireReadCredential: async () => 'test-token', getRepositoryName: () => 'portfolio', checkPortfolioExists: async () => true,
        githubRequest: async (url: string) => {
          if (url === '/user') return { login: 'reader' };
          if (url.endsWith('/commits/HEAD')) return { sha: 'head', commit: { committer: { date: '2026-10-01' } } };
          if (url.endsWith('/contents/skills')) return ['healthy', 'broken'].map(name => ({ type: 'file',
            name: `${name}.md`, path: `skills/${name}.md`, size: 100, sha: name,
            html_url: `https://example.invalid/${name}`, download_url: `https://example.invalid/${name}.md` }));
          return [];
        },
      };
      const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        if (String(url).includes('broken')) {
          if (failure === 'network') throw new Error('Network unavailable');
          return new Response('Server failure', { status: 503 });
        }
        return new Response('---\nname: healthy\ndescription: Healthy policy\n---\nPolicy instructions.');
      });
      try {
        const producer = new GitHubPortfolioIndexer(repo as any);
        expect(await producer.getIndexReport()).toMatchObject({ complete: false,
          failures: [expect.objectContaining({ reference: 'skills/broken.md' })] });
        const manager = new UnifiedIndexManager({ portfolioIndexManager: mockLocalIndexManager, githubIndexer: producer,
          collectionIndexCache: mockCollectionIndexCache, performanceMonitor: mockPerformanceMonitor });
        expect(await manager.searchReport({ query: 'healthy', includeLocal: false, includeGitHub: true, includeCollection: false }))
          .toMatchObject({ complete: false, items: [expect.objectContaining({ source: 'github', entry: expect.objectContaining({ name: 'healthy' }) })],
            failures: expect.arrayContaining([expect.objectContaining({ reference: expect.stringContaining('skills/broken.md') })]) });
      } finally { fetch.mockRestore(); }
    });

    it('refuses bound-local failure before remote stats work', async () => {
      (mockLocalIndexManager as any).hasBoundMemorySource = () => true;
      mockLocalIndexManager.getStats.mockRejectedValue(new Error('Bound local unavailable'));
      await expect(unifiedManager.getStats()).rejects.toThrow('Bound local unavailable');
      expect(mockGitHubIndexer.getIndex).not.toHaveBeenCalled();
      expect(mockCollectionIndexCache.getIndex).not.toHaveBeenCalled();
    });
    it.each([false, true])('preserves incomplete source evidence on repeated searches (streaming: %s)', async streamResults => {
      const failure = { reference: 'broken.md', error: new ElementUnreadableError('Unreadable definition') };
      mockLocalIndexManager.searchReport.mockResolvedValue({ items: [], failures: [failure], complete: false });
      const options = { query: 'policy', includeLocal: true, includeGitHub: false, includeCollection: false, streamResults };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await unifiedManager.searchReport(options)).toMatchObject({ complete: false,
          failures: [{ reference: 'local: broken.md' }] });
      }
      expect(mockLocalIndexManager.searchReport).toHaveBeenCalledTimes(2);
      await expect(unifiedManager.search(options)).rejects.toThrow('could not be read completely');
    });

    it('reports remote failure instead of a complete empty search', async () => {
      mockGitHubIndexer.getIndex.mockRejectedValue(new Error('Remote unavailable'));
      expect(await unifiedManager.searchReport({ query: 'policy', includeLocal: false, includeGitHub: true }))
        .toMatchObject({ complete: false, failures: [
          { reference: 'github' }, { reference: 'github' },
        ] });
    });

    it('propagates a guarded revision conflict encountered by local fallback', async () => {
      const conflict = new GuardedReadConflict('ESTALE', new Error('Revision changed'));
      mockLocalIndexManager.searchReport.mockRejectedValue(new Error('Initial read failed'));
      mockLocalIndexManager.search.mockRejectedValue(conflict);
      await expect(unifiedManager.searchReport({ query: 'policy', includeGitHub: false, includeLocal: true }))
        .rejects.toBe(conflict);
    });

    it('should combine results from local and GitHub searches when includeAll is true', async () => {
      const localResults: SearchResult[] = [{
        entry: {
          filePath: '/local/personas/sample.md',
          elementType: ElementType.PERSONA,
          metadata: { name: 'Local Test Persona', description: 'Local persona' },
          lastModified: new Date(),
          filename: 'sample'
        },
        matchType: 'name',
        score: 3
      }];

      const githubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([[ElementType.PERSONA, [{
          path: 'personas/github-sample.md',
          name: 'GitHub Test Persona',
          description: 'GitHub persona',
          elementType: ElementType.PERSONA,
          sha: 'abc123',
          htmlUrl: 'https://github.com/test/repo/blob/main/personas/github-sample.md',
          downloadUrl: 'https://raw.githubusercontent.com/test/repo/main/personas/github-sample.md',
          lastModified: new Date(),
          size: 1024
        }]]]),
        totalElements: 1,
        sha: 'abc123'
      };

      mockLocalIndexManager.search.mockResolvedValue(localResults);
      mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

      // Use includeAll to search all sources (Issue #1446)
      const results = await unifiedManager.search({
        query: 'test persona',
        includeAll: true
      });

      expect(results.length).toBeGreaterThanOrEqual(2);

      // FIX: Build Sets without arrow functions to avoid 5th nesting level
      // SonarCloud suggestion: Use Set with .has() instead of array with .includes()
      // Previously: results.map(r => r.source) caused function nesting depth violation
      const sources = new Set<string>();
      const names = new Set<string>();
      for (const result of results) {
        sources.add(result.source);
        names.add(result.entry.name);
      }

      expect(sources.has('local')).toBe(true);
      expect(sources.has('github')).toBe(true);
      expect(names.has('Local Test Persona')).toBe(true);
      expect(names.has('GitHub Test Persona')).toBe(true);
    });

    it('should handle local search failures gracefully', async () => {
      const githubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([[ElementType.PERSONA, [{
          path: 'personas/github-sample.md',
          name: 'GitHub Test Persona',
          elementType: ElementType.PERSONA,
          sha: 'abc123',
          htmlUrl: 'https://github.com/test/repo',
          downloadUrl: 'https://raw.githubusercontent.com/test/repo',
          lastModified: new Date(),
          size: 1024
        }]]]),
        totalElements: 1,
        sha: 'abc123'
      };

      mockLocalIndexManager.search.mockRejectedValue(new Error('Local search failed'));
      mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

      const report = await unifiedManager.searchReport({ query: 'test persona' });
      expect(report.complete).toBe(false);
      expect(report.failures[0].reference).toBe('local');
      expect(report.items).toHaveLength(1);
      expect(report.items[0].source).toBe('github');
    });

    it('should handle GitHub search failures gracefully', async () => {
      const localResults: SearchResult[] = [{
        entry: {
          filePath: '/local/personas/sample.md',
          elementType: ElementType.PERSONA,
          metadata: { name: 'Local Test Persona' },
          lastModified: new Date(),
          filename: 'sample'
        },
        matchType: 'name',
        score: 3
      }];

      mockLocalIndexManager.search.mockResolvedValue(localResults);
      mockGitHubIndexer.getIndex.mockRejectedValue(new Error('GitHub search failed'));

      const results = await unifiedManager.search({ query: 'test persona' });

      expect(results).toHaveLength(1);
      expect(results[0].source).toBe('local');
    });

    it('should deduplicate results by name and type when includeAll is true', async () => {
      const localResults: SearchResult[] = [{
        entry: {
          filePath: '/local/personas/sample.md',
          elementType: ElementType.PERSONA,
          metadata: { name: 'Test Persona' },
          lastModified: new Date(),
          filename: 'sample'
        },
        matchType: 'name',
        score: 3
      }];

      const githubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([[ElementType.PERSONA, [{
          path: 'personas/sample.md',
          name: 'Test Persona', // Same name as local
          elementType: ElementType.PERSONA,
          sha: 'abc123',
          htmlUrl: 'https://github.com/test/repo',
          downloadUrl: 'https://raw.githubusercontent.com/test/repo',
          lastModified: new Date(),
          size: 1024
        }]]]),
        totalElements: 1,
        sha: 'abc123'
      };

      mockLocalIndexManager.search.mockResolvedValue(localResults);
      mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

      // Use includeAll to get both sources (Issue #1446)
      const results = await unifiedManager.search({
        query: 'test persona',
        includeAll: true
      });

      expect(results).toHaveLength(2); // Both results are kept but marked as duplicates

      // Both should be marked as duplicates
      expect(results[0].isDuplicate).toBe(true);
      expect(results[1].isDuplicate).toBe(true);

      // FIX: Build Set without arrow functions to avoid 5th nesting level
      // SonarCloud suggestion: Use Set with .has() instead of array with .includes()
      // Previously: results.map(r => r.source) caused function nesting depth violation
      const sources = new Set<string>();
      for (const result of results) {
        sources.add(result.source);
      }
      expect(sources.has('local')).toBe(true);
      expect(sources.has('github')).toBe(true);
    });

    it('should sort results by score when includeAll is true', async () => {
      const localResults: SearchResult[] = [{
        entry: {
          filePath: '/local/personas/low-score.md',
          elementType: ElementType.PERSONA,
          metadata: { name: 'Low Score Persona' },
          lastModified: new Date(),
          filename: 'low-score'
        },
        matchType: 'description',
        score: 1
      }];

      const githubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([[ElementType.PERSONA, [{
          path: 'personas/high-score.md',
          name: 'High Score Persona',
          elementType: ElementType.PERSONA,
          sha: 'abc123',
          htmlUrl: 'https://github.com/test/repo',
          downloadUrl: 'https://raw.githubusercontent.com/test/repo',
          lastModified: new Date(),
          size: 1024
        }]]]),
        totalElements: 1,
        sha: 'abc123'
      };

      mockLocalIndexManager.search.mockResolvedValue(localResults);
      mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

      // Use includeAll to get all sources (Issue #1446)
      const results = await unifiedManager.search({
        query: 'persona',
        includeAll: true
      });

      expect(results).toHaveLength(2);
      // First result should have higher score
      expect(results[0].entry.name).toBe('High Score Persona');
      expect(results[1].entry.name).toBe('Low Score Persona');
    });
  });

  describe('Find by Name', () => {
    it('should find element in local portfolio first', async () => {
      const localResults: SearchResult[] = [{
        entry: {
          filePath: '/local/personas/sample.md',
          elementType: ElementType.PERSONA,
          metadata: { name: 'Test Persona' },
          lastModified: new Date(),
          filename: 'sample'
        },
        matchType: 'name',
        score: 10
      }];

      // Mock search to return the local result
      mockLocalIndexManager.search.mockResolvedValue(localResults);
      mockGitHubIndexer.getIndex.mockResolvedValue({
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map(),
        totalElements: 0,
        sha: ''
      });

      const result = await unifiedManager.findByName('Test Persona');

      expect(result).toBeTruthy();
      expect(result!.source).toBe('local');
      expect(result!.name).toBe('Test Persona');
      expect(mockLocalIndexManager.search).toHaveBeenCalledWith('Test Persona', expect.any(Object));
    });

    it('should search GitHub when not found locally', async () => {
      const githubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([[ElementType.PERSONA, [{
          path: 'personas/sample.md',
          name: 'Test Persona',
          elementType: ElementType.PERSONA,
          sha: 'abc123',
          htmlUrl: 'https://github.com/test/repo',
          downloadUrl: 'https://raw.githubusercontent.com/test/repo',
          lastModified: new Date(),
          size: 1024
        }]]]),
        totalElements: 1,
        sha: 'abc123'
      };

      mockLocalIndexManager.findByName.mockResolvedValue(null);
      mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

      const result = await unifiedManager.findByName('Test Persona');

      expect(result).toBeTruthy();
      expect(result!.source).toBe('github');
      expect(result!.name).toBe('Test Persona');
    });

    it('should return null when not found anywhere', async () => {
      const emptyGithubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([[ElementType.PERSONA, []]]),
        totalElements: 0,
        sha: 'abc123'
      };

      mockLocalIndexManager.findByName.mockResolvedValue(null);
      mockGitHubIndexer.getIndex.mockResolvedValue(emptyGithubIndex);

      const result = await unifiedManager.findByName('Nonexistent Persona');

      expect(result).toBeNull();
    });
  });

  describe('Statistics', () => {
    it('should provide comprehensive statistics', async () => {
      const localStats = {
        totalElements: 5,
        elementsByType: { [ElementType.PERSONA]: 3, [ElementType.SKILL]: 2 } as Record<ElementType, number>,
        lastBuilt: new Date(),
        isStale: false
      };

      const githubCacheStats = {
        hasCachedData: true,
        lastFetch: new Date(),
        isStale: false,
        recentUserAction: false,
        totalElements: 3
      };

      const githubIndex: GitHubPortfolioIndex = {
        username: 'testuser',
        repository: 'dollhouse-portfolio',
        lastUpdated: new Date(),
        elements: new Map([
          [ElementType.PERSONA, [{ elementType: ElementType.PERSONA } as GitHubIndexEntry]],
          [ElementType.SKILL, [
            { elementType: ElementType.SKILL } as GitHubIndexEntry,
            { elementType: ElementType.SKILL } as GitHubIndexEntry
          ]]
        ]),
        totalElements: 3,
        sha: 'abc123'
      };

      const mockCollectionIndex = {
        version: '1.0.0',
        generated: new Date().toISOString(),
        total_elements: 0,
        index: {},
        metadata: {
          build_time_ms: 0,
          file_count: 0,
          skipped_files: 0,
          categories: 0,
          nodejs_version: process.version,
          builder_version: '1.0.0'
        }
      };

      const mockCollectionCacheStats = {
        isValid: true,
        age: 0,
        hasCache: true,
        elements: 0,
        memoryCache: {},
        performanceMetrics: {
          averageResponseTime: 0,
          cacheHitRate: 0
        }
      };

      mockLocalIndexManager.getStats.mockResolvedValue(localStats);
      mockGitHubIndexer.getCacheStats.mockReturnValue(githubCacheStats);
      mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);
      mockCollectionIndexCache.getIndex.mockResolvedValue(mockCollectionIndex);
      mockCollectionIndexCache.getCacheStats.mockReturnValue(mockCollectionCacheStats);

      const { items: [stats] } = await unifiedManager.getStats();

      expect(stats.local.totalElements).toBe(5);
      expect(stats.github.totalElements).toBe(3);
      expect(stats.combined.totalElements).toBe(8); // 5 + 3 + 0 (collection)
      expect(stats.github.username).toBe('testuser');
    });

    it('should handle errors in statistics gathering', async () => {
      const mockCollectionIndex = {
        version: '1.0.0',
        generated: new Date().toISOString(),
        total_elements: 0,
        index: {},
        metadata: {
          build_time_ms: 0,
          file_count: 0,
          skipped_files: 0,
          categories: 0,
          nodejs_version: process.version,
          builder_version: '1.0.0'
        }
      };

      const mockCollectionCacheStats = {
        isValid: true,
        age: 0,
        hasCache: true,
        elements: 0,
        memoryCache: {},
        performanceMetrics: {
          averageResponseTime: 0,
          cacheHitRate: 0
        }
      };

      mockLocalIndexManager.getStats.mockRejectedValue(new Error('Local stats failed'));
      mockGitHubIndexer.getCacheStats.mockReturnValue({
        hasCachedData: false,
        lastFetch: null,
        isStale: true,
        recentUserAction: false,
        totalElements: 0
      });
      mockGitHubIndexer.getIndex.mockRejectedValue(new Error('GitHub stats failed'));
      mockCollectionIndexCache.getIndex.mockResolvedValue(mockCollectionIndex);
      mockCollectionIndexCache.getCacheStats.mockReturnValue(mockCollectionCacheStats);

      const stats = await unifiedManager.getStats();

      expect(stats.complete).toBe(false);
      expect(stats.items[0].local).toBeUndefined();
      expect(stats.items[0].github).toBeUndefined();
      expect(stats.items[0].combined).toBeUndefined();
      expect(stats.failures.map(failure => failure.reference)).toEqual(['local', 'github']);
    });
  });

  describe('Cache Invalidation', () => {
    it('should invalidate both local and GitHub caches', () => {
      unifiedManager.invalidateAfterAction('submit_content');

      expect(mockLocalIndexManager.rebuildIndex).toHaveBeenCalled();
      expect(mockGitHubIndexer.invalidateAfterAction).toHaveBeenCalledWith('submit_content');
    });

    it('should rebuild all indexes', async () => {
      mockLocalIndexManager.rebuildIndex.mockResolvedValue();
    mockCollectionIndexCache.clearCache.mockResolvedValue();
      mockGitHubIndexer.clearCache.mockImplementation(() => {});

      await unifiedManager.rebuildAll();

      expect(mockLocalIndexManager.rebuildIndex).toHaveBeenCalled();
      expect(mockGitHubIndexer.clearCache).toHaveBeenCalled();
    });
  });

  describe('Entry Conversion', () => {
    it('should convert local entries correctly', () => {
      const localEntry: IndexEntry = {
        filePath: '/local/personas/sample.md',
        elementType: ElementType.PERSONA,
        metadata: {
          name: 'Test Persona',
          description: 'A test persona',
          version: '1.0.0',
          author: 'Test Author',
          tags: ['test', 'example'],
          keywords: ['testing'],
          triggers: ['test trigger']
        },
        lastModified: new Date('2023-01-01'),
        filename: 'sample'
      };

      const converted = (unifiedManager as any).convertLocalEntry(localEntry);

      expect(converted.source).toBe('local');
      expect(converted.name).toBe('Test Persona');
      expect(converted.localFilePath).toBe('/local/personas/sample.md');
      expect(converted.tags).toEqual(['test', 'example']);
      expect(converted.githubPath).toBeUndefined();
    });

    it('should convert GitHub entries correctly', () => {
      const githubEntry: GitHubIndexEntry = {
        path: 'personas/sample.md',
        name: 'Test Persona',
        description: 'A test persona',
        version: '1.0.0',
        author: 'Test Author',
        elementType: ElementType.PERSONA,
        sha: 'abc123',
        htmlUrl: 'https://github.com/test/repo/blob/main/personas/sample.md',
        downloadUrl: 'https://raw.githubusercontent.com/test/repo/main/personas/sample.md',
        lastModified: new Date('2023-01-01'),
        size: 1024
      };

      const converted = (unifiedManager as any).convertGitHubEntry(githubEntry);

      expect(converted.source).toBe('github');
      expect(converted.name).toBe('Test Persona');
      expect(converted.githubPath).toBe('personas/sample.md');
      expect(converted.githubSha).toBe('abc123');
      expect(converted.localFilePath).toBeUndefined();
    });
  });

  describe('Source Priority (Issue #1446)', () => {
    describe('Priority-based Search', () => {
      it('should search sources in default priority order (local → github → collection)', async () => {
        const localResults: SearchResult[] = [{
          entry: {
            filePath: '/local/personas/local.md',
            elementType: ElementType.PERSONA,
            metadata: { name: 'Local Persona' },
            lastModified: new Date(),
            filename: 'local'
          },
          matchType: 'name',
          score: 3
        }];

        mockLocalIndexManager.search.mockResolvedValue(localResults);
        mockGitHubIndexer.getIndex.mockResolvedValue({
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map(),
          totalElements: 0,
          sha: ''
        });

        const results = await unifiedManager.search({ query: 'persona' });

        // Should find local result and stop (stopOnFirst = true by default)
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('local');
        expect(mockLocalIndexManager.search).toHaveBeenCalled();
      });

      it('should stop on first source with results when stopOnFirst is enabled', async () => {
        const localResults: SearchResult[] = [{
          entry: {
            filePath: '/local/personas/local.md',
            elementType: ElementType.PERSONA,
            metadata: { name: 'Local Persona' },
            lastModified: new Date(),
            filename: 'local'
          },
          matchType: 'name',
          score: 3
        }];

        const githubIndex: GitHubPortfolioIndex = {
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map([[ElementType.PERSONA, [{
            path: 'personas/github.md',
            name: 'GitHub Persona',
            elementType: ElementType.PERSONA,
            sha: 'abc123',
            htmlUrl: 'https://github.com/test/repo',
            downloadUrl: 'https://raw.githubusercontent.com/test/repo',
            lastModified: new Date(),
            size: 1024
          }]]]),
          totalElements: 1,
          sha: 'abc123'
        };

        mockLocalIndexManager.search.mockResolvedValue(localResults);
        mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

        const results = await unifiedManager.search({ query: 'persona' });

        // Should stop after finding local results
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('local');
        expect(results[0].entry.name).toBe('Local Persona');
      });

      it('should search all sources when includeAll is true', async () => {
        const localResults: SearchResult[] = [{
          entry: {
            filePath: '/local/personas/local.md',
            elementType: ElementType.PERSONA,
            metadata: { name: 'Local Persona' },
            lastModified: new Date(),
            filename: 'local'
          },
          matchType: 'name',
          score: 3
        }];

        const githubIndex: GitHubPortfolioIndex = {
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map([[ElementType.PERSONA, [{
            path: 'personas/github.md',
            name: 'GitHub Persona',
            elementType: ElementType.PERSONA,
            sha: 'abc123',
            htmlUrl: 'https://github.com/test/repo',
            downloadUrl: 'https://raw.githubusercontent.com/test/repo',
            lastModified: new Date(),
            size: 1024
          }]]]),
          totalElements: 1,
          sha: 'abc123'
        };

        mockLocalIndexManager.search.mockResolvedValue(localResults);
        mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

        const results = await unifiedManager.search({
          query: 'persona',
          includeAll: true
        });

        // Should search all sources even though local had results
        expect(results.length).toBeGreaterThanOrEqual(2);

        // FIX: Build Set without arrow functions to avoid 5th nesting level
        // SonarCloud suggestion: Use Set with .has() instead of array with .includes()
        // Previously: results.map(r => r.source) caused function nesting depth violation
        const resultSources = new Set<string>();
        for (const result of results) {
          resultSources.add(result.source);
        }
        const hasLocal = resultSources.has('local');
        const hasGitHub = resultSources.has('github');

        expect(hasLocal).toBe(true);
        expect(hasGitHub).toBe(true);
      });

      it('should fallback to next source when current source fails', async () => {
        const githubIndex: GitHubPortfolioIndex = {
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map([[ElementType.PERSONA, [{
            path: 'personas/github.md',
            name: 'GitHub Persona',
            elementType: ElementType.PERSONA,
            sha: 'abc123',
            htmlUrl: 'https://github.com/test/repo',
            downloadUrl: 'https://raw.githubusercontent.com/test/repo',
            lastModified: new Date(),
            size: 1024
          }]]]),
          totalElements: 1,
          sha: 'abc123'
        };

        // Local search fails
        mockLocalIndexManager.search.mockRejectedValue(new Error('Local search failed'));
        mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

        const report = await unifiedManager.searchReport({ query: 'persona' });
        expect(report.complete).toBe(false);
        const results = report.items;

        // Should fallback to GitHub and find results
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('github');
        expect(results[0].entry.name).toBe('GitHub Persona');
      });
    });

    describe('Source Priority Overrides', () => {
      it('should use preferredSource option', async () => {
        const localResults: SearchResult[] = [];
        const githubIndex: GitHubPortfolioIndex = {
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map([[ElementType.PERSONA, [{
            path: 'personas/github.md',
            name: 'GitHub Persona',
            elementType: ElementType.PERSONA,
            sha: 'abc123',
            htmlUrl: 'https://github.com/test/repo',
            downloadUrl: 'https://raw.githubusercontent.com/test/repo',
            lastModified: new Date(),
            size: 1024
          }]]]),
          totalElements: 1,
          sha: 'abc123'
        };

        mockLocalIndexManager.search.mockResolvedValue(localResults);
        mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

        const results = await unifiedManager.search({
          query: 'persona',
          preferredSource: ElementSource.GITHUB
        });

        // Should try GitHub first
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('github');
      });

      it('should use custom sourcePriority order', async () => {
        const collectionIndex = {
          version: '1.0.0',
          generated: new Date().toISOString(),
          total_elements: 1,
          index: {
            personas: [{
              name: 'Collection Persona',
              description: 'Collection persona',
              path: 'library/personas/collection.md',
              sha: 'abc123',
              author: 'test',
              version: '1.0.0',
              tags: [],
              category: 'test',
              created: new Date().toISOString(),
              license: 'MIT'
            }]
          },
          metadata: {
            build_time_ms: 0,
            file_count: 1,
            skipped_files: 0,
            categories: 1,
            nodejs_version: process.version,
            builder_version: '1.0.0'
          }
        };

        mockLocalIndexManager.search.mockResolvedValue([]);
        mockGitHubIndexer.getIndex.mockResolvedValue({
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map(),
          totalElements: 0,
          sha: ''
        });
        mockCollectionIndexCache.getIndex.mockResolvedValue(collectionIndex);

        const results = await unifiedManager.search({
          query: 'persona',
          sourcePriority: [ElementSource.COLLECTION, ElementSource.LOCAL, ElementSource.GITHUB],
          includeCollection: true
        });

        // Should try collection first
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('collection');
      });
    });

    describe('getVersionComparison()', () => {
      it('should check all sources for version information', async () => {
        // Mock checkDuplicates to return duplicate info
        const duplicateInfo: DuplicateInfo = {
          name: 'Test Persona',
          elementType: ElementType.PERSONA,
          sources: [
            {
              source: 'local',
              version: '1.0.0',
              lastModified: new Date('2023-01-01'),
              path: '/local/personas/test.md'
            },
            {
              source: 'github',
              version: '2.0.0',
              lastModified: new Date('2023-06-01'),
              path: 'personas/test.md'
            }
          ]
        };

        // Spy on checkDuplicates to return our mock data
        jest.spyOn(unifiedManager, 'checkDuplicates').mockResolvedValue([duplicateInfo]);

        const versionInfo = await unifiedManager.getVersionComparison('Test Persona');

        expect(versionInfo).toBeTruthy();
        if (versionInfo) {
          expect(versionInfo.name).toBe('Test Persona');
          expect(versionInfo.versions.local?.version).toBe('1.0.0');
          expect(versionInfo.versions.github?.version).toBe('2.0.0');
          expect(versionInfo.updateAvailable).toBe(true);
          expect(versionInfo.updateFrom).toBe('github');
        }
      });

      it('should return null when element not found', async () => {
        // Spy on checkDuplicates to return empty array (no duplicates found)
        jest.spyOn(unifiedManager, 'checkDuplicates').mockResolvedValue([]);

        const versionInfo = await unifiedManager.getVersionComparison('Nonexistent Element');

        expect(versionInfo).toBeNull();
      });
    });

    describe('Edge Cases', () => {
      it('should handle empty priority list gracefully', async () => {
        const results = await unifiedManager.search({
          query: 'test',
          includeLocal: false,
          includeGitHub: false,
          includeCollection: false
        });

        expect(results).toHaveLength(0);
      });

      it('should handle invalid source in preferredSource', async () => {
        const localResults: SearchResult[] = [{
          entry: {
            filePath: '/local/personas/test.md',
            elementType: ElementType.PERSONA,
            metadata: { name: 'Test' },
            lastModified: new Date(),
            filename: 'test'
          },
          matchType: 'name',
          score: 3
        }];

        mockLocalIndexManager.search.mockResolvedValue(localResults);
        mockGitHubIndexer.getIndex.mockResolvedValue({
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map(),
          totalElements: 0,
          sha: ''
        });

        // Use any invalid source - TypeScript will prevent this but test runtime behavior
        const results = await unifiedManager.search({
          query: 'test',
          preferredSource: 'invalid' as any
        });

        // Should still work, falling back to default behavior
        expect(results).toHaveLength(1);
      });

      it('should handle all sources disabled', async () => {
        const results = await unifiedManager.search({
          query: 'test',
          includeLocal: false,
          includeGitHub: false,
          includeCollection: false
        });

        expect(results).toHaveLength(0);
      });
    });

    describe('Performance', () => {
      it('should use early termination for performance', async () => {
        const localResults: SearchResult[] = [{
          entry: {
            filePath: '/local/personas/test.md',
            elementType: ElementType.PERSONA,
            metadata: { name: 'Test' },
            lastModified: new Date(),
            filename: 'test'
          },
          matchType: 'name',
          score: 3
        }];

        mockLocalIndexManager.search.mockResolvedValue(localResults);

        const results = await unifiedManager.search({ query: 'test' });

        // Should use early termination and only return local results
        expect(mockLocalIndexManager.search).toHaveBeenCalled();
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('local');
      });

      it('should continue searching when no results in first source', async () => {
        const localResults: SearchResult[] = [];
        const githubIndex: GitHubPortfolioIndex = {
          username: 'testuser',
          repository: 'dollhouse-portfolio',
          lastUpdated: new Date(),
          elements: new Map([[ElementType.PERSONA, [{
            path: 'personas/test.md',
            name: 'Test',
            elementType: ElementType.PERSONA,
            sha: 'abc123',
            htmlUrl: 'https://github.com/test/repo',
            downloadUrl: 'https://raw.githubusercontent.com/test/repo',
            lastModified: new Date(),
            size: 1024
          }]]]),
          totalElements: 1,
          sha: 'abc123'
        };

        mockLocalIndexManager.search.mockResolvedValue(localResults);
        mockGitHubIndexer.getIndex.mockResolvedValue(githubIndex);

        const results = await unifiedManager.search({ query: 'test' });

        // Should continue to GitHub when local is empty
        expect(results).toHaveLength(1);
        expect(results[0].source).toBe('github');
        expect(mockLocalIndexManager.search).toHaveBeenCalled();
        expect(mockGitHubIndexer.getIndex).toHaveBeenCalled();
      });
    });
  });
});
