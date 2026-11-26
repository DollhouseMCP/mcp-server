import { DefinitionCommittedReadbackError } from '../elements/base/DefinitionCommittedReadbackError.js';
import { PortfolioPullAbortedError, pullFailureDetail, safePullFailureReason, carryCompletedPull, pullFinalizationFailure, type PullProgress, type PullCommittedActions, type PullCommittedElement, type PullMutation } from './PortfolioPullError.js';
/**
 * PortfolioPullHandler - Handles pulling portfolio elements from GitHub
 * 
 * This handler implements the pull functionality for sync_portfolio,
 * enabling users to download their portfolio from GitHub to local storage.
 * Supports multiple sync modes (additive, mirror, backup) and dry-run.
 */

import { ElementIndeterminateError } from '../elements/base/ElementReadError.js';
import type { CollectionReport } from '../elements/base/CollectionReport.js';
import { PortfolioRepoManager } from '../portfolio/PortfolioRepoManager.js';
import { GitHubPortfolioIndexer } from '../portfolio/GitHubPortfolioIndexer.js';
import { PortfolioManager } from '../portfolio/PortfolioManager.js';
import { PortfolioIndexManager } from '../portfolio/PortfolioIndexManager.js';
import { ElementType } from '../portfolio/types.js';
import { logger } from '../utils/logger.js';
import { PortfolioSyncComparer, SyncMode, SyncAction, type SyncActions } from '../sync/PortfolioSyncComparer.js';
import { PortfolioDownloader } from '../sync/PortfolioDownloader.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { IFileOperationsService } from '../services/FileOperationsService.js';
import { TokenManager } from '../security/tokenManager.js';
import * as path from 'node:path';
import { visitSequentially } from '../utils/visitSequentially.js';
import { TenantMemoryOperationProvider, type BoundMemoryOperation } from '../storage/TenantMemoryOperationProvider.js';
import { withMemoryManager, type ElementManagerLookup } from '../elements/ElementManagerLookup.js';
import type { DatabaseTenantMemoryRegistry } from '../storage/DatabaseTenantMemoryRegistry.js';

export interface PullOptions {
  direction: string;
  mode?: string;
  force?: boolean;
  dryRun?: boolean;
  confirmDeletions?: boolean;
}

export interface PullResult {
  content: Array<{
    type: string;
    text: string;
  }>;
}

export interface PortfolioPullHandlerDependencies {
  portfolioRepoManager: PortfolioRepoManager;
  githubIndexer: GitHubPortfolioIndexer;
  portfolioManager: PortfolioManager;
  indexManager?: PortfolioIndexManager;
  memoryRegistry?: DatabaseTenantMemoryRegistry;
  syncComparer: PortfolioSyncComparer;
  downloader: PortfolioDownloader;
  fileOperations: IFileOperationsService;
  tokenManager: TokenManager;
  managerLookup: ElementManagerLookup;
}

export class PortfolioPullHandler {
  private memoryOperation?: { readonly provider: TenantMemoryOperationProvider; readonly operation: BoundMemoryOperation };

  /** The parent binds one authenticated operation; this clone never selects a manager again. */
  bindMemoryOperation(provider: TenantMemoryOperationProvider, operation: BoundMemoryOperation,
    indexManager: PortfolioIndexManager): PortfolioPullHandler {
    if (!(provider instanceof TenantMemoryOperationProvider)) throw new TypeError('Actual memory provider required');
    if (this.memoryRegistry) provider.assertRegistry(this.memoryRegistry);
    provider.assertOperation(operation);
    const bound = new PortfolioPullHandler({ portfolioRepoManager: this.portfolioRepoManager,
      githubIndexer: this.githubIndexer, portfolioManager: this.portfolioManager, indexManager,
      syncComparer: this.syncComparer, downloader: this.downloader, fileOperations: this.fileOperations,
      tokenManager: this.tokenManager, managerLookup: withMemoryManager(this.managerLookup, () => operation.manager), memoryRegistry: this.memoryRegistry });
    bound.memoryOperation = Object.freeze({ provider, operation });
    return bound;
  }

