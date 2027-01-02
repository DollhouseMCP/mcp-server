#!/usr/bin/env node

import * as path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as os from "node:os";
import { cliInfo, writeStdoutAndExit } from './cli/info.js';
import type { StdioServerTransport as StdioTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DollhouseContainer } from "./di/Container.js";
import type {
  StreamableHttpRuntimeOptions,
  StreamableHttpRuntimeHandle,
  McpClientInfo,
} from './server/StreamableHttpServer.js';
import type { OperationalTelemetry, StartupTimer } from "./telemetry/index.js";
import { PACKAGE_VERSION } from "./generated/version.js";
import type { IndicatorConfig } from "./config/indicator-config.js";
import type { IToolHandler } from "./server/index.js";
import type { ToolRegistry } from "./handlers/ToolRegistry.js";
import type { PersonaHandler } from "./handlers/PersonaHandler.js";
import type { ElementCRUDHandler } from "./handlers/ElementCRUDHandler.js";
import type { CollectionHandler } from "./handlers/CollectionHandler.js";
import type { PortfolioHandler } from "./handlers/PortfolioHandler.js";
import type { GitHubAuthHandler } from "./handlers/GitHubAuthHandler.js";
import type { DisplayConfigHandler } from "./handlers/DisplayConfigHandler.js";
import type { IdentityHandler } from "./handlers/IdentityHandler.js";
import type { ConfigHandler } from "./handlers/ConfigHandler.js";
import type { SyncHandler } from "./handlers/SyncHandlerV2.js";
import type { EnhancedIndexHandler } from "./handlers/EnhancedIndexHandler.js";
import type { ResourceHandler } from './handlers/ResourceHandler.js';
import type { WebConsoleComposition } from './web-console/WebConsoleRegistrar.js';
import type { BillingCleanupScheduler } from './billing/BillingCleanup.js';
import type { ISseStallWatcher } from './server/http/SseStallWatcher.js';
import type { RuntimeMcpSessionControlService } from './web-console/services/runtime/index.js';
import type { ServerSetup } from './server/ServerSetup.js';
import type { IngestRoutesResult } from './web/console/IngestRoutes.js';
import type { MemoryLogSink } from './logging/sinks/MemoryLogSink.js';
import type { MemoryMetricsSink } from './metrics/sinks/MemoryMetricsSink.js';
import type { LogManager } from './logging/LogManager.js';
import type { MCPAQLHandler } from './handlers/mcp-aql/MCPAQLHandler.js';
import type { RequestHandler, Router } from 'express';
import type { ContextTracker } from './security/encryption/ContextTracker.js';
import type { UserIdentityService } from './services/UserIdentityService.js';
import type { SessionActivationRegistry } from './state/SessionActivationState.js';
import type { TlsConfig } from './server/TlsConfig.js';
import type { PerformanceMonitor } from './utils/PerformanceMonitor.js';
import type { ConfigManager } from "./config/ConfigManager.js";
import type { EnsembleElement } from "./elements/ensembles/types.js";
import type { AuthClaims } from './auth/IAuthProvider.js';
import type { MemoryUpgradeOperator } from './lifecycle/MemoryUpgradeOperator.js';
import type { MemoryUpgradeLifecycle } from './lifecycle/MemoryUpgradeLifecycle.js';

