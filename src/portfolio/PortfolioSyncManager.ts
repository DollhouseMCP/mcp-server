/**
 * PortfolioSyncManager - Handles synchronization between local and GitHub portfolios
 * 
 * Features:
 * - Download elements from GitHub portfolio
 * - Upload elements with consent
 * - Version comparison and diff viewing
 * - Privacy-first with explicit permissions
 * - Conflict resolution strategies
 * - Bulk operations with configuration checks
 */

import { formatOperationCall } from '../utils/operationCall.js';
import { DefinitionCommittedReadbackError } from '../elements/base/DefinitionCommittedReadbackError.js';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { visitSequentially } from '../utils/visitSequentially.js';
import { logger } from '../utils/logger.js';
import { ConfigManager, DollhouseConfig } from '../config/ConfigManager.js';
import { PortfolioManager } from './PortfolioManager.js';
import { PortfolioRepoManager } from './PortfolioRepoManager.js';
import { GitHubPortfolioIndexer, GitHubIndexEntry } from './GitHubPortfolioIndexer.js';
import type { UserGitHubCredentialSource } from '../security/tokenManager.js';
import { ContentValidator } from '../security/contentValidator.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { SecureYamlParser } from '../security/secureYamlParser.js';
import { assertCurrentMemoryTarget } from '../elements/memories/storedMemoryValues.js';
import { ElementType } from './types.js';
import { PortfolioElementAdapter } from '../tools/portfolio/PortfolioElementAdapter.js';
import { IFileOperationsService, isAbsentPathError } from '../services/FileOperationsService.js';
import { elementReadFailure } from '../elements/base/ElementReadError.js';
import { TenantMemoryOperationProvider, type BoundMemoryOperation } from '../storage/TenantMemoryOperationProvider.js';
import { withMemoryManager, type ElementManagerLookup } from '../elements/ElementManagerLookup.js';
import type { BaseElementManager, ElementUpdateTarget } from '../elements/base/BaseElementManager.js';
import type { IElement } from '../types/elements/IElement.js';
import type { DatabaseTenantMemoryRegistry } from '../storage/DatabaseTenantMemoryRegistry.js';

export interface SyncOperation {
  operation: 'download' | 'upload' | 'compare' | 'list-remote';
  element_name?: string;
  element_type?: ElementType;
  bulk?: boolean;
  version?: string;
  show_diff?: boolean;
  force?: boolean;
  confirm?: boolean;
}

export interface SyncResult {
  skipped?: boolean;
  success: boolean;
  message: string;
  data?: any;
  elements?: SyncElementInfo[];
  conflicts?: ConflictInfo[];
}

export interface SyncElementInfo {
  name: string;
  type: ElementType;
  localVersion?: string;
  remoteVersion?: string;
  status: 'new' | 'updated' | 'conflict' | 'unchanged' | 'local-only';
  action?: 'download' | 'upload' | 'skip';
}

export interface ConflictInfo {
  element: string;
  type: ElementType;
  localVersion: string;
  remoteVersion: string;
  localModified: Date;
  remoteModified: Date;
  resolution?: 'local' | 'remote' | 'manual';
}

export interface VersionInfo {
  version: string;
  timestamp: Date;
  author: string;
  hash: string;
  size: number;
  source: 'local' | 'remote';
}

export interface ElementDiff {
  element: string;
  type: ElementType;
  changes: {
    metadata?: {
      field: string;
      oldValue: any;
      newValue: any;
    }[];
    content?: {
      additions: number;
      deletions: number;
      diff: string;
    };
  };
}

export interface PortfolioSyncManagerDependencies {
  configManager: ConfigManager;
  portfolioManager: PortfolioManager;
  portfolioRepoManager: PortfolioRepoManager;
  indexer: GitHubPortfolioIndexer;
  fileOperations: IFileOperationsService;
  tokenManager: Pick<UserGitHubCredentialSource, 'getUserGitHubToken'>;
  memoryRegistry?: DatabaseTenantMemoryRegistry;
  managerLookup: ElementManagerLookup;
}

export class PortfolioSyncManager {
  private readonly memoryRegistry?: DatabaseTenantMemoryRegistry;
  private memoryOperation?: { readonly provider: TenantMemoryOperationProvider; readonly operation: BoundMemoryOperation };
  private originalBindingFailure?: { readonly cause: unknown };

  bindMemoryOperation(provider: TenantMemoryOperationProvider, operation: BoundMemoryOperation): PortfolioSyncManager {
    if (!(provider instanceof TenantMemoryOperationProvider)) throw new TypeError('Actual memory provider required');
    if (this.memoryRegistry) provider.assertRegistry(this.memoryRegistry);
    provider.assertOperation(operation);
    const bound = new PortfolioSyncManager({ configManager: this.configManager, portfolioManager: this.portfolioManager,
      portfolioRepoManager: this.repoManager, indexer: this.indexer, fileOperations: this.fileOperations,
      tokenManager: this.tokenManager, managerLookup: withMemoryManager(this.managerLookup, () => operation.manager), memoryRegistry: this.memoryRegistry });
    bound.memoryOperation = Object.freeze({ provider, operation });
    return bound;
  }

  private assertMemoryOperation(): void {
    if (this.originalBindingFailure) throw this.originalBindingFailure.cause;
    if (!this.memoryOperation) return;
    try { this.memoryOperation.provider.assertOperation(this.memoryOperation.operation); }
    catch (cause) { this.originalBindingFailure = { cause }; throw cause; }
  }