  private preparedPull?: Readonly<{ mode: SyncMode; username: string; repository: string;
    totalElements: number; localCount: number; actions: SyncActions }>;

  /** Guard BOTH before either direction mutates; retain only copied primitive decisions. */
  async preflightCombinedPull(options: PullOptions): Promise<void> {
    this.assertMemoryOperation();
    if (!this.memoryOperation) throw new Error('Authentic selected portfolio pull operation required');
    if (!this.memoryOperation.operation.manager.isGuardedHeadUpdateEnabled()) return;
    const mode = this.validateSyncMode(options.mode);
    const remote = await this.githubIndexer.getIndex(true);
    this.assertMemoryOperation();
    const local = await this.getAllLocalElements();
    this.assertMemoryOperation();
    const compared = this.syncComparer.compareElements(remote?.elements ?? new Map(), local.elements, mode, local.reports);
    const copy = (actions: SyncAction[]): SyncAction[] => {
      const result = actions.map(a => Object.freeze({type:a.type,name:a.name,path:a.path,action:a.action,
        reason:a.reason,localSha:a.localSha,remoteSha:a.remoteSha,localName:a.localName,localReference:a.localReference}));
      Object.freeze(result);
      return result;
    };
    const localFailures = compared.localFailures?.map(failure => Object.freeze({...failure}));
    if (localFailures) Object.freeze(localFailures);
    const actions = Object.freeze({localFailures,toAdd:copy(compared.toAdd),toUpdate:copy(compared.toUpdate),
      toDelete:copy(compared.toDelete),toSkip:copy(compared.toSkip)});
    for (const action of [...actions.toAdd,...actions.toUpdate,...actions.toDelete]) this.assertMutationType(action.type);
    this.preparedPull = Object.freeze({mode,username:remote?.username ?? '',repository:remote?.repository ?? '',
      totalElements:remote?.totalElements ?? 0,localCount:this.countElements(local.elements),actions});
  }

  private originalBindingFailure?: { readonly cause: unknown };
  private assertMemoryOperation(): void {
    if (this.originalBindingFailure) throw this.originalBindingFailure.cause;
    if (!this.memoryOperation) return;
    try { this.memoryOperation.provider.assertOperation(this.memoryOperation.operation); }
    catch (cause) { this.originalBindingFailure = { cause }; throw cause; }
  }

  private assertMutationType(type: ElementType): void {
    this.assertMemoryOperation();
    if (!this.memoryOperation) return;
    if (!Object.values(ElementType).includes(type)) throw new Error('Unknown portfolio mutation type');
    if (type === ElementType.MEMORY && this.memoryOperation.operation.manager.isGuardedHeadUpdateEnabled()) {
      throw new Error('Guarded database memories support admitted UPDATE only; portfolio pull cannot create, replace or delete them');
    }
  }

  private readonly portfolioRepoManager: PortfolioRepoManager;
  private readonly githubIndexer: GitHubPortfolioIndexer;
  private readonly portfolioManager: PortfolioManager;
  private readonly fixedIndex?: PortfolioIndexManager;
  private readonly memoryRegistry?: DatabaseTenantMemoryRegistry;
  private get indexManager(): PortfolioIndexManager {
    this.assertMemoryOperation();
    if (!this.fixedIndex) throw new Error('Authentic selected portfolio index required');
    return this.fixedIndex;
  }
  private readonly syncComparer: PortfolioSyncComparer;
  private readonly downloader: PortfolioDownloader;
  private readonly fileOperations: IFileOperationsService;
  private readonly tokenManager: TokenManager;
  private readonly managerLookup: ElementManagerLookup;

