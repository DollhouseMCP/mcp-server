import { textResponse } from './textResponse.js';
import { bulletList } from '../utils/bulletList.js';
import { collectionInstallHint } from '../collection/collectionPath.js';
import { formatOperationCall } from '../utils/operationCall.js';
import { PortfolioPullAbortedError, pullResultFinalizationFailure } from './PortfolioPullError.js';
import { TenantMemoryOperationProvider, type BoundMemoryOperation } from '../storage/TenantMemoryOperationProvider.js';
import { elementReadFailure } from '../elements/base/ElementReadError.js';
import { collectionReportNotice } from '../elements/base/CollectionReport.js';
import { bindTenantMemoryIndexView, type TenantMemoryIndexDependencies } from '../portfolio/TenantMemoryIndexView.js';

import { GitHubAuthManager } from '../auth/GitHubAuthManager.js';
import { PortfolioManager, ElementType } from '../portfolio/PortfolioManager.js';
import { ConfigManager } from '../config/ConfigManager.js';
import { SecureErrorHandler } from '../security/errorHandler.js';
import { validateUsername } from '../security/InputValidator.js';
import { PortfolioCredentialError, PortfolioRepoManager, type PortfolioRepoOptions } from '../portfolio/PortfolioRepoManager.js';
import { getPortfolioRepositoryName } from '../config/portfolioConfig.js';
import { TokenManager, userOperationsProcessTokenVar } from '../security/tokenManager.js';
import { PortfolioPullHandler } from './PortfolioPullHandler.js';
import { PortfolioIndexManager } from '../portfolio/PortfolioIndexManager.js';
import { UnifiedIndexManager } from '../portfolio/UnifiedIndexManager.js';
import { logger } from '../utils/logger.js';
import { ErrorHandler } from '../utils/ErrorHandler.js';
import * as path from 'node:path';
import { visitSequentially } from '../utils/visitSequentially.js';
import { getElementIcon, getSourceIcon } from '../utils/index.js';
import { InitializationService } from '../services/InitializationService.js';
import { PersonaIndicatorService } from '../services/PersonaIndicatorService.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { FileOperationsService } from '../services/FileOperationsService.js';
import type { CollectionHandler } from './CollectionHandler.js';
import { normalizeElementType, formatElementTypesList } from '../utils/elementTypeNormalization.js';

/**
 * PortfolioHandler - Manages portfolio operations, status, configuration, and search
 *
 * Uses dependency injection for all services:
 * - InitializationService for setup tasks
 * - PersonaIndicatorService for persona indicator formatting
 * - GitHubAuthManager for authentication
 * - PortfolioManager for portfolio operations
 *
 * FIX: DMCP-SEC-006 - Security audit suppression
 * This handler delegates operations to PortfolioManager and related services.
 * Audit logging happens in the underlying services (GitHubAuthManager, PortfolioRepoManager).
 * @security-audit-suppress DMCP-SEC-006
 */
interface PortfolioSyncProgress {
    token: string;
    writeValidated: boolean;
    syncCount: number;
    totalElements: number;
    syncText: string;
    elementCounts: Record<string, number>;
    failedElements: Array<{type: string; name: string; error: string}>;
}

export class PortfolioHandler {
    private readonly memoryComposition?: { readonly provider: TenantMemoryOperationProvider; readonly dependencies: TenantMemoryIndexDependencies };
    private boundOperation?: { readonly provider: TenantMemoryOperationProvider; readonly operation: BoundMemoryOperation };
    private originalBindingFailure?: { readonly cause: unknown };
    private assertMemoryOperation(): void {
        if (this.originalBindingFailure) throw this.originalBindingFailure.cause;
        if (!this.boundOperation) return;
        try { this.boundOperation.provider.assertOperation(this.boundOperation.operation); }
        catch (cause) { this.originalBindingFailure = { cause }; throw cause; }
    }

    private withMemoryOperation<T>(action: (handler: PortfolioHandler) => Promise<T>): Promise<T> {
        if (!this.memoryComposition) return action(this);
        const provider = this.memoryComposition.provider;
        const capture = provider.capture();
        return provider.resolve(capture).then(operation => this.withCapturedMemoryOperation(provider, operation, action));
    }

    async withCapturedMemoryOperation<T>(provider: TenantMemoryOperationProvider, operation: BoundMemoryOperation,
        action: (handler: PortfolioHandler) => Promise<T>): Promise<T> {
        if (provider !== this.memoryComposition?.provider) throw new Error('Memory caller provider binding mismatch');
        provider.assertOperation(operation);
        const view = bindTenantMemoryIndexView(provider, operation, this.memoryComposition.dependencies);
        let result: T | undefined;
        try {
            if (!view.unifiedIndex) throw new Error('Selected remote index collaborators required');
            const bound = this.bindMemoryOperation(provider, operation, view);
            result = await action(bound);
            bound.assertMemoryOperation();
            provider.assertOperation(operation);
        } catch (cause) {
            try { await view.dispose(); } catch { /* Preserve the original action refusal. */ }
            throw pullResultFinalizationFailure(result, cause);
        }
        try {
            await view.dispose();
            this.assertMemoryOperation();
            provider.assertOperation(operation);
            return result;
        } catch (cause) {
            throw pullResultFinalizationFailure(result, cause);
        }
    }

    private readonly fixedPortfolioIndex?: PortfolioIndexManager;
    private readonly fixedUnifiedIndex?: UnifiedIndexManager;
    private get portfolioIndexManager(): PortfolioIndexManager {
        this.assertMemoryOperation();
        if (!this.fixedPortfolioIndex) throw new Error('Selected portfolio index required');
        return this.fixedPortfolioIndex;
    }
    private get unifiedIndexManager(): UnifiedIndexManager {
        this.assertMemoryOperation();
        if (!this.fixedUnifiedIndex) throw new Error('Selected unified index required');
        return this.fixedUnifiedIndex;
    }

    private bindMemoryOperation(provider: TenantMemoryOperationProvider, operation: BoundMemoryOperation,
        view: ReturnType<typeof bindTenantMemoryIndexView>): PortfolioHandler {
        provider.assertOperation(operation); view.assertCurrent();
        if (!view.unifiedIndex) throw new Error('Selected remote index collaborators required');
        const bound = new PortfolioHandler(this.githubAuthManager, this.portfolioManager,
            this.portfolioPullHandler.bindMemoryOperation(provider, operation, view.portfolioIndex),
            view.portfolioIndex, view.unifiedIndex, this.initService, this.indicatorService,
            this.configManager, this.fileOperations, this.tokenManager, this.portfolioRepoManager,
            this.collectionHandler?.bindMemoryOperation(provider, operation, view));
        bound.boundOperation = Object.freeze({ provider, operation });
        return bound;
    }