  private assertMutationType(type: ElementType, operation: 'download' | 'upload'): void {
    this.assertMemoryOperation();
    if (!this.memoryOperation) return;
    if (!Object.values(ElementType).includes(type)) throw new Error('Unknown portfolio mutation type');
    if (type === ElementType.MEMORY && this.memoryOperation.operation.manager.isGuardedHeadUpdateEnabled()) {
      throw new Error(operation === 'download'
        ? 'Guarded database memories support admitted UPDATE only; portfolio download cannot create or replace them'
        : 'Guarded database memory remote submission requires a local file and is unsupported; get_element_details or read-only console inspection is not equivalent submission or backup');
    }
  }

  private readonly configManager: ConfigManager;
  private readonly portfolioManager: PortfolioManager;
  private readonly repoManager: PortfolioRepoManager;
  private readonly indexer: GitHubPortfolioIndexer;
  private readonly fileOperations: IFileOperationsService;
  private readonly tokenManager: Pick<UserGitHubCredentialSource, 'getUserGitHubToken'>;
  private readonly managerLookup: ElementManagerLookup;

  constructor(dependencies: PortfolioSyncManagerDependencies) {
    this.configManager = dependencies.configManager;
    this.portfolioManager = dependencies.portfolioManager;
    this.repoManager = dependencies.portfolioRepoManager;
    this.indexer = dependencies.indexer;
    this.fileOperations = dependencies.fileOperations;
    this.tokenManager = dependencies.tokenManager;
    this.managerLookup = dependencies.managerLookup;
    this.memoryRegistry = dependencies.memoryRegistry;
  }
  