  constructor(dependencies: PortfolioPullHandlerDependencies) {
    if (!dependencies.portfolioManager) {
      throw new Error('PortfolioPullHandler requires a PortfolioManager instance');
    }
    if (!dependencies.githubIndexer) {
      throw new Error('PortfolioPullHandler requires a GitHubPortfolioIndexer instance');
    }
    if (!dependencies.indexManager && !dependencies.memoryRegistry) {
      throw new Error('PortfolioPullHandler requires a PortfolioIndexManager instance');
    }

    this.portfolioRepoManager = dependencies.portfolioRepoManager;
    this.githubIndexer = dependencies.githubIndexer;
    this.portfolioManager = dependencies.portfolioManager;
    this.fixedIndex = dependencies.indexManager;
    this.memoryRegistry = dependencies.memoryRegistry;
    this.syncComparer = dependencies.syncComparer;
    this.downloader = dependencies.downloader;
    this.fileOperations = dependencies.fileOperations;
    this.tokenManager = dependencies.tokenManager;
    this.managerLookup = dependencies.managerLookup;
  }

  private requiresDeletionConfirmation(actions: SyncActions, mode: SyncMode, options: PullOptions): boolean {
    return actions.toDelete.length > 0 && mode === 'mirror' && !options.force && options.confirmDeletions !== false;
  }

  private formatPullCompletion(
    results: Awaited<ReturnType<PortfolioPullHandler['executeSyncActions']>>,
    progressMessages: string[],
    personaIndicator: string,
    mode: SyncMode,
  ): PullResult {
      if (results.incomplete && mode !== 'additive' && !progressMessages.some(message => message.startsWith('Mirroring incomplete:'))) {
        progressMessages.push('Mirroring incomplete: some records were not compared or actions were refused.');
      }
      // Step 8: Return success summary
      return {
        content: [{
          type: "text",
          text: `${personaIndicator}${results.incomplete ? '⚠️ **Portfolio Pull Incomplete**' : '✅ **Portfolio Pull Complete**'}\n\n` +
                progressMessages.join('\n') + '\n\n' +
                `**Summary:**\n` +
                `  📥 Added: ${results.added}\n` +
                `  🔄 Updated: ${results.updated}\n` +
                `  🔗 Skipped: ${results.skipped}\n` +
                (results.deleted > 0 ? `  🗑️ Deleted: ${results.deleted}\n` : '') +
                (results.refused > 0 ? `  ⚠️ Refused: ${results.refused}\n` : '') +
                (results.incomplete ? '\nPull finished with skipped or refused records; synchronization is incomplete.'
                  : '\nYour local portfolio is now synchronized with GitHub!')
        }]
      };

  }

