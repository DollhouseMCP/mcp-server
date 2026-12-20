import { requireCompleteCollection } from '../../../src/elements/base/CollectionReport.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';
import { visitSequentially } from '../../../src/utils/visitSequentially.js';
import { refusedElementContent } from '../../../src/services/validation/ElementRequestValidationError.js';
import { DefinitionCommittedReadbackError } from '../../../src/elements/base/DefinitionCommittedReadbackError.js';
import { pullFailureDetail } from '../../../src/handlers/PortfolioPullError.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { SECURITY_LIMITS } from '../../../src/security/constants.js';
import { ElementIndeterminateError, ElementMissingError, elementReadFailure, ElementUnreadableError } from '../../../src/elements/base/ElementReadError.js';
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
        matchesStoredSource: jest.fn(() => false),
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

  it.each(['executeBoundSyncActions', 'executeSyncActions'])('counts a corrected memory as skipped in %s', async method => {
    const manager = mockDeps.managerLookup.managerFor();
    mockDeps.managerLookup.managerFor.mockReturnValue(manager);
    const content = '---\nname: Example\nmaxEntries: 0\n---\nNotes';
    mockDeps.downloader.downloadFromGitHub.mockResolvedValue({content});
    const stored = content.replace('maxEntries: 0', 'maxEntries: 1000');
    manager.findForUpdate.mockResolvedValue({content: stored});
    manager.matchesStoredSource.mockReturnValue(true);
    const action = {type: ElementType.MEMORY, name: 'Example', path: 'example.md', action: 'update'};
    const actions = {toAdd: [], toUpdate: [action], toSkip: [], toDelete: []};
    const execute = () => (handler as any)[method](actions, 'owner', 'repo', [], 'token');
    await expect(execute()).resolves.toMatchObject({updated: 0, skipped: 1, refused: 0});
    expect(manager.matchesStoredSource).toHaveBeenCalledWith(content, stored);
    actions.toUpdate.push({...action, name: 'Missing'});
    manager.findForUpdate.mockResolvedValueOnce({content: stored}).mockResolvedValueOnce(undefined);
    if (method === 'executeBoundSyncActions') await expect(execute()).rejects.toMatchObject({committed: {update: []}});
    else await expect(execute()).resolves.toMatchObject({updated: 0, skipped: 1, refused: 1});
    expect(manager.writeDefinitionContent).not.toHaveBeenCalled();
  });

  it.each(['bound', 'unbound'])('keeps private identities out of all %s pull details', async mode => {
    const name = '../private\u202e';
    const action = {name, type: ElementType.SKILL, path: 'remote.md', action: 'add'};
    const errors = [new DefinitionIdentityChangeError(name, '[private](url)'),
      Object.assign(new Error('private'), {code: 'EEXIST', occupantName: '../private'}),
      new ElementIndeterminateError(name, {failures: [{reference: name, reason: 'private'}]}),
      refusedElementContent({path: 'content', reason: 'definition_invalid', message: 'private'})];
    const actions = {toAdd: [action], toUpdate: [], toDelete: [],
      toSkip: [{...action, reason: 'local definition unreadable: ' + name}],
      localFailures: [{type: action.type, reference: name, reason: name, loadIssue: {description: name}}]};
    const messages: string[] = [];
    const pull = handler as any;
    pull.appendInventoryNotices(actions, 'additive', messages);
    messages.push(pull.formatDryRunResults(actions, messages, '').content[0].text);
    const save = jest.spyOn(pull, 'downloadAndSaveElement');
    await visitSequentially(errors.values(), async error => {
      save.mockRejectedValueOnce(error);
      if (mode === 'bound') {
        const failure = await pull.executeBoundSyncActions(actions, 'owner', 'repo', messages, 'token').catch((e: Error) => e);
        expect(failure.message).toContain('its outcome is not confirmed');
        messages.push(failure.message);
      } else await pull.processDownloadActions([action], 'add', 'owner', 'repo', messages, 'token');
    });
    const output = messages.join(' ');
    expect(output).toContain('EIDENTITYCHANGE');
    expect(output).toContain('EEXIST');
    expect(output).not.toMatch(/private|\u202e|\\u202e|was not saved/u);
  });

  it.each(['bound', 'unbound'].flatMap(mode => [
    {mode, reason: 'definition_invalid' as const, expected: 'Enum parameter must have options defined'},
    {mode, reason: 'security_content_rejected' as const, expected: 'The definition did not pass validation.'},
  ]))('$mode shows only the matching remedy for $reason', async ({mode, reason, expected}) => {
    const first = {type: ElementType.SKILL, name: 'First', path: 'first.md', action: 'add'};
    const unsafe = {...first, name: '../private\u202E'};
    const actions = [first, unsafe, first];
    const refusal = refusedElementContent({path: 'metadata.parameters[0].options', reason, validationCode: 'MISSING_ENUM_OPTIONS', message: 'sensitive detail'});
    const manager = mockDeps.managerLookup.managerFor();
    mockDeps.managerLookup.managerFor.mockReturnValue(manager);
    const save = manager.writeDefinitionContent.mockResolvedValueOnce(undefined)
      .mockImplementationOnce((_content: string, _write: unknown, attempt: {refusedBeforeWrite?: true}) => {
        attempt.refusedBeforeWrite = true;
        throw refusal;
      }).mockResolvedValueOnce(undefined);
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const messages: string[] = [];
    if (mode === 'bound') {
      const failure = await (handler as any).executeBoundSyncActions({toAdd: actions, toUpdate: [], toDelete: [], toSkip: []},
        'owner', 'repo', messages).catch((error: Error) => error);
      expect(save).toHaveBeenCalledTimes(2);
      expect(failure.message).toContain('Earlier changes remain committed.');
      expect(failure.message).not.toContain('may also have changed storage');
      messages.push(failure.message);
    } else {
      await expect((handler as any).processDownloadActions(actions, 'add', 'owner', 'repo', messages, 'test-token')).resolves.toBe(2);
    }
    expect(save.mock.calls[1][2]).not.toBe(save.mock.calls[0][2]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({type: 'PORTFOLIO_FETCH_SUCCESS',
      details: expect.stringContaining('../private\\u202e')}));
    audit.mockRestore();
    const output = messages.join(' ');
    expect(output).toContain(`skills/unnamed element: metadata.parameters[0].options — ${expected} This definition was not saved.`);
    expect(output).not.toMatch(/private|sensitive|\u202E/u);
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

  it.each([
    new ElementMissingError('secret', undefined),
    {code: 'ENOENT', path: 'secret'},
  ])('reports a missing definition without disclosing its reference (case %#)', error => {
    const detail = pullFailureDetail(error);
    expect(detail).toBe(': ENOENT (requested file or element was not found)');
    expect(detail).not.toContain('secret');
  });

  it('includes an indeterminate refusal reason in progress', () => {
    expect(pullFailureDetail(new ElementIndeterminateError('Identity unclear', {
      failures: [{reference: 'foo.md', reason: 'Unreadable', loadIssue: {description: 'private text'}}],
    }))).toBe(': foo.md: Local definition unavailable');
  });

  it('reports each failure first discovered during rebuild after a successful download', async () => {
    jest.spyOn(handler as any, 'downloadAndSaveElement').mockResolvedValue(undefined);
    mockDeps.indexManager.rebuildIndex.mockImplementation(async () => {
      try {
        SecureYamlParser.parse('---\nname: [PRIVATE_MARKER\n---\nBody');
      } catch (cause) {
        const error = elementReadFailure(cause, 'bad.md');
        if (!(error instanceof ElementUnreadableError)) throw cause;
        requireCompleteCollection({complete: false, items: [], failures: [
          {reference: 'skills/bad.md', error},
          {reference: 'other.md', error: new ElementUnreadableError('PRIVATE_STORAGE')},
        ]});
      }
    });
    const messages: string[] = [];
    const result = await (handler as any).executeSyncActions({toAdd: [{type: ElementType.PERSONA, name: 'New'}],
      toUpdate: [], toDelete: [], toSkip: []}, 'user', 'repo', messages, 'test-token');
    expect(result).toMatchObject({added: 1, incomplete: true});
    const notice = messages.find(line => line.includes('Index rebuild incomplete'));
    expect(notice).toContain('skills/bad.md: content is not valid YAML');
    expect(notice).toContain('other.md: Local definition unavailable');
    expect(notice).not.toContain('PRIVATE');
  });

  it('uses the action name for an update failure without a reference', async () => {
    jest.spyOn(handler as any, 'downloadAndSaveElement').mockRejectedValue(new ElementUnreadableError('PRIVATE'));
    const messages: string[] = [];
    await (handler as any).executeSyncActions({toAdd: [], toUpdate: [{type: ElementType.SKILL, name: 'Foo'}],
      toDelete: [], toSkip: []}, 'user', 'repo', messages, 'test-token');
    expect(messages.join(' ')).toContain('Failed to update: skills/Foo: Local definition unavailable');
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
    expect(messages.join(' ')).toContain('Local definition unavailable');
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

      it.each([true, false])('reports only recognized skip reasons with dryRun=%s', async dryRun => {
        const action = {type: ElementType.SKILL, path: 'skills/one.md', action: 'skip' as const};
        mockDeps.syncComparer.compareElements.mockReturnValue({toAdd: [], toUpdate: [], toDelete: [], toSkip: [
          {...action, name: 'Current', reason: 'up to date'},
          {...action, name: 'AnotherCurrent', reason: 'up to date'},
          {...action, name: 'Legacy', reason: 'up-to-date'},
          {...action, name: 'Broken', reason: 'local definition unreadable: secret', unreadableReferences: ['one.md']},
          {...action, name: 'Unknown', reason: 'secret'},
        ]});
        const output = (await handler.executePull({...defaultOptions, dryRun}, '', 'test-token')).content[0].text;
        if (dryRun) {
          expect(output).toContain('skills/Current (up to date)');
          expect(output).toContain('skills/AnotherCurrent (up to date)');
          expect(output).toContain('skills/Legacy (up-to-date)');
        } else {
          expect(output).toContain('Skipped: 5');
          expect(output).not.toMatch(/Current|Legacy|up[ -]to[ -]date/u);
        }
        expect(output).toContain(dryRun ? 'Broken (local definition unreadable: skills/one.md)' : 'Broken: local definition unreadable: skills/one.md');
        expect(output).toContain(dryRun ? 'Unknown (skipped)' : 'Unknown: skipped');
        expect(output).not.toContain('secret');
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

      it('distinguishes redacted deletion targets by position', async () => {
        mockDeps.syncComparer.compareElements.mockReturnValue({toAdd: [], toUpdate: [], toSkip: [],
          toDelete: ['../secret', '[private](url)'].map(name => ({name, type: ElementType.SKILL, path: name, action: 'delete'}))});
        const output = (await handler.executePull({...defaultOptions, mode: 'mirror'}, '', 'test-token')).content[0].text;
        expect(output).toContain('1. unnamed element\n  2. unnamed element');
        expect(output).not.toMatch(/secret|private/u);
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
  it('redacts long and unsafe EEXIST occupant names', () => {
    const occupantName = 'a'.repeat(SECURITY_LIMITS.MAX_NAME_LENGTH + 200);
    const detail = pullFailureDetail({code: 'EEXIST', occupantName});
    expect(detail).toBe(`: EEXIST (element 'unnamed element' already exists)`);
    expect(pullFailureDetail({code: 'EEXIST', occupantName: `${occupantName}\nunsafe`})).toBe(detail);
  });

});