function canonicalizePath(target: string): string {
  if (!target) return '';
  try {
    // Native resolution also expands Windows short names.
    return realpathSync.native(target);
  } catch {
    try {
      return realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  }
}

function sameEntryPath(left: string, right: string): boolean {
  if (!left || !right) return false;
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Either side can contain symlinks, especially with --preserve-symlinks-main.
const rawScriptPath = process.argv[1] ?? '';
const scriptPath = canonicalizePath(rawScriptPath);
const modulePath = canonicalizePath(fileURLToPath(import.meta.url));
if (sameEntryPath(scriptPath, modulePath)) {
  const output = cliInfo(process.argv.slice(2));
  if (output) writeStdoutAndExit(output);
}

// Defer server imports for direct dist/index.js info flags. Jest's cjsCompat.cjs rewrites this exact form to require().
const runtime = await import('./startupDependencies.js');
const {
  env, resolveDataDirectory, hasExplicitWebPortfolio, standaloneWebStateDir, getProcessRunMode,
  FlatLayoutUnavailableError, admitHttpRuntime, legacyConsoleRefusal, LegacyConsoleUnavailableError,
  StdioServerTransport, ErrorHandler, logger, resolveSessionIdentity,
  createStreamableHttpRuntime, getStreamableHttpRuntimeOptions, createHttpSession, ElementType,
  joinUrl, BILLING_SERVICE_NAMES, validateUserId, validateDatabaseUserId,
  LifecycleService, installStdioShutdown,
} = runtime;

type LowLevelMcpServer = {
  connect(transport: StdioTransport): Promise<void>;
};

// Transport-aware error handlers.
// Issue #1948: Process lifecycle managed by LifecycleService singleton.
// The service is created eagerly here (before DI container) because error
// handlers must be installed before any async work begins.
const _lifecycleService = new LifecycleService();
_lifecycleService.installErrorHandlers();

/** The singleton LifecycleService instance. Exported for DI container registration. */
export { _lifecycleService as lifecycleService };

let memoryUpgradeOperator: MemoryUpgradeOperator | undefined;

function createProcessContainer(): DollhouseContainer {
  const container = new runtime.DollhouseContainer(_lifecycleService);
  memoryUpgradeOperator?.bindLifecycle(container.resolve<MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle'));
  return container;
}

/** Check if HTTP mode error handling is active. Re-exported for backward compat. */
export function isHttpModeActive(): boolean {
  return _lifecycleService.isHttpModeActive();
}

/** Activate HTTP mode error handling. Re-exported for backward compat. */
export function setHttpModeActive(active: boolean): void {
  _lifecycleService.setHttpModeActive(active);
}

// Only log execution environment in debug mode
if (env.DOLLHOUSE_DEBUG) {
  console.error('[DollhouseMCP] Debug mode enabled');
}

/**
 * Convert an authenticated subject into a path-safe internal user id for
 * file-mode HTTP sessions. Embedded/local providers already issue safe
 * subjects (e.g. github_123), but generic OIDC subjects often contain
 * provider separators, URLs, or exceed our path segment limits. Preserve
 * safe subjects for readability; hash unsafe ones into a stable ID.
 */
function toPathSafeAuthUserId(subject: string, providerName: string | undefined): string {
  try {
    return validateUserId(subject);
  } catch {
    const digest = createHash('sha256')
      .update(providerName ?? 'auth')
      .update('\0')
      .update(subject)
      .digest('base64url')
      .slice(0, 43);
    return `auth_${digest}`;
  }
}

export class DollhouseMCPServer implements IToolHandler {
  private server: LowLevelMcpServer | undefined;
  private readonly capabilities: Record<string, unknown>;
  public personasDir: string | null;
  private readonly currentUser: string | null = null;
  private isInitialized: boolean = false;
  private initializationPromise: Promise<void> | null = null;
  private readonly container: DollhouseContainer;
  private toolRegistry?: ToolRegistry;
  private enhancedIndexHandler?: EnhancedIndexHandler;
  private personaHandler?: PersonaHandler;
  private elementCRUDHandler?: ElementCRUDHandler;
  private collectionHandler?: CollectionHandler;
  private portfolioHandler?: PortfolioHandler;
  private githubAuthHandler?: GitHubAuthHandler;
  private displayConfigHandler?: DisplayConfigHandler;
  private identityHandler?: IdentityHandler;
  private configHandler?: ConfigHandler;
  private syncHandler?: SyncHandler;
  private resourceHandler?: ResourceHandler;

  /**
   * Create a new DollhouseMCPServer instance
   *
   * @param container DollhouseContainer instance for dependency injection.
   *                  Use `new DollhouseContainer(_lifecycleService)` for production or
   *                  `createIntegrationContainer().container` for tests.
   */
  constructor(container: DollhouseContainer) {
    // Build capabilities object conditionally based on configuration
    // Resources are disabled by default (advertise_resources: false)
    const capabilities: Record<string, unknown> = {
      tools: {},
    };

    // Check if resources should be advertised. Resources are opt-in.
    //
    // Phase 4.5: this runs before the DI container exists, so we can't
    // resolve a real ConfigManager (which now requires async-constructed
    // stores). Instead we peek the YAML file directly. In DB-backend mode
    // the file doesn't exist and we get the safe default (false) — operators
    // wanting advertise=true in DB mode would set it post-startup via the
    // dollhouse_config tool, then restart for the capability to take effect.
    try {
      if (runtime.ConfigManager.peekResourcesAdvertiseFlag()) {
        capabilities.resources = {};
        logger.info('[DollhouseMCP] MCP Resources capability advertised (enabled via config)');
      } else {
        logger.info('[DollhouseMCP] MCP Resources capability NOT advertised (disabled by default)');
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.debug(`[DollhouseMCP] Resources capability disabled by default: ${errorMessage}`);
    }

    this.capabilities = capabilities;
    this.personasDir = null;
    this.currentUser = process.env.DOLLHOUSE_USER || null;
    this.container = container;
  }

  private async getServer(): Promise<LowLevelMcpServer> {
    if (this.server) return this.server;
    const serverModule = await import('@modelcontextprotocol/sdk/server/index.js') as Record<string, unknown>;
    const LowLevelServer = serverModule['Server'] as new (
      info: { name: string; version: string },
      options: { capabilities: Record<string, unknown> },
    ) => LowLevelMcpServer;
    this.server = new LowLevelServer(
      {
        name: "dollhousemcp",
        version: PACKAGE_VERSION,
      },
      {
        capabilities: this.capabilities,
      }
    );
    return this.server;
  }
  
  private async initializePortfolio(options?: { initializeLocalPortfolio: boolean }): Promise<void> {
    await this.container.preparePortfolio(options);
    this.personasDir = this.container.getPersonasDir();
  }
  
  /**
   * Complete initialization after portfolio is ready
   * FIX #610: This was previously in a .then() callback in the constructor
   * Now called synchronously from run() to prevent race condition
   */
  private async completeInitialization(): Promise<void> {
    // Create handlers with server instance - all state managed by services
    const server = await this.getServer();
    const handlers = await this.container.createHandlers(server);

    this.personaHandler = handlers.personaHandler;
    this.elementCRUDHandler = handlers.elementCrudHandler;
    this.collectionHandler = handlers.collectionHandler;
    this.portfolioHandler = handlers.portfolioHandler;
    this.githubAuthHandler = handlers.githubAuthHandler;
    this.displayConfigHandler = handlers.displayConfigHandler;
    this.identityHandler = handlers.identityHandler;
    this.configHandler = handlers.configHandler;
    this.syncHandler = handlers.syncHandler;
    this.toolRegistry = handlers.toolRegistry;
    this.enhancedIndexHandler = handlers.enhancedIndexHandler;

    // Initialize and register resource handlers
    // Resources are disabled by default and require explicit configuration
    await this.initializeResourceHandlers();

    this.isInitialized = true;
  }

  private requireInitializedHandler<T>(handler: T | undefined, name: string): T {
    if (!handler) {
      throw new Error(`${name} is not initialized`);
    }
    return handler;
  }

  private get personaHandlerOrThrow(): PersonaHandler {
    return this.requireInitializedHandler(this.personaHandler, 'PersonaHandler');
  }

  private get elementCrudHandlerOrThrow(): ElementCRUDHandler {
    return this.requireInitializedHandler(this.elementCRUDHandler, 'ElementCRUDHandler');
  }

  private get collectionHandlerOrThrow(): CollectionHandler {
    return this.requireInitializedHandler(this.collectionHandler, 'CollectionHandler');
  }

  private get portfolioHandlerOrThrow(): PortfolioHandler {
    return this.requireInitializedHandler(this.portfolioHandler, 'PortfolioHandler');
  }

  private get githubAuthHandlerOrThrow(): GitHubAuthHandler {
    return this.requireInitializedHandler(this.githubAuthHandler, 'GitHubAuthHandler');
  }

  private get displayConfigHandlerOrThrow(): DisplayConfigHandler {
    return this.requireInitializedHandler(this.displayConfigHandler, 'DisplayConfigHandler');
  }

  private get identityHandlerOrThrow(): IdentityHandler {
    return this.requireInitializedHandler(this.identityHandler, 'IdentityHandler');
  }

  private get configHandlerOrThrow(): ConfigHandler {
    return this.requireInitializedHandler(this.configHandler, 'ConfigHandler');
  }

  private get syncHandlerOrThrow(): SyncHandler {
    return this.requireInitializedHandler(this.syncHandler, 'SyncHandler');
  }

  private get enhancedIndexHandlerOrThrow(): EnhancedIndexHandler {
    return this.requireInitializedHandler(this.enhancedIndexHandler, 'EnhancedIndexHandler');
  }

  /**
   * Initialize MCP Resources handlers if enabled in configuration
   * This is separate from other handlers because it requires dynamic import
   * and conditional registration based on configuration
   */
  private async initializeResourceHandlers(): Promise<void> {
    try {
      const { ResourceHandler } = await import('./handlers/ResourceHandler.js');
      const configManager = this.container.resolve<ConfigManager>('ConfigManager');

      this.resourceHandler = new ResourceHandler(configManager);
      await this.resourceHandler.initialize(await this.getServer() as never);
    } catch (error) {
      // Resources are optional - don't fail server startup if they can't be initialized
      logger.warn('[DollhouseMCP] Failed to initialize resource handlers, continuing without resources');
      logger.debug(`Resource initialization error: ${error}`);
    }
  }
  
  /**
   * Ensure server is initialized before any operation
   * FIX #610: Added for test compatibility - tests don't call run()
   */
  private async ensureInitialized(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    
    // If initialization is already in progress, wait for it
    if (this.initializationPromise !== null) {
      await this.initializationPromise;
      return;
    }
    
    // Start initialization
    this.initializationPromise = (async () => {
      try {
        await this.initializePortfolio();
        await this.completeInitialization();
        logger.info("Portfolio and personas initialized successfully (lazy)");
      } catch (error) {
        ErrorHandler.logError('DollhouseMCPServer.ensureInitialized', error);
        throw error;
      }
    })();
    
    await this.initializationPromise;
  }
  
  // Tool handler methods - now public for access from tool modules
  
  async listPersonas() {
    await this.ensureInitialized();
    return this.personaHandlerOrThrow.listPersonas();
  }

  // Use activateElement(name, 'persona'), deactivateElement(name, 'persona'),
  // getActiveElements('persona'), and getElementDetails(name, 'persona') instead.
  // These were removed to normalize persona handling through the generic element API.

  async reloadPersonas() {
    await this.ensureInitialized();
    return this.personaHandlerOrThrow.reloadPersonas();
  }

  // ===== Element Methods (Generic for all element types) =====
  
  async listElements(type: string) {
    try {
      const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(type);
      if (normalizedType === ElementType.PERSONA) {
        return this.listPersonas();
      }
      return this.elementCrudHandlerOrThrow.listElements(normalizedType);
    } catch (error) {
      ErrorHandler.logError('DollhouseMCPServer.listElements', error, { type });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to list ${type}: ${ErrorHandler.getUserMessage(error)}`
        }]
      };
    }
  }
  
  async activateElement(name: string, type: string, context?: Record<string, any>) {
    try {
      // FIX: Issue #281 - Route all element types through elementCRUDHandler
      // PersonaHandler.activatePersona is deprecated; PersonaActivationStrategy handles personas
      const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(type);
      return this.elementCrudHandlerOrThrow.activateElement(name, normalizedType, context);
    } catch (error) {
      ErrorHandler.logError('DollhouseMCPServer.activateElement', error, { type, name });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to activate ${type} '${name}': ${ErrorHandler.getUserMessage(error)}`
        }]
      };
    }
  }
  
  async getActiveElements(type: string) {
    try {
      // FIX: Issue #281 - Route all element types through elementCRUDHandler
      // PersonaHandler.getActivePersona is deprecated; PersonaActivationStrategy handles personas
      const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(type);
      return this.elementCrudHandlerOrThrow.getActiveElements(normalizedType);
    } catch (error) {
      ErrorHandler.logError('DollhouseMCPServer.getActiveElements', error, { type });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to get active ${type}: ${ErrorHandler.getUserMessage(error)}`
        }]
      };
    }
  }
  
  async deactivateElement(name: string, type: string) {
    try {
      // FIX: Issue #281 - Route all element types through elementCRUDHandler
      // PersonaHandler.deactivatePersona is deprecated; PersonaActivationStrategy handles personas
      const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(type);
      return this.elementCrudHandlerOrThrow.deactivateElement(name, normalizedType);
    } catch (error) {
      ErrorHandler.logError('DollhouseMCPServer.deactivateElement', error, { type, name });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to deactivate ${type} '${name}': ${ErrorHandler.getUserMessage(error)}`
        }]
      };
    }
  }
  
  async getElementDetails(name: string, type: string) {
    // FIX: Issue #276 - Route all element types through elementCRUDHandler for consistent error handling
    // PersonaHandler.getPersonaDetails is deprecated; PersonaActivationStrategy handles personas
    const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(type);
    return this.elementCrudHandlerOrThrow.getElementDetails(name, normalizedType);
  }
  
  async reloadElements(type: string) {
    await this.ensureInitialized();
    return this.elementCrudHandlerOrThrow.reloadElements(type);
  }

  // Element-specific methods
  async renderTemplate(name: string, variables: Record<string, any>) {
    await this.ensureInitialized();
    return this.elementCrudHandlerOrThrow.renderTemplate(name, variables);
  }

  async executeAgent(name: string, parameters: Record<string, any>) {
    await this.ensureInitialized();
    return this.elementCrudHandlerOrThrow.executeAgent(name, parameters);
  }
  
  /**
   * Create a new element in the portfolio.
   * @param args.elements - For ensembles: array of element references (Issue #278)
   */
  async createElement(args: {name: string; type: string; description: string; content?: string; instructions?: string; metadata?: Record<string, unknown>; elements?: EnsembleElement[]}) {
    await this.ensureInitialized();
    // FIX: Issue #20 - Remove persona special case, route all element creation through ElementCRUDHandler
    // This ensures consistent duplicate checking and error handling for all element types
    // FIX: Issue #278 - Support elements parameter for ensembles
    const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(args.type);
    return this.elementCrudHandlerOrThrow.createElement({...args, type: normalizedType});
  }

  async editElement(args: {name: string; type: string; input: Record<string, unknown>}) {
    await this.ensureInitialized();
    // FIX: Issue #276 - Route all element types through elementCRUDHandler for consistent error handling
    const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(args.type);
    return this.elementCrudHandlerOrThrow.editElement({...args, type: normalizedType});
  }

  async validateElement(args: {name: string; type: string; strict?: boolean}) {
    await this.ensureInitialized();
    // FIX: Issue #276 - Route all element types through elementCRUDHandler for consistent error handling
    // PersonaHandler.validatePersona is deprecated; elementCRUDHandler handles personas
    const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(args.type);
    return this.elementCrudHandlerOrThrow.validateElement({...args, type: normalizedType});
  }

  async deleteElement(args: {name: string; type: string; deleteData?: boolean}) {
    await this.ensureInitialized();
    // FIX: Issue #276 - Route all element types through elementCRUDHandler for consistent error handling
    // PersonaHandler.deletePersona is deprecated; elementCRUDHandler handles personas via dedicated delete path
    const normalizedType = this.elementCrudHandlerOrThrow.normalizeElementType(args.type);
    return this.elementCrudHandlerOrThrow.deleteElement({...args, type: normalizedType});
  }

  async browseCollection(section?: string, type?: string) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.browseCollection(section, type);
  }

  async searchCollection(query: string) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.searchCollection(query);
  }

  async searchCollectionEnhanced(query: string, options: any = {}) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.searchCollectionEnhanced(query, options);
  }

  async getCollectionContent(path: string) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.getCollectionContent(path);
  }

  async installContent(inputPath: string) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.installContent(inputPath);
  }

  async submitContent(contentIdentifier: string) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.submitContent(contentIdentifier);
  }

  async getCollectionCacheHealth() {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.getCollectionCacheHealth();
  }

  // User identity management - delegated to IdentityHandler
  async setUserIdentity(username: string, email?: string) {
    await this.ensureInitialized();
    return this.identityHandlerOrThrow.setUserIdentity(username, email);
  }

  async getUserIdentity() {
    await this.ensureInitialized();
    return this.identityHandlerOrThrow.getUserIdentity();
  }

  async clearUserIdentity() {
    await this.ensureInitialized();
    return this.identityHandlerOrThrow.clearUserIdentity();
  }

  private getCurrentUserForAttribution(): string {
    return this.identityHandlerOrThrow.getCurrentUserForAttribution();
  }

  // GitHub authentication management
  async setupGitHubAuth() {
    await this.ensureInitialized();
    return this.githubAuthHandlerOrThrow.setupGitHubAuth();
  }
  
  async checkGitHubAuth() {
    await this.ensureInitialized();
    return this.githubAuthHandlerOrThrow.checkGitHubAuth();
  }
  
  async getOAuthHelperStatus(verbose: boolean = false) {
    await this.ensureInitialized();
    return this.githubAuthHandlerOrThrow.getOAuthHelperStatus(verbose);
  }
  

  
  async clearGitHubAuth() {
    await this.ensureInitialized();
    return this.githubAuthHandlerOrThrow.clearGitHubAuth();
  }

  // OAuth configuration management
  async configureOAuth(client_id?: string) {
    await this.ensureInitialized();
    return this.githubAuthHandlerOrThrow.configureOAuth(client_id);
  }










  /**
   * Configure indicator settings (delegated to DisplayConfigHandler)
   */
  async configureIndicator(config: Partial<IndicatorConfig>) {
    await this.ensureInitialized();
    return this.displayConfigHandlerOrThrow.configureIndicator(config);
  }

  /**
   * Get current indicator configuration (delegated to DisplayConfigHandler)
   */
  async getIndicatorConfig() {
    await this.ensureInitialized();
    return this.displayConfigHandlerOrThrow.getIndicatorConfig();
  }

  /**
   * Configure collection submission settings (delegated to CollectionHandler)
   */
  async configureCollectionSubmission(autoSubmit: boolean) {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.configureCollectionSubmission(autoSubmit);
  }

  /**
   * Get collection submission configuration (delegated to CollectionHandler)
   */
  async getCollectionSubmissionConfig() {
    await this.ensureInitialized();
    return this.collectionHandlerOrThrow.getCollectionSubmissionConfig();
  }


  /**
   * Export a single persona
   */
  async exportPersona(personaName: string) {
    await this.ensureInitialized();
    return this.personaHandlerOrThrow.exportPersona(personaName);
  }

  /**
   * Export all personas
   */
  async exportAllPersonas(includeDefaults = true) {
    await this.ensureInitialized();
    return this.personaHandlerOrThrow.exportAllPersonas(includeDefaults);
  }

  /**
   * Import a persona
   */
  async importPersona(source: string, overwrite = false) {
    await this.ensureInitialized();
    return this.personaHandlerOrThrow.importPersona(source, overwrite);
  }


  /**
   * Portfolio management methods
   */

  /**
   * Check portfolio status including repository existence and sync information
   */
  async portfolioStatus(username?: string) {
    await this.ensureInitialized();
    return this.portfolioHandlerOrThrow.portfolioStatus(username);
  }

  /**
   * Initialize a new GitHub portfolio repository
   */
  async initPortfolio(options: {repositoryName?: string; private?: boolean; description?: string}) {
    await this.ensureInitialized();
    return this.portfolioHandlerOrThrow.initPortfolio(options);
  }

  /**
   * Configure portfolio settings
   */
  async portfolioConfig(options: {autoSync?: boolean; defaultVisibility?: string; autoSubmit?: boolean; repositoryName?: string}) {
    await this.ensureInitialized();
    return this.portfolioHandlerOrThrow.portfolioConfig(options);
  }

  /**
   * Sync portfolio with GitHub
   */
  async syncPortfolio(options: {
    direction: string;
    mode?: string;
    force: boolean;
    dryRun: boolean;
    confirmDeletions?: boolean;
  }) {
    await this.ensureInitialized();
    return this.portfolioHandlerOrThrow.syncPortfolio(options);
  }

  /**
   * Handle configuration operations - delegates to ConfigHandler
  */
  async handleConfigOperation(options: any) {
    await this.ensureInitialized();
    return this.configHandlerOrThrow.handleConfigOperation(options);
  }

  /**
   * Handle sync operations - delegates to SyncHandler
   */
  async handleSyncOperation(options: any) {
    await this.ensureInitialized();
    return this.syncHandlerOrThrow.handleSyncOperation(options);
  }

  async dispose(): Promise<void> {
    await this.container.dispose();
  }

  /**
   * Search local portfolio using the metadata index system
   * This provides fast, comprehensive search across all element types
   */
  async searchPortfolio(options: {
    query: string; 
    elementType?: string; 
    fuzzyMatch?: boolean; 
    maxResults?: number; 
    includeKeywords?: boolean; 
    includeTags?: boolean; 
    includeTriggers?: boolean; 
    includeDescriptions?: boolean;
  }) {
    await this.ensureInitialized();
    return this.portfolioHandlerOrThrow.searchPortfolio(options);
  }

  /**
   * Search across all sources (local, GitHub, collection) using UnifiedIndexManager
   * This provides comprehensive search with duplicate detection and version comparison
   */
  async searchAll(options: {
    query: string;
    sources?: string[];
    elementType?: string;
    page?: number;
    pageSize?: number;
    sortBy?: string;
  }) {
    await this.ensureInitialized();
    return this.portfolioHandlerOrThrow.searchAll(options);
  }

  /**
   * Find semantically similar elements using Enhanced Index
   */
  async findSimilarElements(options: {
    elementName: string;
    elementType?: string;
    limit: number;
    threshold: number;
  }) {
    return this.enhancedIndexHandlerOrThrow.findSimilarElements(options);
  }

  /**
   * Get all relationships for a specific element
   */
  async getElementRelationships(options: {
    elementName: string;
    elementType?: string;
    relationshipTypes?: string[];
  }) {
    return this.enhancedIndexHandlerOrThrow.getElementRelationships(options);
  }

  /**
   * Search for elements by action verb
   */
  async searchByVerb(options: {
    verb: string;
    limit: number;
  }) {
    return this.enhancedIndexHandlerOrThrow.searchByVerb(options);
  }

  /**
   * Get statistics about Enhanced Index relationships
   */
  async getRelationshipStats() {
    return this.enhancedIndexHandlerOrThrow.getRelationshipStats();
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    // Install the transport hooks before connect can consume buffered stdin.
    const startup = Promise.resolve().then(() => this.startStdio(transport));
    const unregister = installStdioShutdown(transport, {
      waitForStartup: async () => (await startup).deferred,
      memory: this.container.resolve<MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle'),
      dispose: async () => {
        await this.container.dispose();
        await memoryUpgradeOperator?.closeAfterDrain();
      },
    });
    try {
      await startup;
    } catch (error) {
      unregister();
      throw error;
    }
  }

  private async startStdio(transport: StdioTransport): Promise<{ deferred: Promise<void> }> {
    logger.debug("DollhouseMCPServer.run() started");
    logger.info("Starting DollhouseMCP server...");

    const timer = this.container.resolve<StartupTimer>('StartupTimer');

    // Issue #706: Critical path only — get to connect() as fast as possible
    // Non-critical work (memory auto-load, activation restore, etc.) is
    // deferred to completeDeferredSetup() which runs post-connect.
    try {
      timer.startPhase('portfolio_prepare', true);
      await this.initializePortfolio({ initializeLocalPortfolio: true });
      timer.endPhase('portfolio_prepare');

      timer.startPhase('handler_creation', true);
      await this.completeInitialization();
      timer.endPhase('handler_creation');

      if (!this.container.hasRegistration('DatabaseInstance')) {
        await this.initializeLocalApprovalState();
      }

      // Initialize operational telemetry (async, non-blocking, never throws)
      const operationalTelemetry = this.container.resolve<OperationalTelemetry>('OperationalTelemetry');
      operationalTelemetry.initialize().catch(() => {
        // Telemetry errors are logged internally, safe to ignore here
      });

      logger.info("Portfolio and personas initialized successfully");

      if (!env.DOLLHOUSE_GATEKEEPER_ENABLED) {
        logger.warn("⚠️  Gatekeeper is DISABLED (DOLLHOUSE_GATEKEEPER_ENABLED=false). All permission checks are bypassed.");
      }

      logger.info("DollhouseMCP server ready - waiting for MCP connection on stdio");
      logger.debug("DollhouseMCPServer.run() completed initialization");
    } catch (error) {
      ErrorHandler.logError('DollhouseMCPServer.run.initialization', error);
      throw error; // Re-throw to prevent server from starting with incomplete initialization
    }

    // Connect ASAP — tools are registered, server can accept requests
    timer.startPhase('mcp_connect', true);
    const server = await this.getServer();
    await server.connect(transport);
    timer.endPhase('mcp_connect');
    timer.markConnect();

    // Mark that MCP is now connected - no more console output allowed
    logger.setMCPConnected();

    // Issue #706 Phase 3: Emit READY sentinel for bridge clients
    process.stderr.write('DOLLHOUSEMCP_READY\n');

    logger.info("DollhouseMCP server running on stdio");

    // Issue #706 Phase 2: Deferred setup — runs post-connect, non-blocking
    // Pattern encryption, background validator, memory auto-load, activation
    // restore, log hooks, danger zone init all move here.
    const deferredPromise = this.container.completeDeferredSetup();
    const deferred = deferredPromise.catch(err => logger.warn('[Startup] Deferred setup error:', err));

    // Issue #706 Phase 4: Wire deferred promise into ServerSetup for request buffering
    const serverSetup = this.container.resolve<ServerSetup>('ServerSetup');
    serverSetup.setDeferredSetupPromise(deferredPromise);

    // Log startup timing after deferred setup completes
    deferredPromise.then(() => {
      const report = timer.getReport();
      logger.info(`[Startup] Full report: connect at ${report.connectAtMs}ms, ` +
        `critical ${report.criticalPathMs}ms, deferred ${report.deferredMs}ms, ` +
        `total ${report.totalMs}ms`);
    }).catch(() => { /* already logged */ });
    return { deferred };
  }

  private async initializeLocalApprovalState(): Promise<void> {
    try {
      const [{ ConsoleTokenStore }, { pickRandomTokenName }] = await Promise.all([
        import('./web/console/consoleToken.js'), import('./web/console/SessionNames.js'),
      ]);
      const store = new ConsoleTokenStore(env.DOLLHOUSE_CONSOLE_TOKEN_FILE);
      await store.ensureInitialized(pickRandomTokenName(), { onlyIfBothAbsent: true });
    } catch {
      logger.warn('[Startup] Local approval state could not be initialized');
    }
  }
}