  /**
   * Execute the pull operation from GitHub to local portfolio
   */
  async executePull(options: PullOptions, personaIndicator: string): Promise<PullResult> {
    this.assertMemoryOperation();
    if (this.memoryRegistry && !this.memoryOperation) throw new Error('Authentic selected portfolio pull operation required');
    let completed: PullProgress | undefined;
    try {
      logger.info('Starting portfolio pull operation', { options });

      // Step 0: Ensure portfolio directory structure exists
      if (!this.memoryOperation) await this.portfolioManager.initialize();
      this.assertMemoryOperation();

      // Step 1: Validate sync mode
      const syncMode = this.preparedPull?.mode ?? this.validateSyncMode(options.mode);
      
      // Step 2: Fetch GitHub portfolio index
      const progressMessages: string[] = [];
      progressMessages.push('🔍 Fetching portfolio from GitHub...');
      
      const githubIndex = this.preparedPull ?? await this.githubIndexer.getIndex(true);
      this.assertMemoryOperation();
      
      if (!githubIndex || githubIndex.totalElements === 0) {
        return {
          content: [{
            type: "text",
            text: `${personaIndicator}⚠️ No elements found in GitHub portfolio. Nothing to pull.`
          }]
        };
      }
      
      progressMessages.push(`📊 Found ${githubIndex.totalElements} elements on GitHub`);
      
      // Step 3: Get local portfolio state
      this.assertMemoryOperation();
      const localElements = this.preparedPull ? {elements: new Map<ElementType, any[]>(), reports: new Map()} : await this.getAllLocalElements();
      this.assertMemoryOperation();
      progressMessages.push(`📁 Found ${this.preparedPull?.localCount ?? this.countElements(localElements.elements)} local elements`);
      
      // Step 4: Compare and determine sync actions
      const syncActions = this.preparedPull?.actions ?? this.syncComparer.compareElements(
        'elements' in githubIndex ? githubIndex.elements : new Map(), localElements.elements, syncMode, localElements.reports
      );
      
      this.appendInventoryNotices(syncActions, syncMode, progressMessages);

      // Step 5: Handle dry-run mode
      if (options.dryRun) {
        return this.formatDryRunResults(syncActions, progressMessages, personaIndicator);
      }
      
      // Step 6: Check for deletions requiring confirmation
      if (this.requiresDeletionConfirmation(syncActions, syncMode, options)) {
        const deletionList = syncActions.toDelete.map(a => '  - ' + a.name).join('\n');
        return {
          content: [{
            type: "text",
            text: `${personaIndicator}⚠️ Pull operation would delete ${syncActions.toDelete.length} local elements.\n\n` +
                  `Elements to delete:\n${deletionList}\n\n` +
                  progressMessages.join('\n') + '\n\n' +
                  `To proceed, run with \`force: true\` or \`confirmDeletions: false\``
          }]
        };
      }
      
      // Discover the entire mutation set before launching any partial write.
      this.assertPullMutationTypes(syncActions);
      if (this.memoryOperation) {
        await this.portfolioManager.initialize();
        this.assertMemoryOperation();
      }
      // Step 7: Execute sync actions
      const results = await this.executeSyncActions(
        syncActions, 
        githubIndex.username, 
        githubIndex.repository,
        progressMessages
      );
      
      if (results.committed) completed = {committed: results.committed, notices: progressMessages};
      this.assertMemoryOperation();
      return carryCompletedPull(this.formatPullCompletion(results, progressMessages, personaIndicator, syncMode), completed);
      
    } catch (error) {
      if (this.memoryOperation) throw pullFinalizationFailure(error, completed);
      logger.error('Portfolio pull failed', { error });
      return {
        content: [{
          type: "text",
          text: `${personaIndicator}❌ Failed to pull portfolio: ${error instanceof Error ? error.message : String(error)}`
        }]
      };
    }
  }

  private assertPullMutationTypes(syncActions: SyncActions): void {
    for (const action of [...syncActions.toAdd, ...syncActions.toUpdate, ...syncActions.toDelete]) {
      this.assertMutationType(action.type);
    }
  }

  /**
   * Validate and normalize sync mode
   * SECURITY FIX: Added Unicode normalization to prevent homograph attacks
   */
  private validateSyncMode(mode?: string): SyncMode {
    const validModes: SyncMode[] = ['additive', 'mirror', 'backup'];
    
    // SECURITY FIX: Normalize Unicode to prevent homograph attacks
    const normalizedMode = mode ? 
      UnicodeValidator.normalize(mode).normalizedContent : 
      'additive';
    
    const syncMode = normalizedMode.toLowerCase() as SyncMode;
    
    if (!validModes.includes(syncMode)) {
      throw new Error(`Invalid sync mode: ${mode}. Valid modes are: ${validModes.join(', ')}`);
    }
    
    return syncMode;
  }

  /**
   * Get all local elements organized by type
   */
  private async getAllLocalElements(): Promise<{elements: Map<ElementType, any[]>;
    reports: Map<ElementType, CollectionReport<unknown>>}> {
    const elements = new Map<ElementType, any[]>();
    const reports = new Map<ElementType, CollectionReport<unknown>>();
    await visitSequentially(Object.values(ElementType).values(), async type => {
      const report = await this.managerLookup.managerFor(type).summaryReport();
      this.assertMemoryOperation();
      reports.set(type, report);
      elements.set(type, report.items.map(entry => ({...entry, lastModified: new Date(entry.mtimeMs)})));
    });
    return {elements, reports};
  }