    private readonly fileOperations: FileOperationsService;
    private readonly tokenManager: TokenManager;
    private readonly portfolioRepoManager: PortfolioRepoManager;

    constructor(
        private readonly githubAuthManager: GitHubAuthManager,
        private readonly portfolioManager: PortfolioManager,
        private readonly portfolioPullHandler: PortfolioPullHandler,
        portfolioIndexManager: PortfolioIndexManager | undefined,
        unifiedIndexManager: UnifiedIndexManager | undefined,
        private readonly initService: InitializationService,
        private readonly indicatorService: PersonaIndicatorService,
        private readonly configManager: ConfigManager,
        fileOperations: FileOperationsService,
        tokenManager: TokenManager,
        portfolioRepoManager: PortfolioRepoManager,
        private readonly collectionHandler?: CollectionHandler,
        memoryComposition?: { readonly provider: TenantMemoryOperationProvider; readonly dependencies: TenantMemoryIndexDependencies }
    ) {
        if (arguments.length >= 13) {
            if (!(memoryComposition?.provider instanceof TenantMemoryOperationProvider)) throw new TypeError('Actual memory caller provider required');
            this.memoryComposition = Object.freeze({ ...memoryComposition });
        } else {
            this.fixedPortfolioIndex = portfolioIndexManager;
            this.fixedUnifiedIndex = unifiedIndexManager;
        }
        // Validation moved to constructor parameters with readonly
        if (!portfolioPullHandler) {
            throw new Error('PortfolioHandler requires a PortfolioPullHandler instance');
        }
        if (!portfolioIndexManager && !this.memoryComposition) {
            throw new Error('PortfolioHandler requires a PortfolioIndexManager instance');
        }
        if (!unifiedIndexManager && !this.memoryComposition) {
            throw new Error('PortfolioHandler requires a UnifiedIndexManager instance');
        }
        if (!portfolioRepoManager) {
            throw new Error('PortfolioHandler requires a PortfolioRepoManager instance');
        }
        // Initialize services
        this.fileOperations = fileOperations;
        this.tokenManager = tokenManager;
        this.portfolioRepoManager = portfolioRepoManager;
    }

    private async countElementsInDir(dirPath: string): Promise<number> {
        this.assertMemoryOperation();
        if (this.boundOperation && dirPath === this.portfolioManager.getElementDir(ElementType.MEMORY)) {
            const memories = await this.boundOperation.operation.manager.list();
            this.assertMemoryOperation();
            return memories.length;
        }
        try {
            const exists = await this.fileOperations.exists(dirPath);
            this.assertMemoryOperation();
            if (!exists) {
                return 0;
            }
            const files = await this.fileOperations.listDirectory(dirPath);
            this.assertMemoryOperation();
            return files.filter(file =>
                file.endsWith('.md') ||
                file.endsWith('.json') ||
                file.endsWith('.yaml')
            ).length;
        } catch (cause) {
            this.assertMemoryOperation();
            throw elementReadFailure(cause, dirPath);
        }
    }

    private async getElementsList(elementType: string): Promise<string[]> {
        const elementTypeEnum = normalizeElementType(elementType);
        if (!elementTypeEnum) {
            throw new Error(`Invalid element type: '${elementType}'. Valid types are: ${formatElementTypesList()}`);
        }

        const dirPath = this.portfolioManager.getElementDir(elementTypeEnum);

        try {
            const exists = await this.fileOperations.exists(dirPath);
            this.assertMemoryOperation();
            if (!exists) {
                logger.debug(`[PortfolioHandler] Element directory doesn't exist yet: ${dirPath}`);
                return [];
            }
            const files = await this.fileOperations.listDirectory(dirPath);
            this.assertMemoryOperation();

            return files
                .filter(file => file.endsWith('.md') || file.endsWith('.json') || file.endsWith('.yaml'))
                .map(file => file.replace(/\.(md|json|yaml)$/i, ''));
        } catch (error: any) {
            if (this.boundOperation) { throw error; }
            if (error.code === 'ENOENT') {
                logger.debug(`[PortfolioHandler] Element directory doesn't exist yet: ${dirPath}`);
                return [];
            }

            logger.warn('Error in getElementsList', {
                elementType,
                error: error.message,
                code: error.code,
            });

            throw new Error(
                error.code === 'ENOENT'
                    ? `Element directory not found for type '${elementType}'. Directory may not exist yet.`
                    : `Failed to read elements directory for type '${elementType}': ${error.message || 'Unknown file system error'}`
            );
        }
    }

    private async loadElementByType(elementName: string, elementType: string): Promise<any> {
        const sanitizedName = path.basename(elementName);

        const elementTypeEnum = normalizeElementType(elementType);
        if (!elementTypeEnum) {
            throw new Error(`Invalid element type: '${elementType}'. Valid types are: ${formatElementTypesList()}`);
        }

        const dirPath = this.portfolioManager.getElementDir(elementTypeEnum);
        const extensions = ['.md', '.json', '.yaml', '.yml'];
        const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

        let content: string | null = null;
        let foundFile: string | null = null;

        for (const ext of extensions) {
            const filePath = path.join(dirPath, `${sanitizedName}${ext}`);
            try {
                const stats = await this.fileOperations.stat(filePath);
                this.assertMemoryOperation();
                if (stats.size > MAX_FILE_SIZE) {
                    throw new Error(`File size exceeds limit of 10MB: ${stats.size} bytes`);
                }

                content = await this.fileOperations.readFile(filePath, {
                    encoding: 'utf-8',
                    source: 'PortfolioHandler.loadElementByType'
                });
                foundFile = filePath;
                break;
            } catch (err: any) {
          this.assertMemoryOperation();
            if (this.boundOperation) { throw err; }
                if (err.code !== 'ENOENT') {
                    throw err;
                }
            }
        }

        if (!foundFile) {
            throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
        }

        return {
            id: `${elementType}_${sanitizedName}_${Date.now()}`,
            type: elementTypeEnum,
            version: '1.0.0',
            metadata: {
                name: sanitizedName,
                description: `Loaded from ${path.basename(foundFile)}`,
                author: 'unknown',
                created: new Date().toISOString(),
                modified: new Date().toISOString(),
                tags: [],
            },
            validate: () => ({
                isValid: true,
                errors: [] as any[],
                warnings: [] as any[],
            }),
            serialize: () => content || '',
            deserialize: () => {},
            getStatus: () => ({ status: 'active' as const }),
            content: content || '',
            filename: path.basename(foundFile),
        } as any;
    }

    portfolioStatus(username?: string): ReturnType<PortfolioHandler['portfolioStatusBody']> {
        return this.withMemoryOperation(bound => bound.portfolioStatusBody(username));
    }