// Export is already at class declaration

// Only start the server if this file is being run directly (not imported by tests)
// Handle different execution methods (direct, npx, CLI)
const isDirectExecution =
  scriptPath.endsWith(`${path.sep}dist${path.sep}index.js`) ||
  scriptPath.endsWith(`${path.sep}src${path.sep}index.ts`);
// Modern npm (v7+) runs npx as "npm exec" — npm_execpath may point to
// npm-cli.js instead of npx-cli.js. Detect both legacy and modern npx.
const isNpxExecution =
  process.env.npm_execpath?.includes('npx') ||
  process.env.npm_command === 'exec';
// Match all registered bin entry names from package.json "bin" field
const binName = path.basename(rawScriptPath);
const isCliExecution = binName === 'dollhousemcp' || binName === 'mcp-server';
const isTest = process.env.JEST_WORKER_ID; // This is set when Jest runs tests
const isTestMode = process.env.TEST_MODE === 'true'; // Check for TEST_MODE environment variable
const isDebugStartupLogging = env.DOLLHOUSE_DEBUG;

// Progressive startup with retries for npx/CLI execution
const STARTUP_DELAYS = [10, 50, 100, 200]; // Progressive delays in ms

async function startServerWithRetry(retriesLeft = STARTUP_DELAYS.length): Promise<void> {
  if (isDebugStartupLogging) {
    console.error("DEBUG: startServerWithRetry called.");
  }
  try {
    const container = createProcessContainer();
    const server = new DollhouseMCPServer(container);
    await server.run();
  } catch (error) {
    if (retriesLeft > 0 && (isNpxExecution || isCliExecution)) {
      // Try again with a longer delay
      const delayIndex = STARTUP_DELAYS.length - retriesLeft;
      const delay = STARTUP_DELAYS[delayIndex];
      await new Promise(resolve => setTimeout(resolve, delay));
      return startServerWithRetry(retriesLeft - 1);
    }
    // Final failure - minimal error message for security
    // Note: Using console.error here is intentional as it's the final error before exit
    console.error("[DollhouseMCP] Server startup failed",
      env.DOLLHOUSE_DEBUG ? error : (error as Error).message || 'unknown error');
    process.exit(1);
  }
}