  private appendInventoryNotices(actions: SyncActions, mode: SyncMode, messages: string[]): void {
    const failures = actions.localFailures ?? [];
    if (!failures.length) return;
    const records = failures.filter(failure => failure.reference).length;
    const scopes = new Set(failures.filter(failure => !failure.reference).map(failure => failure.type)).size;
    const notice = `${records} local records not compared` + (scopes ? `; ${scopes} type inventories unavailable` : '');
    messages.push(`⚠️ ${notice}.`);
    for (const failure of failures) {
      messages.push(`Skipped local definition unreadable: ${failure.type}/${failure.reference || 'collection'} (${failure.reason})`);
    }
    for (const action of actions.toSkip) {
      if (action.reason?.startsWith('local definition unreadable:')) messages.push(`Skipped ${action.type}/${action.name}: ${action.reason}`);
    }
    if (mode === 'mirror' || mode === 'backup') messages.push(`Mirroring incomplete: ${notice}.`);
  }

  /**
   * Count total elements in a map
   */
  private countElements(elements: Map<ElementType, any[]>): number {
    let count = 0;
    for (const typeElements of elements.values()) {
      count += typeElements.length;
    }
    return count;
  }

  /**
   * Format dry-run results for display
   */
  private formatDryRunResults(
    syncActions: SyncActions,
    progressMessages: string[],
    personaIndicator: string
  ): PullResult {
    const lines = [
      `${personaIndicator}🔍 **Dry Run Results**`,
      '',
      ...progressMessages,
      '',
      '**Planned Actions:**'
    ];
    
    if (syncActions.toAdd.length > 0) {
      lines.push(`\n📥 **To Add (${syncActions.toAdd.length}):**`);
      syncActions.toAdd.forEach(action => {
        lines.push(`  - ${action.type}/${action.name}`);
      });
    }
    
    if (syncActions.toUpdate.length > 0) {
      lines.push(`\n🔄 **To Update (${syncActions.toUpdate.length}):**`);
      syncActions.toUpdate.forEach(action => {
        lines.push(`  - ${action.type}/${action.name}`);
      });
    }
    
    if (syncActions.toDelete.length > 0) {
      lines.push(`\n🗑️ **To Delete (${syncActions.toDelete.length}):**`);
      syncActions.toDelete.forEach(action => {
        lines.push(`  - ${action.type}/${action.name}`);
      });
    }
    
    if (syncActions.toSkip.length > 0) {
      lines.push(`\n🔗 **To Skip (${syncActions.toSkip.length}):**`);
      syncActions.toSkip.forEach(action => {
        lines.push(`  - ${action.type}/${action.name} (${action.reason})`);
      });
    }
    
    lines.push('', 'Run without `dryRun: true` to execute these changes.');
    
    return {
      content: [{
        type: "text",
        text: lines.join('\n')
      }]
    };
  }

  /**
   * Execute the sync actions
   */
  private async executeSyncActions(
    syncActions: SyncActions,
    username: string,
    repository: string,
    progressMessages: string[]
  ): Promise<{ added: number, updated: number, deleted: number, skipped: number, refused: number, incomplete: boolean, committed?: PullCommittedActions }> {
    if (this.memoryOperation) return this.executeBoundSyncActions(syncActions, username, repository, progressMessages);
    const results = {
      added: 0,
      updated: 0,
      deleted: 0,
      skipped: syncActions.toSkip.length,
      refused: 0,
      incomplete: Boolean(syncActions.localFailures?.length)
    };
    
    results.added = await this.processDownloadActions(syncActions.toAdd, 'add', username, repository, progressMessages);
    results.updated = await this.processDownloadActions(syncActions.toUpdate, 'update', username, repository, progressMessages);

    // Process deletions
    await visitSequentially(syncActions.toDelete.values(), async action => {
      try {
        progressMessages.push(`🗑️ Deleting: ${action.type}/${action.name}`);
        await this.deleteLocalElement(action);
        this.assertMemoryOperation();
        results.deleted++;
      } catch (error) {
        logger.error(`Failed to delete ${action.type}/${action.name}`, { error });
        progressMessages.push(`❌ Failed to delete: ${action.type}/${action.name}${pullFailureDetail(error)}`);
      }
    });
    
    // PERFORMANCE: Batch rebuild index after all operations complete
    if (results.added > 0 || results.updated > 0 || results.deleted > 0) {
      progressMessages.push('🔄 Rebuilding index...');
      results.incomplete = !(await this.rebuildAfterPull(progressMessages)) || results.incomplete;
    }
    
    results.refused = syncActions.toAdd.length + syncActions.toUpdate.length + syncActions.toDelete.length
      - results.added - results.updated - results.deleted;
    results.incomplete ||= results.refused > 0;
    return results;
  }

