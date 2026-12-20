import { DefinitionCommittedReadbackError } from '../../../src/elements/base/DefinitionCommittedReadbackError.js';
import { pullFailureDetail } from '../../../src/handlers/PortfolioPullError.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { SECURITY_LIMITS } from '../../../src/security/constants.js';
import { ElementIndeterminateError } from '../../../src/elements/base/ElementReadError.js';
import { DefinitionIdentityChangeError } from '../../../src/elements/base/DefinitionIdentityChangeError.js';
import { PortfolioPullHandler, PullOptions, PortfolioPullHandlerDependencies } from '../../../src/handlers/PortfolioPullHandler.js';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ElementType } from '../../../src/portfolio/types.js';
import type { SyncAction } from '../../../src/sync/PortfolioSyncComparer.js';

/**
 * UNIT TESTS for PortfolioPullHandler
 *
 * These tests focus on the handler's orchestration logic:
 * - Constructor validation
 * - Input validation (sync mode)
 * - Dry-run formatting
 * - Error handling
 * - Message formatting
 *
 * NOTE: Integration tests are needed for:
 * - Actual file download/save operations
 * - Actual file deletion operations
 * - GitHub API interactions
 * - Index rebuilding with real data
 *
 * See: TEST-COVERAGE-ANALYSIS.md for integration test requirements
 */