/**
 * Resolve the console port from config file, with range validation.
 * Used by standalone --web mode when no CLI --port flag is provided.
 * Returns undefined if the config file is missing or the port is invalid.
 */
async function resolvePortFromConfig(): Promise<number | undefined> {
  try {
    const { readFile } = await import('node:fs/promises');
    const configDir = getProcessRunMode() === 'web'
      ? resolveDataDirectory('config', { legacyRoot: path.join(process.env.DOLLHOUSE_HOME_DIR || os.homedir(), '.dollhouse') })
      : path.join(os.homedir(), '.dollhouse');
    const configPath = path.join(configDir, 'config.yml');
    const raw = await readFile(configPath, 'utf8');
    if (raw.length > 64 * 1024) {
      logger.debug('[PortConfig] Config file exceeds 64KB — skipping');
      return undefined;
    }
    const { ConfigManager, validatePort } = await import('./config/ConfigManager.js');
    const configPort = validatePort(ConfigManager.readPortFromYaml(raw));
    if (configPort) {
      logger.debug(`[PortConfig] Resolved port ${configPort} from config file`);
      return configPort;
    }
    logger.debug('[PortConfig] No valid port in config file — using env/default');
    return undefined;
  } catch {
    logger.debug('[PortConfig] Config file not found — using env/default');
    return undefined;
  }
}