    private invalidPortfolioUsername(username?: string) {
          // Validate username parameter if provided
          if (username && typeof username === 'string') {
            try {
              validateUsername(username);
            } catch (error) {
              if (this.boundOperation) { throw error; }
              return {
                content: [{
                  type: "text",
                  text: `${this.indicatorService.getPersonaIndicator()}❌ Invalid username: ${error instanceof Error ? error.message : 'Validation failed'}`
                }]
              };
            }
          }
    
          return undefined;
    }

    private processTokenHint(): string {
        const tokenVar = userOperationsProcessTokenVar();
        return tokenVar
            ? `\n${tokenVar} is set in the environment and is used first. If GitHub has rejected it, replace or unset it.`
            : '';
    }

    private authRequiredResponse() {
        const guidance = `${this.indicatorService.getPersonaIndicator()}❌ **GitHub Authentication Required**

🔐 **Quick Setup**:
1. Run: \`${formatOperationCall('setup_github_auth')}\` to authenticate
2. Or use: \`gh auth login --web\` if you have GitHub CLI

📝 **What this enables**:
• Upload elements to your GitHub portfolio
• Sync your local portfolio with GitHub
• Share elements with the community

🌐 **Need help?** Visit: https://docs.anthropic.com/en/docs/claude-code/oauth-setup`;
        return { content: [{ type: 'text', text: guidance + this.processTokenHint() }] };
    }