  /** Bound mutations are sequential: a failure must not launch or leave later actions running. */
  private async executeBoundSyncActions(actions: SyncActions, username: string, repository: string, messages: string[]) {
    const committed: Record<PullMutation, PullCommittedElement[]> = {add: [], update: [], delete: []};
    const groups = [ ['add', actions.toAdd], ['update', actions.toUpdate], ['delete', actions.toDelete] ] as const;
    await visitSequentially(groups.values(), async ([operation, group]) => {
      await visitSequentially(group.values(), async action => {
        try {
          this.assertMutationType(action.type);
          messages.push(`${operation}: ${action.type}/${action.name}`);
          if (operation === 'delete') await this.deleteLocalElement(action);
          else await this.downloadAndSaveElement(action, username, repository);
          committed[operation].push({type: action.type, name: action.name});
        } catch (cause) {
          if (cause instanceof DefinitionCommittedReadbackError) {
            committed[operation].push({ type: action.type, name: action.name });
            messages.push(`Warning: ${action.type}/${action.name}: ${cause.message}`);
            throw new PortfolioPullAbortedError(committed, messages,
              { stage: 'readback', action: { operation, type: action.type, name: action.name, reason: safePullFailureReason(cause.cause) } }, cause);
          }

          throw new PortfolioPullAbortedError(committed, messages,
            {stage: 'action', action: {operation, type: action.type, name: action.name,
              reason: safePullFailureReason(cause)}}, cause);
        }
      });
    });
    let incomplete = Boolean(actions.localFailures?.length);
    if (committed.add.length + committed.update.length + committed.delete.length > 0) {
      messages.push('🔄 Rebuilding index...');
      try { incomplete = !(await this.rebuildAfterPull(messages)) || incomplete; }
      catch (cause) { throw pullFinalizationFailure(cause, {committed, notices: messages}); }
    }
    return {added: committed.add.length, updated: committed.update.length, deleted: committed.delete.length,
      skipped: actions.toSkip.length, refused: 0, incomplete, committed};
  }

  private async rebuildAfterPull(messages: string[]): Promise<boolean> {
    try {
      await this.indexManager.rebuildIndex();
      this.assertMemoryOperation();
      return true;
    } catch (error) {
      this.assertMemoryOperation();
      if (!(error instanceof ElementIndeterminateError)) throw error;
      messages.push(`⚠️ Index rebuild incomplete: ${error.message}`);
      return false;
    }
  }