/**
 * Bootstrap a shared DollhouseContainer for HTTP mode.
 * Called once at startup — the container is shared across the web console
 * and all HTTP sessions.
 */
async function bootstrapHttpContainer(): Promise<DollhouseContainer> {
  if (env.DOLLHOUSE_DATABASE_MEMORY_GUARDED && !env.DOLLHOUSE_AUTH_ENABLED) {
    throw new Error('Configured database memory HTTP requires verified authentication');
  }
  const container = createProcessContainer();
  await container.preparePortfolio();
  await container.bootstrapHttpHandlers();
  await container.completeSinkSetup();
  // Mark deferred setup as complete — HTTP mode runs completeSinkSetup()
  // directly (skipping completeConsoleSetup which handles leader election).
  // Without this, BuildInfoService reports "Initializing" indefinitely.
  container.deferredSetupComplete = true;
  return container;
}

async function wireConsoleLogStream(
  webResult: import('./web/server.js').WebServerResult, logManager?: LogManager,
): Promise<void> {
  if (webResult.logBroadcast && logManager) {
    const { WebSSELogSink } = await import('./web/sinks/WebSSELogSink.js');
    logManager.registerSink(new WebSSELogSink(webResult.logBroadcast));
    logger.info('[WebUI] WebSSELogSink registered — log entries will flow to /api/logs/stream');
  } else {
    logger.warn(
      `[WebUI] WebSSELogSink NOT registered — live log stream will not receive entries. ` +
      `logBroadcast=${webResult.logBroadcast ? 'set' : 'MISSING'}, logManager=${logManager ? 'set' : 'MISSING'}`,
    );
  }
}

/**
 * Start the web console alongside the HTTP transport.
 * Runs on a separate port (DOLLHOUSE_WEB_CONSOLE_PORT, default 41715) and
 * provides the management UI for monitoring HTTP sessions, logs, and metrics.
 *
 * @returns IngestRoutesResult for wiring HTTP session lifecycle into the console
 */
const HTTP_CONSOLE_LOG_PREFIX = '[HTTP Console]';

/**
 * Try to resolve an optional service from the container, logging a
 * debug message with the shared prefix when the registration is absent.
 * Extracted to bring `startHttpConsole` cognitive complexity ≤15 (S3776)
 * and to keep all "not registered → use fallback" warnings on one line.
 */
function tryResolveOptional<T>(
  container: DollhouseContainer,
  registration: string,
  description: string,
): T | undefined {
  try {
    return container.resolve<T>(registration);
  } catch (e) {
    logger.debug(`${HTTP_CONSOLE_LOG_PREFIX} ${description}`, { error: (e as Error).message });
    return undefined;
  }
}

async function startHttpConsole(
  container: DollhouseContainer,
): Promise<IngestRoutesResult> {
  const portfolioDir = path.join(os.homedir(), '.dollhouse', 'portfolio');

  // Resolve sinks from the shared container
  let memorySink = tryResolveOptional<MemoryLogSink>(
    container, 'MemoryLogSink', 'MemoryLogSink not registered, using fallback',
  );
  let metricsSink = tryResolveOptional<MemoryMetricsSink>(
    container, 'MemoryMetricsSink', 'MemoryMetricsSink not registered, using fallback',
  );
  const logManager = tryResolveOptional<LogManager>(
    container, 'LogManager', 'LogManager not registered',
  );

  // Fallback sinks if not available from the container
  if (!memorySink) {
    const { MemoryLogSink } = await import('./logging/sinks/MemoryLogSink.js');
    memorySink = new MemoryLogSink({ appCapacity: 10000, securityCapacity: 5000, perfCapacity: 2000, telemetryCapacity: 1000 });
  }
  if (!metricsSink) {
    const { MemoryMetricsSink } = await import('./metrics/sinks/MemoryMetricsSink.js');
    metricsSink = new MemoryMetricsSink(240);
  }

  // Create ingest routes for session tracking
  const { createIngestRoutes } = await import('./web/console/IngestRoutes.js');
  const ingestResult = createIngestRoutes({
    logBroadcast: (_entry) => { /* wired after web server starts */ },
  });
  ingestResult.registerConsoleSession();

  // Initialize console token store for auth
  const { ConsoleTokenStore } = await import('./web/console/consoleToken.js');
  const { pickRandomTokenName } = await import('./web/console/SessionNames.js');
  const tokenStore = new ConsoleTokenStore(env.DOLLHOUSE_CONSOLE_TOKEN_FILE);
  try {
    await tokenStore.ensureInitialized(pickRandomTokenName());
  } catch (err) {
    logger.warn(`${HTTP_CONSOLE_LOG_PREFIX} Failed to initialize console token store`, err);
  }

  // Resolve web console port
  const resolvedPort = await resolvePortFromConfig() ?? env.DOLLHOUSE_WEB_CONSOLE_PORT;

  // Resolve MCP-AQL handler for gateway routes
  const mcpAqlHandler = tryResolveOptional<MCPAQLHandler>(
    container, 'mcpAqlHandler', 'MCPAQLHandler not registered',
  );

  // Wire unified auth into the console when DOLLHOUSE_AUTH_ENABLED is on
  // (Phase 9 M4/Q7). Without this, MCP transport routes are protected
  // by the unified middleware but /api console routes fall back to the
  // separate console-token surface. Pulling AuthMiddleware from the DI
  // container keeps both surfaces on the same identity. Optional —
  // when auth isn't registered (auth disabled), startWebServer keeps
  // its existing console-token-only behavior.
  const unifiedAuthMiddleware = container.hasRegistration('AuthMiddleware')
    ? container.resolve<RequestHandler>('AuthMiddleware')
    : undefined;
  // ContextTracker is required for per-request session scoping on /api so DB
  // ops satisfy UserContext.assertHasContext(). Without it the auth flow works
  // but every DB-touching handler throws "No session context is active".
  const contextTracker = container.hasRegistration('ContextTracker')
    ? container.resolve<ContextTracker>('ContextTracker')
    : undefined;

  // Start the web server
  const { startWebServer } = await import('./web/server.js');
  const webResult = await startWebServer({
    portfolioDir,
    port: resolvedPort,
    openBrowser: false,
    mcpAqlHandler,
    memorySink,
    metricsSink,
    additionalRouters: [ingestResult.router],
    tokenStore,
    unifiedAuthMiddleware,
    contextTracker,
  });

  await wireConsoleLogStream(webResult, logManager);

  return ingestResult;
}

/** Resolve only the verified middleware subject in configured DB HTTP mode. */
export async function resolveHttpSessionUserIdentity(
  authClaims: AuthClaims | undefined,
  options: {
    requiresAuthenticatedDatabaseIdentity: boolean;
    userIdentityService?: Pick<UserIdentityService, 'resolveUserForSub'>;
    fallbackUserId?: string;
    authProviderName?: string;
  },
): Promise<{ userId: string | undefined; resolvedDbUserId: boolean }> {
  const { requiresAuthenticatedDatabaseIdentity, userIdentityService, fallbackUserId, authProviderName } = options;
  if (requiresAuthenticatedDatabaseIdentity &&
      (!authClaims || typeof authClaims.sub !== 'string' || !authClaims.sub.trim() || !userIdentityService)) {
    throw new Error('Configured database memory HTTP requires a verified subject and DB identity resolution');
  }
  if (!authClaims?.sub) return { userId: fallbackUserId, resolvedDbUserId: false };
  if (!userIdentityService) {
    return { userId: toPathSafeAuthUserId(authClaims.sub, authProviderName), resolvedDbUserId: false };
  }
  let userId: string;
  try {
    // Actual auth_accounts subject link is shared with the authenticated console.
    userId = await userIdentityService.resolveUserForSub(authClaims.sub, authClaims.displayName);
  } catch (err) {
    logger.error(`[HTTP] Failed to resolve DB user for '${authClaims.sub}': ${err instanceof Error ? err.message : String(err)}`);
    throw new Error('Failed to resolve database user for authenticated HTTP session');
  }
  if (requiresAuthenticatedDatabaseIdentity) validateDatabaseUserId(userId);
  return { userId, resolvedDbUserId: true };
}