    private async portfolioStatusBody(username?: string) {
        this.assertMemoryOperation();
        try {
          // FIX: DMCP-SEC-006 - Add security audit logging for portfolio access
          SecurityMonitor.logSecurityEvent({
            type: 'PORTFOLIO_FETCH_SUCCESS',
            severity: 'LOW',
            source: 'PortfolioHandler.portfolioStatus',
            details: `Portfolio status check for ${username || 'current user'}`
          });

          const invalidUsername = this.invalidPortfolioUsername(username);
          if (invalidUsername) return invalidUsername;

          // Get current user if username not provided
          let targetUsername = username;
          if (!targetUsername) {
            const authStatus = await this.githubAuthManager.getAuthStatus();
            this.assertMemoryOperation();
            if (!authStatus.isAuthenticated || !authStatus.username) {
              return this.authRequiredResponse();
            }
            targetUsername = authStatus.username;
          }
    
          // Check if portfolio exists
          const portfolioExists = await this.portfolioRepoManager.checkPortfolioExists(targetUsername);
          this.assertMemoryOperation();

          let statusText = `${this.indicatorService.getPersonaIndicator()}📊 **Portfolio Status for ${targetUsername}**\n\n`;

          if (portfolioExists) {
            statusText += `✅ **Repository**: ${this.portfolioRepoManager.getRepositoryName()} exists\n`;
            statusText += `🔗 **URL**: https://github.com/${targetUsername}/${this.portfolioRepoManager.getRepositoryName()}\n\n`;
            
            // Get local elements count
            const personasPath = this.portfolioManager.getElementDir(ElementType.PERSONA);
            const skillsPath = this.portfolioManager.getElementDir(ElementType.SKILL);
            const templatesPath = this.portfolioManager.getElementDir(ElementType.TEMPLATE);
            const agentsPath = this.portfolioManager.getElementDir(ElementType.AGENT);
            const memoriesPath = this.portfolioManager.getElementDir(ElementType.MEMORY);
            const ensemblesPath = this.portfolioManager.getElementDir(ElementType.ENSEMBLE);
    
            const [personas, skills, templates, agents, memories, ensembles] = await Promise.all([
              this.countElementsInDir(personasPath),
              this.countElementsInDir(skillsPath),
              this.countElementsInDir(templatesPath),
              this.countElementsInDir(agentsPath),
              this.countElementsInDir(memoriesPath),
              this.countElementsInDir(ensemblesPath)
            ]);
            this.assertMemoryOperation();
    
            const totalElements = personas + skills + templates + agents + memories + ensembles;
            statusText += `📈 **Local Elements**:\n`;
            statusText += `  • Personas: ${personas}\n`;
            statusText += `  • Skills: ${skills}\n`;
            statusText += `  • Templates: ${templates}\n`;
            statusText += `  • Agents: ${agents}\n`;
            statusText += `  • Memories: ${memories}\n`;
            statusText += `  • Ensembles: ${ensembles}\n`;
            statusText += `  • **Total**: ${totalElements}\n\n`;
    
            statusText += `🔄 **Sync Status**: Use \`${formatOperationCall('sync_portfolio')}\` to update GitHub\n`;
          } else {
            statusText += `❌ **Repository**: No portfolio found\n`;
            statusText += `💡 **Next Step**: Use \`${formatOperationCall('init_portfolio')}\` to create one\n\n`;
            
            statusText += `📝 **What you'll get**:\n`;
            statusText += `  • GitHub repository for your elements\n`;
            statusText += `  • Organized folder structure\n`;
            statusText += `  • README with usage instructions\n`;
            statusText += `  • Easy sharing and backup\n`;
          }
    
          return {
            content: [{
              type: "text",
              text: statusText
            }]
          };
    
        } catch (error) {
          if (error instanceof PortfolioCredentialError && (error.reason === 'missing' || error.reason === 'invalid')) {
            return this.authRequiredResponse();
          }
          if (this.boundOperation) throw error;
          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}❌ Failed to check portfolio status: ${SecureErrorHandler.sanitizeError(error).message}`
            }]
          };
        }
    }

    initPortfolio(options: PortfolioRepoOptions): ReturnType<PortfolioHandler['initPortfolioBody']> {
        return this.withMemoryOperation(bound => bound.initPortfolioBody(options));
    }

    private async initPortfolioBody(options: PortfolioRepoOptions) {
        this.assertMemoryOperation();
        try {
          // Check authentication
          const authStatus = await this.githubAuthManager.getAuthStatus();
          this.assertMemoryOperation();
          if (!authStatus.isAuthenticated || !authStatus.username) {
            return this.authRequiredResponse();
          }
    
          const username = authStatus.username;

          const { url, created } = await this.portfolioRepoManager.ensurePortfolio(username, true, options);
          this.assertMemoryOperation();

          const nextStep = options.repositoryName === undefined
            ? `Use ${formatOperationCall('portfolio_status')} to see details, then ${formatOperationCall('sync_portfolio')} to upload elements.`
            : 'For future status and sync calls, configure PORTFOLIO_REPOSITORY_NAME with this repository name.';
          if (!created) {
            return {
              content: [{
                type: "text",
                text: `${this.indicatorService.getPersonaIndicator()}✅ Portfolio already exists at ${url}\n\n${nextStep}`
              }]
            };
          }

          // FIX: DMCP-SEC-006 - Add security audit logging for portfolio initialization
          SecurityMonitor.logSecurityEvent({
            type: 'PORTFOLIO_INITIALIZATION',
            severity: 'LOW',
            source: 'PortfolioHandler.initPortfolio',
            details: `Portfolio created for user ${username}`,
            additionalData: { username }
          });

          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}🎉 **Portfolio Created Successfully!**\n\n` +
                    `✅ **Repository**: ${url}\n` +
                    `📁 **Structure**: Organized folders for all element types\n` +
                    `📝 **README**: Usage instructions included\n\n` +
                    nextStep
            }]
          };
    
        } catch (error) {
          if (this.boundOperation) throw error;
          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}❌ Failed to initialize portfolio: ${SecureErrorHandler.sanitizeError(error).message}`
            }]
          };
        }
    }

    portfolioConfig(options: {autoSync?: boolean; defaultVisibility?: string; autoSubmit?: boolean; repositoryName?: string}): ReturnType<PortfolioHandler['portfolioConfigBody']> {
        return this.withMemoryOperation(bound => bound.portfolioConfigBody(options));
    }

    private async portfolioConfigBody(options: {autoSync?: boolean; defaultVisibility?: string; autoSubmit?: boolean; repositoryName?: string}) {
        this.assertMemoryOperation();
        try {
          // FIX: DMCP-SEC-006 - Add security audit logging for configuration changes
          SecurityMonitor.logSecurityEvent({
            type: 'CONFIG_UPDATED',
            severity: 'LOW',
            source: 'PortfolioHandler.portfolioConfig',
            details: `Portfolio configuration updated: ${Object.keys(options).join(', ')}`,
            additionalData: {
              autoSync: options.autoSync,
              defaultVisibility: options.defaultVisibility,
              autoSubmit: options.autoSubmit,
              repositoryName: options.repositoryName,
            }
          });

          const configManager = this.configManager;
          await configManager.initialize();
          this.assertMemoryOperation();
    
          let statusText = `${this.indicatorService.getPersonaIndicator()}⚙️ **Portfolio Configuration**\n\n`;
    
          // Update settings if provided
          if (options.autoSync !== undefined) {
            // This would be implemented when auto-sync feature is added
            statusText += `🔄 Auto-sync: ${options.autoSync ? 'Enabled' : 'Disabled'} (Coming soon)\n`;
          }
    
          if (options.defaultVisibility) {
            statusText += `🔒 Default visibility: ${options.defaultVisibility}\n`;
          }
    
          if (options.autoSubmit !== undefined) {
            this.collectionHandler?.setAutoSubmitEnabled(options.autoSubmit);
            statusText += `📤 Auto-submit to collection: ${options.autoSubmit ? 'Enabled' : 'Disabled'}\n`;
          }
    
          if (options.repositoryName) {
            statusText += `📁 Repository name: ${options.repositoryName} (Custom names coming soon)\n`;
          }
    
          // Show current configuration
          statusText += `\n📋 **Current Settings**:\n`;
          const autoSubmitEnabled = this.collectionHandler?.isAutoSubmitEnabled() ?? false;
          statusText += `  • Auto-submit: ${autoSubmitEnabled ? 'Enabled' : 'Disabled'}\n`;
          statusText += `  • Repository name: ${getPortfolioRepositoryName()}\n`;
          statusText += `  • Default visibility: public\n`;

          return {
            content: [{
              type: "text",
              text: statusText
            }],
            data: {
              config: {
                autoSubmit: autoSubmitEnabled,
                repositoryName: getPortfolioRepositoryName(),
                defaultVisibility: 'public'
              }
            }
          };
    
        } catch (error) {
          if (this.boundOperation) throw error;
          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}❌ Failed to configure portfolio: ${SecureErrorHandler.sanitizeError(error).message}`
            }]
          };
        }
    }

    syncPortfolio(options: {
        direction: string;
        mode?: string;
        force: boolean;
        dryRun: boolean;
        confirmDeletions?: boolean;
      }): ReturnType<PortfolioHandler['syncPortfolioBody']> {
        return this.withMemoryOperation(bound => bound.syncPortfolioBody(options)).catch(error => {
            // Only the outer public call formats the failure, after selected-scope disposal.
            // AQL already owns a captured scope and renders the propagated error.message.
            if (this.boundOperation || !(error instanceof PortfolioPullAbortedError)) throw error;
            return {isError: true, content: [{type: 'text' as const, text: error.message}]};
        });
    }

    private async syncPortfolioPush(username: string, token: string) {
            const progress: PortfolioSyncProgress = {
              token, writeValidated: false,
              syncCount: 0, totalElements: 0,
              syncText: `${this.indicatorService.getPersonaIndicator()}🔄 **Syncing Portfolio...**\n\n`,
              elementCounts: {}, failedElements: [],
            };
    
            // UX IMPROVEMENT: Calculate total elements for progress tracking
            const elementTypes = ['personas', 'skills', 'templates', 'agents'] as const;

            await this.calculateSyncScope(progress, elementTypes);
            this.assertMemoryOperation();

            try {
              await visitSequentially(elementTypes.values(), async elementType => {
                await this.syncPortfolioType(progress, elementType);
                this.assertMemoryOperation();
              });
              this.appendSyncSummary(progress, username);
            } catch (error: any) {
              if (this.boundOperation || error?.status !== 401) throw error;
              const count = progress.syncCount > progress.totalElements
                ? String(progress.syncCount)
                : `${progress.syncCount}/${progress.totalElements}`;
              progress.syncText += `\n🛑 **Sync stopped** — ${count} elements synced.\n`;
              progress.syncText += `GitHub refused the token. Run \`${formatOperationCall('setup_github_auth')}\` to sign in again.`;
              progress.syncText += this.processTokenHint();
            }

            return {
              content: [{
                type: "text",
                text: progress.syncText
              }]
            };
    }

    private async calculateSyncScope(progress: PortfolioSyncProgress, elementTypes: readonly string[]) {
            // Pre-calculate totals for better progress indicators
            try {
              progress.syncText += `📊 **Calculating sync scope...**\n`;
              await visitSequentially(elementTypes.values(), async elementType => {
                await this.countSyncType(progress, elementType);
                this.assertMemoryOperation();
              });
              
              progress.syncText += `\n🎯 **Ready to sync ${progress.totalElements} elements:**\n`;
              for (const [type, count] of Object.entries(progress.elementCounts)) {
                const icon = count > 0 ? '✅' : '⚪';
                progress.syncText += `  ${icon} ${type}: ${count} elements\n`;
              }
              progress.syncText += `\n🚀 **Starting sync process...**\n\n`;
              
            } catch (error: any) {
              this.assertMemoryOperation();
              throw error;
            }
            
    }

    private async countSyncType(progress: PortfolioSyncProgress, elementType: string): Promise<void> {
      const elements = await this.getElementsList(elementType);
      this.assertMemoryOperation();
      progress.elementCounts[elementType] = elements.length;
      progress.totalElements += elements.length;
    }

    private async syncPortfolioType(progress: PortfolioSyncProgress, elementType: string) {
              const typeCount = progress.elementCounts[elementType] || 0;
              if (typeCount === 0) {
                progress.syncText += `⏩ **Skipping ${elementType}** (no elements found)\n`;
                return;
              }
              
              progress.syncText += `📁 **Processing ${elementType}** (${typeCount} elements):\n`;
              const typeProgress = { successCount: 0 };
              
              try {
                const elements = await this.getElementsList(elementType);
                this.assertMemoryOperation();
                
                await visitSequentially(elements.keys(), async i => {
                  await this.syncPortfolioElement(progress, typeProgress, elementType, elements, i);
                  this.assertMemoryOperation();
                });

                // UX IMPROVEMENT: Show completion summary for each type
                const successRate = elements.length > 0 ? Math.round((typeProgress.successCount / elements.length) * 100) : 0;
                const statusIcon = this.syncTypeStatusIcon(successRate);
                progress.syncText += `  ${statusIcon} **${elementType} complete**: ${typeProgress.successCount}/${elements.length} synced (${successRate}%)\n\n`;
              } catch (listError: any) {
                this.assertMemoryOperation();
                if (this.boundOperation || listError instanceof PortfolioCredentialError || listError?.status === 401) throw listError;
                // UX IMPROVEMENT: Better error reporting for list failures
                const errorMessage = listError.message || 'Failed to get elements list';
                progress.syncText += `  ❌ **Failed to list ${elementType}**: ${errorMessage}\n\n`;
                progress.failedElements.push({
                  type: elementType,
                  name: 'ALL',
                  error: `Failed to list ${elementType}: ${errorMessage}`
                });
                logger.warn(`Failed to get ${elementType} list`, { error: errorMessage });
              }
    }

    private async syncPortfolioElement(progress: PortfolioSyncProgress, typeProgress: {successCount: number}, elementType: string, elements: string[], i: number): Promise<void> {
                  const elementName = elements[i];
                  const position = `[${i + 1}/${elements.length}]`;
                  
                  try {
                    // UX IMPROVEMENT: Show individual element progress
                    progress.syncText += `  ${position} 🔄 Syncing "${elementName}"...`;
                    
                    // Load element and save to portfolio
                    const element = await this.loadElementByType(elementName, elementType);
                    this.assertMemoryOperation();
                    if (element) {
                      if (!progress.writeValidated) {
                        await this.portfolioRepoManager.validateWriteCredential(progress.token);
                        this.assertMemoryOperation();
                        progress.writeValidated = true;
                      }
                      await this.portfolioRepoManager.saveElement(element, true, progress.token);
                      this.assertMemoryOperation(); // Explicit consent
                      progress.syncCount++;
                      typeProgress.successCount++;
                      progress.syncText += ` ✅\n`;
                      logger.debug(`Successfully synced ${elementType}/${elementName}`);
                    } else {
                      progress.syncText += ` ❌ (null element)\n`;
                      progress.failedElements.push({
                        type: elementType,
                        name: elementName,
                        error: 'Element loaded as null/undefined'
                      });
                    }
                  } catch (elementError: any) {
                    this.assertMemoryOperation();
                    if (this.boundOperation || elementError instanceof PortfolioCredentialError) throw elementError;
                    if (elementError?.status === 401) {
                      progress.syncText += ' ❌\n';
                      throw elementError;
                    }
                    this.appendSyncElementError(progress, elementType, elementName, elementError);
                  }
    }

    private appendSyncElementError(progress: PortfolioSyncProgress, elementType: string, elementName: string, elementError: any): void {
                    // Extract error code if present
                    const errorMessage = elementError.message || 'Unknown error during element sync';
                    const embeddedCode = errorMessage.split(/[^A-Z_0-9]/)
                      .map((word: string) => /^[A-Z_]+_\d+/.exec(word)?.[0]).find(Boolean);
                    const errorCode = elementError.code || embeddedCode || '';
                    
                    // Clean up error message for display (remove code if already extracted)
                    const codeOffset = embeddedCode ? errorMessage.indexOf(embeddedCode) : -1;
                    const displayMessage = codeOffset >= 0
                      ? errorMessage.slice(0, codeOffset) + errorMessage.slice(codeOffset + embeddedCode.length).trimStart()
                      : errorMessage;
                    
                    // Show error code in output for better diagnostics
                    const errorOutput = errorCode 
                      ? `${errorCode}: ${displayMessage}`
                      : displayMessage;
                    
                    progress.syncText += ` ❌ (${errorOutput})\n`;
                    progress.failedElements.push({
                      type: elementType,
                      name: elementName,
                      error: errorOutput
                    });
                    logger.warn(`Failed to sync ${elementType}/${elementName}`, { 
                      error: errorMessage,
                      errorCode,
                      elementName,
                      elementType
                    });
    }

    private syncTypeStatusIcon(successRate: number): string {
        if (successRate === 100) return '🎉';
        return successRate > 50 ? '⚠️' : '❌';
    }

    private syncSummaryIcon(successRate: number): string {
        if (successRate === 100) return '🎉';
        if (successRate >= 80) return '✅';
        return successRate >= 50 ? '⚠️' : '❌';
    }

    private appendSyncSummary(progress: PortfolioSyncProgress, username: string): void {
            // UX IMPROVEMENT: Enhanced final summary with actionable insights
            const successRate = progress.totalElements > 0 ? Math.round((progress.syncCount / progress.totalElements) * 100) : 0;
            const summaryIcon = this.syncSummaryIcon(successRate);
            
            progress.syncText += `${summaryIcon} **Sync Complete!**\n`;
            progress.syncText += `📊 **Overall Results**: ${progress.syncCount}/${progress.totalElements} elements synced (${successRate}%)\n`;
            progress.syncText += `🏠 **Portfolio**: https://github.com/${username}/${this.portfolioRepoManager.getRepositoryName()}\n\n`;
            
            // Include failed elements information with actionable suggestions
            if (progress.failedElements.length > 0) {
              progress.syncText += `⚠️ **Issues Encountered** (${progress.failedElements.length} problems):\n\n`;

              this.appendSyncFailureGroups(progress);
              
              this.appendSyncFailureAdvice(progress);
            } else {
              progress.syncText += `🎉 **Perfect Sync!** All elements uploaded successfully!\n\n`;
            }

            // UX IMPROVEMENT: Add next steps and helpful links
            if (progress.syncCount > 0) {
              progress.syncText += `🚀 **Next Steps**:\n`;
              progress.syncText += `  • View your portfolio: https://github.com/${username}/${this.portfolioRepoManager.getRepositoryName()}\n`;
              progress.syncText += `  • Share individual elements using \`${formatOperationCall('submit_collection_content', { content: '<element name>' })}\`\n`;
              progress.syncText += `  • Keep portfolio updated with \`${formatOperationCall('sync_portfolio')}\` regularly\n\n`;
            }

            progress.syncText += `Your elements are now available on GitHub!`;

    }

    private appendSyncFailureGroups(progress: PortfolioSyncProgress): void {
              // Group failures by type for better organization
              const failuresByType: Record<string, Array<{name: string, error: string}>> = {};
              for (const failed of progress.failedElements) {
                if (!failuresByType[failed.type]) {
                  failuresByType[failed.type] = [];
                }
                failuresByType[failed.type].push({ name: failed.name, error: failed.error });
              }
              
              for (const [type, failures] of Object.entries(failuresByType)) {
                progress.syncText += `📁 **${type}** (${failures.length} issues):\n`;
                for (const failure of failures) {
                  if (failure.name === 'ALL') {
                    progress.syncText += `  ❌ ${failure.error}\n`;
                  } else {
                    progress.syncText += `  ❌ "${failure.name}": ${failure.error}\n`;
                  }
                }
                progress.syncText += `\n`;
              }
              
    }

    private appendSyncFailureAdvice(progress: PortfolioSyncProgress): void {
              // UX IMPROVEMENT: Add helpful suggestions based on error codes found
              progress.syncText += `💡 **Troubleshooting Tips**:\n`;
              
              // Check for specific error codes and provide targeted advice
              const errorCodes = progress.failedElements.map(f => /^([A-Z_]+_\d+):/.exec(f.error)?.[1]).filter(Boolean);
              const uniqueErrorCodes = [...new Set(errorCodes)];
              
              if (uniqueErrorCodes.includes('PORTFOLIO_SYNC_001')) {
                progress.syncText += `  • 🔐 **Auth Error**: Run \`${formatOperationCall('setup_github_auth')}\` to re-authenticate\n`;
              }
              if (uniqueErrorCodes.includes('PORTFOLIO_SYNC_002')) {
                progress.syncText += `  • 📁 **Repo Missing**: Run \`${formatOperationCall('init_portfolio')}\` to create your repository\n`;
              }
              if (uniqueErrorCodes.includes('PORTFOLIO_SYNC_004')) {
                progress.syncText += `  • 🔧 **API Error**: GitHub response format issue - please report this bug\n`;
              }
              if (uniqueErrorCodes.includes('PORTFOLIO_SYNC_006')) {
                progress.syncText += `  • ⏳ **Rate Limited**: Wait a few minutes and try again\n`;
              }
              
              // General tips
              progress.syncText += `  • Check element file formats and metadata\n`;
              progress.syncText += `  • Try syncing individual elements with \`${formatOperationCall('portfolio_element_manager', { operation: 'upload', element_name: '<element name>', element_type: '<element type>' })}\`\n`;
              progress.syncText += `  • Use \`${formatOperationCall('sync_portfolio', { dry_run: true })}\` to preview issues\n\n`;
              
              // Add error code legend if we found any
              if (uniqueErrorCodes.length > 0) {
                progress.syncText += `📋 **Error Codes Detected**:\n`;
                for (const code of uniqueErrorCodes) {
                  const errorDescriptions: Record<string, string> = {
                    'PORTFOLIO_SYNC_001': 'Authentication failure',
                    'PORTFOLIO_SYNC_002': 'Repository not found',
                    'PORTFOLIO_SYNC_003': 'File creation failed',
                    'PORTFOLIO_SYNC_004': 'API response parsing error',
                    'PORTFOLIO_SYNC_005': 'Network error',
                    'PORTFOLIO_SYNC_006': 'Rate limit exceeded'
                  };
                  const description = errorDescriptions[code as string] || 'Unknown error';
                  progress.syncText += `  • ${code}: ${description}\n`;
                }
                progress.syncText += `\n`;
              }
    }

    private async previewPortfolioSync(direction: string, username: string) {
            // Show what would be synced
            const elementTypeCounts: Record<string, number | string> = {};
            const elementTypeErrors: string[] = [];

            // Get element counts with better error handling
            await visitSequentially(['personas', 'skills', 'templates', 'agents'].values(), async elementType => {
              try {
                const elements = await this.getElementsList(elementType);
                this.assertMemoryOperation();
                elementTypeCounts[elementType] = elements.length;
              } catch (error: any) {
                if (this.boundOperation) { throw error; }
                elementTypeCounts[elementType] = 'ERROR';
                elementTypeErrors.push(`${elementType}: ${error.message || 'Unknown error'}`);
              }
            });

            let dryRunText = `${this.indicatorService.getPersonaIndicator()}🔍 **Dry Run - Portfolio Sync Preview**\n\n`;
            dryRunText += `📤 **Elements to sync** (${direction}):\n`;
            dryRunText += `  • Personas: ${elementTypeCounts.personas}\n`;
            dryRunText += `  • Skills: ${elementTypeCounts.skills}\n`;
            dryRunText += `  • Templates: ${elementTypeCounts.templates}\n`;
            dryRunText += `  • Agents: ${elementTypeCounts.agents}\n\n`;

            // Include any errors encountered during dry run
            if (elementTypeErrors.length > 0) {
              dryRunText += `⚠️ **Errors found during preview:**\n`;
              for (const error of elementTypeErrors) {
                dryRunText += `  • ${error}\n`;
              }
              dryRunText += `\n`;
            }

            dryRunText += `🎯 **Target**: https://github.com/${username}/${this.portfolioRepoManager.getRepositoryName()}\n`;
            dryRunText += `⚠️  **Note**: This is a preview. Remove dry_run=true to perform actual sync.`;

            return {
              content: [{
                type: "text",
                text: dryRunText
              }]
            };
    }

    private async syncPortfolioBody(options: {
        direction: string;
        mode?: string;
        force: boolean;
        dryRun: boolean;
        confirmDeletions?: boolean;
      }) {
        this.assertMemoryOperation();
        try {
          // Check authentication
          const authStatus = await this.githubAuthManager.getAuthStatus();
          this.assertMemoryOperation();
          if (!authStatus.isAuthenticated || !authStatus.username) {
            return this.authRequiredResponse();
          }

          const username = authStatus.username;

          const token = await this.portfolioRepoManager.acquireReadCredential();
          this.assertMemoryOperation();
          const portfolioExists = await this.portfolioRepoManager.checkPortfolioExists(username, token);
          this.assertMemoryOperation();

          if (!portfolioExists) {
            return textResponse(
              `${this.indicatorService.getPersonaIndicator()}❌ **No Portfolio Repository Found**\n\n` +
              `🏠 **Quick Setup**:\n` +
              `1. Run: \`${formatOperationCall('init_portfolio')}\` to create your GitHub portfolio\n` +
              `2. This creates: https://github.com/[username]/${this.portfolioRepoManager.getRepositoryName()}\n\n` +
              `📝 **What you'll get**:\n` +
              bulletList([
                'Public repository to showcase your AI elements',
                'Organized structure for personas, skills, templates, and agents',
                'Automatic syncing of your local portfolio',
                'Community sharing capabilities',
              ]) + '\n\n' +
              `🚀 **After setup**: Use \`${formatOperationCall('sync_portfolio')}\` to upload your content!`
            );
          }

          if (options.dryRun) {
            const result = await this.previewPortfolioSync(options.direction, username);
            this.assertMemoryOperation();
            return result;
          }

          // For now, implement basic push functionality
          if (this.boundOperation && options.direction === 'both') {
            await this.portfolioPullHandler.preflightCombinedPull(options, token);
            this.assertMemoryOperation();
          }
          if (options.direction === 'push' || options.direction === 'both') {
            const result = await this.syncPortfolioPush(username, token);
            this.assertMemoryOperation();
            return result;
          }

          if (options.direction === 'pull' || options.direction === 'both') {
            return this.portfolioPullHandler.executePull(options, this.indicatorService.getPersonaIndicator(), token);
          }

          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}❌ Invalid sync direction. Use 'push', 'pull', or 'both'.`
            }]
          };

        } catch (error) {
          if (this.boundOperation) throw error;
          // IMPROVED ERROR HANDLING: Ensure we always have a meaningful error message
          const sanitizedError = SecureErrorHandler.sanitizeError(error);
          const errorMessage = sanitizedError?.message || (error as any)?.message || String(error) || 'Unknown error occurred';
          
          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}❌ Failed to sync portfolio: ${errorMessage}`
            }]
          };
        }
    }

    searchPortfolio(options: {
        query: string;
        elementType?: string;
        fuzzyMatch?: boolean;
        maxResults?: number;
        includeKeywords?: boolean;
        includeTags?: boolean;
        includeTriggers?: boolean;
        includeDescriptions?: boolean;
      }): ReturnType<PortfolioHandler['searchPortfolioBody']> {
        return this.withMemoryOperation(bound => bound.searchPortfolioBody(options));
    }

    private formatPortfolioSearchEntry(result: Awaited<ReturnType<PortfolioIndexManager['search']>>[number]): string {
              let text = '';
              const { entry, matchType } = result;
              const icon = getElementIcon(entry.elementType);

              text += `${icon} **${entry.metadata.name}**\n`;
              text += `   📁 Type: ${entry.elementType}\n`;
              text += `   🎯 Match: ${matchType}\n`;

              if (entry.metadata.description) {
                const desc = entry.metadata.description.length > 100
                  ? entry.metadata.description.substring(0, 100) + '...'
                  : entry.metadata.description;
                text += `   📝 ${desc}\n`;
              }

              if (entry.metadata.tags && entry.metadata.tags.length > 0) {
                text += `   🏷️ Tags: ${entry.metadata.tags.slice(0, 5).join(', ')}${entry.metadata.tags.length > 5 ? '...' : ''}\n`;
              }

              // FIX (#1213): Use correct file extension based on element type
              // Previously: Hardcoded .md for all types (wrong for memories which are .yaml)
              // Now: Get correct extension from PortfolioManager
              const fileExtension = this.portfolioManager.getFileExtension(entry.elementType);
              text += `   📄 File: ${entry.filename}${fileExtension}\n\n`;
              return text;
    }

    private searchSummary(count: number, elementType?: ElementType): string {
      let text = '';
      if (elementType) {
        text += `**Type Filter**: ${elementType}\n`;
      }

      text += `**Found**: ${count} element${count === 1 ? '' : 's'}\n\n`;

      if (count === 0) {
        text += `No elements found matching your search criteria.\n\n`;
        text += `**Tips for better results:**\n`;
        text += `• Try different keywords or partial names\n`;
        text += `• Remove the type filter to search all element types\n`;
      }
      return text;
    }

    private formatPortfolioSearch(query: string, results: Awaited<ReturnType<PortfolioIndexManager['search']>>, elementType: ElementType | undefined, maxResults: number) {
          // Format the results
          let text = `${this.indicatorService.getPersonaIndicator()}🔍 **Portfolio Search Results**\n\n`;
          text += `**Query**: "${query}"\n`;

          text += this.searchSummary(results.length, elementType);
          if (results.length === 0) {
            text += `• Check spelling and try synonyms\n`;
            text += `• List each element type with \`${formatOperationCall('list_elements', { element_type: '<element type>' })}\``;
          } else {
            text += `**Results:**\n\n`;

            for (const result of results) {
              text += this.formatPortfolioSearchEntry(result);
            }

            if (results.length >= maxResults) {
              text += `⚠️ Results limited to ${maxResults}. Refine your search for more specific results.\n\n`;
            }

            text += `💡 **Next steps:**\n`;
            text += `• Use \`${formatOperationCall('get_element_details', { element_name: '<element name>', element_type: '<element type>' })}\` to see full content\n`;
            text += `• Use \`${formatOperationCall('activate_element', { element_name: '<element name>', element_type: '<element type>' })}\` to activate elements\n`;
            text += `• Use \`${formatOperationCall('submit_collection_content', { content: '<element name>' })}\` to share with the community`;
          }

          return textResponse(text);

    }

    private async searchPortfolioBody(options: {
        query: string; 
        elementType?: string; 
        fuzzyMatch?: boolean; 
        maxResults?: number; 
        includeKeywords?: boolean; 
        includeTags?: boolean; 
        includeTriggers?: boolean; 
        includeDescriptions?: boolean;
      }) {
        this.assertMemoryOperation();
        try {
          // Validate the query parameter
          if (!options.query || typeof options.query !== 'string' || options.query.trim().length === 0) {
            return {
              content: [{
                type: "text",
                text: `${this.indicatorService.getPersonaIndicator()}❌ Search query is required and must be a non-empty string.`
              }]
            };
          }
    
          // Parse element type if provided (Issue #433: accept singular forms)
          let elementType: ElementType | undefined;
          if (options.elementType) {
            const normalized = normalizeElementType(options.elementType);
            if (!normalized) {
              return {
                content: [{
                  type: "text",
                  text: `${this.indicatorService.getPersonaIndicator()}❌ Invalid element type '${options.elementType}'. Valid types: ${formatElementTypesList()}`
                }]
              };
            }
            elementType = normalized;
          }

          // Build search options
          const searchOptions = {
            elementType,
            fuzzyMatch: options.fuzzyMatch !== false, // Default to true
            maxResults: options.maxResults || 20,
            includeKeywords: options.includeKeywords !== false,
            includeTags: options.includeTags !== false,
            includeTriggers: options.includeTriggers !== false,
            includeDescriptions: options.includeDescriptions !== false
          };
    
          // Perform the search
          const report = await this.portfolioIndexManager.searchReport(options.query, searchOptions);
          this.assertMemoryOperation();
    
          const response = this.formatPortfolioSearch(options.query, report.items, elementType, searchOptions.maxResults);
          if (!report.complete) response.content.push({ type: 'text', text: collectionReportNotice(report) });
          return response;

        } catch (error: any) {
          if (this.boundOperation) throw error;
          ErrorHandler.logError('PortfolioHandler.searchPortfolio', error, {
            query: options.query,
            elementType: options.elementType
          });

          return {
            content: [{
              type: "text",
              text: `${this.indicatorService.getPersonaIndicator()}❌ Search failed: ${SecureErrorHandler.sanitizeError(error).message}`
            }]
          };
        }
    }

    searchAll(options: {
        query: string;
        sources?: string[];
        elementType?: string;
        page?: number;
        pageSize?: number;
        sortBy?: string;
      }): ReturnType<PortfolioHandler['searchAllBody']> {
        return this.withMemoryOperation(bound => bound.searchAllBody(options));
    }

    private formatUnifiedSearchEntry(result: Awaited<ReturnType<UnifiedIndexManager['search']>>[number]): string {
              let text = '';
              const { entry, source, matchType, score, isDuplicate, versionConflict } = result;
              const icon = getElementIcon(entry.elementType);
              const sourceIcon = getSourceIcon(source);

              text += `${icon} **${entry.name}** ${sourceIcon}\n`;
              text += `   📁 Type: ${entry.elementType} | Source: ${source}\n`;
              text += `   🎯 Match: ${matchType} | Score: ${score.toFixed(2)}
`;

              if (entry.description) {
                const desc = entry.description.length > 100
                  ? entry.description.substring(0, 100) + '...'
                  : entry.description;
                text += `   📝 ${desc}\n`;
              }

              if (entry.version) {
                text += `   🏷️ Version: ${entry.version}\n`;
              }

              if (source === 'collection' && entry.collectionPath) {
                const install = collectionInstallHint(entry.collectionPath);
                if (install) text += `   📥 Install: \`${install}\`\n`;
              }

              // Show duplicate information
              if (isDuplicate) {
                text += `   ⚠️ **Duplicate detected across sources**\n`;
                if (versionConflict) {
                  text += `   🔄 Version conflict - Recommended: ${versionConflict.recommended} (${versionConflict.reason})\n`;
                }
              }

              text += `\n`;
              return text;
    }

    private formatUnifiedSearch(query: string, results: Awaited<ReturnType<UnifiedIndexManager['search']>>, elementType: ElementType | undefined, sources: string[], page: number, pageSize: number) {
          // Format the results
          let text = `${this.indicatorService.getPersonaIndicator()}🔍 **Unified Search Results**\n\n`;
          text += `**Query**: "${query}"\n`;
          text += `**Sources**: ${sources.join(', ')}
`;
          
          text += this.searchSummary(results.length, elementType);
          if (results.length === 0) {
            text += `• Include more sources: local, github, collection\n`;
            text += `• Check spelling and try synonyms\n`;
            text += `• Use \`${formatOperationCall('browse_collection')}\` to explore available content`;
          } else {
            text += `**Results:**\n\n`;
            
            for (const result of results) {
              text += this.formatUnifiedSearchEntry(result);
            }
            
            const hasMore = results.length >= pageSize;
            if (hasMore) {
              const nextPage = page + 1;
              text += `⚠️ Results limited to ${pageSize}. Use page=${nextPage} for more results.\n\n`;
            }
            
            text += `💡 **Next steps:**\n`;
            text += `• Use \`${formatOperationCall('get_element_details', { element_name: '<element name>', element_type: '<element type>' })}\` to see full content\n`;
            text += `• Use \`${formatOperationCall('activate_element', { element_name: '<element name>', element_type: '<element type>' })}\` for local elements\n`;
            text += `• Check for duplicates before submitting new content`;
          }
    
          return textResponse(text);

    }

    private async searchAllBody(options: {
        query: string;
        sources?: string[];
        elementType?: string;
        page?: number;
        pageSize?: number;
        sortBy?: string;
      }) {
        this.assertMemoryOperation();
        try {
          // Validate the query parameter
          if (!options.query || typeof options.query !== 'string' || options.query.trim().length === 0) {
            return {
              content: [{
                type: "text",
                text: `${this.indicatorService.getPersonaIndicator()}❌ Search query is required and must be a non-empty string.`
              }]
            };
          }
    
          // Parse element type if provided (Issue #433: accept singular forms)
          let elementType: ElementType | undefined;
          if (options.elementType) {
            const normalized = normalizeElementType(options.elementType);
            if (!normalized) {
              return {
                content: [{
                  type: "text",
                  text: `${this.indicatorService.getPersonaIndicator()}❌ Invalid element type '${options.elementType}'. Valid types: ${formatElementTypesList()}`
                }]
              };
            }
            elementType = normalized;
          }

          // Parse sources (default to local and github)
          const sources = options.sources || ['local', 'github'];
          const includeLocal = sources.includes('local');
          const includeGitHub = sources.includes('github');
          const includeCollection = sources.includes('collection');
    
          // Build search options
          const searchOptions = {
            query: options.query,
            includeLocal,
            includeGitHub,
            includeCollection,
            elementType,
            page: options.page || 1,
            pageSize: options.pageSize || 20,
            sortBy: (options.sortBy as any) || 'relevance'
          };
    
          // Perform the unified search
          const report = await this.unifiedIndexManager.searchReport(searchOptions);
          this.assertMemoryOperation();
    
          const response = this.formatUnifiedSearch(options.query, report.items, elementType, sources, searchOptions.page, searchOptions.pageSize);
          if (!report.complete) response.content.push({ type: 'text', text: collectionReportNotice(report) });
          return response;
    
        } catch (error: any) {
          if (this.boundOperation) throw error;
          ErrorHandler.logError('PortfolioHandler.searchAll', error, { 
            query: options.query,
            sources: options.sources,
            elementType: options.elementType 
          });
          
          return {
            content: [{
              type: "text", 
              text: `${this.indicatorService.getPersonaIndicator()}❌ Unified search failed: ${SecureErrorHandler.sanitizeError(error).message}`
            }]
          };
        }
    }
}