describe('PortfolioPullHandler', () => {
  let handler: InstanceType<typeof PortfolioPullHandler>;
  let mockDeps: any;

  beforeEach(() => {
    // Reset mocks
    jest.clearAllMocks();

    // Mock all dependencies
    mockDeps = {
      managerLookup: { managerFor: jest.fn(() => ({
        list: jest.fn(async () => []),
        summaryReport: jest.fn(async () => ({items: [], failures: [], complete: true})),
        resolveDeletionTarget: jest.fn(async (name: string) => ({ kind: 'element', storageIdentity: `${name}.md`, element: { metadata: { name } } })),
        deleteResolved: jest.fn(async () => undefined),
        findForUpdate: jest.fn(async () => undefined),
        writeDefinitionContent: jest.fn(async () => undefined),
      })) },
      portfolioRepoManager: {

      },
      githubIndexer: {
        getIndex: jest.fn(),
      },
      portfolioManager: {
        getElementDir: jest.fn().mockReturnValue('/mock/portfolio/personas'),
        initialize: jest.fn().mockResolvedValue(undefined),
      },
      indexManager: {
        rebuildIndex: jest.fn().mockResolvedValue(undefined),
        getElementsByType: jest.fn().mockResolvedValue([]),
      },
      syncComparer: {
        compareElements: jest.fn(),
      },
      downloader: {
        downloadFromGitHub: jest.fn().mockResolvedValue({ content: 'mock content' }),
      },
      fileOperations: {
        writeFile: jest.fn().mockResolvedValue(undefined),
        deleteFile: jest.fn().mockResolvedValue(undefined),
        createDirectory: jest.fn().mockResolvedValue(undefined),
      },
    };

    // Create handler with mocked dependencies
    handler = new PortfolioPullHandler(mockDeps as PortfolioPullHandlerDependencies);

  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it.each(['bound', 'unbound'])('%s counts a write committed before readback failure', async mode => {
    const action = { type: ElementType.PERSONA, name: 'Example', path: 'example.md', action: 'add' };
    const save = jest.spyOn(handler as any, 'downloadAndSaveElement').mockRejectedValue(
      new DefinitionCommittedReadbackError('example.md', new Error('readback failed')));
    const messages: string[] = [];
    if (mode === 'bound') {
      await expect((handler as any).executeBoundSyncActions({ toAdd: [action, action], toUpdate: [], toDelete: [], toSkip: [] },
        'owner', 'repo', messages)).rejects.toMatchObject({
        committed: { add: [{ type: ElementType.PERSONA, name: 'Example' }], update: [], delete: [] }, stage: 'readback',
      });
      expect(save).toHaveBeenCalledTimes(1);
      const failure = await (handler as any).executeBoundSyncActions({ toAdd: [action, action], toUpdate: [], toDelete: [], toSkip: [] },
        'owner', 'repo', []).catch((error: Error) => error);
      expect(failure.message).toContain('Committed add personas/Example, but reading it back failed:');
      expect(failure.message).toContain('No later actions were run.');
      expect(failure.message).not.toMatch(/Finalization failed|index rebuild|operation check|All planned actions ran/);
    } else {
      await expect((handler as any).processDownloadActions([action], 'add', 'owner', 'repo', messages, 'test-token')).resolves.toBe(1);
    }
    expect(messages.join(' ')).toMatch(/warning.*committed/i);
  });

  it.each(['add', 'delete'] as const)('%s progress omits raw storage errors', async operation => {
    const action = { type: ElementType.PERSONA, name: 'Example', path: 'example.md', action: operation };
    const method = operation === 'add' ? 'downloadAndSaveElement' : 'deleteLocalElement';
    const spy = jest.spyOn(handler as any, method);
    for (const code of ['EACCES', '23505', undefined, 'ECONTENTCONFLICT', 'EEXIST']) {
      spy.mockRejectedValue(Object.assign(new Error('/private/data secret driver detail'), { code, occupantName: 'Occupant' }));
      const messages: string[] = [];
      await (handler as any).executeSyncActions({ toAdd: operation === 'add' ? [action] : [],
        toDelete: operation === 'delete' ? [action] : [], toUpdate: [], toSkip: [] }, 'user', 'repo', messages, 'test-token');
      expect(messages.join(' ')).not.toMatch(/private|secret|driver/);
      if (code) expect(messages.join(' ')).toContain(code);
      if (code === 'EEXIST') expect(messages.join(' ')).toContain('Occupant');
    }
    spy.mockRejectedValue(new DefinitionIdentityChangeError('Original', 'Incoming'));
    const identityMessages: string[] = [];
    await (handler as any).executeSyncActions({ toAdd: operation === 'add' ? [action] : [],
      toDelete: operation === 'delete' ? [action] : [], toUpdate: [], toSkip: [] }, 'user', 'repo', identityMessages, 'test-token');
    expect(identityMessages.join(' ')).toContain('EIDENTITYCHANGE');
    expect(identityMessages.join(' ')).toContain('Original');
    expect(identityMessages.join(' ')).toContain('Incoming');
    spy.mockRejectedValue(Object.assign(new Error('driver detail'), { code: 'EEXIST', occupantName: '/private/data' }));
    const messages: string[] = [];
    await (handler as any).executeSyncActions({ toAdd: operation === 'add' ? [action] : [],
      toDelete: operation === 'delete' ? [action] : [], toUpdate: [], toSkip: [] }, 'user', 'repo', messages, 'test-token');
    expect(messages.join(' ')).not.toMatch(/private|driver/);
  });

  it.each(['moved', 'refused'] as const)('audits a matched delete attempt even when %s', async reason => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    try {
      const manager = mockDeps.managerLookup.managerFor();
      mockDeps.managerLookup.managerFor.mockReturnValue(manager);
      manager.resolveDeletionTarget.mockResolvedValue({ storageIdentity: 'actual-target.md' });
      manager.deleteResolved.mockRejectedValue(Object.assign(new Error('Changed'), {code: 'ECONTENTCONFLICT'}));
      const action: SyncAction = {type: ElementType.PERSONA, name: 'Display Name', path: 'irrelevant.md', action: 'delete',
        localReference: reason === 'moved' ? 'previous-target.md' : 'actual-target.md'};
      await expect((handler as any).deleteLocalElement(action)).rejects.toMatchObject({code: 'ECONTENTCONFLICT'});
      expect(audit).toHaveBeenCalledWith({type: 'ELEMENT_DELETED', severity: 'MEDIUM',
        source: 'PortfolioPullHandler.deleteLocalElement', details: `Attempting to delete: personas/${action.localReference}`});
      expect(audit.mock.calls.some(([event]) => event.details.startsWith('Successfully deleted:'))).toBe(false);
    } finally { audit.mockRestore(); }
  });

  it('audits the planned reference before a resolver refuses the delete', async () => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    try {
      const manager = mockDeps.managerLookup.managerFor();
      mockDeps.managerLookup.managerFor.mockReturnValue(manager);
      manager.resolveDeletionTarget.mockRejectedValue(new ElementIndeterminateError('Cannot resolve'));
      await expect((handler as any).deleteLocalElement({type: ElementType.SKILL, name: 'Foo', localReference: 'custom.md'})).rejects.toThrow('Cannot resolve');
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({details: 'Attempting to delete: skills/custom.md'}));
    } finally { audit.mockRestore(); }
  });

  it('includes an indeterminate refusal reason in progress', () => {
    expect(pullFailureDetail(new ElementIndeterminateError('Identity unclear', {
      failures: [{reference: 'foo.md', reason: 'Unreadable'}],
    }))).toContain('foo.md');
  });

  it('reports an incomplete rebuild after committed writes', async () => {
    jest.spyOn(handler as any, 'downloadAndSaveElement').mockResolvedValue(undefined);
    mockDeps.indexManager.rebuildIndex.mockRejectedValue(new ElementIndeterminateError('Incomplete index', {
      failures: [{reference: 'broken.md', reason: 'Unreadable'}],
    }));
    const messages: string[] = [];
    const result = await (handler as any).executeSyncActions({toAdd: [{type: ElementType.PERSONA, name: 'New'}],
      toUpdate: [], toDelete: [], toSkip: []}, 'user', 'repo', messages, 'test-token');
    expect(result.added).toBe(1);
    expect(messages.join(' ')).toContain('broken.md');
    expect(result.incomplete).toBe(true);
  });

  describe('constructor validation', () => {
    it('should throw error if portfolioManager is missing', () => {
      expect(() => {
        new PortfolioPullHandler({
          ...mockDeps,
          portfolioManager: null,
        } as any);
      }).toThrow('PortfolioPullHandler requires a PortfolioManager instance');
    });

    it('should throw error if githubIndexer is missing', () => {
      expect(() => {
        new PortfolioPullHandler({
          ...mockDeps,
          githubIndexer: null,
        } as any);
      }).toThrow('PortfolioPullHandler requires a GitHubPortfolioIndexer instance');
    });

    it('should throw error if indexManager is missing', () => {
      expect(() => {
        new PortfolioPullHandler({
          ...mockDeps,
          indexManager: null,
        } as any);
      }).toThrow('PortfolioPullHandler requires a PortfolioIndexManager instance');
    });

    it('should create default instances for optional dependencies', () => {
      const minimalHandler = new PortfolioPullHandler({
        portfolioRepoManager: null as any,
        portfolioManager: mockDeps.portfolioManager,
        githubIndexer: mockDeps.githubIndexer,
        indexManager: mockDeps.indexManager,
        syncComparer: null as any,
        downloader: null as any,
      });

      expect(minimalHandler).toBeDefined();
    });
  });

  describe('executePull', () => {
    const defaultOptions: PullOptions = {
      direction: 'pull',
      mode: 'additive',
    };

    describe('empty GitHub portfolio', () => {
      it('should return warning when GitHub portfolio is empty', async () => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 0,
          elements: [],
        });

        const result = await handler.executePull(defaultOptions, '>>', 'test-token');

        expect(result.content[0].text).toContain('⚠️ No elements found in GitHub portfolio');
        expect(result.content[0].text).toContain('Nothing to pull');
      });

      it('should return warning when GitHub index is null', async () => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue(null);

        const result = await handler.executePull(defaultOptions, '>>', 'test-token');

        expect(result.content[0].text).toContain('⚠️ No elements found in GitHub portfolio');
      });
    });

    describe('sync mode validation', () => {
      beforeEach(() => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 1,
          elements: [{ name: 'test', type: ElementType.PERSONA, path: 'personas/test.md' }],
          username: 'test-user',
          repository: 'dollhouse-portfolio',
        });
        mockDeps.syncComparer.compareElements.mockReturnValue({
          toAdd: [],
          toUpdate: [],
          toDelete: [],
          toSkip: [],
        });
      });

      it.each(['additive', 'mirror', 'backup'])('should accept valid sync mode: %s', async mode => {
        const result = await handler.executePull({ ...defaultOptions, mode }, '>>', 'test-token');
        expect(result.content[0].text).toContain('✅');
        expect(mockDeps.syncComparer.compareElements).toHaveBeenCalledWith(expect.anything(), expect.anything(), mode, expect.any(Map));
      });

      it('should default to additive mode when mode not specified', async () => {
        const options: PullOptions = { direction: 'pull' };
        await handler.executePull(options, '>>', 'test-token');

        expect(mockDeps.syncComparer.compareElements).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'additive',
          expect.any(Map)
        );
      });

      it('should normalize Unicode in sync mode to prevent homograph attacks', async () => {
        // This tests the security fix for Unicode normalization
        const options: PullOptions = { ...defaultOptions, mode: 'Additive' }; // Mixed case
        await handler.executePull(options, '>>', 'test-token');

        expect(mockDeps.syncComparer.compareElements).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'additive',
          expect.any(Map)
        );
      });
    });

    describe('dry-run mode', () => {
      beforeEach(() => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 3,
          elements: [
            { name: 'persona1', type: ElementType.PERSONA, path: 'personas/persona1.md' },
            { name: 'skill1', type: ElementType.SKILL, path: 'skills/skill1.md' },
          ],
          username: 'test-user',
          repository: 'dollhouse-portfolio',
        });
      });

      it('should return dry-run results without executing actions', async () => {
        const syncActions = {
          toAdd: [
            { name: 'new-persona', type: ElementType.PERSONA, path: 'personas/new.md', reason: '' } as SyncAction,
          ],
          toUpdate: [
            { name: 'old-skill', type: ElementType.SKILL, path: 'skills/old.md', reason: '' } as SyncAction,
          ],
          toDelete: [],
          toSkip: [
            { name: 'skip-template', type: ElementType.TEMPLATE, path: 'templates/skip.md', reason: 'up-to-date' } as SyncAction,
          ],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions, dryRun: true };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('🔍 **Dry Run Results**');
        expect(result.content[0].text).toContain('📥 **To Add (1):**');
        expect(result.content[0].text).toContain('personas/new-persona');
        expect(result.content[0].text).toContain('🔄 **To Update (1):**');
        expect(result.content[0].text).toContain('skills/old-skill');
        expect(result.content[0].text).toContain('🔗 **To Skip (1):**');
        expect(result.content[0].text).toContain('templates/skip-template (up-to-date)');
        expect(result.content[0].text).toContain('Run without `dry_run: true`');

        // Verify no actual operations were performed
        expect(mockDeps.downloader.downloadFromGitHub).not.toHaveBeenCalled();
      });

      it('should show deletions in dry-run for mirror mode', async () => {
        const syncActions = {
          toAdd: [],
          toUpdate: [],
          toDelete: [
            { name: 'to-delete', type: ElementType.AGENT, path: 'agents/delete.md', reason: '' } as SyncAction,
          ],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions, mode: 'mirror', dryRun: true };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('🗑️ **To Delete (1):**');
        expect(result.content[0].text).toContain('agents/to-delete');
      });
    });

    describe('deletion confirmation', () => {
      beforeEach(() => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 1,
          elements: [],
          username: 'test-user',
          repository: 'dollhouse-portfolio',
        });
      });

      it('should require confirmation for deletions in mirror mode', async () => {
        const syncActions = {
          toAdd: [],
          toUpdate: [],
          toDelete: [
            { name: 'delete1', type: ElementType.PERSONA, path: 'personas/delete1.md', reason: '' } as SyncAction,
            { name: 'delete2', type: ElementType.SKILL, path: 'skills/delete2.md', reason: '' } as SyncAction,
          ],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions, mode: 'mirror' };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('⚠️ Pull operation would delete 2 local elements');
        expect(result.content[0].text).toContain('delete1');
        expect(result.content[0].text).toContain('delete2');
        expect(result.content[0].text).toContain('{ operation: "sync_portfolio", params: { direction: "pull", mode: "mirror", confirm_deletions: false } }');
        expect(result.content[0].text).not.toContain('force: true');
      });

      it('should proceed with deletions when force is true', async () => {
        const syncActions = {
          toAdd: [],
          toUpdate: [],
          toDelete: [
            { name: 'delete1', type: ElementType.PERSONA, path: 'personas/delete1.md', reason: '' } as SyncAction,
          ],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions, mode: 'mirror', force: true };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('✅ **Portfolio Pull Complete**');
        // Note: Actual deletion logic would be tested in integration tests
      });

      it('should proceed with deletions when confirmDeletions is false', async () => {
        const syncActions = {
          toAdd: [],
          toUpdate: [],
          toDelete: [
            { name: 'delete1', type: ElementType.PERSONA, path: 'personas/delete1.md', reason: '' } as SyncAction,
          ],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions, mode: 'mirror', confirmDeletions: false };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('✅ **Portfolio Pull Complete**');
      });

      it('should not require confirmation for deletions in non-mirror modes', async () => {
        const syncActions = {
          toAdd: [],
          toUpdate: [],
          toDelete: [
            { name: 'delete1', type: ElementType.PERSONA, path: 'personas/delete1.md', reason: '' } as SyncAction,
          ],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        // Additive mode shouldn't have deletions, but if it does, no confirmation needed
        const options: PullOptions = { ...defaultOptions, mode: 'additive' };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('✅ **Portfolio Pull Complete**');
        expect(result.content[0].text).not.toContain('⚠️ Pull operation would delete');
      });
    });

    describe('successful pull operation', () => {
      beforeEach(() => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 2,
          elements: [
            { name: 'persona1', type: ElementType.PERSONA, path: 'personas/persona1.md' },
          ],
          username: 'test-user',
          repository: 'dollhouse-portfolio',
        });

        // Mock the private methods that do file I/O
        // This allows us to test the orchestration logic without file system operations
        jest.spyOn(handler as any, 'downloadAndSaveElement').mockResolvedValue(undefined);
        jest.spyOn(handler as any, 'deleteLocalElement').mockResolvedValue(undefined);
      });

      it('should show progress messages and summary', async () => {
        const syncActions = {
          toAdd: [
            { name: 'new1', type: ElementType.PERSONA, path: 'personas/new1.md', reason: '' } as SyncAction,
          ],
          toUpdate: [
            { name: 'update1', type: ElementType.SKILL, path: 'skills/update1.md', reason: '' } as SyncAction,
          ],
          toDelete: [],
          toSkip: [
            { name: 'skip1', type: ElementType.TEMPLATE, path: 'templates/skip1.md', reason: 'up-to-date' } as SyncAction,
          ],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('✅ **Portfolio Pull Complete**');
        expect(result.content[0].text).toContain('🔍 Fetching portfolio from GitHub');
        expect(result.content[0].text).toContain('📊 Found 2 elements on GitHub');
        expect(result.content[0].text).toContain('**Summary:**');
        expect(result.content[0].text).toContain('📥 Added: 1');
        expect(result.content[0].text).toContain('🔄 Updated: 1');
        expect(result.content[0].text).toContain('🔗 Skipped: 1');
      });

      it('should include deleted count when deletions occur', async () => {
        // Re-spy for this test
        jest.spyOn(handler as any, 'downloadAndSaveElement').mockResolvedValue(undefined);
        jest.spyOn(handler as any, 'deleteLocalElement').mockResolvedValue(undefined);

        const syncActions = {
          toAdd: [],
          toUpdate: [],
          toDelete: [
            { name: 'delete1', type: ElementType.MEMORY, path: 'memories/delete1.yaml', reason: '' } as SyncAction,
          ],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions, mode: 'mirror', force: true };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('🗑️ Deleted: 1');
      });

      it('should rebuild index after operations', async () => {
        // Re-spy for this test
        jest.spyOn(handler as any, 'downloadAndSaveElement').mockResolvedValue(undefined);
        jest.spyOn(handler as any, 'deleteLocalElement').mockResolvedValue(undefined);

        const syncActions = {
          toAdd: [
            { name: 'new1', type: ElementType.PERSONA, path: 'personas/new1.md', reason: '' } as SyncAction,
          ],
          toUpdate: [],
          toDelete: [],
          toSkip: [],
        };
        mockDeps.syncComparer.compareElements.mockReturnValue(syncActions);

        const options: PullOptions = { ...defaultOptions };
        await handler.executePull(options, '>>', 'test-token');

        // Planning uses manager summaries; rebuild follows committed operations.
        expect(mockDeps.indexManager.rebuildIndex).toHaveBeenCalled();
      });
    });

    describe('error handling', () => {
      it('should handle GitHub indexer errors', async () => {
        mockDeps.githubIndexer.getIndex.mockRejectedValue(new Error('GitHub API error'));

        const options: PullOptions = { ...defaultOptions };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('❌ Failed to pull portfolio');
        expect(result.content[0].text).toContain('GitHub API error');
      });

      it('should handle sync comparer errors', async () => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 1,
          elements: [],
          username: 'test-user',
          repository: 'dollhouse-portfolio',
        });
        mockDeps.syncComparer.compareElements.mockImplementation(() => {
          throw new Error('Comparison failed');
        });

        const options: PullOptions = { ...defaultOptions };
        const result = await handler.executePull(options, '>>', 'test-token');

        expect(result.content[0].text).toContain('❌ Failed to pull portfolio');
        expect(result.content[0].text).toContain('Comparison failed');
      });

      it('should include persona indicator in error messages', async () => {
        mockDeps.githubIndexer.getIndex.mockRejectedValue(new Error('Test error'));

        const options: PullOptions = { ...defaultOptions };
        const result = await handler.executePull(options, '[PERSONA] ', 'test-token');

        expect(result.content[0].text).toMatch(/^\[PERSONA\]/);
        expect(result.content[0].text).toContain('❌ Failed to pull portfolio');
      });
    });

    describe('persona indicator integration', () => {
      beforeEach(() => {
        mockDeps.githubIndexer.getIndex.mockResolvedValue({
          totalElements: 1,
          elements: [],
          username: 'test-user',
          repository: 'dollhouse-portfolio',
        });
        mockDeps.syncComparer.compareElements.mockReturnValue({
          toAdd: [],
          toUpdate: [],
          toDelete: [],
          toSkip: [],
        });
      });

      it('should prefix all messages with persona indicator', async () => {
        const indicator = '[TEST-PERSONA] ';
        const result = await handler.executePull(defaultOptions, indicator, 'test-token');

        expect(result.content[0].text).toMatch(/^\[TEST-PERSONA\]/);
      });

      it('should handle empty persona indicator', async () => {
        const result = await handler.executePull(defaultOptions, '', 'test-token');

        expect(result.content[0].text).toContain('✅');
      });
    });
  });
  it('caps an over-long EEXIST occupant name without weakening the safety filters', () => {
    const occupantName = 'a'.repeat(SECURITY_LIMITS.MAX_NAME_LENGTH + 200);
    const detail = pullFailureDetail({code: 'EEXIST', occupantName});
    expect(detail).toBe(`: EEXIST (element '${occupantName.slice(0, SECURITY_LIMITS.MAX_NAME_LENGTH)}' already exists)`);
    expect(pullFailureDetail({code: 'EEXIST', occupantName: `${occupantName}\nunsafe`})).toBe(': EEXIST');
  });

});