/**
 * Start DollhouseMCP in Streamable HTTP transport mode.
 *
 * Uses a shared DollhouseContainer for all HTTP sessions. If a web console
 * IngestRoutesResult is provided, HTTP session lifecycle events are forwarded
 * to the console's session registry.
 */
export async function startStreamableHttpServer(
  options: StreamableHttpRuntimeOptions = {},
  params?: { container?: DollhouseContainer; ingestRoutes?: IngestRoutesResult },
): Promise<StreamableHttpRuntimeHandle> {
  admitHttpRuntime();
  const container = params?.container ?? await bootstrapHttpContainer();
  const ingestRoutes = params?.ingestRoutes;

  // Activate HTTP mode error handling (no process.exit on uncaught exceptions)
  setHttpModeActive(true);

  // Resolve auth middleware if enabled (unified JWT auth for HTTP transport)
  const authMiddleware = container.hasRegistration('AuthMiddleware')
    ? container.resolve<RequestHandler>('AuthMiddleware')
    : undefined;
  const authProvider = container.hasRegistration('AuthProvider')
    ? container.resolve<unknown>('AuthProvider')
    : undefined;
  const authProviderName = (() => {
    if (typeof authProvider !== 'object' || authProvider === null || !('name' in authProvider)) {
      return;
    }
    const rawName = (authProvider as { name?: unknown }).name;
    return typeof rawName === 'string' ? rawName : 'auth';
  })();
  const oauthProvider = isEmbeddedOAuthProvider(authProvider) ? authProvider : undefined;

  // Fallback userId for unauthenticated sessions (DB mode bootstrap user)
  const fallbackUserId = container.hasRegistration('BootstrappedUserId')
    ? container.resolve<string>('BootstrappedUserId')
    : undefined;

  // Resolve UserIdentityService for auth-driven DB user creation
  const userIdentityService = container.hasRegistration('UserIdentityService')
    ? container.resolve<UserIdentityService>('UserIdentityService')
    : undefined;

  const requiresAuthenticatedDatabaseIdentity = container.hasRegistration('DatabaseTenantMemoryRegistry');
  if (requiresAuthenticatedDatabaseIdentity && (!authMiddleware || !userIdentityService)) {
    throw new Error('Configured database memory HTTP requires authentication middleware and DB identity resolution');
  }

  const activationRegistry = container.hasRegistration('SessionActivationRegistry')
    ? container.resolve<SessionActivationRegistry>('SessionActivationRegistry')
    : undefined;
  const runtimeSessionControl = await resolveRuntimeMcpSessionControl(container);

  const runtime = await createStreamableHttpRuntime(async (transport, authClaims, clientInfo) => {
    const { userId: sessionUserId, resolvedDbUserId } = await resolveHttpSessionUserIdentity(authClaims, {
      requiresAuthenticatedDatabaseIdentity, userIdentityService, fallbackUserId, authProviderName,
    });

    const sessionContext = createHttpSession({
      userId: sessionUserId,
      displayName: authClaims?.displayName,
      email: authClaims?.email,
      tenantId: authClaims?.tenantId,
      // JWT `roles` claim threads through here so ConfigManager can admin-gate
      // per-host operator-config writes downstream. Round 5 pre-claim flow
      // stamps `roles: ['admin']` on the JWT for the bootstrapped admin sub.
      roles: authClaims?.roles,
    });
    const { server, dispose: disposeServer } = await container.createServerForHttpSession(sessionContext);
    await server.connect(transport);

    // Store the resolved DB UUID on the session activation state so
    // UserIdResolver picks it up for RLS-scoped queries.
    if (resolvedDbUserId && activationRegistry) {
      const state = activationRegistry.getOrCreate(sessionContext.sessionId);
      state.dbUserId = sessionUserId;
    }

    let runtimeSession: Awaited<ReturnType<typeof resolveRuntimeSessionRegistration>>;
    if (runtimeSessionControl) {
      try {
        runtimeSession = await resolveRuntimeSessionRegistration(
          runtimeSessionControl.composition,
          sessionUserId,
          clientInfo,
        );
      } catch (error) {
        await disposeServer();
        throw error;
      }
    }

    logger.info('[HTTP] Session connected', {
      sessionId: sessionContext.sessionId,
      userId: sessionContext.userId,
      authenticated: !!authClaims,
    });

    return {
      // The transport adopts this as its mcp-session-id, unifying the id used
      // for runtime presence, the client-facing session header, and the logs
      // tagged with this SessionContext (so Sessions↔Logs cross-linking lines up).
      contextSessionId: sessionContext.sessionId,
      runtimeSession,
      dispose: async () => {
        logger.info('[HTTP] Session disposing', { sessionId: sessionContext.sessionId });
        await disposeServer();
      },
    };
  }, {
    ...options,
    authMiddleware,
    oauthProvider,
    isStreamCredentialActive: resolveStreamCredentialCheck(authProvider),
    tlsConfig: container.hasRegistration('TlsConfig')
      ? container.resolve<TlsConfig>('TlsConfig')
      : undefined,
    // Forward PerformanceMonitor for authenticated operator auth-flow timing
    // aggregates alongside session telemetry. Resolved from the container
    // which ObservabilityServiceRegistrar wires unconditionally.
    performanceMonitor: container.hasRegistration('PerformanceMonitor')
      ? container.resolve<PerformanceMonitor>('PerformanceMonitor')
      : undefined,
    ...resolveWebConsoleHttpMounts(container),
    ...resolveBillingHttpMounts(container),
    runtimeSessionControl: runtimeSessionControl?.service,
    sseStallWatcher: container.resolve<ISseStallWatcher>('SseStallWatcher'),
    registerSignalHandlers: true,
    memoryUpgradeLifecycle: container.resolve('MemoryUpgradeLifecycle'),
    onShutdownComplete: async () => {
      if (container.hasRegistration(BILLING_SERVICE_NAMES.cleanupScheduler)) {
        container.resolve<BillingCleanupScheduler>(BILLING_SERVICE_NAMES.cleanupScheduler).stop();
      } else if (container.hasRegistration('WebConsoleComposition')) {
        container.resolve<WebConsoleComposition>('WebConsoleComposition').billingCleanupScheduler?.stop();
      }
      if (memoryUpgradeOperator) {
        await memoryUpgradeOperator.closeAfterDrain();
      }
    },
    onSessionCreated: (sessionId) => {
      ingestRoutes?.registerHttpSession(sessionId, Date.now());
    },
    onSessionDisposed: (sessionId) => {
      ingestRoutes?.deregisterHttpSession(sessionId);
    },
  });
  container.register('HttpRuntimeMetricsSource', () => () => runtime.getOperationalMetrics());
  return runtime;
}

function resolveWebConsoleHttpMounts(
  container: DollhouseContainer,
): Pick<StreamableHttpRuntimeOptions, 'webConsoleApiV1' | 'onboarding' | 'selfSignupRouter' | 'hostedHookRouter'
  | 'companionRouter' | 'qrLoginRouter' | 'billingWebhookRouter'> {
  if (!container.hasRegistration('WebConsoleComposition')) return {};
  const composition = container.resolve<WebConsoleComposition>('WebConsoleComposition');
  if (!composition.apiV1Mount) {
    if (composition.onboarding) throw new Error('Onboarding requires an activated console API mount.');
    if (composition.selfSignupRouter) throw new Error('Self-serve public signup requires an activated console API mount.');
    return {};
  }
  return {
    webConsoleApiV1: {
      router: composition.apiV1Mount.router,
      markMounted: composition.apiV1Mount.markMounted,
      isSafeToServe: composition.isSafeToServe ?? undefined,
    },
    onboarding: composition.onboarding,
    selfSignupRouter: composition.selfSignupRouter,
    hostedHookRouter: composition.hostedHookRouter,
    companionRouter: composition.companionRouter,
    qrLoginRouter: composition.qrLoginRouter,
    ...(composition.billingWebhookRouter ? { billingWebhookRouter: composition.billingWebhookRouter } : {}),
  };
}