  private async processDownloadActions(actions: SyncAction[], operation: 'add' | 'update', username: string,
    repository: string, messages: string[]): Promise<number> {
    const batchSize = 5;
    let completed = 0;
    const offsets = Array.from({ length: Math.ceil(actions.length / batchSize) }, (_, index) => index * batchSize);
    await visitSequentially(offsets.values(), async offset => {
      const batch = actions.slice(offset, offset + batchSize);
      const results = await Promise.allSettled(batch.map(async action => {
        this.assertMutationType(action.type);
        const verb = operation === 'add' ? '📥 Downloading' : '🔄 Updating';
        messages.push(`${verb}: ${action.type}/${action.name}`);
        await this.downloadAndSaveElement(action, username, repository);
        this.assertMemoryOperation();
      }));
      this.assertMemoryOperation();
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') completed++;
        else if (result.reason instanceof DefinitionCommittedReadbackError) {
          completed++;
          messages.push(`Warning: ${batch[index].type}/${batch[index].name}: ${result.reason.message}`);
        }
        else {
          const action = batch[index];
          logger.error(`Failed to ${operation} ${action.type}/${action.name}`, { error: result.reason });
          messages.push(`❌ Failed to ${operation}: ${action.type}/${action.name}${pullFailureDetail(result.reason)}`);
        }
      });
    });
    return completed;
  }

  /**
   * Download element from GitHub and save locally
   * SECURITY: Added audit logging for GitHub operations
   */
  private async downloadAndSaveElement(
    action: SyncAction,
    username: string,
    repository: string
  ): Promise<void> {
    this.assertMutationType(action.type);
    // NOTE: Token should already be set on portfolioRepoManager (passed as dependency)
    // Don't re-fetch token here - it breaks dependency injection and test environments

    // SECURITY: Log the download operation for audit trail
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_FETCH_SUCCESS',
      severity: 'LOW',
      source: 'PortfolioPullHandler.downloadAndSaveElement',
      details: `Downloading element: ${action.type}/${action.name} from ${username}/${repository}`
    });
    
    const manager = this.managerLookup.managerFor(action.type);
    const target = action.action === 'update' ? await manager.findForUpdate(action.localName ?? action.name) : undefined;
    this.assertMutationType(action.type);
    if (action.action === 'update' && (!target || (action.localReference && target.path !== action.localReference))) {
      throw Object.assign(new Error('Matched element moved or disappeared before download'), { code: 'ECONTENTCONFLICT' });
    }

    // Download the element content
    const elementData = await this.downloader.downloadFromGitHub(
      this.portfolioRepoManager,
      action.path,
      username,
      repository
    );
    
    this.assertMutationType(action.type);
    const fileName = path.basename(action.path);
    await manager.writeDefinitionContent(elementData.content, target
      ? { kind: 'replace', target }
      : { kind: 'create', path: fileName });
    this.assertMemoryOperation();
    // SECURITY: Log successful save for audit trail
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'PortfolioPullHandler.downloadAndSaveElement',
      details: `Saved element to: ${action.type}/${fileName}`
    });
    
    // PERFORMANCE: Skip individual index rebuild - will batch rebuild after all operations
  }

  /**
   * Delete local element
   * SECURITY: Added audit logging for deletion operations
   */
  private async deleteLocalElement(action: SyncAction): Promise<void> {
    this.assertMutationType(action.type);
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_DELETED',
      severity: 'MEDIUM',
      source: 'PortfolioPullHandler.deleteLocalElement',
      details: `Attempting to delete: ${action.type}/${action.localReference ?? action.localName ?? action.name}`
    });
    const manager = this.managerLookup.managerFor(action.type);
    const target = await manager.resolveDeletionTarget(action.localName ?? action.name);
    this.assertMutationType(action.type);
    if (action.localReference && target.storageIdentity !== action.localReference) {
      throw Object.assign(new Error('Matched element moved before deletion'), { code: 'ECONTENTCONFLICT' });
    }
    await manager.deleteResolved(target);
    this.assertMemoryOperation();
    // PERFORMANCE: Skip individual index rebuild - will batch rebuild after all operations

    // SECURITY: Log successful deletion
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_DELETED',
      severity: 'MEDIUM',
      source: 'PortfolioPullHandler.deleteLocalElement',
      details: `Successfully deleted: ${action.type}/${target.storageIdentity}`
    });
  }

  /**
   * Get GitHub token from auth manager
   */
  private async getGitHubToken(): Promise<string> {
    const token = await this.tokenManager.getGitHubTokenAsync();
    this.assertMemoryOperation();
    if (!token) {
      throw new Error('GitHub authentication required. Please run setup_github_auth first.');
    }
    return token;
  }
}