  /**
   * Main handler for sync operations
   */
  public async handleSyncOperation(params: SyncOperation): Promise<SyncResult> {
    this.assertMemoryOperation();
    if (this.memoryOperation) params = Object.freeze({...params});
    if (this.memoryRegistry && !this.memoryOperation) throw new Error('Authentic selected portfolio sync operation required');
    try {
      const config = this.configManager.getConfig();
      const configFailure = this.validateSyncOperationConfig(params, config);
      if (configFailure) {
        return configFailure;
      }
      const result = await this.dispatchSyncOperation(params);
      this.assertMemoryOperation();
      return result;
    } catch (error) {
      if (this.memoryOperation) throw error;
      logger.error('Sync operation failed', {
        operation: params.operation,
        error: error instanceof Error ? error.message : String(error)
      });
      
      return {
        success: false,
        message: `Sync operation failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private validateSyncOperationConfig(
    params: SyncOperation,
    config: DollhouseConfig
  ): SyncResult | null {
    if (!config.sync.enabled && params.operation !== 'list-remote') {
      return {
        success: false,
        message: `Sync is disabled. Enable it with: ${formatOperationCall('dollhouse_config', { action: 'set', setting: 'sync.enabled', value: 'true' })}`
      };
    }

    if (!params.bulk) {
      return null;
    }
    const bulkAllowed = this.isBulkOperationAllowed(params.operation, config);
    return bulkAllowed.allowed ? null : { success: false, message: bulkAllowed.message };
  }

  private async dispatchSyncOperation(params: SyncOperation): Promise<SyncResult> {
    switch (params.operation) {
      case 'list-remote':
        return await this.listRemoteElements(params.element_type);
      case 'download':
        return await this.handleDownloadOperation(params);
      case 'upload':
        return await this.handleUploadOperation(params);
      case 'compare':
        return await this.handleCompareOperation(params);
      default:
        return {
          success: false,
          message: `Unknown operation: ${params.operation}`
        };
    }
  }

  private async handleDownloadOperation(params: SyncOperation): Promise<SyncResult> {
    if (params.bulk) {
      return await this.bulkDownload(params.element_type, params.confirm);
    }
    if (!params.element_name) {
      return { success: false, message: 'Element name required for individual download' };
    }
    return await this.downloadElement(
      params.element_name,
      params.element_type!,
      params.version,
      params.force
    );
  }

  private async handleUploadOperation(params: SyncOperation): Promise<SyncResult> {
    if (params.bulk) {
      return await this.bulkUpload(params.element_type, params.confirm);
    }
    if (!params.element_name) {
      return { success: false, message: 'Element name required for individual upload' };
    }
    return await this.uploadElement(params.element_name, params.element_type!, params.confirm);
  }

  private async handleCompareOperation(params: SyncOperation): Promise<SyncResult> {
    if (!params.element_name || !params.element_type) {
      return { success: false, message: 'Element name and type required for comparison' };
    }
    return await this.compareVersions(params.element_name, params.element_type, params.show_diff);
  }
  
  /**
   * Check if bulk operation is allowed
   */
  private isBulkOperationAllowed(operation: string, config: DollhouseConfig): { allowed: boolean; message: string } {
    if (operation === 'download' && !config.sync.bulk.download_enabled) {
      return {
        allowed: false,
        message: `Bulk download is disabled. Enable with: ${formatOperationCall('dollhouse_config', { action: 'set', setting: 'sync.bulk.download_enabled', value: 'true' })}`
      };
    }
    
    if (operation === 'upload' && !config.sync.bulk.upload_enabled) {
      return {
        allowed: false,
        message: `Bulk upload is disabled. Enable with: ${formatOperationCall('dollhouse_config', { action: 'set', setting: 'sync.bulk.upload_enabled', value: 'true' })}`
      };
    }
    
    return { allowed: true, message: '' };
  }
  
  /**
   * List elements available in GitHub portfolio
   */
  private async listRemoteElements(filterType?: ElementType, credential?: string): Promise<SyncResult> {
    try {
      // Get GitHub token
      const token = credential ?? await this.requireGitHubToken();
      this.assertMemoryOperation();
      if (!token) {
        return {
          success: false,
          message: `GitHub authentication required. Call ${formatOperationCall('setup_github_auth')} first.`
        };
      }
      
      
      // Get index of GitHub portfolio
      const index = await this.indexer.getIndex(false, token);
      this.assertMemoryOperation();
      
      if (!index || index.totalElements === 0) {
        return {
          success: true,
          message: 'No elements found in GitHub portfolio',
          elements: []
        };
      }
      
      // Format elements for display
      const elements: SyncElementInfo[] = [];
      
      for (const [type, entries] of index.elements) {
        // Skip if filtering by type and this isn't the requested type
        if (filterType && type !== filterType) {
          continue;
        }
        
        for (const entry of entries) {
          elements.push({
            name: entry.name,
            type: type,
            remoteVersion: entry.version,
            status: 'unchanged',
            action: 'download'
          });
        }
      }
      
      return {
        success: true,
        message: `Found ${elements.length} elements in GitHub portfolio`,
        elements
      };
      
    } catch (error) {
      if (this.memoryOperation) throw error;
      return {
        success: false,
        message: `Failed to list remote elements: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
  
  /**
   * Download a specific element from GitHub
   */
  private async downloadElement(
    elementName: string,
    elementType: ElementType,
    version?: string,
    force?: boolean,
    credential?: string
  ): Promise<SyncResult> {
    this.assertMutationType(elementType, 'download');
    try {
      const config = this.configManager.getConfig();
      const validationFailure = this.validateDownloadElementName(elementName);
      if (validationFailure) {
        return validationFailure;
      }

      const token = credential ?? await this.requireGitHubToken();
      this.assertMemoryOperation();
      if (!token) {
        return { success: false, message: 'GitHub authentication required' };
      }

      const index = await this.indexer.getIndex(false, token);
      this.assertMemoryOperation();
      const entries = index.elements.get(elementType) || [];
      const entry = this.findRemoteElementEntry(elementName, entries);
      if (!entry) {
        return this.buildRemoteElementNotFoundResult(elementName, elementType, entries);
      }

      const manager = this.managerLookup.managerFor(elementType);
      const target = await this.readLocalElementContent(manager, entry.name);
      const localContent = target?.content ?? null;
      this.assertMemoryOperation();
      const remoteContent = await this.fetchRemoteElementContent(entry.downloadUrl, token);
      this.assertMemoryOperation();
      const securityFailure = this.validateRemoteContent(remoteContent);
      if (securityFailure) {
        return securityFailure;
      }

      if (elementType === ElementType.MEMORY && target?.content && manager.matchesStoredSource(remoteContent, target.content)) {
        assertCurrentMemoryTarget(target, await this.readLocalElementContent(manager, entry.name));
        this.assertMemoryOperation();
        return {success: true, skipped: true, message: 'Memory is already up to date'};
      }
      const conflictResult = this.resolveDownloadConflict({
        elementName,
        elementType,
        localContent,
        localModified: target?.modifiedAt ?? new Date(target?.element.metadata.modified ?? 0),
        remoteContent,
        entry,
        config,
        force,
      });
      this.assertMemoryOperation();
      if (conflictResult) {
        return conflictResult;
      }

      await this.persistDownloadedElement(manager, elementType, remoteContent, target, entry.path);
      this.assertMemoryOperation();

      logger.info('Element downloaded from GitHub', {
        element: elementName,
        type: elementType,
        version: entry.version,
        target: 'element-manager',
      });
      
      return {
        success: true,
        message: `Successfully downloaded '${elementName}' (${elementType}) from GitHub portfolio`
      };
      
    } catch (error) {
      if (error instanceof DefinitionCommittedReadbackError) {
        this.assertMemoryOperation();
        return { success: true, message: `Warning: ${error.message}` };
      }
      if (this.memoryOperation) throw error;
      return {
        success: false,
        message: `Failed to download element: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private validateDownloadElementName(elementName: string): SyncResult | null {
    const validation = UnicodeValidator.normalize(elementName);
    return validation.isValid
      ? null
      : {
          success: false,
          message: `Invalid element name: ${validation.detectedIssues?.[0] || 'unknown error'}`
        };
  }

  private async requireGitHubToken(): Promise<string | null> {
    return await this.tokenManager.getUserGitHubToken();
  }

  private findRemoteElementEntry(
    elementName: string,
    entries: GitHubIndexEntry[]
  ): GitHubIndexEntry | undefined {
    const exactMatch = entries.find(e => e.name === elementName);
    if (exactMatch) {
      return exactMatch;
    }

    const caseInsensitiveMatch = entries.find(e => e.name.toLowerCase() === elementName.toLowerCase());
    if (caseInsensitiveMatch) {
      return caseInsensitiveMatch;
    }

    const fuzzyMatch = this.findFuzzyMatch(elementName, entries);
    if (fuzzyMatch) {
      logger.info(`Fuzzy match found: '${elementName}' matched to '${fuzzyMatch.name}'`);
    }
    return fuzzyMatch ?? undefined;
  }

  private buildRemoteElementNotFoundResult(
    elementName: string,
    elementType: ElementType,
    entries: GitHubIndexEntry[]
  ): SyncResult {
    const suggestions = this.getSuggestions(elementName, entries);
    const suggestionLines = suggestions.map(s => `  • ${s.name}`).join('\n');
    const suggestionText = suggestions.length > 0
      ? `\n\nDid you mean one of these?\n${suggestionLines}`
      : '';
    return {
      success: false,
      message: `Element '${elementName}' (${elementType}) not found in GitHub portfolio${suggestionText}`
    };
  }

  private readLocalElementContent(manager: BaseElementManager<IElement>, name: string): Promise<ElementUpdateTarget<IElement> | undefined> {
    return manager.findForUpdate(name).catch(cause => {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ECONTENTCONFLICT' || code === 'ESTALE') throw cause;
      throw elementReadFailure(cause, path.basename(name));
    });
  }

  private async fetchRemoteElementContent(downloadUrl: string, token: string): Promise<string> {
    const response = await fetch(downloadUrl, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github.v3.raw'
      }
    });
    this.assertMemoryOperation();
    if (!response.ok) {
      throw new Error(`Failed to download: ${response.statusText}`);
    }
    return await response.text();
  }

  private validateRemoteContent(remoteContent: string): SyncResult | null {
    const validationResult = ContentValidator.validateAndSanitize(remoteContent);
    if (validationResult.isValid || validationResult.severity !== 'critical') {
      return null;
    }
    return {
      success: false,
      message: `Security issue detected in remote content: ${validationResult.detectedPatterns?.join(', ')}`
    };
  }

  private resolveDownloadConflict(args: {
    elementName: string;
    elementType: ElementType;
    localContent: string | null;
    localModified: Date;
    remoteContent: string;
    entry: GitHubIndexEntry;
    config: DollhouseConfig;
    force?: boolean;
  }): SyncResult | null {
    const { elementName, elementType, localContent, localModified, remoteContent, entry, config, force } = args;
    if (!localContent) {
      return null;
    }
    const localHash = createHash('sha256').update(localContent).digest('hex');
    const remoteHash = createHash('sha256').update(remoteContent).digest('hex');
    if (localHash === remoteHash) {
      return { success: true, skipped: true, message: `Element '${elementName}' is already up to date` };
    }
    if (!config.sync.individual.require_confirmation || force) {
      return null;
    }

    const diff = this.generateDiff(localContent, remoteContent);
    this.assertMemoryOperation();
    const conflictInfo = this.buildConflictInfo(elementName, elementType, localContent, entry, localModified);
    this.assertMemoryOperation();
    logger.warn('Sync conflict detected', { element: elementName, type: elementType, conflict: conflictInfo });
    return {
      success: false,
      message: `Local version exists. Please confirm download will overwrite:\n\n${diff}\n\nTo proceed, repeat the request to the 'portfolio_element_manager' operation with options: { force: true }`,
      data: { requiresConfirmation: true },
      conflicts: [conflictInfo]
    };
  }

  private async persistDownloadedElement(
    manager: BaseElementManager<IElement>, elementType: ElementType, remoteContent: string,
    target: ElementUpdateTarget<IElement> | undefined, remotePath: string,
  ): Promise<void> {
    this.assertMutationType(elementType, 'download');
    await manager.writeDefinitionContent(remoteContent, target ? { kind: 'replace', target } : { kind: 'create', path: path.basename(remotePath) });
    this.assertMemoryOperation();
  }

  /**
   * Upload a specific element to GitHub
   */
  private async uploadElement(
    elementName: string,
    elementType: ElementType,
    confirm?: boolean,
    credential?: string
  ): Promise<SyncResult> {
    this.assertMutationType(elementType, 'upload');
    try {
      const config = this.configManager.getConfig();
      const localPath = this.portfolioManager.getElementPath(elementType, `${elementName}.md`);
      const content = await this.readUploadContent(elementName, elementType, localPath);
      this.assertMemoryOperation();
      if (typeof content !== 'string') {
        return content;
      }

      const parsed = SecureYamlParser.parse(content, {
        maxYamlSize: 64 * 1024,
        validateContent: false,
        validateFields: false
      });

      const uploadValidationFailure = this.validateUploadContent(elementName, content, parsed.data, config);
      if (uploadValidationFailure) {
        return uploadValidationFailure;
      }

      if (config.sync.individual.require_confirmation && !confirm) {
        return {
          success: false,
          message: `Please confirm upload of '${elementName}' (${elementType}) to GitHub.\n\nContent preview:\n${content.substring(0, 500)}...\n\nTo proceed, repeat the request to the 'portfolio_element_manager' operation with options: { dry_run: false }`,
          data: { requiresConfirmation: true }
        };
      }

      const token = credential ?? await this.requireGitHubToken();
      this.assertMemoryOperation();
      if (!token) {
        return {
          success: false,
          message: 'GitHub authentication required'
        };
      }
      
      // Create a PortfolioElement for the adapter (fixes Issue #913)
      // Using PortfolioElementAdapter instead of incomplete IElement implementation
      const portfolioElement = {
        type: elementType,
        metadata: {
          name: elementName,
          description: parsed.data?.description || '',
          author: parsed.data?.author || 'unknown',
          created: parsed.data?.created || new Date().toISOString(),
          updated: new Date().toISOString(),
          version: parsed.data?.version || '1.0.0',
          tags: parsed.data?.tags || []
        },
        content: content
      };
      
      const adapter = new PortfolioElementAdapter(portfolioElement);
      return await this.saveElementToGitHub(adapter, elementName, elementType, token);
      
    } catch (error) {
      if (this.memoryOperation) throw error;
      return {
        success: false,
        message: `Failed to upload element: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private async readUploadContent(
    elementName: string,
    elementType: ElementType,
    localPath: string
  ): Promise<string | SyncResult> {
    try {
      return await this.fileOperations.readFile(localPath, { source: 'PortfolioSyncManager.uploadElement' });
    } catch (cause) {
      this.assertMemoryOperation();
      if (!isAbsentPathError(cause)) throw elementReadFailure(cause, path.basename(localPath));
      return {
        success: false,
        message: `Element '${elementName}' (${elementType}) not found locally`
      };
    }
  }

  private validateUploadContent(
    elementName: string,
    content: string,
    parsedData: any,
    config: DollhouseConfig
  ): SyncResult | null {
    if (parsedData?.privacy?.local_only === true) {
      return {
        success: false,
        message: `Element '${elementName}' is marked as local-only and cannot be uploaded`
      };
    }

    const validationResult = ContentValidator.validateAndSanitize(content);
    if (!validationResult.isValid && validationResult.severity === 'critical') {
      return {
        success: false,
        message: `Security issue detected: ${validationResult.detectedPatterns?.join(', ')}`
      };
    }

    return config.sync.privacy.scan_for_secrets
      ? this.validateNoUploadSecrets(content)
      : null;
  }

  private validateNoUploadSecrets(content: string): SyncResult | null {
    logger.debug('Scanning for secrets before upload');
    const secretPatterns = [
      /api[_-]?key\s*[:=]\s*['"][^'"]+['"]/gi,
      /secret\s*[:=]\s*['"][^'"]+['"]/gi,
      /password\s*[:=]\s*['"][^'"]+['"]/gi,
      /token\s*[:=]\s*['"][^'"]+['"]/gi,
      /private[_-]?key\s*[:=]\s*['"][^'"]+['"]/gi
    ];

    return secretPatterns.some(pattern => pattern.test(content))
      ? {
          success: false,
          message: 'Potential secret detected in content. Please review and remove sensitive information before uploading.'
        }
      : null;
  }

  private async saveElementToGitHub(
    adapter: PortfolioElementAdapter,
    elementName: string,
    elementType: ElementType,
    token: string
  ): Promise<SyncResult> {
    try {
      this.assertMutationType(elementType, 'upload');
      const url = await this.repoManager.saveElement(adapter, true, token);
      this.assertMemoryOperation();
      logger.info('Element uploaded to GitHub', { element: elementName, type: elementType, url });
      return {
        success: true,
        message: `Successfully uploaded '${elementName}' (${elementType}) to GitHub portfolio`,
        data: { url }
      };
    } catch (uploadError) {
      if (this.memoryOperation) throw uploadError;
      if (uploadError instanceof Error && uploadError.message.includes('repository does not exist')) {
        return {
          success: false,
          message: `GitHub portfolio repository not found. Please initialize it first with ${formatOperationCall('init_portfolio')}.`
        };
      }
      throw uploadError;
    }
  }
  
  /**
   * Compare local and remote versions
   */
  private async compareVersions(
    elementName: string,
    elementType: ElementType,
    showDiff?: boolean
  ): Promise<SyncResult> {
    try {
      const localPath = this.portfolioManager.getElementPath(elementType, `${elementName}.md`);
      const local = this.memoryOperation && elementType === ElementType.MEMORY && this.memoryOperation.operation.manager.isGuardedHeadUpdateEnabled()
        ? await this.loadSelectedMemoryVersion(elementName) : await this.loadLocalVersion(localPath);
      this.assertMemoryOperation();
      const token = await this.requireGitHubToken();
      this.assertMemoryOperation();
      if (!token) {
        return { success: false, message: 'GitHub authentication required' };
      }

      const index = await this.indexer.getIndex(false, token);
      this.assertMemoryOperation();
      const entries = index.elements.get(elementType) || [];
      const entry = entries.find(e => e.name === elementName);
      const remote = entry ? await this.loadRemoteVersion(entry, token) : { version: null, content: null };
      this.assertMemoryOperation();
      const result = this.buildVersionComparisonResult(
        elementName,
        elementType,
        local,
        remote,
        showDiff
      );
      this.assertMemoryOperation();

      return {
        success: true,
        message: `Version comparison for '${elementName}' (${elementType})`,
        data: result
      };
      
    } catch (error) {
      if (this.memoryOperation) throw error;
      return {
        success: false,
        message: `Failed to compare versions: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private async loadSelectedMemoryVersion(name: string): Promise<{ version: VersionInfo | null; content: string | null }> {
    this.assertMemoryOperation();
    const scope = this.memoryOperation!;
    const tenant = scope.provider.getOperationTenant(scope.operation);
    // This existing captured-read seam retains authoritative raw bytes. It does
    // not serialize a lossy export or grant upload/replacement authority.
    const observed = await scope.operation.manager.findGuardedMemoryForUpdate(name, tenant);
    this.assertMemoryOperation();
    if (!observed) return { version: null, content: null };
    const metadata = observed.memory.metadata;
    return { content: observed.content, version: { version: metadata.version ?? '1.0.0',
      timestamp: new Date(metadata.modified ?? metadata.created ?? 0), author: metadata.author ?? 'unknown',
      hash: createHash('sha256').update(observed.content).digest('hex'), size: Buffer.byteLength(observed.content), source: 'local' } };
  }

  private async loadLocalVersion(
    localPath: string
  ): Promise<{ version: VersionInfo | null; content: string | null }> {
    try {
      const content = await this.fileOperations.readFile(localPath, { source: 'PortfolioSyncManager.compareVersions' });
      this.assertMemoryOperation();
      const parsed = SecureYamlParser.parse(content, {
        maxYamlSize: 64 * 1024,
        validateContent: false,
        validateFields: false
      });
      return {
        content,
        version: {
          version: parsed.data?.version || '1.0.0',
          timestamp: new Date(parsed.data?.updated || parsed.data?.created || Date.now()),
          author: parsed.data?.author || 'unknown',
          hash: createHash('sha256').update(content).digest('hex'),
          size: Buffer.byteLength(content),
          source: 'local'
        }
      };
    } catch (cause) {
      this.assertMemoryOperation();
      if (isAbsentPathError(cause)) return { version: null, content: null };
      throw elementReadFailure(cause, path.basename(localPath));
    }
  }

  private async loadRemoteVersion(
    entry: GitHubIndexEntry,
    token: string
  ): Promise<{ version: VersionInfo | null; content: string | null }> {
    const response = await fetch(entry.downloadUrl, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github.v3.raw'
      }
    });
    this.assertMemoryOperation();
    if (!response.ok) {
      return { version: null, content: null };
    }

    const content = await response.text();
    this.assertMemoryOperation();
    return {
      content,
      version: {
        version: entry.version || '1.0.0',
        timestamp: entry.lastModified,
        author: entry.author || 'unknown',
        hash: createHash('sha256').update(content).digest('hex'),
        size: entry.size,
        source: 'remote'
      }
    };
  }

  private buildVersionComparisonResult(
    elementName: string,
    elementType: ElementType,
    local: { version: VersionInfo | null; content: string | null },
    remote: { version: VersionInfo | null; content: string | null },
    showDiff?: boolean
  ): any {
    const result: any = {
      element: elementName,
      type: elementType,
      local: local.version,
      remote: remote.version
    };

    result.status = this.getVersionComparisonStatus(local.version, remote.version);
    if (showDiff && local.content && remote.content && result.status === 'different') {
      result.diff = this.generateDiff(local.content, remote.content);
    }
    return result;
  }

  private getVersionComparisonStatus(
    localVersion: VersionInfo | null,
    remoteVersion: VersionInfo | null
  ): 'identical' | 'different' | 'local-only' | 'remote-only' | 'not-found' {
    if (localVersion && remoteVersion) {
      return localVersion.hash === remoteVersion.hash ? 'identical' : 'different';
    }
    if (localVersion) return 'local-only';
    if (remoteVersion) return 'remote-only';
    return 'not-found';
  }
  
  /**
   * Bulk download elements
   */
  private async bulkDownload(elementType?: ElementType, confirm?: boolean): Promise<SyncResult> {
    const config = this.configManager.getConfig();

    if (!config.sync.bulk.download_enabled) {
      return {
        success: false,
        message: 'Bulk download is not enabled in configuration'
      };
    }
    
    const token = await this.requireGitHubToken();
    this.assertMemoryOperation();
    if (!token) return { success: false, message: 'GitHub authentication required' };
    const remoteResult = await this.listRemoteElements(undefined, token);
    this.assertMemoryOperation();
    if (!remoteResult.success || !remoteResult.elements) {
      return remoteResult;
    }
    
    // Filter by type if specified
    let elementsToDownload = remoteResult.elements;
    if (elementType) {
      elementsToDownload = elementsToDownload.filter(e => e.type === elementType);
    }
    
    if (elementsToDownload.length === 0) {
      return {
        success: true,
        message: 'No elements to download',
        elements: []
      };
    }

    if (config.sync.bulk.require_preview && !confirm) {
      return this.buildBulkDownloadPreview(elementsToDownload);
    }

    for (const element of elementsToDownload) this.assertMutationType(element.type, 'download');
    const results = PortfolioSyncManager.createBulkDownloadResults();
    await visitSequentially(elementsToDownload.values(), async element => {
      await this.downloadBulkElement(element, results, token);
      this.assertMemoryOperation();
    });

    return {
      success: results.failed.length === 0,
      message: PortfolioSyncManager.buildBulkDownloadSummary(results),
      data: results
    };
  }

  private buildBulkDownloadPreview(elementsToDownload: SyncElementInfo[]): SyncResult {
    const lines = elementsToDownload.map(e => `- ${e.name} (${e.type})`).join('\n');
    return {
      success: false,
      message: `Bulk download preview:\n\n${elementsToDownload.length} elements will be downloaded:\n${lines}\n\nTo proceed, repeat the request to the 'portfolio_element_manager' operation with options: { dry_run: false }`,
      data: { requiresConfirmation: true },
      elements: elementsToDownload
    };
  }

  private static createBulkDownloadResults(): {
    downloaded: string[];
    skipped: string[];
    failed: Array<{ name: string; error: string }>;
  } {
    return { downloaded: [], skipped: [], failed: [] };
  }

  private async downloadBulkElement(
    element: SyncElementInfo,
    results: ReturnType<typeof PortfolioSyncManager.createBulkDownloadResults>,
    token: string
  ): Promise<void> {
    try {
      const result = await this.downloadElement(element.name, element.type, undefined, true, token);
      this.assertMemoryOperation();
      if (result.skipped) {
        results.skipped.push(element.name);
      } else if (result.success) {
        results.downloaded.push(element.name);
      } else {
        results.failed.push({ name: element.name, error: result.message || 'Unknown error' });
      }
    } catch (error) {
      if (this.memoryOperation) throw error;
      results.failed.push({
        name: element.name,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private static buildBulkDownloadSummary(
    results: ReturnType<typeof PortfolioSyncManager.createBulkDownloadResults>
  ): string {
    let message = `Bulk download complete:\n`;
    message += `- Downloaded: ${results.downloaded.length} elements\n`;
    message += `- Skipped (up to date): ${results.skipped.length} elements\n`;
    message += `- Failed: ${results.failed.length} elements`;
    if (results.failed.length > 0) {
      const lines = results.failed.map(f => `- ${f.name}: ${f.error}`).join('\n');
      message += `\n\nFailed downloads:\n${lines}`;
    }
    return message;
  }
  
  /**
   * Bulk upload elements
   */
  private async bulkUpload(elementType?: ElementType, confirm?: boolean): Promise<SyncResult> {
    const config = this.configManager.getConfig();
    
    if (!config.sync.bulk.upload_enabled) {
      return {
        success: false,
        message: 'Bulk upload is not enabled in configuration'
      };
    }
    
    const localElements = await this.listLocalElementsForUpload(elementType);
    this.assertMemoryOperation();
    
    if (localElements.length === 0) {
      return {
        success: true,
        message: 'No local elements to upload',
        elements: []
      };
    }
    
    if (config.sync.bulk.require_preview && !confirm) {
      return this.buildBulkUploadPreview(localElements);
    }

    for (const element of localElements) this.assertMutationType(element.type, 'upload');
    const token = await this.requireGitHubToken();
    this.assertMemoryOperation();
    if (!token) return { success: false, message: 'GitHub authentication required' };
    const results = PortfolioSyncManager.createBulkUploadResults();
    await visitSequentially(localElements.values(), async element => {
      await this.uploadBulkElement(element, results, token);
      this.assertMemoryOperation();
    });

    return {
      success: results.failed.length === 0,
      message: PortfolioSyncManager.buildBulkUploadSummary(results),
      data: results
    };
  }

  private async listLocalElementsForUpload(
    elementType?: ElementType
  ): Promise<Array<{ name: string; type: ElementType; path: string }>> {
    const types = elementType ? [elementType] : [
      ElementType.PERSONA,
      ElementType.SKILL,
      ElementType.TEMPLATE,
      ElementType.AGENT,
      ElementType.MEMORY,
      ElementType.ENSEMBLE
    ];
    const localElements: Array<{ name: string; type: ElementType; path: string }> = [];
    await visitSequentially(types.values(), async type => {
      await this.collectLocalElementsOfType(type, localElements);
      this.assertMemoryOperation();
    });
    return localElements;
  }

  private async collectLocalElementsOfType(
    type: ElementType,
    localElements: Array<{ name: string; type: ElementType; path: string }>
  ): Promise<void> {
    this.assertMemoryOperation();
    if (this.memoryOperation && type === ElementType.MEMORY && this.memoryOperation.operation.manager.isGuardedHeadUpdateEnabled()) {
      const memories = await this.memoryOperation.operation.manager.list();
      this.assertMemoryOperation();
      for (const memory of memories) localElements.push({ name: memory.metadata.name, type,
        // Discovery only: guarded uploads are refused before any filepath consumer.
        path: '' });
      return;
    }
    const dir = this.portfolioManager.getElementDir(type);
    try {
      const files = await this.fileOperations.listDirectory(dir);
      this.assertMemoryOperation();
      for (const file of files) {
        if (file.endsWith('.md')) {
          localElements.push({ name: file.replace('.md', ''), type, path: path.join(dir, file) });
        }
      }
    } catch (cause) {
      this.assertMemoryOperation();
      if (!isAbsentPathError(cause)) throw elementReadFailure(cause, type);
      logger.debug(`Directory for ${type} does not exist yet`);
    }
  }

  private buildBulkUploadPreview(
    localElements: Array<{ name: string; type: ElementType; path: string }>
  ): SyncResult {
    const previewElements: SyncElementInfo[] = localElements.map(e => ({
      name: e.name,
      type: e.type,
      status: 'local-only' as const,
      action: 'upload' as const
    }));
    const lines = localElements.map(e => `- ${e.name} (${e.type})`).join('\n');
    return {
      success: false,
      message: `Bulk upload preview:\n\n${localElements.length} elements will be uploaded:\n${lines}\n\nTo proceed, repeat the request to the 'portfolio_element_manager' operation with options: { dry_run: false }`,
      data: { requiresConfirmation: true },
      elements: previewElements
    };
  }

  private static createBulkUploadResults(): {
    uploaded: string[];
    skipped: string[];
    failed: Array<{ name: string; error: string }>;
  } {
    return { uploaded: [], skipped: [], failed: [] };
  }

  private async uploadBulkElement(
    element: { name: string; type: ElementType },
    results: ReturnType<typeof PortfolioSyncManager.createBulkUploadResults>,
    token: string
  ): Promise<void> {
    try {
      const result = await this.uploadElement(element.name, element.type, true, token);
      this.assertMemoryOperation();
      if (result.success) {
        results.uploaded.push(element.name);
      } else if (result.message?.includes('local-only')) {
        results.skipped.push(element.name);
      } else {
        results.failed.push({ name: element.name, error: result.message || 'Unknown error' });
      }
    } catch (error) {
      if (this.memoryOperation) throw error;
      results.failed.push({
        name: element.name,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private static buildBulkUploadSummary(
    results: ReturnType<typeof PortfolioSyncManager.createBulkUploadResults>
  ): string {
    let message = `Bulk upload complete:\n`;
    message += `- Uploaded: ${results.uploaded.length} elements\n`;
    message += `- Skipped (local-only): ${results.skipped.length} elements\n`;
    message += `- Failed: ${results.failed.length} elements`;
    if (results.failed.length > 0) {
      const lines = results.failed.map(f => `- ${f.name}: ${f.error}`).join('\n');
      message += `\n\nFailed uploads:\n${lines}`;
    }
    return message;
  }
  
  /**
   * Generate diff between two content versions
   */
  private generateDiff(local: string, remote: string): string {
    // Simple line-based diff for now
    const localLines = local.split('\n');
    const remoteLines = remote.split('\n');
    
    let diff = '';
    const maxLines = Math.max(localLines.length, remoteLines.length);
    
    for (let i = 0; i < maxLines && i < 10; i++) { // Show first 10 lines of diff
      const localLine = localLines[i] || '';
      const remoteLine = remoteLines[i] || '';
      
      if (localLine !== remoteLine) {
        if (localLine && !remoteLine) {
          diff += `- ${localLine}\n`;
        } else if (!localLine && remoteLine) {
          diff += `+ ${remoteLine}\n`;
        } else {
          diff += `- ${localLine}\n`;
          diff += `+ ${remoteLine}\n`;
        }
      }
    }
    
    if (maxLines > 10) {
      diff += `\n... ${maxLines - 10} more lines ...`;
    }
    
    return diff || 'No differences found';
  }

  /**
   * Build conflict metadata for UX/logging
   */
  private buildConflictInfo(
    elementName: string,
    elementType: ElementType,
    localContent: string,
    remoteEntry: GitHubIndexEntry,
    localModified: Date,
  ): ConflictInfo {
    const localMeta = this.extractMetadata(localContent);

    const remoteModified = remoteEntry.lastModified ? new Date(remoteEntry.lastModified) : new Date();

    return {
      element: elementName,
      type: elementType,
      localVersion: localMeta.version ?? 'unknown',
      remoteVersion: remoteEntry.version ?? 'unknown',
      localModified,
      remoteModified
    };
  }

  private extractMetadata(content: string): { version?: string } {
    try {
      const parsed = SecureYamlParser.parse(content, {
        maxYamlSize: 64 * 1024,
        validateContent: false,
        validateFields: false
      });
      return {
        version: parsed.data?.version
      };
    } catch (cause) {
      this.assertMemoryOperation();
      throw elementReadFailure(cause);
    }
  }
  
  /**
   * Find a fuzzy match for an element name
   */
  private findFuzzyMatch(searchName: string, entries: GitHubIndexEntry[]): GitHubIndexEntry | null {
    const search = searchName.toLowerCase().replaceAll(/[-_]/g, '');
    let bestMatch: typeof entries[0] | null = null;
    let bestScore = 0;
    
    for (const entry of entries) {
      // Normalize the entry name for comparison
      const normalized = entry.name.toLowerCase().replaceAll(/[-_]/g, '');
      
      // Calculate similarity score
      const score = this.calculateSimilarity(search, normalized);
      if (score > bestScore && score > 0.5) { // Minimum threshold of 0.5
        bestScore = score;
        bestMatch = entry;
      }
    }
    
    return bestMatch;
  }
  
  /**
   * Get suggestions for similar element names
   */
  private getSuggestions(searchName: string, entries: GitHubIndexEntry[]): Array<{name: string}> {
    const search = searchName.toLowerCase().replaceAll(/[-_]/g, '');
    const scored: Array<{entry: typeof entries[0]; score: number}> = [];
    
    for (const entry of entries) {
      const normalized = entry.name.toLowerCase().replaceAll(/[-_]/g, '');
      const score = this.calculateSimilarity(search, normalized);
      if (score > 0.3) { // Lower threshold for suggestions
        scored.push({ entry, score });
      }
    }
    
    // Sort by score and return top 5
    scored.sort((a, b) => b.score - a.score);
    return scored
      .slice(0, 5)
      .map(s => ({ name: s.entry.name }));
  }
  
  /**
   * Calculate similarity between two strings
   * Returns a score between 0 and 1
   */
  private calculateSimilarity(a: string, b: string): number {
    if (a === b) return 1.0;
    if (a.includes(b) || b.includes(a)) return 0.8;

    const wordsA = a.split(/[^a-z0-9]+/);
    const wordsB = b.split(/[^a-z0-9]+/);
    return this.calculateWordSimilarity(wordsA, wordsB);
  }

  private calculateWordSimilarity(wordsA: string[], wordsB: string[]): number {
    const overlapScore = PortfolioSyncManager.calculateWordOverlapScore(wordsA, wordsB);
    if (overlapScore > 0) {
      return overlapScore;
    }
    return PortfolioSyncManager.hasPartialWordMatch(wordsA, wordsB) ? 0.5 : 0;
  }

  private static calculateWordOverlapScore(wordsA: string[], wordsB: string[]): number {
    let matches = 0;
    for (const wordA of wordsA) {
      if (wordA && wordsB.includes(wordA)) {
        matches++;
      }
    }
    
    if (matches > 0) {
      const overlap = (matches * 2) / (wordsA.length + wordsB.length);
      return Math.max(0.6, overlap); // At least 0.6 for any word match
    }
    return 0;
  }

  private static hasPartialWordMatch(wordsA: string[], wordsB: string[]): boolean {
    for (const wordA of wordsA) {
      for (const wordB of wordsB) {
        if (
          wordA.length > 3 &&
          wordB.length > 3 &&
          (wordA.includes(wordB) || wordB.includes(wordA))
        ) {
          return true;
        }
      }
    }
    return false;
  }
}