function resolveBillingHttpMounts(
  container: DollhouseContainer,
): Pick<StreamableHttpRuntimeOptions, 'billingWebhookRouter'> {
  if (!container.hasRegistration(BILLING_SERVICE_NAMES.webhookRouter)) {
    return {};
  }
  return {
    billingWebhookRouter: container.resolve<Router>(BILLING_SERVICE_NAMES.webhookRouter),
  };
}

async function resolveRuntimeMcpSessionControl(
  container: DollhouseContainer,
): Promise<{
  service: RuntimeMcpSessionControlService;
  composition: WebConsoleComposition;
} | undefined> {
  if (!container.hasRegistration('WebConsoleComposition')) return undefined;
  const composition = container.resolve<WebConsoleComposition>('WebConsoleComposition');
  const { RuntimeMcpSessionControlService, runtimePresenceLeaseMsFor } =
    await import('./web-console/services/runtime/index.js');
  return {
    composition,
    service: new RuntimeMcpSessionControlService({
      store: composition.runtimeSessionControlStore,
      replicaId: resolveRuntimeReplicaId(),
      // Presence visibility must track the transport session lifetime, so the
      // lease is sized to the idle timeout (the streamable-http session stays
      // alive that long even when idle). Otherwise idle-but-connected agents
      // blink out of `/me/sessions` between requests.
      leaseDurationMs: runtimePresenceLeaseMsFor(env.DOLLHOUSE_HTTP_SESSION_IDLE_TIMEOUT_MS),
      entitlementEnforcement: composition.entitlementEnforcement,
    }),
  };
}

async function resolveRuntimeSessionRegistration(
  composition: WebConsoleComposition,
  userId: string | undefined,
  clientInfo: McpClientInfo | undefined,
): Promise<{
  readonly userId: string;
  readonly accountCorrelationId: string;
  readonly clientInfo?: McpClientInfo | null;
} | undefined> {
  if (!userId) return undefined;
  try {
    const principal = await composition.accountAdminStore.findPrincipal(userId);
    if (!principal || principal.disabledAt) return undefined;
    return {
      userId: principal.userId,
      accountCorrelationId: principal.accountCorrelationId,
      // Carry the MCP client's self-reported name/version so the console
      // Sessions/Logs views label the connection (e.g. "Claude Code 1.2.3")
      // instead of a bare session UUID.
      clientInfo: clientInfo ?? null,
    };
  } catch (error) {
    logger.warn('[HTTP] Runtime session registration skipped; principal metadata unavailable', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    if (
      composition.activationProfile === 'shared-hosted'
      && composition.entitlementEnforcement?.enforcer.isEnabled()
    ) {
      const { createEntitlementUnavailableError } =
        await import('./billing/EntitlementDeniedError.js');
      throw createEntitlementUnavailableError(
        composition.entitlementEnforcement.enforcer.getPortalUrl(),
        'dollhouse',
        'sessions',
        'Session admission could not be verified because account metadata is temporarily unavailable.',
      );
    }
    return undefined;
  }
}

function resolveRuntimeReplicaId(): string {
  // v1 hosted runtime is single-process per replica. Multi-process worker
  // deployments should set DOLLHOUSE_REPLICA_ID per worker so durable command
  // routing targets the process that owns the in-memory transport registry.
  const raw = process.env.DOLLHOUSE_REPLICA_ID || process.env.HOSTNAME || os.hostname() || `pid-${process.pid}`;
  if (raw.length <= 128) return raw;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  const prefix = raw.slice(0, 111);
  const replicaId = `${prefix}-${hash}`;
  logger.warn('[HTTP] Runtime replica id exceeded 128 characters; using hash-suffixed truncation', {
    originalLength: raw.length,
    replicaId,
  });
  return replicaId;
}

/** Providers that can revoke a credential before it expires expose a liveness check for open streams. */
function resolveStreamCredentialCheck(provider: unknown): ((claims: AuthClaims) => Promise<boolean>) | undefined {
  const check = (provider as { isCredentialActive?: unknown } | null | undefined)?.isCredentialActive;
  return typeof check === 'function'
    ? claims => (check as (claims: AuthClaims) => Promise<boolean>).call(provider, claims)
    : undefined;
}

function isEmbeddedOAuthProvider(value: unknown): value is {
  setPublicBaseUrl?: (publicBaseUrl: string) => void;
  createRouter: () => Router;
  isReadyForTraffic?: () => Promise<boolean>;
} {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { createRouter?: unknown }).createRouter === 'function';
}

async function assertWebFallbackAllowed(err: unknown, portfolioPrepared: boolean): Promise<void> {
  if (err instanceof FlatLayoutUnavailableError) throw err;
  if (env.DOLLHOUSE_STORAGE_BACKEND === 'database') {
    const { DangerZoneBlockMigrationError } = await import('./storage/migration/DangerZoneBlockMigrationError.js');
    if (err instanceof DangerZoneBlockMigrationError) throw err;
  }
  // A rejected explicit root must not fall through to direct filesystem routes.
  if (!portfolioPrepared && (hasExplicitWebPortfolio() || standaloneWebStateDir())) throw err;
}

/**
 * Bootstrap the DI container for --web standalone mode with graceful
 * degradation. Returns the container and resolved services, or fallback
 * sinks if the container fails to initialize.
 */
export async function bootstrapWebContainer(): Promise<{
  container?: DollhouseContainer;
  mcpAqlHandler?: MCPAQLHandler;
  memorySink: MemoryLogSink;
  metricsSink: MemoryMetricsSink;
  logManager?: LogManager;
}> {
  let container: DollhouseContainer | undefined;
  let portfolioPrepared = false;
  let mcpAqlHandler;
  let memorySink: MemoryLogSink | undefined;
  let metricsSink: MemoryMetricsSink | undefined;
  let logManager: LogManager | undefined;

  try {
    container = createProcessContainer();
    await container.preparePortfolio({ initializeLocalPortfolio: true });
    portfolioPrepared = true;
    const bundle = await container.bootstrapHandlers();
    await container.completeSinkSetup();

    try {
      const { sweepStalePortFiles } = await import('./web/portDiscovery.js');
      await sweepStalePortFiles();
    } catch { /* non-fatal */ }

    mcpAqlHandler = bundle.mcpAqlHandler;
    try { memorySink = container.resolve<MemoryLogSink>('MemoryLogSink'); } catch { /* not registered */ }
    try { metricsSink = container.resolve<MemoryMetricsSink>('MemoryMetricsSink'); } catch { /* not registered */ }
    try { logManager = container.resolve<LogManager>('LogManager'); } catch { /* not registered */ }
  } catch (err) {
    await assertWebFallbackAllowed(err, portfolioPrepared);
    console.error("[DollhouseMCP] Container bootstrap failed — web routes will use direct filesystem access.");
    console.error("[DollhouseMCP] Reason:", (err as Error).message || err);
  }

  // Fallback sinks if container bootstrap failed
  if (!memorySink) {
    const { MemoryLogSink } = await import('./logging/sinks/MemoryLogSink.js');
    memorySink = new MemoryLogSink({ appCapacity: 10000, securityCapacity: 5000, perfCapacity: 2000, telemetryCapacity: 1000 });
  }
  if (!metricsSink) {
    const { MemoryMetricsSink } = await import('./metrics/sinks/MemoryMetricsSink.js');
    metricsSink = new MemoryMetricsSink(240);
    try {
      container?.resolve<{ registerSink: (sink: typeof metricsSink) => void }>('MetricsManager').registerSink(metricsSink);
    } catch { /* MetricsManager may be unavailable in degraded startup */ }
  }

  return { container, mcpAqlHandler, memorySink, metricsSink, logManager };
}

/** Release standalone discovery on signals and interactive quit commands. */
function listenForQuitCommands(container?: DollhouseContainer, release?: () => Promise<void>): void {
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await release?.();
      await container?.dispose();
      process.exit(0);
    } catch (error) {
      logger.error('[WebUI] Standalone shutdown failed', error);
      process.exit(1);
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGHUP', shutdown);
  if (!process.stdin.isTTY) return;
  process.stdin.setEncoding('utf-8');
  process.stdin.resume();
  process.stdin.on('data', (data: string) => {
    const cmd = data.trim().toLowerCase();
    if (cmd === 'q' || cmd === 'quit' || cmd === 'exit') {
      console.error('\n  Shutting down DollhouseMCP...\n');
      void shutdown();
    }
  });
}

function standalonePortfolioDir(container?: DollhouseContainer): string {
  if (container?.hasRegistration('PathService') && env.DOLLHOUSE_STORAGE_BACKEND === 'file') {
    return container.getLocalPortfolioDir();
  }
  return resolveDataDirectory('portfolio-root', {
    legacyRoot: path.join(process.env.DOLLHOUSE_HOME_DIR || os.homedir(), '.dollhouse'),
  });
}

async function recoverStandalonePort(targetPort: number): Promise<void> {
  try {
    const { recoverStalePort } = await import('./web/console/StaleProcessRecovery.js');
    if (await recoverStalePort(targetPort)) {
      console.error(`  Cleared stale process from port ${targetPort}\n`);
    }
  } catch (err) {
    console.error(`[DollhouseMCP] Pre-flight port recovery failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function prepareStandalonePort() {
  const portArg = process.argv.find(a => a.startsWith('--port='));
  const cliPort = portArg ? Number.parseInt(portArg.split('=')[1], 10) : undefined;
  const resolvedPort = cliPort || await resolvePortFromConfig();
  const targetPort = resolvedPort || env.DOLLHOUSE_WEB_CONSOLE_PORT;
  await recoverStandalonePort(targetPort);
  return { resolvedPort, targetPort };
}

/**
 * Start DollhouseMCP in standalone --web mode.
 * Runs the portfolio web UI without an MCP transport connection.
 */
async function startWebStandaloneMode(): Promise<void> {
  const debug = env.DOLLHOUSE_DEBUG || env.ENABLE_DEBUG;
  if (!debug) logger.setMinLevel('error');

  const noBrowser = process.argv.includes('--no-open');

  // Pre-flight: kill any stale process squatting on our port (#1850).
  // Finish recovery before container bootstrap can race the stale listener.
  const { resolvedPort, targetPort } = await prepareStandalonePort();

  const { container, mcpAqlHandler, memorySink, metricsSink, logManager } = await bootstrapWebContainer();
  const portfolioDir = standalonePortfolioDir(container);

  const { createIngestRoutes } = await import('./web/console/IngestRoutes.js');
  const ingestResult = createIngestRoutes({
    logBroadcast: (_entry) => { /* wired after server starts */ },
    metricsOnSnapshot: (snapshot) => { metricsSink.onSnapshot(snapshot); },
  });
  ingestResult.registerConsoleSession();

  const { ConsoleTokenStore } = await import('./web/console/consoleToken.js');
  const { pickRandomTokenName } = await import('./web/console/SessionNames.js');
  const tokenStore = new ConsoleTokenStore(env.DOLLHOUSE_CONSOLE_TOKEN_FILE);
  try {
    await tokenStore.ensureInitialized(pickRandomTokenName());
  } catch (err) {
    console.error('[DollhouseMCP] Failed to initialize console token store — Auth tab will be non-functional', err);
  }

  const sessionIdentity = resolveSessionIdentity();
  // Phase 9 M4/Q7: same wiring as startHttpConsole — pull AuthMiddleware
  // from the container so /api routes share the unified-auth surface
  // when DOLLHOUSE_AUTH_ENABLED is on. Without this, standalone web mode
  // would protect MCP routes (if any) but leave /api on the console
  // token only.
  const unifiedAuthMiddleware = container?.hasRegistration('AuthMiddleware')
    ? container.resolve<RequestHandler>('AuthMiddleware')
    : undefined;
  // ContextTracker is required for per-request session scoping on /api so DB
  // ops satisfy UserContext.assertHasContext(). Without it the auth flow works
  // but every DB-touching handler throws "No session context is active".
  const contextTracker = container?.hasRegistration('ContextTracker')
    ? container.resolve<ContextTracker>('ContextTracker')
    : undefined;
  const { startWebServer } = await import('./web/server.js');
  const webResult = await startWebServer({
    portfolioDir,
    port: resolvedPort,
    openBrowser: !noBrowser,
    mcpAqlHandler,
    memorySink,
    metricsSink,
    additionalRouters: [ingestResult.router],
    tokenStore,
    sessionId: sessionIdentity.sessionId,
    runtimeSessionId: sessionIdentity.runtimeSessionId,
    unifiedAuthMiddleware,
    contextTracker,
  });

  const release = mcpAqlHandler
    ? await container?.publishStandaloneListener(webResult, sessionIdentity.runtimeSessionId, targetPort)
    : undefined;

  await wireConsoleLogStream(webResult, logManager);

  listenForQuitCommands(container, release);
}

export async function startHttpConsoleIfAllowed(container: DollhouseContainer): Promise<IngestRoutesResult | undefined> {
  const refusal = legacyConsoleRefusal();
  if (refusal) {
    if (refusal === 'multi-user-sign-in') {
      console.error(`[DollhouseMCP] ${new LegacyConsoleUnavailableError(refusal).message}`);
    }
    return undefined;
  }
  try {
    const ingestRoutes = await startHttpConsole(container);
    console.error(`[DollhouseMCP] Management console at http://127.0.0.1:${env.DOLLHOUSE_WEB_CONSOLE_PORT}`);
    return ingestRoutes;
  } catch (err) {
    console.error('[DollhouseMCP] Web console failed to start (HTTP transport will continue):', (err as Error).message || err);
    return undefined;
  }
}

/**
 * Start DollhouseMCP in Streamable HTTP mode with optional web console.
 */
async function startHttpMode(): Promise<void> {
  const options = getStreamableHttpRuntimeOptions();
  const container = await bootstrapHttpContainer();

  const ingestRoutes = await startHttpConsoleIfAllowed(container);

  const runtime = await startStreamableHttpServer(options, { container, ingestRoutes });
  memoryUpgradeOperator?.enableOriginalDrain();
  console.error(`[DollhouseMCP] Streamable HTTP server listening on ${runtime.url}`);
  const connectorUrl = env.DOLLHOUSE_PUBLIC_BASE_URL
    ? joinUrl(env.DOLLHOUSE_PUBLIC_BASE_URL, runtime.mcpPath)
    : runtime.url;
  console.error(`[DollhouseMCP] Claude connector URL: ${connectorUrl}`);
  if (!env.DOLLHOUSE_PUBLIC_BASE_URL) {
    console.error('[DollhouseMCP] For claude.ai, expose this server through HTTPS and set DOLLHOUSE_PUBLIC_BASE_URL. Cloudflare Tunnel works for the first public setup path.');
  }
}

/**
 * Main entry point dispatcher. Selects the startup mode based on CLI flags
 * and environment, then runs the appropriate async startup function.
 */
async function main(): Promise<void> {
  if (process.argv[2] === 'connect') {
    const { runConnectCli } = await import('./cli/connect.js');
    await runConnectCli(process.argv.slice(3));
    return;
  }
  // Hosted Streamable HTTP opt-in only. Reject unsupported modes before control I/O.
  // Any persisted hold is inspected before normal roots,
  // portfolio/bootstrap, backgrounds or public transports can be constructed.
  const runMode = getProcessRunMode();
  const controlDirectory = process.env.DOLLHOUSE_MEMORY_UPGRADE_CONTROL_DIR;
  if (controlDirectory) {
    if (runMode !== 'streamable-http') {
      throw new Error('Memory upgrade control requires streamable HTTP mode; stdio and --web are unsupported');
    }
    memoryUpgradeOperator = await runtime.MemoryUpgradeOperator.prepare(controlDirectory);
    await memoryUpgradeOperator.listen();
    if (memoryUpgradeOperator.controlOnly) {
      const closeControlOnly = () => {
        void memoryUpgradeOperator!.closeAfterDrain().then(() => process.exit(0)).catch(() => {
          console.error('[DollhouseMCP] Memory control hold refuses shutdown');
        });
      };
      process.on('SIGTERM', closeControlOnly);
      process.on('SIGINT', closeControlOnly);
      return;
    }
  }
  if (runMode === 'web') {
    return startWebStandaloneMode();
  }

  if (runMode === 'streamable-http') {
    return startHttpMode();
  }

  if (isDebugStartupLogging) {
    console.error("DEBUG: Server startup condition met. Calling startServerWithRetry.");
  }
  return startServerWithRetry();
}

if ((isDirectExecution || isNpxExecution || isCliExecution) && (!isTest || isTestMode)) {
  main().catch(err => { // NOSONAR — cjsCompat.cjs rewrites top-level imports only, so await main() would break CJS tests.
    console.error('[DollhouseMCP] Server startup failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
