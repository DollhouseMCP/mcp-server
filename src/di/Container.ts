import { hasExplicitWebPortfolio } from '../config/standaloneWebPaths.js';
import { getProcessRunMode } from '../config/transport.js';
import { withMemoryManager, type ElementManagerLookup } from '../elements/ElementManagerLookup.js';
import { DangerZoneBlockMigrationError, reportBlockMigrationFailure } from '../storage/migration/DangerZoneBlockMigrationError.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import type { ActivationMetricsTracker } from '../metrics/ActivationMetricsTracker.js';
import { ActivationMetricsCollector } from '../metrics/collectors/ActivationMetricsCollector.js';
import { PACKAGE_VERSION } from "../generated/version.js";
import * as path from "node:path";
import { SecurityMonitor } from "../security/securityMonitor.js";
import type { CircuitBreakerState } from "../elements/agents/resilienceEvaluator.js";
import type { ResilienceMetricsTracker } from "../elements/agents/resilienceMetrics.js";
import type { CollectionCache } from "../cache/index.js";
import { env } from "../config/env.js";
import { resolveSessionIdentity } from "../services/sessionIdentity.js";
import { attachPermissionHookConnection } from './permissionHookConnection.js';
import { getPermissionHookRunDir } from '../utils/permissionHookShared.js';
import type { PortfolioManager } from "../portfolio/PortfolioManager.js";
import { ElementType } from "../portfolio/PortfolioManager.js";
import type { MigrationManager } from "../portfolio/MigrationManager.js";
import { EnhancedIndexHandler } from "../handlers/EnhancedIndexHandler.js";
import { MCPAQLHandler, type HandlerRegistry, type TenantHandlerRegistry } from "../handlers/mcp-aql/MCPAQLHandler.js";
import { Gatekeeper } from "../handlers/mcp-aql/Gatekeeper.js";
import { GatekeeperSession, type ApprovalNotifier } from "../handlers/mcp-aql/GatekeeperSession.js";
import type { AuditHmacResolver } from "../security/toolRedaction.js";
import { FileAuditSink } from "../security/auditSink.js";
import { LocalPolicyOverrides } from "../handlers/mcp-aql/LocalPolicyOverrides.js";
import type { SkillManager } from "../elements/skills/index.js";
import type { AgentManager } from "../elements/agents/AgentManager.js";
import { Memory } from "../elements/memories/Memory.js";
import { TenantMemoryOperationProvider } from "../storage/TenantMemoryOperationProvider.js";
import type { DatabaseTenantMemoryRegistry } from "../storage/DatabaseTenantMemoryRegistry.js";
import type { MemoryManager } from "../elements/memories/MemoryManager.js";
import { WebSSELogSink } from "../web/sinks/WebSSELogSink.js";
import { WebSSEMetricsSink } from "../web/sinks/WebSSEMetricsSink.js";
import type { EnsembleManager } from "../elements/ensembles/EnsembleManager.js";
import { PersonaExporter, PersonaImporter } from "../persona/export-import/index.js";
import type { PersonaManager } from "../persona/PersonaManager.js";
import { PersonaHandler } from "../handlers/PersonaHandler.js";
import { ElementCRUDHandler, type ElementCRUDHandlerOptions } from "../handlers/ElementCRUDHandler.js";
import { CollectionHandler } from "../handlers/CollectionHandler.js";
import { PortfolioHandler } from "../handlers/PortfolioHandler.js";
import { GitHubAuthHandler } from "../handlers/GitHubAuthHandler.js";
import { DisplayConfigHandler } from "../handlers/DisplayConfigHandler.js";
import { IdentityHandler } from "../handlers/IdentityHandler.js";
import { ConfigHandler } from "../handlers/ConfigHandler.js";
import { SyncHandler } from "../handlers/SyncHandlerV2.js";
import { PortfolioPullHandler } from "../handlers/PortfolioPullHandler.js";
import { ToolRegistry } from "../handlers/ToolRegistry.js";
import { ServerSetup } from "../server/index.js";
import { PathValidator } from "../security/pathValidator.js";
import { logger } from "../utils/logger.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { SubmitToPortfolioTool } from "../tools/portfolio/submitToPortfolioTool.js";
import { GitHubAuthManager } from "../auth/GitHubAuthManager.js";
import { GitHubRateLimiter } from "../utils/GitHubRateLimiter.js";
import { PortfolioRepoManager } from "../portfolio/PortfolioRepoManager.js";
import { GitHubPortfolioIndexer } from "../portfolio/GitHubPortfolioIndexer.js";
import { PortfolioSyncManager } from "../portfolio/PortfolioSyncManager.js";
import { getPortfolioRepositoryName } from "../config/portfolioConfig.js";
import type { CapabilityIndexResourcesConfig, ConfigManager } from "../config/ConfigManager.js";
import type { IndexConfigManager } from "../portfolio/config/IndexConfig.js";
import type { PerformanceMonitor } from "../utils/PerformanceMonitor.js";
import { BuildInfoService } from "../services/BuildInfoService.js";
import type { InitializationService } from "../services/InitializationService.js";
import { PersonaIndicatorService } from "../services/PersonaIndicatorService.js";
import { ElementEventDispatcher } from "../events/ElementEventDispatcher.js";
import { DangerZoneEnforcer } from "../security/DangerZoneEnforcer.js";
import type { IActivationStateStore , PersistedActivation } from "../state/IActivationStateStore.js";
import { FileActivationStateStore } from "../state/FileActivationStateStore.js";
import { FileConfirmationStore } from "../state/FileConfirmationStore.js";
import { FileChallengeStore } from "../state/FileChallengeStore.js";
import type { DatabaseActivationStateStore } from "../state/DatabaseActivationStateStore.js";
import type { DatabaseConfirmationStore } from "../state/DatabaseConfirmationStore.js";
import type { DatabaseChallengeStore } from "../state/DatabaseChallengeStore.js";
import type { IConfirmationStore } from "../state/IConfirmationStore.js";
import type { IChallengeStore } from "../state/IChallengeStore.js";
import type { DatabaseInstance } from "../database/connection.js";
import type { RegisterOptions } from "./DiContainerFacade.js";
import { DatabaseServiceRegistrar } from "./registrars/DatabaseServiceRegistrar.js";
import { PathsServiceRegistrar } from "./registrars/PathsServiceRegistrar.js";
// SharedPoolServiceRegistrar is dynamically imported in preparePortfolio()
// to keep the shared-pool module out of the static import graph. Deleting
// src/collection/shared-pool/ does not break compilation.
import { validateUserId } from "../paths/validateUserId.js";
import type { SessionActivationRegistry } from "../state/SessionActivationState.js";
import { SessionContainer } from "./SessionContainer.js";
import { SessionScopeUnavailableError, type SessionContainerRegistry } from "./SessionContainerRegistry.js";
import type { PatternEncryptor } from "../security/encryption/PatternEncryptor.js";
import type { ContextTracker } from "../security/encryption/ContextTracker.js";
import type { createStdioSession } from "../context/StdioSession.js";
import type { SessionResolver , SessionContext } from "../context/SessionContext.js";
import type { IRateLimitStore } from "../auth/embedded-as/storage/IRateLimitStore.js";
import { WEB_CONSOLE_SERVICE_NAMES } from "../web-console/WebConsoleServiceNames.js";
import type {
  IIntegrationDescriptorStore,
  IIntegrationOpenApiSpecStore,
  IPortfolioElementStore,
  IUserIntegrationStore,
} from "../web-console/stores/index.js";
import type { ISecretEncryptionService } from "../web-console/security/SecretEncryption.js";
import { IntegrationProviderRegistry } from "../web-console/modules/integrations/IntegrationProviderRegistry.js";
import {
  AuthorizedIntegrationGateway,
  AuthorizedIntegrationOperationCatalog,
  AuthorizedIntegrationRemoteMcpBridge,
  createGitHubIntegrationProvider,
  createStoreIntegrationProviderResolver,
  IntegrationRequestPolicyEnforcer,
  IntegrationTokenRefreshService,
  serializeGitHubIntegrationStatus,
  type IIntegrationProvider,
  type IntegrationRequestPolicyEnforcerOptions,
  type RemoteMcpClientFactory,
} from "../web-console/modules/integrations/index.js";
// The raw execution authorities are deliberately NOT exported from the module
// barrel (FO2): only this composition root may construct them, and everything
// tool-facing receives the policy-authorized facades above.
import { IntegrationRequestGateway } from "../web-console/modules/integrations/IntegrationRequestGateway.js";
import { IntegrationOperationCatalog } from "../web-console/modules/integrations/IntegrationOperationCatalog.js";
import { IntegrationRemoteMcpBridge } from "../web-console/modules/integrations/IntegrationRemoteMcpBridge.js";
import type { DnsLookup } from "../web-console/modules/integrations/IntegrationPublicHostGuard.js";
import type { PinnedOutboundFactory } from "../web-console/modules/integrations/PinnedOutboundFactory.js";
import { INTEGRATION_OUTBOUND_OVERRIDES } from "../web-console/modules/integrations/IntegrationOutboundOverrides.js";
import type { IGitHubIntegrationProvider } from "../web-console/modules/integrations/GitHubIntegrationProvider.js";
import type { StartupTimer } from "../telemetry/StartupTimer.js";
import { TokenManager } from "../security/tokenManager.js";
import type { ITokenStore } from "../security/tokenStores/ITokenStore.js";
import type { UnifiedConsoleResult } from "../web/console/UnifiedConsole.js";
import type { PolicyExportService } from '../services/PolicyExportService.js';
import type { LogManager } from '../logging/LogManager.js';
import type { MemoryLogSink } from '../logging/sinks/MemoryLogSink.js';
import { wireLogHooks } from '../logging/LogHooks.js';
import type { MetricsManager } from '../metrics/MetricsManager.js';
import type { MemoryMetricsSink } from '../metrics/sinks/MemoryMetricsSink.js';
import {
  PerformanceMonitorCollector,
  LRUCacheCollector,
  SecurityMonitorCollector,
  SecurityTelemetryCollector,
  FileLockManagerCollector,
  DefaultElementProviderCollector,
  TriggerMetricsTrackerCollector,
  OperationalTelemetryCollector,
  OperationMetricsCollector,
  GatekeeperMetricsCollector,
} from '../metrics/collectors/index.js';
import type { OperationMetricsTracker } from '../metrics/OperationMetricsTracker.js';
import type { GatekeeperMetricsTracker } from '../metrics/GatekeeperMetricsTracker.js';
import type { LifecycleService } from '../lifecycle/LifecycleService.js';
import { MemoryUpgradeLifecycle } from '../lifecycle/MemoryUpgradeLifecycle.js';
import type { WebServerResult } from '../web/server.js';
import type { RequestHandler } from 'express';
import type { IUserPathResolver } from '../paths/IUserPathResolver.js';
import type { PathService } from '../paths/PathService.js';
import type { TenantMemoryIndexDependencies } from '../portfolio/TenantMemoryIndexView.js';
import type { SecurityTelemetry } from '../security/telemetry/SecurityTelemetry.js';
import type { FileLockManager } from '../security/fileLockManager.js';
import type { EnhancedIndexManager } from '../portfolio/EnhancedIndexManager.js';
import type { OperationalTelemetry } from '../telemetry/OperationalTelemetry.js';
import type { LRUCache, CacheStats } from '../cache/LRUCache.js';
import type { BaseElementManager } from '../elements/base/BaseElementManager.js';
import { CoreInfraServiceRegistrar } from './registrars/CoreInfraServiceRegistrar.js';
import { SecurityServiceRegistrar } from './registrars/SecurityServiceRegistrar.js';
import { ObservabilityServiceRegistrar } from './registrars/ObservabilityServiceRegistrar.js';
import { ElementManagerServiceRegistrar } from './registrars/ElementManagerServiceRegistrar.js';
import { CollectionServiceRegistrar } from './registrars/CollectionServiceRegistrar.js';
import { IndexingServiceRegistrar } from './registrars/IndexingServiceRegistrar.js';
import { ServerServiceRegistrar } from './registrars/ServerServiceRegistrar.js';
import {
  AGENT_STATE_MAX_YAML_SIZE,
  FileAgentStateStore,
} from '../storage/FileAgentStateStore.js';

type LowLevelMcpServer = {
  oninitialized?: () => void;
  onclose?: () => void;
  getClientVersion?: () => { name: string } | undefined;
  connect(transport: unknown): Promise<void>;
};

// State is owned by PersonaManager and services

export interface HandlerBundle {
  personaHandler: PersonaHandler;
  elementCrudHandler: ElementCRUDHandler;
  collectionHandler: CollectionHandler;
  portfolioHandler: PortfolioHandler;
  githubAuthHandler: GitHubAuthHandler;
  displayConfigHandler: DisplayConfigHandler;
  identityHandler: IdentityHandler;
  configHandler: ConfigHandler;
  syncHandler: SyncHandler;
  toolRegistry: ToolRegistry;
  enhancedIndexHandler: EnhancedIndexHandler;
  mcpAqlHandler: MCPAQLHandler;
  authorizedIntegrationGateway?: AuthorizedIntegrationGateway;
  authorizedIntegrationOperationCatalog?: AuthorizedIntegrationOperationCatalog;
  authorizedIntegrationRemoteMcpBridge?: AuthorizedIntegrationRemoteMcpBridge;
}

export { INTEGRATION_OUTBOUND_OVERRIDES };

/**
 * Type-safe service record for dependency injection container
 *
 * FIX: Replaced 'any' types with proper generics to ensure type safety
 * Previously: Used 'any' which allowed unsafe casts and runtime errors
 * Now: Uses generic T with 'unknown' fallback for compile-time type checking
 *
 * @template T The service type (defaults to unknown for maximum safety)
 */
interface ServiceRecord<T = unknown> {
  factory: () => T;
  instance: T | null;
  singleton: boolean;
  scope: RegisterOptions['scope'];
}

const DEFAULT_REGISTER_OPTIONS: RegisterOptions = { singleton: true };

export class DollhouseContainer {
  private hookPolicyReady = false;
  private readonly hookReadyCallbacks: Array<() => void> = [];
  private readonly hookConnectionCleanups: Array<() => Promise<void>> = [];
  private stdioConsole?: UnifiedConsoleResult;
  private readonly services = new Map<string, ServiceRecord>();
  private readonly memoryUpgradeLifecycle = new MemoryUpgradeLifecycle();
  private personasDir: string | null = null;
  private readonly securityMonitorInstance: SecurityMonitor | null;
  /** Issue #706: Set to true once completeDeferredSetup() resolves. */
  public deferredSetupComplete = false;

  /**
   * @param lifecycleService - Optional LifecycleService instance (created before the
   *   container in index.ts because error handlers must be installed before any async work).
   *   Registered in the container so it's resolvable via DI like any other service.
   */
  constructor(lifecycleService?: LifecycleService) {
    // FIX: DMCP-SEC-006 - Audit DI container initialization
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_INITIALIZATION',
      severity: 'LOW',
      source: 'DollhouseContainer.constructor',
      details: 'Dependency injection container initializing'
    });
    this.register('MemoryUpgradeLifecycle', () => this.memoryUpgradeLifecycle);
    this.registerServices();
    const securityMonitor = this.services.get('SecurityMonitor')?.instance;
    this.securityMonitorInstance = securityMonitor instanceof SecurityMonitor ? securityMonitor : null;
    // Issue #1948: Register LifecycleService in DI if provided
    if (lifecycleService) {
      lifecycleService.setMemoryUpgradeLifecycle(this.resolve<MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle'));
      this.register('LifecycleService', () => lifecycleService);
    }
  }

  /**
   * Register a service with the DI container
   *
   * FIX: Added explicit type parameter for type safety
   * The factory is stored as () => unknown internally to allow heterogeneous storage,
   * but the type T is preserved for resolve() calls
   *
   * @template T The service type
   * @param name Unique service identifier
   * @param factory Factory function that creates the service instance
   * @param options Configuration options (singleton behavior and explicit replacement)
   * @throws Error when the name is already registered without `override: true`
   */
  public register<T>(name: string, factory: () => T, options: RegisterOptions = DEFAULT_REGISTER_OPTIONS): void {
    const isReplacement = this.services.has(name);
    if (isReplacement && !options.override) {
      SecurityMonitor.logSecurityEvent({
        type: 'OPERATION_FAILED',
        severity: 'MEDIUM',
        source: 'DollhouseContainer.register',
        details: `Duplicate service registration rejected: ${name}`,
        additionalData: { serviceName: name }
      });
      throw new Error(`Service already registered: ${name}`);
    }

    // FIX: DMCP-SEC-006 - Audit service registration
    SecurityMonitor.logSecurityEvent({
      type: isReplacement ? 'ELEMENT_EDITED' : 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'DollhouseContainer.register',
      details: isReplacement ? `Service registration replaced: ${name}` : `Service registered: ${name}`,
      additionalData: {
        serviceName: name,
        singleton: options.singleton ?? true,
        override: isReplacement,
      }
    });
    this.services.set(name, {
      factory: factory,
      instance: null,
      singleton: options.singleton ?? true,
      scope: options.scope,
    });
  }

  /**
   * Replace an existing service registration explicitly.
   *
   * Keeping replacement separate from registration makes test and bootstrap
   * substitutions visible at the call site and catches misspelled service keys.
   */
  public replace<T>(name: string, factory: () => T, options: Omit<RegisterOptions, 'override'> = DEFAULT_REGISTER_OPTIONS): void {
    if (!this.services.has(name)) {
      throw new Error(`Service not registered for replacement: ${name}`);
    }
    this.register(name, factory, { ...options, override: true });
  }

  /**
   * Check whether a service has been registered (without resolving it).
   */
  public hasRegistration(name: string): boolean {
    return this.services.has(name);
  }

  /** Return the declared scope without resolving the service. */
  public scopeOf(name: string): RegisterOptions['scope'] {
    return this.services.get(name)?.scope;
  }

  /**
   * Resolve a service from the DI container
   *
   * FIX: Type safety improved with explicit casting and validation
   * The 'as T' cast is safe because:
   * 1. Services are registered with typed factories
   * 2. The service name acts as a type discriminator
   * 3. Incorrect usage will be caught at the registration site
   *
   * @template T The expected service type
   * @param name Service identifier
   * @returns The service instance
   * @throws Error if service is not registered
   */
  public resolve<T>(name: string): T {
    const service = this.services.get(name);
    if (!service) {
      // FIX: DMCP-SEC-006 - Audit service resolution failures
      SecurityMonitor.logSecurityEvent({
        type: 'MEMORY_LOAD_FAILED',
        severity: 'MEDIUM',
        source: 'DollhouseContainer.resolve',
        details: `Service not registered: ${name}`,
        additionalData: { serviceName: name }
      });
      throw new Error(`Service not registered: ${name}`);
    }

    if (service.scope && this.resolve<ContextTracker>('ContextTracker').getSessionContext()?.transport === 'http') {
      throw new SessionScopeUnavailableError(name);
    }

    if (service.singleton) {
      if (!service.instance) {
        service.instance = service.factory();
        // FIX: DMCP-SEC-006 - Audit singleton instantiation
        SecurityMonitor.logSecurityEvent({
          type: 'ELEMENT_CREATED',
          severity: 'LOW',
          source: 'DollhouseContainer.resolve',
          details: `Singleton instantiated: ${name}`,
          additionalData: { serviceName: name }
        });
      }
      return service.instance as T;
    }

    return service.factory() as T;
  }

  private registerServices(): void {
    new CoreInfraServiceRegistrar().register(this);
    new SecurityServiceRegistrar().register(this);
    new ObservabilityServiceRegistrar().register(this);
    new ElementManagerServiceRegistrar().register(this);
    new CollectionServiceRegistrar().register(this);
    new IndexingServiceRegistrar().register(this);
    new ServerServiceRegistrar().register(this);

    // BuildInfoService is kept here because its factory captures
    // `this.deferredSetupComplete` — a Container-internal property
    // that cannot be passed through DiContainerFacade.
    this.register('BuildInfoService', () => {
      const service = new BuildInfoService(this.resolve('FileOperationsService'), () => {
        const active = this.resolve<SessionContainerRegistry>('SessionContainerRegistry').getRegisteredSession();
        const isHttpContext = this.resolve<ContextTracker>('ContextTracker').getSessionContext()?.transport === 'http';
        const owner = active ?? (env.DOLLHOUSE_TRANSPORT === 'stdio' && !isHttpContext ? this : undefined);
        return owner?.resolve<DangerZoneEnforcer>('DangerZoneEnforcer').getBlockStateStatus();
      });
      // Issue #706: Wire startup instrumentation
      service.setStartupTimer(this.resolve<StartupTimer>('StartupTimer'));
      service.setDeferredSetupChecker(() => this.deferredSetupComplete);
      return service;
    });
  }

  public getPersonasDir(): string | null {
    return this.personasDir;
  }

  /** The filesystem directory the local user's managers see inside a session. */
  public getLocalPortfolioDir(): string {
    const session = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
    return this.resolve<PathService>('PathService').getUserPortfolioDir(session.userId);
  }

  /**
   * Prepare portfolio — critical path only.
   *
   * Issue #706: Split from the original monolithic preparePortfolio().
   * Only work required before MCP connect() runs here. Non-critical work
   * (memory auto-load, activation restore, log hooks, danger zone init)
   * is deferred to completeDeferredSetup() which runs post-connect.
   */
  public async preparePortfolio(options: { initializeLocalPortfolio?: boolean } = {}): Promise<void> {
    // Path services must bootstrap before any manager resolution so
    // PathService is available for PortfolioManager and downstream.
    await new PathsServiceRegistrar().bootstrapAndRegister(this);

    await this.bootstrapDatabaseIfEnabled();
    await this.bootstrapStorageAndSecurity();
    await this.runLegacyConfigMigrationIfEnabled();
    await this.runLegacyDangerZoneMigrationIfEnabled();
    await this.bootstrapAuthAndSharedPool();
    if (this.hasRegistration('DatabaseTenantMemoryRegistry')) {
      await new DatabaseServiceRegistrar().qualifyRegisteredMemoryTenants(this);
    }
    await this.runDeploymentSeedLoaderIfEnabled();
    await this.bootstrapBillingIfEnabled();
    await this.bootstrapWebConsoleApiV1IfEnabled();
    this.wireMemoryServiceRefs();

    const timer = this.resolve<StartupTimer>('StartupTimer');
    const startTime = Date.now();
    const portfolioManager = this.resolve<PortfolioManager>('PortfolioManager');

    if (hasExplicitWebPortfolio() && env.DOLLHOUSE_STORAGE_BACKEND === 'file') {
      // An existing empty directory still needs initialization. Never import
      // legacy personas from HOME into an explicitly selected portfolio.
      await portfolioManager.initialize();
    } else {
      const migrationManager = this.resolve<MigrationManager>('MigrationManager');
      const { needsMigration, portfolioExists } = await this.runPortfolioChecks(timer, migrationManager, portfolioManager);
      await this.runMigrationPhaseIfNeeded(timer, migrationManager, needsMigration);
      await this.initializePortfolioIfMissing(timer, portfolioManager, portfolioExists);
    }
    if (options.initializeLocalPortfolio && env.DOLLHOUSE_STORAGE_BACKEND === 'file') {
      const session = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
      await portfolioManager.initializeLocalUser(session.userId);
    }

    // PERFORMANCE OPTIMIZATION: Initialize collection cache in background (non-blocking)
    // This is safe because collection cache is not critical for startup
    this.initializeCollectionCache().catch(err =>
      logger.warn('Background collection cache initialization failed (will retry on demand)', err)
    );

    this.personasDir = portfolioManager.getElementDir(ElementType.PERSONA);

    timer.startPhase('config_manager', true);
    const configManager = this.resolve<ConfigManager>('ConfigManager');
    await configManager.initialize();
    timer.endPhase('config_manager');

    const elapsedTime = Date.now() - startTime;
    logger.info(`[Startup] Critical portfolio path completed in ${elapsedTime}ms (personas directory: ${this.personasDir})`);
  }

  private async bootstrapDatabaseIfEnabled(): Promise<void> {
    // Database connection must be available before any manager resolution
    // in 'database' mode. All DB-specific wiring lives in DatabaseServiceRegistrar.
    if (env.DOLLHOUSE_STORAGE_BACKEND === 'database') {
      await new DatabaseServiceRegistrar().bootstrapAndRegister(this);
    }
  }

  private async bootstrapStorageAndSecurity(): Promise<void> {
    // Storage layers (operator config, user config, shared cache) must run
    // after DatabaseServiceRegistrar so DatabaseInstance is resolvable for
    // postgres backends, and before consumers (ConfigManager) so they can
    // resolve the stores when their factories fire.
    const { StorageServiceRegistrar } = await import('./registrars/StorageServiceRegistrar.js');
    await new StorageServiceRegistrar().bootstrapAndRegister(this);

    // Post-DB security warmups must run AFTER DatabaseServiceRegistrar so
    // probes can hit the real DB instead of silently falling back to file
    // mode (which would skip the "existing audit data, retention is changing"
    // operator warning on hosted deployments).
    await new SecurityServiceRegistrar().runPostDbWarnings(this);
  }

  private dangerZoneMigration: Promise<void> | undefined;

  private async runLegacyDangerZoneMigrationIfEnabled(): Promise<void> {
    if (env.DOLLHOUSE_STORAGE_BACKEND !== 'database') return;
    this.dangerZoneMigration ??= this.migrateLegacyDangerZoneBlocks();
    await this.dangerZoneMigration;
  }

  private async migrateLegacyDangerZoneBlocks(): Promise<void> {
    let setupStep = 'loading migration module';
    try {
      const { runDangerZoneBlocksToDatabaseMigration } = await import('../storage/migration/dangerZoneBlocksToDatabase.js');
      setupStep = 'resolving DatabaseInstance';
      const database = this.resolve<import('../database/connection.js').DatabaseInstance>('DatabaseInstance');
      setupStep = 'resolving SystemDatabaseInstance';
      const systemDatabase = this.resolve<import('../database/connection.js').DatabaseInstance>('SystemDatabaseInstance');
      setupStep = 'resolving BootstrappedUserId';
      const userId = this.resolve<string>('BootstrappedUserId');
      setupStep = 'resolving UserPathResolver';
      const pathResolver = this.resolve<import('../paths/LegacyDetectingPathResolver.js').LegacyDetectingPathResolver>('UserPathResolver');
      await runDangerZoneBlocksToDatabaseMigration({ database, systemDatabase, userId, pathResolver });
    } catch (cause) {
      if (cause instanceof DangerZoneBlockMigrationError) throw cause;
      throw reportBlockMigrationFailure({ stage: 'setup', setupStep }, cause);
    }
  }

  private async runLegacyConfigMigrationIfEnabled(): Promise<void> {
    // Auto-migrate legacy ~/.dollhouse/config.yml and keyfiles into the new
    // stores in DB mode on first startup. Idempotent via marker file; throws
    // on partial-migration failure so startup halts rather than running with
    // half-migrated state.
    if (env.DOLLHOUSE_STORAGE_BACKEND !== 'database') return;
    const userId = this.hasRegistration('BootstrappedUserId')
      ? this.resolve<string>('BootstrappedUserId')
      : null;
    if (!userId) return;

    const { runConfigToDatabaseMigration } = await import('../storage/migration/configToDatabase.js');
    const result = await runConfigToDatabaseMigration({
      operatorStore: this.resolve('OperatorConfigStore'),
      userStore: this.resolve('UserConfigStore'),
      // SigningKeyStore is registered later by AuthServiceRegistrar; resolve
      // it lazily by constructing a dedicated one here against the same DB.
      signingKeyStore: await (await import('../storage/signingKeys/createSigningKeyStore.js')).createSigningKeyStore({
        database: this.hasRegistration('SystemDatabaseInstance')
          ? this.resolve('SystemDatabaseInstance')
          : this.resolve('DatabaseInstance'),
      }),
      userId,
    });
    if (result.status === 'migrated') {
      logger.info('[Container] Phase 4.5 legacy config migrated to database', {
        configMigrated: result.configMigrated,
        jwksMigrated: result.jwksMigrated,
        cookieSecretMigrated: result.cookieSecretMigrated,
      });
    }
  }

  private async bootstrapAuthAndSharedPool(): Promise<void> {
    // Unified auth (JWT) — feature-flag gated (default: off). Must run after
    // SecurityServiceRegistrar (ContextTracker) and DatabaseServiceRegistrar
    // (UserIdentityService).
    const { AuthServiceRegistrar } = await import('./registrars/AuthServiceRegistrar.js');
    await new AuthServiceRegistrar().bootstrapAndRegister(this);

    // Shared pool services — feature-flag gated (default: off). Must run
    // after PathsServiceRegistrar and DatabaseServiceRegistrar so PathService
    // and (optionally) DatabaseInstance are available.
    const { SharedPoolServiceRegistrar } = await import('../collection/shared-pool/SharedPoolServiceRegistrar.js');
    await new SharedPoolServiceRegistrar().bootstrapAndRegister(this);
  }

  private async runDeploymentSeedLoaderIfEnabled(): Promise<void> {
    // Idempotent — safe on every startup. Runs after SharedPoolServiceRegistrar
    // so SharedPoolInstaller and ProvenanceStore are available.
    if (!this.hasRegistration('DeploymentSeedLoader')) return;
    try {
      const seedLoader = this.resolve<{ loadSeeds(): Promise<unknown> }>('DeploymentSeedLoader');
      await seedLoader.loadSeeds();
    } catch (err) {
      logger.warn('[Container] Deployment seed loading failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async bootstrapBillingIfEnabled(): Promise<void> {
    const { BillingServiceRegistrar } = await import('./registrars/BillingServiceRegistrar.js');
    await new BillingServiceRegistrar().bootstrapAndRegister(this);
  }

  private async bootstrapWebConsoleApiV1IfEnabled(): Promise<void> {
    const { bootstrapWebConsoleHttpApiV1 } = await import('../web-console/WebConsoleHttpBootstrap.js');
    await bootstrapWebConsoleHttpApiV1(this);
  }

  private createTenantMemoryProvider(authenticatedHttpUserId?: string): TenantMemoryOperationProvider | undefined {
    if (!this.hasRegistration('DatabaseTenantMemoryRegistry')) return undefined;
    const registry = this.resolve<DatabaseTenantMemoryRegistry>('DatabaseTenantMemoryRegistry');
    if (!registry.matchesDatabase(this.resolve<DatabaseInstance>('DatabaseInstance'))) {
      throw new Error('Memory provider must bind the application database registry');
    }
    const tracker = this.resolve<ContextTracker>('ContextTracker');
    return authenticatedHttpUserId === undefined
      ? new TenantMemoryOperationProvider(registry, tracker)
      : new TenantMemoryOperationProvider(registry, tracker, authenticatedHttpUserId);
  }

  private createTenantMemoryIndexDependencies(owner: DollhouseContainer | SessionContainer = this): TenantMemoryIndexDependencies {
    return {
      portfolioManager:this.resolve('PortfolioManager'),pathService:this.resolve('PathService'),
      indexConfig:this.resolve('IndexConfigManager'),config:this.resolve('ConfigManager'),
      fileOperations:this.resolve('FileOperationsService'),
      remote:{githubIndexer:owner.resolve('GitHubPortfolioIndexer'),collectionIndexCache:owner.resolve('CollectionIndexCache'),
        githubClient:owner.resolve('GitHubClient'),apiCache:owner.resolve('APICache'),
        rateLimitTracker:owner.resolve('RateLimitTracker'),performanceMonitor:owner.resolve('PerformanceMonitor'),
        fileOperations:this.resolve('FileOperationsService')},
    };
  }

  private wireMemoryServiceRefs(): void {
    if (this.hasRegistration('DatabaseTenantMemoryRegistry')) {
      Memory.refuseUnattributedAccess();
      logger.debug('[Container] Tenant memory composition has no unattributed static root manager');
      return;
    }
    // Issue #1948: deferred from registerServices to avoid eager resolution.
    try {
      const mm = this.resolve<MemoryManager>('MemoryManager');
      mm.setRetentionPolicyService(this.resolve('RetentionPolicyService'));
      Memory.setRootMemoryManager(mm);
    } catch {
      // Not available in test containers — safe to skip
    }
  }

  private async runPortfolioChecks(
    timer: StartupTimer,
    migrationManager: MigrationManager,
    portfolioManager: PortfolioManager,
  ): Promise<{ needsMigration: boolean; portfolioExists: boolean }> {
    timer.startPhase('config_checks', true);

    // PERFORMANCE OPTIMIZATION: Run independent checks in parallel (40-60% faster startup)
    const results = await Promise.allSettled([
      migrationManager.needsMigration(),
      portfolioManager.exists()
    ]);

    if (results[0].status === 'fulfilled' && results[1].status === 'fulfilled') {
      timer.endPhase('config_checks');
      return { needsMigration: results[0].value, portfolioExists: results[1].value };
    }

    const checks = [
      { name: 'migration', result: results[0] },
      { name: 'portfolio', result: results[1] },
    ];
    const failures = checks.flatMap(({ name, result }) => result.status === 'rejected'
      ? [{ name, reason: result.reason as unknown }]
      : []);
    const messages = failures.map(({ name, reason }) =>
      `${name}: ${reason instanceof Error ? reason.message : String(reason)}`).join('; ');
    throw new Error(`Portfolio preparation checks failed: ${messages}`, { cause: failures[0].reason });
  }

  private async runMigrationPhaseIfNeeded(
    timer: StartupTimer,
    migrationManager: MigrationManager,
    needsMigration: boolean,
  ): Promise<void> {
    if (!needsMigration) return;
    timer.startPhase('migration', true);
    logger.info("Legacy personas detected. Starting migration...");
    const result = await migrationManager.migrate({ backup: true });

    if (result.success) {
      logger.info(`Successfully migrated ${result.migratedCount} personas`);
      if (result.backedUp && result.backupPath) {
        logger.info(`Backup created at: ${result.backupPath}`);
      }
    } else {
      logger.error("Migration completed with errors:");
      result.errors.forEach((err) => logger.error(`  - ${err}`));
    }
    timer.endPhase('migration');
  }

  private async initializePortfolioIfMissing(
    timer: StartupTimer,
    portfolioManager: PortfolioManager,
    portfolioExists: boolean,
  ): Promise<void> {
    // An existing legacy base may still be empty. Per-user installs must
    // initialize only the user directory, never populate their layout root.
    if (portfolioExists && (getProcessRunMode() !== 'web' || env.DOLLHOUSE_STORAGE_BACKEND !== 'file'
      || this.getLocalPortfolioDir() !== portfolioManager.getBaseDir())) return;
    timer.startPhase('portfolio_init', true);
    logger.info("Creating portfolio directory structure...");
    await portfolioManager.initialize();
    timer.endPhase('portfolio_init');
  }

  /**
   * Complete non-critical setup after MCP connect().
   *
   * Issue #706: These operations were previously in preparePortfolio() but are
   * non-fatal and can safely run after the server is accepting connections.
   * This shrinks the critical path by 1000-3700ms.
   */
  public async completeDeferredSetup(): Promise<void> {
    const timer = this.resolve<StartupTimer>('StartupTimer');

    // Issue #706: Test hook — inject artificial delay to simulate slow deferred setup.
    // Only active when DOLLHOUSE_TEST_DEFERRED_DELAY_MS is set (integration tests).
    const testDelay = Number.parseInt(process.env.DOLLHOUSE_TEST_DEFERRED_DELAY_MS || '0', 10);
    if (testDelay > 0) {
      logger.info(`[Startup] Test delay injected: ${testDelay}ms`);
      await new Promise(resolve => setTimeout(resolve, testDelay));
    }

    await this.completeSinkSetup(timer);
    try {
      await this.resolve<IChallengeStore>('ChallengeStore').initialize?.();
    } catch {
      logger.warn('[Container] Stdio challenge store initialization failed');
    }
    await this.completeConsoleSetup(timer);

    this.deferredSetupComplete = true;

    const report = timer.getReport();
    logger.info(
      `[Startup] Deferred setup completed in ${report.deferredMs}ms ` +
      `(total startup: ${report.totalMs}ms, critical: ${report.criticalPathMs}ms)`
    );
  }

  /**
   * Wire sinks, hooks, collectors, and security — everything EXCEPT
   * the web console leader election and permission server.
   *
   * Called by completeDeferredSetup() in MCP stdio mode, and directly
   * by the --web standalone path which IS the server (#1866).
   *
   * This runs outside any MCP tool-call's session scope during deferred
   * post-connect work. Storage layers resolve `this.userId` from the active
   * ContextTracker session, so without a scope they'd throw. Wrap the whole
   * deferred batch in the stdio session's context so autoload, seed install,
   * and activation restore all see a valid user identity in DB mode.
   */
  public async completeSinkSetup(timer?: StartupTimer): Promise<void> {
    const tracker = this.resolve<ContextTracker>('ContextTracker');
    const stdioSession = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
    const context = tracker.createSessionContext('background-task', stdioSession, {
      source: 'completeSinkSetup',
    });
    // In the multi-user web console (per-request identity, no single startup
    // user), the stdio bootstrap user's memory auto-load and activation restore
    // are meaningless — and run without a resolvable per-user context, so they
    // log spurious "No session context"/"Failed to list" errors at startup.
    // Skip these per-user warmups; per-user state is loaded per request instead.
    const multiUserConsole = env.DOLLHOUSE_WEB_CONSOLE_API_V1_ENABLED === true;
    await tracker.runAsync(context, async () => {
      if (multiUserConsole) {
        logger.debug('[Container] Multi-user web console — skipping per-user startup memory auto-load and activation restore.');
      } else {
        // preparePortfolio runs outside the session. Warm the stdio user's
        // cache here before either deferred step reads it synchronously.
        await this.resolve<ConfigManager>('ConfigManager').initialize();
        // Shared HTTP handlers have no stdio client. Auto-loading here would
        // install a seed in the bootstrap user's portfolio and queue a
        // background validation save before any HTTP session exists.
        if (!this.httpRootHandlerBundle) {
          await this.deferredMemoryAutoload(timer);
          if (getProcessRunMode() === 'web' && env.DOLLHOUSE_STORAGE_BACKEND === 'file') {
            await this.resolve<MemoryManager>('MemoryManager').prepareBrowserIndex();
          }
        }
        await this.deferredActivationRestore(timer);
      }
      await this.deferredDangerZoneInit(timer);
      await this.deferredPatternEncryption(timer);
      // Activation restore and security initialization precede every hook peer.
      // The report export and telemetry below are not policy inputs.
      this.hookPolicyReady = true;
      this.hookReadyCallbacks.splice(0).forEach(start => start());
      await this.deferredPolicyExport();
      this.deferredLogHooks(timer);
      this.deferredMetricsCollectors(timer);
      this.deferredBackgroundValidator(timer);
    });
  }

  /**
   * Leader election, web console server, and permission server.
   * Only called in MCP stdio mode — --web standalone mode IS the server (#1866).
   */
  public async completeConsoleSetup(timer?: StartupTimer): Promise<void> {
    // Sweep stale port files from prior sessions before any port operations (#1856).
    // Runs unconditionally — stale files accumulate regardless of DOLLHOUSE_WEB_CONSOLE.
    try {
      const { sweepStalePortFiles } = await import('../web/portDiscovery.js');
      await sweepStalePortFiles();
    } catch { /* sweep failure is non-fatal */ }

    const consoleResult = await this.deferredWebConsole(timer);
    await this.deferredPermissionServer(consoleResult, timer);
  }

  private async deferredMemoryAutoload(timer?: StartupTimer): Promise<void> {
    timer?.startPhase('memory_autoload', false);
    try {
      const configManager = this.resolve<ConfigManager>('ConfigManager');
      const config = configManager.getConfig();

      if (config.autoLoad.enabled) {
        const provider = this.createTenantMemoryProvider();
        const operation = provider ? await provider.resolve(provider.capture()) : undefined;
        operation?.assertCurrent();
        const memoryManager = operation?.manager ?? this.resolve<MemoryManager>('MemoryManager');
        const autoLoadResult = operation
          ? await memoryManager.loadAndActivateAutoLoadMemories(operation.assertCurrent)
          : await memoryManager.loadAndActivateAutoLoadMemories();
        operation?.assertCurrent();

        if (autoLoadResult.errors.length > 0) {
          logger.warn(
            `[Container] Auto-load completed with ${autoLoadResult.errors.length} error(s):`,
            autoLoadResult.errors
          );
        }

        logger.info(
          `[Container] Auto-loaded ${autoLoadResult.loaded} memories ` +
          `(~${autoLoadResult.totalTokens} tokens), ${autoLoadResult.skipped} skipped`
        );
      } else {
        logger.debug('[Container] Auto-load memories disabled in configuration');
      }
    } catch (error) {
      logger.error('[Container] Memory auto-load failed:', error);
    }
    timer?.endPhase('memory_autoload');
  }

  private async deferredActivationRestore(timer?: StartupTimer): Promise<void> {
    timer?.startPhase('activation_restore', false);

    // Issue #1946: Pre-register the stdio session in the activation registry
    // so managers resolve the correct session's Sets during restoration.
    // Also attach the ActivationStore so ElementCRUDHandler persists to the right session.
    try {
      const registry = this.resolve<SessionActivationRegistry>('SessionActivationRegistry');
      const stdioSession = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
      const state = registry.getOrCreate(stdioSession.sessionId);
      state.activationStore = this.resolve<IActivationStateStore>('ActivationStore');
    } catch (error) {
      logger.warn('[Container] Failed to pre-register stdio session in activation registry:', error);
    }

    try {
      const activationStore = this.resolve<IActivationStateStore>('ActivationStore');
      await activationStore.initialize();

      if (activationStore.isEnabled()) {
        await this.restoreActivations(activationStore);
      }
    } catch (error) {
      logger.warn('[Container] Activation state restoration failed:', error);
    }

    // Issue #1947: Register per-session GatekeeperSession for stdio with persistence
    try {
      const cStore = this.resolve<IConfirmationStore>('ConfirmationStore');
      const gatekeeper = this.resolve<Gatekeeper>('gatekeeper');
      const stdioSess = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
      const stdioAuditResolver = this.hasRegistration('AuditHmacResolver')
        ? this.resolve<AuditHmacResolver>('AuditHmacResolver')
        : undefined;
      const stdioGkSession = new GatekeeperSession(undefined, 100, undefined, cStore, stdioSess.sessionId, stdioAuditResolver);
      await stdioGkSession.initialize(); // Restores persisted confirmations from disk
      gatekeeper.registerSession(stdioSess.sessionId, stdioGkSession);
    } catch (error) {
      logger.warn('[Container] Gatekeeper session registration failed:', error);
    }

    timer?.endPhase('activation_restore');
  }

  private async deferredPolicyExport(): Promise<void> {
    try {
      const policyExportService = this.resolve<PolicyExportService>('PolicyExportService');
      await policyExportService.exportPolicies();
    } catch (error) {
      logger.debug('[Container] Policy export skipped:', error);
    }
  }

  private deferredLogHooks(timer?: StartupTimer): void {
    timer?.startPhase('log_hooks', false);
    try {
      const logManager = this.resolve<LogManager>('LogManager');
      const logCleanups = wireLogHooks(logManager, this);
      this.register('_logHookCleanups', () => logCleanups);
    } catch (error) {
      logger.warn('[Container] Failed to wire log hooks:', error);
    }
    timer?.endPhase('log_hooks');
  }

  private deferredMetricsCollectors(timer?: StartupTimer): void {
    timer?.startPhase('metrics_collectors', false);
    try {
      const metricsManager = this.resolve<MetricsManager>('MetricsManager');
      this.wireMetricsCollectors(metricsManager);
      metricsManager.start();
      logger.info('[Container] Metrics collection started');
    } catch (error) {
      logger.warn('[Container] Metrics wiring skipped:', error);
    }
    timer?.endPhase('metrics_collectors');
  }

  /** Try to resolve a service, returning undefined if not registered */
  private tryResolve<T>(name: string): T | undefined {
    try { return this.resolve<T>(name); } catch { return undefined; }
  }

  /** Wire SSE broadcast sinks for the web console */
  private wireSSEBroadcasts(
    webResult: WebServerResult,
    metricsSink: MemoryMetricsSink | undefined,
  ): void {
    if (webResult.logBroadcast) {
      const logManager = this.resolve<LogManager>('LogManager');
      logManager.registerSink(new WebSSELogSink(webResult.logBroadcast));
    }
    if (webResult.metricsOnSnapshot && metricsSink) {
      const metricsManager = this.tryResolve<MetricsManager>('MetricsManager');
      if (metricsManager) {
        metricsManager.registerSink(new WebSSEMetricsSink(webResult.metricsOnSnapshot));
      }
    }
  }

  private async deferredWebConsole(timer?: StartupTimer): Promise<UnifiedConsoleResult | null> {
    timer?.startPhase('web_console', false);
    try {
      if (!env.DOLLHOUSE_WEB_CONSOLE) return null;

      const activationStore = this.resolve<IActivationStateStore>('ActivationStore');
      const stableSessionId = activationStore.getSessionId();
      const sessionId = resolveSessionIdentity().runtimeSessionId;
      const portfolioManager = this.resolve<PortfolioManager>('PortfolioManager');
      const memorySink = this.resolve<MemoryLogSink>('MemoryLogSink');
      const metricsSink = this.tryResolve<MemoryMetricsSink>('MemoryMetricsSink');
      const mcpAqlHandler = this.tryResolve<MCPAQLHandler>('mcpAqlHandler');
      const logManager = this.resolve<LogManager>('LogManager');

      // Resolve console port: config file → env var → default (#1840)
      const configManager = this.resolve<ConfigManager>('ConfigManager');
      const configPort = configManager.getSetting<number>('console.port');

      const { startUnifiedConsole } = await import('../web/console/UnifiedConsole.js');
      const unifiedAuthMiddleware = this.hasRegistration('AuthMiddleware')
        ? this.resolve<RequestHandler>('AuthMiddleware')
        : undefined;
      const result = await startUnifiedConsole({
        sessionId,
        stableSessionId,
        portfolioDir: portfolioManager.getBaseDir(),
        memorySink,
        metricsSink,
        mcpAqlHandler,
        registerLogSink: (sink) => logManager.registerSink(sink),
        onPromoted: result => {
          this.stdioConsole = result;
          return this.deferredPermissionServer(result);
        },
        wireSSEBroadcasts: (webResult, mSink) => this.wireSSEBroadcasts(webResult, mSink),
        port: configPort,
        unifiedAuthMiddleware,
      });

      this.stdioConsole = result;
      logger.info(`[Container] Web console started as ${result.role}`);
      return result;
    } catch (error) {
      logger.warn('[Container] Web console startup failed:', error);
      return null;
    } finally {
      timer?.endPhase('web_console');
    }
  }

  /** Reuse the bound-console checks without starting a second listener or a policy session. */
  public async publishStandaloneListener(
    result: import('../web/server.js').WebServerResult, sessionId: string, port: number,
  ): Promise<(() => Promise<void>) | undefined> {
    if (!result.bindResult?.success || !env.DOLLHOUSE_PERMISSION_SERVER || !env.DOLLHOUSE_WEB_CONSOLE) return;
    const { canPublishPermissionPort } = await import('../utils/permissionHookReadiness.js');
    if (!await canPublishPermissionPort()) return;

    const { publishBoundConsole } = await import('../web/console/UnifiedConsole.js');
    const leader = await publishBoundConsole(result, sessionId, port, true);
    await this.deferredPermissionServer(leader);
    return () => this.releaseConsole(leader);
  }

  private async releaseConsole(result: UnifiedConsoleResult | undefined): Promise<void> {
    if (!result) return;
    await result.cleanup();
    if (result.role === 'leader') {
      const { cleanupPortFile } = await import('../auto-dollhouse/portDiscovery.js');
      await cleanupPortFile();
    }
  }

  private async deferredPermissionServer(consoleResult: UnifiedConsoleResult | null, timer?: StartupTimer): Promise<void> {
    timer?.startPhase('permission_server', false);
    try {
      if (!env.DOLLHOUSE_PERMISSION_SERVER) {
        logger.debug('[Container] Permission server disabled via DOLLHOUSE_PERMISSION_SERVER=false');
        return;
      }

      if (!env.DOLLHOUSE_WEB_CONSOLE) {
        logger.debug('[Container] Permission server skipped — web console is disabled');
        return;
      }

      // Followers must never advertise a lock or a guessed port. This path
      // runs again on promotion, after the new listener has mounted the routes.
      const port = consoleResult?.role === 'leader' ? consoleResult.port : undefined;
      if (!port || port !== consoleResult?.election.leaderInfo.port || !consoleResult.permissionRoutesReady) {
        logger.debug('[Container] Permission server skipped — no local permission listener');
        return;
      }

      const startMs = Date.now();
      const { writePortFile, registerPortCleanup } = await import('../auto-dollhouse/portDiscovery.js');
      const { isWebServerListeningOn } = await import('../web/server.js');
      if (!isWebServerListeningOn(port)) return;
      logger.debug(`[Container] Writing permission server port file for port ${port}`);
      await writePortFile(port);
      registerPortCleanup();
      logger.debug(`[Container] Port cleanup handlers registered`);

      const elapsedMs = Date.now() - startMs;
      logger.info(`[Container] Permission server port file written (port ${port}, ${elapsedMs}ms)`);
    } catch (error) {
      logger.warn('[Container] Permission server startup failed:', error);
    } finally {
      timer?.endPhase('permission_server');
    }
  }

  private async deferredDangerZoneInit(timer?: StartupTimer): Promise<void> {
    await this.runLegacyDangerZoneMigrationIfEnabled();
    timer?.startPhase('danger_zone_init', false);
    try {
      const dangerZoneEnforcer = this.resolve<DangerZoneEnforcer>('DangerZoneEnforcer');
      await dangerZoneEnforcer.initialize();
    } catch (error) {
      logger.warn('[Container] DangerZoneEnforcer initialization failed:', error);
    }
    timer?.endPhase('danger_zone_init');
  }

  private async deferredPatternEncryption(timer?: StartupTimer): Promise<void> {
    timer?.startPhase('pattern_encryption', false);
    try {
      const patternEncryptor = this.resolve<PatternEncryptor>('PatternEncryptor');
      await patternEncryptor.initialize();
      logger.info("Pattern encryption initialized");
    } catch (error) {
      logger.warn('[Container] Pattern encryption initialization failed:', error);
    }
    timer?.endPhase('pattern_encryption');
  }

  private deferredBackgroundValidator(timer?: StartupTimer): void {
    timer?.startPhase('background_validator', false);
    try {
      const backgroundValidator = this.resolve<{ start: () => void }>('BackgroundValidator');
      backgroundValidator.start();
      logger.info("Background validator started for memory security");
    } catch (error) {
      logger.warn('[Container] Background validator start failed:', error);
    }
    timer?.endPhase('background_validator');
  }

  /**
   * Restore per-session activation state from the activation store.
   * Called during preparePortfolio() after auto-load memories.
   *
   * Issue #598: Each element type is restored independently.
   * Refused activations retain their records for a later retry or explicit deactivation.
   * Exceptions skip further stale-record removal and defer restoration.
   * Auto-loaded memories are deduplicated (not activated twice).
   */
  private async restoreActivations(store: IActivationStateStore): Promise<void> {
    const provider = this.createTenantMemoryProvider();
    const operation = provider ? await provider.resolve(provider.capture()) : undefined;
    operation?.assertCurrent();
    const personaManager = this.resolve<PersonaManager>('PersonaManager');
    const skillManager = this.resolve<SkillManager>('SkillManager');
    const agentManager = this.resolve<AgentManager>('AgentManager');
    const memoryManager = operation?.manager ?? this.resolve<MemoryManager>('MemoryManager');
    const ensembleManager = this.resolve<EnsembleManager>('EnsembleManager');

    let restoredCount = 0;
    let skippedCount = 0;

    const restoreType = async (
      elementType: string,
      activateFn: (activation: PersistedActivation) => Promise<{ success: boolean }>,
      skip?: Set<string>,
    ): Promise<void> => {
      await visitSequentially(store.getActivations(elementType).values(), async activation => {
        operation?.assertCurrent();
        if (skip?.has(activation.name)) {
          logger.debug(`[Container] ${elementType} '${activation.name}' already active (auto-loaded), skipping`);
          return;
        }
        try {
          const result = await activateFn(activation);
          operation?.assertCurrent();
          if (result.success) {
            restoredCount++;
          } else {
            this.resolve<ActivationMetricsTracker>('ActivationMetricsTracker').retain(
              elementType, activation.filename || activation.name,
            );
            skippedCount++;
          }
        } catch (cause) {
          if (operation) {
            try { operation.assertCurrent(); } catch { throw cause; }
          }
          // A restore/persistence exception is not proof of authoritative absence.
          // Do not request another stale-record removal after a failed callback.
          this.resolve<ActivationMetricsTracker>('ActivationMetricsTracker').retain(
            elementType, activation.filename || activation.name,
          );
          skippedCount++;
        }
      });
    };

    // Personas use filename if available (Issue #843)
    await restoreType('persona', (a) => personaManager.activatePersona(a.filename || a.name));
    await restoreType('skill', (a) => skillManager.activateSkill(a.name));
    await restoreType('agent', async (activation) => {
      const persistedIdentity = activation.identity ?? (activation.filename
        ? { kind: 'file' as const, value: activation.filename }
        : undefined);
      const result = persistedIdentity
        ? await agentManager.activateAgentByStorageIdentity(persistedIdentity, activation.name)
        : await agentManager.activateAgent(activation.name);
      operation?.assertCurrent();

      // Upgrade a successful legacy name-only/filename record immediately.
      // The next restart can then resolve the agent after a metadata rename.
      if (result.success && result.agent && result.identity) {
        if (
          activation.identity && (
            activation.identity.kind !== result.identity.kind ||
            activation.identity.value !== result.identity.value
          )
        ) {
          store.removeStaleActivation('agent', activation.name, activation.filename, activation.identity);
        }
        store.recordActivation('agent', result.agent.metadata.name, undefined, result.identity);
      }
      return result;
    });

    // Memories: dedup against auto-loaded ones
    const activeMemories = operation
      ? await memoryManager.getActiveMemories(operation.assertCurrent)
      : await memoryManager.getActiveMemories();
    operation?.assertCurrent();
    const activeMemoryNames = new Set(activeMemories.map(m => m.metadata.name));
    await restoreType('memory', (a) => operation
      ? memoryManager.activateMemory(a.name, operation.assertCurrent)
      : memoryManager.activateMemory(a.name), activeMemoryNames);

    const ensembleManagers = withMemoryManager(this.resolve<ElementManagerLookup>('ElementManagerLookup'), () => memoryManager);
    await restoreType('ensemble', (a) => ensembleManager.restoreEnsemble(a.name, ensembleManagers));
    await ensembleManager.rebuildRestoredReceipts(ensembleManagers);
    operation?.assertCurrent();

    if (restoredCount > 0 || skippedCount > 0) {
      logger.info(
        `[Container] Restored ${restoredCount} element(s), skipped ${skippedCount} for session '${store.getSessionId()}'`
      );
    }
  }

  private resolveCrudCallerOptions(memoryProvider?: TenantMemoryOperationProvider): Pick<ElementCRUDHandlerOptions, 'memoryProvider' | 'forkOnEditStrategy' | 'policyCollectorFactory'> {
    const forkOnEditStrategy = this.hasRegistration('ForkOnEditStrategy')
      ? this.resolve<import('../collection/shared-pool/ForkOnEditStrategy.js').ForkOnEditStrategy>('ForkOnEditStrategy') : undefined;
    return { ...(memoryProvider ? { memoryProvider } : {}), forkOnEditStrategy,
      ...(this.hasRegistration('ActivePolicyCollectorFactory')
        ? { policyCollectorFactory: this.resolve('ActivePolicyCollectorFactory') } : {}) };
  }

  /**
   * Bootstrap all handlers without registering MCP tools.
   * Used by web-only mode (--web) to get MCPAQLHandler without an MCP Server.
   * Issue #796: Split DI container bootstrap from transport connect.
   */
  public async bootstrapHandlers(): Promise<HandlerBundle> {
    if (!this.personasDir) {
      throw new Error("Persona directory not initialized. Call preparePortfolio() first.");
    }

    // Issue #1948: PathValidator initialized via DI (instance-based, no static mutation)
    // Resolving here ensures it's created with the correct personasDir
    this.resolve<PathValidator>('PathValidator');

    const indicatorService = this.resolve<PersonaIndicatorService>('PersonaIndicatorService');
    const personaManager = this.resolve<PersonaManager>('PersonaManager');
    const initService = this.resolve<InitializationService>('InitializationService');
    const personaExporter = new PersonaExporter(() => personaManager.getCurrentUserForAttribution());
    const personaImporter = new PersonaImporter(this.personasDir, () => personaManager.getCurrentUserForAttribution());

    // Create state accessor for PersonaHandler
    const activePersonaAccessor = {
      get: () => personaManager.getActivePersona()?.filename || null,
      set: (value: string | null) => {
        if (value) {
          // Issue #843: activatePersona is now async but this setter is synchronous.
          // Known limitation: under concurrent sessions, this fire-and-forget races on
          // shared PersonaManager state. Scoped DI gives each session its own PersonaManager.
          // Fire-and-forget — PersonaHandler does its own lookup before calling set().
          // Log at error level since activation failures here indicate stale state.
          personaManager.activatePersona(value).catch(err =>
            logger.error(`[Container] Persona activation failed for "${value}" — state accessor may be stale:`, err)
          );
        } else {
          personaManager.deactivatePersona();
        }
      }
    };

    const personaHandler = new PersonaHandler(
      personaManager,
      personaExporter,
      personaImporter,
      initService,
      indicatorService,
      activePersonaAccessor
    );

    await personaManager.initialize();
    logger.debug('[Container] Persona definition reads deferred to the first caller-scoped operation');

    const memoryProvider = this.createTenantMemoryProvider();
    const elementCrudHandler = new ElementCRUDHandler(
      this.resolve('SkillManager'),
      this.resolve('TemplateManager'),
      this.resolve('TemplateRenderer'),
      this.resolve('AgentManager'),
      memoryProvider ? undefined : this.resolve('MemoryManager'),
      this.resolve('EnsembleManager'),
      personaManager,
      this.resolve('PortfolioManager'),
      initService,
      indicatorService,
      this.resolve('FileOperationsService'),
      this.resolve('ElementQueryService'),
      this.resolve('ValidationRegistry'),
      this.resolve('ActivationMetricsTracker'),
      {
        managerLookup: this.resolve<ElementManagerLookup>('ElementManagerLookup'),
        activationStore: this.resolve<IActivationStateStore>('ActivationStore'),
        backupService: this.resolve('BackupService'),
        policyExportService: this.resolve('PolicyExportService'),
        activationRegistry: this.resolve('SessionActivationRegistry'),
        contextTracker: this.resolve('ContextTracker'),
        ...this.resolveCrudCallerOptions(memoryProvider)
      },
    );
    // Register for lazy resolution by PolicyExportService
    this.register('ElementCRUDHandler', () => elementCrudHandler);

    // MCPAQLHandler created later after all handlers are instantiated
    // See below after enhancedIndexHandler creation

    const collectionHandler = new CollectionHandler(
      this.resolve('CollectionBrowser'),
      this.resolve('CollectionSearch'),
      this.resolve('PersonaDetails'),
      this.resolve('ElementInstaller'),
      this.resolve('CollectionCache'),
      this.resolve('PortfolioManager'),
      this.resolve('APICache'),
      personaManager, // Use the resolved PersonaManager
      this.resolve('SubmitToPortfolioTool'),
      memoryProvider ? undefined : this.resolve('UnifiedIndexManager'),
      this.resolve('InitializationService'),
      this.resolve('PersonaIndicatorService'),
      this.resolve('FileOperationsService'),
      ...(memoryProvider ? [{provider:memoryProvider,dependencies:this.createTenantMemoryIndexDependencies()}] as const : []),
    );

    // Wire auto-submit check now that CollectionHandler exists.
    // SubmitToPortfolioTool was registered before CollectionHandler was constructed,
    // so the callback is set post-construction to close the wiring gap.
    this.resolve<SubmitToPortfolioTool>('SubmitToPortfolioTool')
      .setAutoSubmitCheck(() => collectionHandler.isAutoSubmitEnabled());

    const portfolioHandler = new PortfolioHandler(
      this.resolve('GitHubAuthManager'),
      this.resolve('PortfolioManager'),
      this.resolve('PortfolioPullHandler'),
      memoryProvider ? undefined : this.resolve('PortfolioIndexManager'),
      memoryProvider ? undefined : this.resolve('UnifiedIndexManager'),
      initService,
      indicatorService,
      this.resolve('ConfigManager'),
      this.resolve('FileOperationsService'),
      this.resolve('TokenManager'),
      this.resolve('PortfolioRepoManager'),
      collectionHandler,
      ...(memoryProvider ? [{provider:memoryProvider,dependencies:this.createTenantMemoryIndexDependencies()}] as const : []),
    );

    const githubAuthHandler = new GitHubAuthHandler(
      this.resolve('GitHubAuthManager'),
      this.resolve('ConfigManager'),
      initService,
      indicatorService,
      this.resolve('FileOperationsService'),
      this.resolve('PathService')
    );

    const displayConfigHandler = new DisplayConfigHandler(
      personaManager,
      initService,
      indicatorService
    );

    const identityHandler = new IdentityHandler(
      personaManager,
      initService,
      indicatorService,
      this.resolve('ContextTracker'),
      memoryProvider !== undefined,
    );

    // In DB mode, wire identity handler to create/resolve DB users on set_user_identity
    if (this.hasRegistration('UserIdentityService')) {
      identityHandler.setDatabaseIdentityServices(
        this.resolve('UserIdentityService'),
        this.resolve<SessionActivationRegistry>('SessionActivationRegistry'),
      );
    }

    const configHandler = new ConfigHandler(
      this.resolve('ConfigManager'),
      initService,
      indicatorService
    );
    const syncHandler = new SyncHandler(
      this.resolve('PortfolioSyncManager'),
      this.resolve('ConfigManager'),
      indicatorService,
      ...(memoryProvider ? [memoryProvider] as const : []),
    );

    const enhancedIndexHandler = new EnhancedIndexHandler(
      memoryProvider ? undefined : this.resolve('EnhancedIndexManager'),
      indicatorService,
      ...(memoryProvider ? [{provider:memoryProvider,dependencies:this.createTenantMemoryIndexDependencies()}] as const : []),
    );

    // Issue #452: Create Gatekeeper policy engine instance
    // Issue #679: allowElementPolicyOverrides wired from env (DOLLHOUSE_GATEKEEPER_ELEMENT_POLICY_OVERRIDES)
    // Issue #1947: Gatekeeper with per-session resolution via ContextTracker
    const stdioSession = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
    const gatekeeperAuditResolver = this.hasRegistration('AuditHmacResolver')
      ? this.resolve<AuditHmacResolver>('AuditHmacResolver')
      : undefined;
    const gatekeeper = new Gatekeeper(undefined, {
      enableAuditLogging: true,
      requireDangerZoneVerification: true,
      allowElementPolicyOverrides: env.DOLLHOUSE_GATEKEEPER_ELEMENT_POLICY_OVERRIDES,
    }, this.resolve<ContextTracker>('ContextTracker'), stdioSession.sessionId, gatekeeperAuditResolver);

    // Create MCPAQLHandler with all available handlers for full operation coverage (Issue #241)
    // Issue #301: Pass ContextTracker for request correlation metadata
    // Issue #402: Pass DangerZoneEnforcer via HandlerRegistry
    // Build handler registry, then add lazy getters for session-scoped services.
    // MemoryMetricsSink is registered during deferredSetup (after MetricsManager.start()),
    // so it isn't available at handler construction time — resolve on first access instead.
    // MemoryLogSink is registered by the genuine LogManager factory. A
    // configured index view must not depend on ordinary index construction
    // incidentally materializing that observer before the root registry.
    this.resolve<LogManager>('LogManager');
    const sessionContainerRegistry = this.resolve<SessionContainerRegistry>('SessionContainerRegistry');
    const resolveActiveOrRoot = <T>(serviceName: string): T => {
      const activeContainer = sessionContainerRegistry.getActiveContainer();
      return (activeContainer ?? this).resolve<T>(serviceName);
    };
    const handlerDeps: TenantHandlerRegistry = {
      elementCRUD: elementCrudHandler,
      agentManager: this.resolve('AgentManager'),
      templateRenderer: this.resolve('TemplateRenderer'),
      elementQueryService: this.resolve('ElementQueryService'),
      portfolioManager: this.resolve('PortfolioManager'),
      // MCP-AQL extension handlers (Issue #241)
      collectionHandler,
      portfolioHandler,
      authHandler: githubAuthHandler,
      configHandler,
      enhancedIndexHandler,
      personaHandler,
      syncHandler,
      buildInfoService: this.resolve('BuildInfoService'),
      cacheMemoryBudget: this.resolve('CacheMemoryBudget'),
      gatekeeper,  // Issue #452: Policy engine for enforce()
      localPolicyOverrides: gatekeeperAuditResolver && !this.hasRegistration('DatabaseInstance')
        ? new LocalPolicyOverrides(gatekeeperAuditResolver, new FileAuditSink(path.join(
          this.resolve<PathService>('PathService').resolveDataDir('state'), 'audit', 'security_events.jsonl',
        )))
        : undefined,
      verificationNotifier: this.resolve('VerificationNotifier'),  // Issue #522: OS dialog for codes
      memorySink: this.resolve<MemoryLogSink>('MemoryLogSink'),  // Issue #528: CRUDE-routed query_logs
      performanceMonitor: this.resolve<PerformanceMonitor>('PerformanceMonitor'),
      memoryUpgradeLifecycle: this.resolve<MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle'),
      operationMetricsTracker: this.resolve<OperationMetricsTracker>('OperationMetricsTracker'),
      gatekeeperMetricsTracker: this.resolve<GatekeeperMetricsTracker>('GatekeeperMetricsTracker'),
      circuitBreaker: this.resolve<CircuitBreakerState>('CircuitBreakerState'),
      resilienceMetrics: this.resolve<ResilienceMetricsTracker>('ResilienceMetricsTracker'),
      activationRegistry: this.resolve<SessionActivationRegistry>('SessionActivationRegistry'),
      isDbMode: this.hasRegistration('DatabaseInstance'),
    };
    Object.defineProperty(handlerDeps, 'metricsSink', {
      get: () => {
        let sink: MemoryMetricsSink | undefined;
        try {
          sink = this.resolve<MemoryMetricsSink>('MemoryMetricsSink');
        } catch {
          // Optional in lightweight containers.
        }
        return sink;
      },
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(handlerDeps, 'dangerZoneEnforcer', {
      get: () => resolveActiveOrRoot<DangerZoneEnforcer>('DangerZoneEnforcer'),
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(handlerDeps, 'verificationStore', {
      get: () => resolveActiveOrRoot<IChallengeStore>('ChallengeStore'),
      configurable: true,
      enumerable: true,
    });
    const integrationServices = this.buildAuthorizedIntegrationServices(
      handlerDeps.gatekeeper, () => mcpAqlHandler.getActiveElementsForGatekeeperPolicy(),
    );
    handlerDeps.integrationOperationCatalog = integrationServices.authorizedIntegrationOperationCatalog;
    handlerDeps.integrationRequestGateway = integrationServices.authorizedIntegrationGateway;
    const mcpAqlHandler = memoryProvider
      ? new MCPAQLHandler(handlerDeps, this.resolve<ContextTracker>('ContextTracker'), memoryProvider)
      : new MCPAQLHandler(Object.defineProperties({}, {
          ...Object.getOwnPropertyDescriptors(handlerDeps),
          memoryManager: {
            value: this.resolve<MemoryManager>('MemoryManager'),
            enumerable: true, configurable: true, writable: true,
          },
        }) as HandlerRegistry, this.resolve<ContextTracker>('ContextTracker'));

    // Register mcpAqlHandler as a singleton for test access
    this.register('mcpAqlHandler', () => mcpAqlHandler, { singleton: true });
    this.register('gatekeeper', () => gatekeeper, { singleton: true });
    return {
      personaHandler,
      elementCrudHandler,
      collectionHandler,
      portfolioHandler,
      githubAuthHandler,
      displayConfigHandler,
      identityHandler,
      configHandler,
      syncHandler,
      toolRegistry: undefined as unknown as ToolRegistry, // No tool registry in bootstrap-only mode
      enhancedIndexHandler,
      mcpAqlHandler,
      ...integrationServices,
    };
  }

  /**
   * Create all handlers with dependency injection and register MCP tools.
   * @param server - MCP Server instance for tool registration
   */
  public async createHandlers(server: LowLevelMcpServer): Promise<HandlerBundle> {
    const bundle = await this.bootstrapHandlers();

    const toolRegistry = new ToolRegistry();
    const interfaceMode = env.MCP_INTERFACE_MODE;
    logger.info(`MCP Interface Mode: ${interfaceMode}`);

    this.registerToolsOnRegistry(toolRegistry, bundle, interfaceMode);

    const contextTracker = this.resolve<ContextTracker>('ContextTracker');
    const stdioSession = this.resolve<ReturnType<typeof createStdioSession>>('StdioSession');
    await this.registerSessionIntegrationTools(toolRegistry, bundle, contextTracker, stdioSession);

    // Log token statistics (Issue #237 enhancement)
    this.logToolTokenStats(toolRegistry, interfaceMode, bundle.mcpAqlHandler, {
      personaHandler: bundle.personaHandler,
      elementCrudHandler: bundle.elementCrudHandler,
      collectionHandler: bundle.collectionHandler,
      portfolioHandler: bundle.portfolioHandler,
      githubAuthHandler: bundle.githubAuthHandler,
      configHandler: bundle.configHandler,
      syncHandler: bundle.syncHandler,
      enhancedIndexHandler: bundle.enhancedIndexHandler,
    });

    this.resolve<ServerSetup>('ServerSetup').setupServer(server as unknown as Parameters<ServerSetup['setupServer']>[0], toolRegistry, bundle.elementCrudHandler);
    if (env.DOLLHOUSE_PERMISSION_SERVER && env.DOLLHOUSE_WEB_CONSOLE) {
      this.hookConnectionCleanups.push(attachPermissionHookConnection({
        server, handler: bundle.mcpAqlHandler, session: stdioSession, tracker: contextTracker,
        runDir: getPermissionHookRunDir(),
        whenReady: start => { if (this.hookPolicyReady) start(); else this.hookReadyCallbacks.push(start); },
      }));
    }

    return {
      ...bundle,
      toolRegistry,
    };
  }

  // ── Shared-container HTTP session support ─────────────────────────────────

  /** Root handler bundle bootstrapped once so shared root services are available in HTTP mode. */
  private httpRootHandlerBundle: HandlerBundle | null = null;

  /**
   * Bootstrap handlers once for HTTP mode and cache the bundle.
   * Called at server startup before any HTTP session is created.
   *
   * This is the HTTP equivalent of createHandlers(), but without creating
   * a ToolRegistry or Server — those are per-session (see createServerForHttpSession).
   */
  public async bootstrapHttpHandlers(): Promise<HandlerBundle> {
    this.httpRootHandlerBundle ??= await this.bootstrapHandlers();
    return this.httpRootHandlerBundle;
  }

  /**
   * Create a per-session MCP Server wired to the shared handler bundle.
   *
   * Each HTTP session gets its own Server (SDK requirement), ToolRegistry,
   * and ServerSetup with a session-specific SessionResolver. Handlers are
   * resolved from the session container when they capture session-owned state;
   * shared root services must be stateless or session-aware.
   *
   * @param sessionContext - Frozen SessionContext created by createHttpSession()
   * @returns Per-session Server instance plus a dispose callback
   */
  public async createServerForHttpSession(sessionContext: Readonly<SessionContext>): Promise<{
    server: LowLevelMcpServer;
    dispose: () => Promise<void>;
  }> {
    await this.runLegacyDangerZoneMigrationIfEnabled();
    if (!this.httpRootHandlerBundle) {
      throw new Error(
        'HTTP handler bundle not initialized. Call bootstrapHttpHandlers() before creating sessions.'
      );
    }

    const contextTracker = this.resolve<ContextTracker>('ContextTracker');
    const sid = sessionContext.sessionId;

    // Memory deserialization reads retention synchronously on the first tool call.
    const httpUserId = validateUserId(sessionContext.userId);
    const configManager = this.resolve<ConfigManager>('ConfigManager');
    await configManager.ensureUserConfigLoaded(httpUserId);

    // Issue #1948: Create a child container for this session's scoped services
    const userScope = this.resolve<SessionContainerRegistry>('SessionContainerRegistry').getUserScope(httpUserId);
    const child = new SessionContainer(userScope, sid);

    // ── Per-user path resolution for this session ────────────────────
    // Resolve the active user's directories once per session creation.
    // These are used to scope file-mode stores and the session-scoped
    // PathValidator to this user's subtree.
    const userPathResolver = this.resolve<IUserPathResolver>('UserPathResolver');
    const userStateDir = userPathResolver.getUserStateDir(httpUserId);
    const userAuthDir = userPathResolver.getUserAuthDir(httpUserId);
    const userBackupsDir = userPathResolver.getUserBackupsDir(httpUserId);
    const userSecurityDir = userPathResolver.getUserSecurityDir(httpUserId);
    const userPortfolioDir = userPathResolver.getUserPortfolioDir(httpUserId);

    // ── Per-session element event dispatcher ────────────────────────
    // Listener ownership model:
    // - HTTP persona indicator caches subscribe to this child dispatcher, so
    //   invalidations only observe events from this session.
    // - Root application logging is a cross-cutting observer on the root
    //   dispatcher; child dispatchers forward pre-attributed events to root so
    //   logs and metrics get both userId and sessionId without listener-side
    //   filtering discipline.
    // - Session listeners should subscribe to the child dispatcher resolved
    //   from SessionContainerRegistry; they never receive events from other
    //   sessions.
    child.register('SessionElementEventDispatcher', () => new ElementEventDispatcher(
      contextTracker,
      {
        fanoutDispatcher: this.resolve<ElementEventDispatcher>('ElementEventDispatcher'),
        boundSession: { userId: sessionContext.userId, sessionId: sid },
      },
    ));
    child.register('PersonaIndicatorService', () => new PersonaIndicatorService(
      this.resolve('PersonaManager'),
      this.resolve('IndicatorConfig'),
      this.resolve('StateChangeNotifier'),
      child.resolve('SessionElementEventDispatcher'),
    ));

    // ── Session-scoped PathValidator ────────────────────────────────
    // Restricts this session's file operations to the user's subtree.
    // The root PathValidator (used by stdio) is permissive; HTTP sessions
    // get a locked-down instance that only allows writes inside the
    // user's dirs and reads from user dirs + shared pool.
    const sharedPoolDir = this.hasRegistration('PathService')
      ? this.resolve<PathService>('PathService').resolveDataDir('shared-pool')
      : undefined;
    child.register('PathValidator', () => new PathValidator({
      writeDirs: [userPortfolioDir, userStateDir, userAuthDir, userBackupsDir, userSecurityDir],
      readOnlyDirs: sharedPoolDir ? [sharedPoolDir] : [],
    }));

    // ── Per-session persistence stores ──────────────────────────────
    // HTTP sessions are ephemeral — ActivationStore.initialize() is
    // intentionally NOT called here. Activation state starts fresh per
    // connection. File-mode stores receive the user's state dir;
    // DB-mode stores are scoped via RLS on userId.
    if (this.hasRegistration('DatabaseInstance')) {
      const db = this.resolve<DatabaseInstance>('DatabaseInstance');
      const DbActivation = this.resolve<typeof DatabaseActivationStateStore>('DatabaseActivationStateStoreClass');
      const DbConfirmation = this.resolve<typeof DatabaseConfirmationStore>('DatabaseConfirmationStoreClass');
      const DbChallenge = this.resolve<typeof DatabaseChallengeStore>('DatabaseChallengeStoreClass');
      child.register('ActivationStore', () =>
        new DbActivation(db, httpUserId, sid));
      child.register('ConfirmationStore', () =>
        new DbConfirmation(db, httpUserId, sid, (this.hasRegistration('AuditHmacResolver') ? this.resolve<AuditHmacResolver>('AuditHmacResolver') : undefined)));
      child.register('ChallengeStore', () =>
        new DbChallenge(db, httpUserId, sid, this.resolve('AuditHmacResolver')));
      child.register('VerificationStore', () => child.resolve('ChallengeStore'));
      child.register('GatekeeperSession', () =>
        new GatekeeperSession(undefined, 100, undefined, child.resolve('ConfirmationStore'), sid,
          this.hasRegistration('AuditHmacResolver') ? this.resolve<AuditHmacResolver>('AuditHmacResolver') : undefined,
          this.hasRegistration('ApprovalNotifier') ? this.resolve<ApprovalNotifier>('ApprovalNotifier')(httpUserId) : undefined));
    } else {
      child.register('ActivationStore', () =>
        new FileActivationStateStore(this.resolve('FileOperationsService'), userStateDir, sid));
      child.register('ConfirmationStore', () =>
        new FileConfirmationStore(this.resolve('FileOperationsService'), userStateDir, sid, (this.hasRegistration('AuditHmacResolver') ? this.resolve<AuditHmacResolver>('AuditHmacResolver') : undefined)));
      child.register('ChallengeStore', () =>
        new FileChallengeStore(this.resolve('FileOperationsService'), this.resolve('AuditHmacResolver'), userStateDir, sid));
      child.register('VerificationStore', () => child.resolve('ChallengeStore'));
      child.register('GatekeeperSession', () =>
        new GatekeeperSession(undefined, 100, undefined, child.resolve('ConfirmationStore'), sid, (this.hasRegistration('AuditHmacResolver') ? this.resolve<AuditHmacResolver>('AuditHmacResolver') : undefined)));

      child.register('AgentStateStore', () => new FileAgentStateStore({
        stateDir: path.join(userPortfolioDir, ElementType.AGENT, '.state'),
        fileLockManager: this.resolve('FileLockManager'),
        fileOperations: this.resolve('FileOperationsService'),
        serializationService: this.resolve('SerializationService'),
        stateCache: new Map(),
        maxYamlSize: AGENT_STATE_MAX_YAML_SIZE,
      }));
    }

    try {
      await child.resolve<IChallengeStore>('ChallengeStore').initialize?.();
    } catch (initError) {
      logger.warn('[HTTP Session] ChallengeStore initialization failed — starting fresh', {
        error: initError instanceof Error ? initError.message : String(initError),
      });
    }

    // ── Per-user service overrides (Group B) ──────────────────────────
    // TokenManager remains session-owned; backups and blocks belong to the user scope.
    child.register('TokenManager', () => new TokenManager(
      () => child.resolve<ITokenStore>('TokenStore'), () => httpUserId
    ));
    await userScope.initializeEnforcer();

    // ── Per-session GitHub/portfolio coordinators ───────────────────
    // These services hold user-attributable state or capture TokenManager.
    // Register them in the child so HTTP handlers resolve the active user's
    // auth, repository, and sync collaborators instead of root singletons.
    child.register('GitHubAuthManager', () => new GitHubAuthManager(
      this.resolve('APICache'),
      this.resolve('ConfigManager'),
      child.resolve('TokenManager'),
    ));
    child.register('GitHubRateLimiter', () => new GitHubRateLimiter(
      child.resolve('TokenManager'),
    ));
    child.register('PortfolioRepoManager', () => new PortfolioRepoManager(
      child.resolve('TokenManager'),
      getPortfolioRepositoryName(),
    ));
    child.register('GitHubPortfolioIndexer', () => new GitHubPortfolioIndexer(
      child.resolve('PortfolioRepoManager'),
      () => httpUserId,
    ));
    child.register('PortfolioPullHandler', () => new PortfolioPullHandler({
      portfolioManager: this.resolve('PortfolioManager'),
      indexManager: this.hasRegistration('DatabaseTenantMemoryRegistry') ? undefined : this.resolve('PortfolioIndexManager'),
      memoryRegistry: this.hasRegistration('DatabaseTenantMemoryRegistry') ? this.resolve('DatabaseTenantMemoryRegistry') : undefined,
      githubIndexer: child.resolve('GitHubPortfolioIndexer'),
      portfolioRepoManager: child.resolve('PortfolioRepoManager'),
      syncComparer: this.resolve('PortfolioSyncComparer'),
      downloader: this.resolve('PortfolioDownloader'),
      fileOperations: this.resolve('FileOperationsService'),
      managerLookup: this.resolve('ElementManagerLookup'),
    }));
    child.register('SubmitToPortfolioTool', () => new SubmitToPortfolioTool(this.resolve('APICache'), {
      authManager: child.resolve('GitHubAuthManager'),
      portfolioManager: this.resolve('PortfolioManager'),
      portfolioIndexManager: this.hasRegistration('DatabaseTenantMemoryRegistry') ? undefined : this.resolve('PortfolioIndexManager'),
      memoryRegistry: this.hasRegistration('DatabaseTenantMemoryRegistry') ? this.resolve('DatabaseTenantMemoryRegistry') : undefined,
      portfolioRepoManager: child.resolve('PortfolioRepoManager'),
      rateLimiter: child.resolve('GitHubRateLimiter'),
      fileOperations: this.resolve('FileOperationsService'),
      tokenManager: child.resolve('TokenManager'),
    }));
    child.register('PortfolioSyncManager', () => new PortfolioSyncManager({
      memoryRegistry: this.hasRegistration('DatabaseTenantMemoryRegistry') ? this.resolve('DatabaseTenantMemoryRegistry') : undefined,
      configManager: this.resolve('ConfigManager'),
      portfolioManager: this.resolve('PortfolioManager'),
      portfolioRepoManager: child.resolve('PortfolioRepoManager'),
      indexer: child.resolve('GitHubPortfolioIndexer'),
      fileOperations: this.resolve('FileOperationsService'),
      tokenManager: child.resolve('TokenManager'),
      managerLookup: this.resolve('ElementManagerLookup'),
    }));

    // Bridge: attach per-session activation store to the activation registry
    const activationRegistry = this.resolve<SessionActivationRegistry>('SessionActivationRegistry');
    const httpSessionState = activationRegistry.getOrCreate(sid);
    httpSessionState.activationStore = child.resolve<IActivationStateStore>('ActivationStore');

    // Bridge: register per-session GatekeeperSession with the shared Gatekeeper
    const gatekeeper = this.resolve<Gatekeeper>('gatekeeper');
    const httpGkSession = child.resolve<GatekeeperSession>('GatekeeperSession');
    try {
      await httpGkSession.initialize();
    } catch (initError) {
      logger.warn('[HTTP Session] GatekeeperSession initialization failed — starting fresh', {
        error: initError instanceof Error ? initError.message : String(initError),
      });
    }
    gatekeeper.registerSession(sid, httpGkSession);

    const bundle = this.createHttpSessionHandlerBundle(child, userPortfolioDir, httpUserId);

    child.register('ElementCRUDHandler', () => bundle.elementCrudHandler);
    child.register('CollectionHandler', () => bundle.collectionHandler);
    child.register('PortfolioHandler', () => bundle.portfolioHandler);
    child.register('GitHubAuthHandler', () => bundle.githubAuthHandler);
    child.register('ConfigHandler', () => bundle.configHandler);
    child.register('SyncHandler', () => bundle.syncHandler);
    child.register('mcpAqlHandler', () => bundle.mcpAqlHandler);
    child.resolve<MCPAQLHandler>('mcpAqlHandler');

    // Per-session Server, ServerSetup, ToolRegistry — registered in child container
    // Use the same operator-sourced snapshot for advertisement and registration.
    const resources = contextTracker.run(contextTracker.createSessionContext('background-task', sessionContext),
      () => configManager.getSetting<CapabilityIndexResourcesConfig>('elements.enhanced_index.resources'));
    const httpResources = resources?.advertise_resources === true ? { resources, portfolioDir: userPortfolioDir } : undefined;
    const capabilities = httpResources ? { tools: {}, resources: {} } : { tools: {} };

    const serverModule = await import('@modelcontextprotocol/sdk/server/index.js') as Record<string, unknown>;
    const LowLevelServer = serverModule['Server'] as new (
      info: { name: string; version: string },
      options: { capabilities: Record<string, unknown> },
    ) => LowLevelMcpServer;
    child.register('Server', () => new LowLevelServer(
      { name: 'dollhousemcp', version: PACKAGE_VERSION },
      { capabilities }
    ));
    child.register('SessionResolver', () => (() => sessionContext));
    child.register('ServerSetup', () => new ServerSetup(contextTracker, child.resolve<SessionResolver>('SessionResolver'), this.resolve<MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle')));
    child.register('ToolRegistry', () => {
      const registry = new ToolRegistry();
      this.registerToolsOnRegistry(registry, bundle, env.MCP_INTERFACE_MODE);
      return registry;
    });

    // Wire up: setup server with tools
    const server = child.resolve<Parameters<ServerSetup['setupServer']>[0]>('Server');
    const toolRegistry = child.resolve<ToolRegistry>('ToolRegistry');
    const serverSetup = child.resolve<ServerSetup>('ServerSetup');
    serverSetup.setupServer(server, toolRegistry, bundle.elementCrudHandler);
    if (httpResources) {
      const { ResourceHandler } = await import('../handlers/ResourceHandler.js');
      await new ResourceHandler(configManager).initialize(server, httpResources);
    }
    await this.registerSessionIntegrationTools(toolRegistry, bundle, contextTracker, sessionContext);
    this.resolve<SessionContainerRegistry>('SessionContainerRegistry').register(sid, child);

    return {
      server,
      dispose: async () => {
        // Issue #1948: Child container disposal handles all session cleanup:
        // - Disposes session-scoped services (stores, GatekeeperSession, Server, etc.)
        // - Cleans up activation registry, Gatekeeper registry, MCPAQLHandler session state
        await child.dispose();
        this.resolve<SessionContainerRegistry>('SessionContainerRegistry').unregister(sid);
      },
    };
  }

  /**
   * Build the handler graph for a single HTTP session.
   *
   * Root bootstrap still owns stdio/web-console handlers. HTTP sessions get
   * fresh coordinator handlers so captured dependencies such as TokenManager,
   * PortfolioRepoManager, and GitHubAuthManager resolve through the child
   * SessionContainer.
   */
  private createHttpSessionHandlerBundle(
    child: SessionContainer,
    userPortfolioDir: string,
    authenticatedHttpUserId: string,
  ): HandlerBundle {
    const memoryProvider = this.createTenantMemoryProvider(authenticatedHttpUserId);
    const personaManager = this.resolve<PersonaManager>('PersonaManager');
    const initService = this.resolve<InitializationService>('InitializationService');
    const indicatorService = child.resolve<PersonaIndicatorService>('PersonaIndicatorService');
    const personaExporter = new PersonaExporter(() => personaManager.getCurrentUserForAttribution());
    const personaImporter = new PersonaImporter(
      path.join(userPortfolioDir, ElementType.PERSONA),
      () => personaManager.getCurrentUserForAttribution(),
      undefined,
      this.resolve('FileOperationsService'),
    );
    const activePersonaAccessor = {
      get: () => personaManager.getActivePersona()?.filename || null,
      set: (value: string | null) => {
        if (value) {
          personaManager.activatePersona(value).catch(err =>
            logger.error(`[Container] HTTP persona activation failed for "${value}" — state accessor may be stale:`, err)
          );
        } else {
          personaManager.deactivatePersona();
        }
      },
    };

    const personaHandler = new PersonaHandler(
      personaManager,
      personaExporter,
      personaImporter,
      initService,
      indicatorService,
      activePersonaAccessor,
    );

    const elementCrudHandler = new ElementCRUDHandler(
      this.resolve('SkillManager'),
      this.resolve('TemplateManager'),
      this.resolve('TemplateRenderer'),
      this.resolve('AgentManager'),
      memoryProvider ? undefined : this.resolve('MemoryManager'),
      this.resolve('EnsembleManager'),
      personaManager,
      this.resolve('PortfolioManager'),
      initService,
      indicatorService,
      this.resolve('FileOperationsService'),
      this.resolve('ElementQueryService'),
      this.resolve('ValidationRegistry'),
      this.resolve('ActivationMetricsTracker'),
      {
        managerLookup: this.resolve<ElementManagerLookup>('ElementManagerLookup'),
        activationStore: child.resolve<IActivationStateStore>('ActivationStore'),
        backupService: child.resolve('BackupService'),
        policyExportService: this.resolve('PolicyExportService'),
        activationRegistry: this.resolve('SessionActivationRegistry'),
        contextTracker: this.resolve('ContextTracker'),
        ...this.resolveCrudCallerOptions(memoryProvider)
      },
    );

    const collectionHandler = new CollectionHandler(
      this.resolve('CollectionBrowser'),
      this.resolve('CollectionSearch'),
      this.resolve('PersonaDetails'),
      this.resolve('ElementInstaller'),
      this.resolve('CollectionCache'),
      this.resolve('PortfolioManager'),
      this.resolve('APICache'),
      personaManager,
      child.resolve('SubmitToPortfolioTool'),
      memoryProvider ? undefined : this.resolve('UnifiedIndexManager'),
      initService,
      indicatorService,
      this.resolve('FileOperationsService'),
      ...(memoryProvider ? [{provider:memoryProvider,dependencies:this.createTenantMemoryIndexDependencies(child)}] as const : []),
    );

    child.resolve<SubmitToPortfolioTool>('SubmitToPortfolioTool')
      .setAutoSubmitCheck(() => collectionHandler.isAutoSubmitEnabled());

    const portfolioHandler = new PortfolioHandler(
      child.resolve('GitHubAuthManager'),
      this.resolve('PortfolioManager'),
      child.resolve('PortfolioPullHandler'),
      memoryProvider ? undefined : this.resolve('PortfolioIndexManager'),
      memoryProvider ? undefined : this.resolve('UnifiedIndexManager'),
      initService,
      indicatorService,
      this.resolve('ConfigManager'),
      this.resolve('FileOperationsService'),
      child.resolve('TokenManager'),
      child.resolve('PortfolioRepoManager'),
      collectionHandler,
      ...(memoryProvider ? [{provider:memoryProvider,dependencies:this.createTenantMemoryIndexDependencies(child)}] as const : []),
    );

    const githubAuthHandler = new GitHubAuthHandler(
      child.resolve('GitHubAuthManager'),
      this.resolve('ConfigManager'),
      initService,
      indicatorService,
      this.resolve('FileOperationsService'),
      this.resolve('PathService'),
    );

    const displayConfigHandler = new DisplayConfigHandler(
      personaManager,
      initService,
      indicatorService,
    );

    const identityHandler = new IdentityHandler(
      personaManager,
      initService,
      indicatorService,
      this.resolve('ContextTracker'),
      memoryProvider !== undefined,
    );
    if (this.hasRegistration('UserIdentityService')) {
      identityHandler.setDatabaseIdentityServices(
        this.resolve('UserIdentityService'),
        this.resolve<SessionActivationRegistry>('SessionActivationRegistry'),
      );
    }

    const configHandler = new ConfigHandler(
      this.resolve('ConfigManager'),
      initService,
      indicatorService,
    );
    const syncHandler = new SyncHandler(
      child.resolve('PortfolioSyncManager'),
      this.resolve('ConfigManager'),
      indicatorService,
      ...(memoryProvider ? [memoryProvider] as const : []),
    );
    const enhancedIndexHandler = new EnhancedIndexHandler(
      memoryProvider ? undefined : this.resolve('EnhancedIndexManager'),
      indicatorService,
      ...(memoryProvider ? [{provider:memoryProvider,dependencies:this.createTenantMemoryIndexDependencies(child)}] as const : []),
    );

    const handlerDeps: TenantHandlerRegistry = {
      elementCRUD: elementCrudHandler,
      agentManager: this.resolve('AgentManager'),
      templateRenderer: this.resolve('TemplateRenderer'),
      elementQueryService: this.resolve('ElementQueryService'),
      portfolioManager: this.resolve('PortfolioManager'),
      collectionHandler,
      portfolioHandler,
      authHandler: githubAuthHandler,
      configHandler,
      enhancedIndexHandler,
      personaHandler,
      syncHandler,
      buildInfoService: this.resolve('BuildInfoService'),
      cacheMemoryBudget: this.resolve('CacheMemoryBudget'),
      gatekeeper: this.resolve('gatekeeper'),
      dangerZoneEnforcer: child.resolve('DangerZoneEnforcer'),
      verificationStore: child.resolve('ChallengeStore'),
      verificationNotifier: this.resolve('VerificationNotifier'),
      memorySink: this.resolve<MemoryLogSink>('MemoryLogSink'),
      performanceMonitor: this.resolve<PerformanceMonitor>('PerformanceMonitor'),
      memoryUpgradeLifecycle: this.resolve<MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle'),
      operationMetricsTracker: this.resolve<OperationMetricsTracker>('OperationMetricsTracker'),
      gatekeeperMetricsTracker: this.resolve<GatekeeperMetricsTracker>('GatekeeperMetricsTracker'),
      circuitBreaker: this.resolve<CircuitBreakerState>('CircuitBreakerState'),
      resilienceMetrics: this.resolve<ResilienceMetricsTracker>('ResilienceMetricsTracker'),
      activationRegistry: this.resolve<SessionActivationRegistry>('SessionActivationRegistry'),
      isDbMode: this.hasRegistration('DatabaseInstance'),
    };
    Object.defineProperty(handlerDeps, 'metricsSink', {
      get: () => {
        let sink: MemoryMetricsSink | undefined;
        try {
          sink = this.resolve<MemoryMetricsSink>('MemoryMetricsSink');
        } catch {
          // Optional in lightweight containers.
        }
        return sink;
      },
      configurable: true,
      enumerable: true,
    });

    const integrationServices = this.buildAuthorizedIntegrationServices(
      handlerDeps.gatekeeper, () => mcpAqlHandler.getActiveElementsForGatekeeperPolicy(),
    );
    handlerDeps.integrationOperationCatalog = integrationServices.authorizedIntegrationOperationCatalog;
    handlerDeps.integrationRequestGateway = integrationServices.authorizedIntegrationGateway;
    const mcpAqlHandler = memoryProvider
      ? new MCPAQLHandler(handlerDeps, this.resolve<ContextTracker>('ContextTracker'), memoryProvider)
      : new MCPAQLHandler(Object.defineProperties({}, {
          ...Object.getOwnPropertyDescriptors(handlerDeps),
          memoryManager: {
            value: this.resolve<MemoryManager>('MemoryManager'),
            enumerable: true, configurable: true, writable: true,
          },
        }) as HandlerRegistry, this.resolve<ContextTracker>('ContextTracker'));
    return {
      personaHandler,
      elementCrudHandler,
      collectionHandler,
      portfolioHandler,
      githubAuthHandler,
      displayConfigHandler,
      identityHandler,
      configHandler,
      syncHandler,
      toolRegistry: undefined as unknown as ToolRegistry,
      enhancedIndexHandler,
      mcpAqlHandler,
      ...integrationServices,
    };
  }

  /**
   * Build the policy-authorized integration facades for a handler bundle.
   *
   * The enforcer is constructed unconditionally (it only needs the gatekeeper
   * and the active-element closure), so a facade exists exactly when its raw
   * authority does — there is no representable "authority present, policy
   * absent" state (FO2). The raw gateway/bridge/catalog never leave this
   * composition root.
   */
  private buildAuthorizedIntegrationServices(
    gatekeeper: IntegrationRequestPolicyEnforcerOptions['gatekeeper'],
    getActiveElements: IntegrationRequestPolicyEnforcerOptions['getActiveElements'],
  ): Pick<
    HandlerBundle,
    'authorizedIntegrationGateway' | 'authorizedIntegrationOperationCatalog' | 'authorizedIntegrationRemoteMcpBridge'
  > {
    const policyEnforcer = new IntegrationRequestPolicyEnforcer({
      gatekeeper,
      getActiveElements,
    });
    const gateway = this.resolveIntegrationRequestGateway();
    const catalog = this.resolveIntegrationOperationCatalog();
    const bridge = this.resolveIntegrationRemoteMcpBridge(
      provider => policyEnforcer.evaluateDiscovery(provider),
    );
    return {
      authorizedIntegrationGateway: gateway
        ? new AuthorizedIntegrationGateway({ gateway, policyEnforcer })
        : undefined,
      authorizedIntegrationOperationCatalog: catalog
        ? new AuthorizedIntegrationOperationCatalog({ catalog, policyEnforcer })
        : undefined,
      authorizedIntegrationRemoteMcpBridge: bridge
        ? new AuthorizedIntegrationRemoteMcpBridge({ bridge, policyEnforcer })
        : undefined,
    };
  }

  private resolveIntegrationRequestGateway(): IntegrationRequestGateway | null {
    if (!this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.secretEncryption) ||
        !this.hasRegistration('ContextTracker')) {
      return null;
    }
    const integrationStore = this.resolve<IUserIntegrationStore>(WEB_CONSOLE_SERVICE_NAMES.integrationStore);
    const descriptorStore = this.resolve<IIntegrationDescriptorStore>(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore);
    const secretEncryption = this.resolve<ISecretEncryptionService>(WEB_CONSOLE_SERVICE_NAMES.secretEncryption);
    const rateLimitStore = this.hasRegistration('RateLimitStore')
      ? this.resolve<IRateLimitStore>('RateLimitStore')
      : null;
    const pinnedOutboundOverride = this.resolveIntegrationOverride<PinnedOutboundFactory>(INTEGRATION_OUTBOUND_OVERRIDES.pinnedOutboundFactory);
    const dnsLookupOverride = this.resolveIntegrationOverride<DnsLookup>(INTEGRATION_OUTBOUND_OVERRIDES.dnsLookup);
    const tokenRefresh = this.createIntegrationTokenRefreshService(
      integrationStore,
      descriptorStore,
      secretEncryption,
      pinnedOutboundOverride,
      dnsLookupOverride,
    );
    return new IntegrationRequestGateway({
      integrationStore,
      descriptorStore,
      secretEncryption,
      contextTracker: this.resolve<ContextTracker>('ContextTracker'),
      tokenRefresh,
      rateLimitStore,
      ...(pinnedOutboundOverride ? { pinnedOutbound: pinnedOutboundOverride } : {}),
      ...(dnsLookupOverride ? { dnsLookup: dnsLookupOverride } : {}),
    });
  }

  private resolveIntegrationOverride<T>(name: string): T | undefined {
    return this.hasRegistration(name) ? this.resolve<T>(name) : undefined;
  }

  private resolveIntegrationOperationCatalog(): IntegrationOperationCatalog | null {
    if (!this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationOpenApiSpecStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.portfolioStore) ||
        !this.hasRegistration('ContextTracker')) {
      return null;
    }
    return new IntegrationOperationCatalog({
      integrationStore: this.resolve<IUserIntegrationStore>(WEB_CONSOLE_SERVICE_NAMES.integrationStore),
      descriptorStore: this.resolve<IIntegrationDescriptorStore>(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore),
      specStore: this.resolve<IIntegrationOpenApiSpecStore>(WEB_CONSOLE_SERVICE_NAMES.integrationOpenApiSpecStore),
      contextTracker: this.resolve<ContextTracker>('ContextTracker'),
      portfolioStore: this.resolve<IPortfolioElementStore>(WEB_CONSOLE_SERVICE_NAMES.portfolioStore),
    });
  }

  private async registerSessionIntegrationTools(
    toolRegistry: ToolRegistry,
    bundle: HandlerBundle,
    contextTracker: ContextTracker,
    sessionContext: Readonly<SessionContext>,
  ): Promise<void> {
    const {
      authorizedIntegrationGateway,
      authorizedIntegrationOperationCatalog,
      authorizedIntegrationRemoteMcpBridge,
    } = bundle;
    if (authorizedIntegrationGateway && authorizedIntegrationOperationCatalog) {
      const promotionContext = contextTracker.createSessionContext(
        'llm-request',
        sessionContext,
        { toolName: 'promoted_integration_tools' },
      );
      await contextTracker.runAsync(promotionContext, async () => {
        try {
          await toolRegistry.registerPromotedIntegrationTools(
            authorizedIntegrationGateway,
            authorizedIntegrationOperationCatalog,
          );
        } catch (error) {
          logger.warn('[Integration Session] Promoted integration tool registration skipped', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }
    if (authorizedIntegrationRemoteMcpBridge) {
      const remoteMcpContext = contextTracker.createSessionContext(
        'llm-request',
        sessionContext,
        { toolName: 'remote_mcp_bridge_tools' },
      );
      await contextTracker.runAsync(remoteMcpContext, async () => {
        try {
          await toolRegistry.registerRemoteMcpBridgeTools(
            authorizedIntegrationRemoteMcpBridge,
          );
        } catch (error) {
          logger.warn('[Integration Session] Remote MCP bridge tool registration skipped', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }
  }

  private resolveIntegrationRemoteMcpBridge(
    discoveryGate: (provider: string) => Promise<boolean>,
  ): IntegrationRemoteMcpBridge | null {
    if (!this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore) ||
        !this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.secretEncryption) ||
        !this.hasRegistration('ContextTracker')) {
      return null;
    }
    const integrationStore = this.resolve<IUserIntegrationStore>(WEB_CONSOLE_SERVICE_NAMES.integrationStore);
    const descriptorStore = this.resolve<IIntegrationDescriptorStore>(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore);
    const secretEncryption = this.resolve<ISecretEncryptionService>(WEB_CONSOLE_SERVICE_NAMES.secretEncryption);
    const dnsLookupOverride = this.resolveIntegrationOverride<DnsLookup>(INTEGRATION_OUTBOUND_OVERRIDES.dnsLookup);
    const clientFactoryOverride = this.resolveIntegrationOverride<RemoteMcpClientFactory>(INTEGRATION_OUTBOUND_OVERRIDES.remoteMcpClientFactory);
    const pinnedOutboundOverride = this.resolveIntegrationOverride<PinnedOutboundFactory>(INTEGRATION_OUTBOUND_OVERRIDES.pinnedOutboundFactory);
    return new IntegrationRemoteMcpBridge({
      integrationStore,
      descriptorStore,
      secretEncryption,
      contextTracker: this.resolve<ContextTracker>('ContextTracker'),
      tokenRefresh: this.createIntegrationTokenRefreshService(
        integrationStore,
        descriptorStore,
        secretEncryption,
        pinnedOutboundOverride,
        dnsLookupOverride,
      ),
      discoveryGate,
      ...(dnsLookupOverride ? { dnsLookup: dnsLookupOverride } : {}),
      ...(clientFactoryOverride ? { clientFactory: clientFactoryOverride } : {}),
      ...(pinnedOutboundOverride ? { pinnedOutbound: pinnedOutboundOverride } : {}),
    });
  }

  private createIntegrationTokenRefreshService(
    integrationStore: IUserIntegrationStore,
    descriptorStore: IIntegrationDescriptorStore,
    secretEncryption: ISecretEncryptionService,
    pinnedOutbound?: PinnedOutboundFactory,
    dnsLookup?: DnsLookup,
  ): IntegrationTokenRefreshService {
    return new IntegrationTokenRefreshService({
      store: integrationStore,
      providers: this.resolveIntegrationProviderRegistry(),
      // Boot-time providers cover bespoke/explicit integrations. Curated and
      // runtime-authored BYO descriptors resolve per request, so refresh works
      // immediately without restarting the process.
      resolveProvider: createStoreIntegrationProviderResolver({
        descriptorStore,
        secretEncryption,
        outbound: {
          ...(pinnedOutbound ? { pinnedOutbound } : {}),
          ...(dnsLookup ? { dnsLookup } : {}),
        },
      }),
      secretEncryption,
    });
  }

  private resolveIntegrationProviderRegistry(): IntegrationProviderRegistry {
    const providers: IIntegrationProvider[] = [];
    if (this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.githubIntegrationProvider)) {
      providers.push(createGitHubIntegrationProvider(
        this.resolve<IGitHubIntegrationProvider>(WEB_CONSOLE_SERVICE_NAMES.githubIntegrationProvider),
        serializeGitHubIntegrationStatus,
      ));
    }
    if (this.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.configuredIntegrationProviders)) {
      providers.push(...this.resolve<readonly IIntegrationProvider[]>(
        WEB_CONSOLE_SERVICE_NAMES.configuredIntegrationProviders,
      ));
    }
    return new IntegrationProviderRegistry(providers);
  }

  /**
   * Register tools on a ToolRegistry based on the interface mode.
   * Used by both createHandlers() (stdio) and createServerForHttpSession() (HTTP)
   * to avoid duplicating the tool registration logic.
   */
  private registerToolsOnRegistry(
    toolRegistry: ToolRegistry,
    bundle: HandlerBundle,
    interfaceMode: 'discrete' | 'mcpaql',
  ): void {
    if (interfaceMode === 'discrete') {
      toolRegistry.registerPersonaTools(bundle.personaHandler);
      toolRegistry.registerElementTools(bundle.elementCrudHandler, bundle.mcpAqlHandler);
      toolRegistry.registerCollectionTools(bundle.collectionHandler);
      toolRegistry.registerPortfolioTools(bundle.portfolioHandler);
      toolRegistry.registerAuthTools(bundle.githubAuthHandler);
      toolRegistry.registerConfigTools({
        handleConfigOperation: (options) =>
          bundle.configHandler.handleConfigOperation(options),
        handleSyncOperation: (options) =>
          bundle.syncHandler.handleSyncOperation(options),
      });
      toolRegistry.registerEnhancedIndexTools(
        bundle.enhancedIndexHandler,
        this.resolve<IndexConfigManager>('IndexConfigManager').getConfig()
      );
      toolRegistry.registerBuildInfoTools(this.resolve('BuildInfoService'));
    } else {
      toolRegistry.registerMCPAQLTools(bundle.mcpAqlHandler);
    }
    if (interfaceMode === 'discrete' && bundle.authorizedIntegrationGateway) {
      toolRegistry.registerIntegrationTools(
        bundle.authorizedIntegrationGateway,
        bundle.authorizedIntegrationOperationCatalog,
        interfaceMode === 'discrete',
      );
    }
  }

  /**
   * Log tool token statistics for monitoring and documentation.
   * Shows current mode token count, alternative mode comparison, and savings.
   *
   * This is important for:
   * 1. Documenting actual token savings achieved
   * 2. Monitoring context window usage
   * 3. Supporting future MCP-AQL adapter development
   *
   * Issue #237 enhancement
   */
  private logToolTokenStats(
    toolRegistry: ToolRegistry,
    interfaceMode: 'discrete' | 'mcpaql',
    mcpAqlHandler: MCPAQLHandler,
    discreteHandlers: {
      personaHandler: PersonaHandler;
      elementCrudHandler: ElementCRUDHandler;
      collectionHandler: CollectionHandler;
      portfolioHandler: PortfolioHandler;
      githubAuthHandler: GitHubAuthHandler;
      configHandler: ConfigHandler;
      syncHandler: SyncHandler;
      enhancedIndexHandler: EnhancedIndexHandler;
    }
  ): void {
    const currentTokens = toolRegistry.getToolTokenEstimate();
    const currentToolCount = toolRegistry.getToolCount();

    // Calculate alternative mode tokens for comparison
    let alternativeTokens: number;
    let alternativeToolCount: number;

    if (interfaceMode === 'discrete') {
      // Current is discrete, calculate what mcpaql would be
      const tempRegistry = new ToolRegistry();
      tempRegistry.registerMCPAQLTools(mcpAqlHandler);
      alternativeTokens = tempRegistry.getToolTokenEstimate();
      alternativeToolCount = tempRegistry.getToolCount();
    } else {
      // Current is mcpaql, calculate what discrete would be
      const tempRegistry = new ToolRegistry();
      tempRegistry.registerPersonaTools(discreteHandlers.personaHandler);
      tempRegistry.registerElementTools(discreteHandlers.elementCrudHandler, mcpAqlHandler);
      tempRegistry.registerCollectionTools(discreteHandlers.collectionHandler);
      tempRegistry.registerPortfolioTools(discreteHandlers.portfolioHandler);
      tempRegistry.registerAuthTools(discreteHandlers.githubAuthHandler);
      tempRegistry.registerConfigTools({
        handleConfigOperation: (options) =>
          discreteHandlers.configHandler.handleConfigOperation(options),
        handleSyncOperation: (options) =>
          discreteHandlers.syncHandler.handleSyncOperation(options),
      });
      tempRegistry.registerEnhancedIndexTools(
        discreteHandlers.enhancedIndexHandler,
        this.resolve<IndexConfigManager>('IndexConfigManager').getConfig()
      );
      tempRegistry.registerBuildInfoTools(this.resolve('BuildInfoService'));
      alternativeTokens = tempRegistry.getToolTokenEstimate();
      alternativeToolCount = tempRegistry.getToolCount();
    }

    // Calculate savings (positive = current mode saves tokens)
    const tokenDiff = alternativeTokens - currentTokens;
    const savingsPercent = alternativeTokens > 0
      ? ((tokenDiff / alternativeTokens) * 100).toFixed(1)
      : '0';

    // Log the comparison
    logger.info(
      `Tool Registration Complete: ${currentToolCount} tools, ~${currentTokens.toLocaleString()} tokens`
    );

    if (interfaceMode === 'mcpaql') {
      // Highlight savings when using mcpaql
      logger.info(
        `Token Savings: ${tokenDiff.toLocaleString()} tokens saved (${savingsPercent}%) vs discrete mode (${alternativeToolCount} tools, ~${alternativeTokens.toLocaleString()} tokens)`
      );
    } else {
      // In discrete mode, show what mcpaql would save
      logger.info(
        `Alternative: mcpaql mode would use ${alternativeToolCount} tools, ~${alternativeTokens.toLocaleString()} tokens (${Math.abs(Number(savingsPercent))}% ${tokenDiff < 0 ? 'more' : 'less'})`
      );
    }
  }

  /**
   * Wire all metric collectors into the MetricsManager.
   * Mirrors wireLogHooks() — keeps collector registration out of the constructor.
   */
  private wireMetricsCollectors(metricsManager: MetricsManager): void {
    metricsManager.registerCollector(new ActivationMetricsCollector(this.resolve<ActivationMetricsTracker>('ActivationMetricsTracker')));
    // PerformanceMonitor (instance)
    try {
      const monitor = this.resolve<PerformanceMonitor>('PerformanceMonitor');
      metricsManager.registerCollector(new PerformanceMonitorCollector(monitor));
    } catch { /* not registered */ }

    // LRUCache instances — API cache + all element manager caches
    const caches = this.collectLruCachesForMetrics();
    if (caches.length > 0) {
      metricsManager.registerCollector(new LRUCacheCollector(caches));
    }

    // SecurityMonitor (static)
    try {
      metricsManager.registerCollector(new SecurityMonitorCollector());
    } catch { /* not available */ }

    // SecurityTelemetry (instance)
    try {
      const telemetry = this.resolve<SecurityTelemetry>('SecurityTelemetry');
      metricsManager.registerCollector(new SecurityTelemetryCollector(telemetry));
    } catch { /* not registered */ }

    // FileLockManager (instance)
    try {
      const lockManager = this.resolve<FileLockManager>('FileLockManager');
      metricsManager.registerCollector(new FileLockManagerCollector(lockManager));
    } catch { /* not registered */ }

    // DefaultElementProvider (static)
    try {
      metricsManager.registerCollector(new DefaultElementProviderCollector());
    } catch { /* not available */ }

    // TriggerMetricsTracker (instance — created inside EnhancedIndexManager factory)
    try {
      const enhancedIndex = this.resolve<EnhancedIndexManager>('EnhancedIndexManager');
      // EnhancedIndexManager exposes tracker via public getter if available
      if ('triggerMetricsTracker' in enhancedIndex) {
        const tracker = (enhancedIndex as any).triggerMetricsTracker;
        if (tracker) {
          metricsManager.registerCollector(new TriggerMetricsTrackerCollector(tracker));
        }
      }
    } catch { /* not registered */ }

    // OperationalTelemetry (instance)
    try {
      const opTelemetry = this.resolve<OperationalTelemetry>('OperationalTelemetry');
      metricsManager.registerCollector(new OperationalTelemetryCollector(opTelemetry));
    } catch { /* not registered */ }

    // OperationMetricsTracker (instance)
    try {
      const opTracker = this.resolve<OperationMetricsTracker>('OperationMetricsTracker');
      metricsManager.registerCollector(new OperationMetricsCollector(opTracker));
    } catch { /* not registered */ }

    // GatekeeperMetricsTracker (instance)
    try {
      const gkTracker = this.resolve<GatekeeperMetricsTracker>('GatekeeperMetricsTracker');
      metricsManager.registerCollector(new GatekeeperMetricsCollector(gkTracker));
    } catch { /* not registered */ }
  }

  private collectLruCachesForMetrics(): Array<{ name: string; instance: LRUCache<unknown> }> {
    const caches: Array<{ name: string; instance: LRUCache<unknown> }> = [];
    try {
      const apiCache = this.resolve<{ getStats(): CacheStats }>('APICache');
      caches.push({ name: 'APICache', instance: apiCache as any });
    } catch { /* not available */ }

    const managerNames = [
      'PersonaManager', 'SkillManager', 'AgentManager',
      'MemoryManager', 'EnsembleManager', 'TemplateManager',
    ] as const;
    for (const name of managerNames) {
      try {
        const mgr = this.resolve<BaseElementManager<any>>(name);
        caches.push(...mgr.getMetricsCaches());
      } catch { /* not registered */ }
    }

    return caches;
  }

  public async dispose(): Promise<void> {
    // Memory obligations must settle before closing any transport or storage.
    await this.memoryUpgradeLifecycle.quiesceAndDrain();
    try {
    const hookClosures = await Promise.allSettled(this.hookConnectionCleanups.splice(0).map(close => close()));
    if (hookClosures.some(result => result.status === 'rejected')) {
      logger.warn('[PermissionHooks] Connection cleanup unavailable; its lease remains fail-closed');
    }
    // Close the HTTP server first so the port is freed immediately (#1856)
    try {
      const { shutdownWebServer } = await import('../web/server.js');
      shutdownWebServer();
    } catch { /* web server not started */ }

    // Close MetricsManager before general disposal (flush final snapshot)
    try {
      const metricsManager = this.resolve<MetricsManager>('MetricsManager');
      await metricsManager.close();
    } catch { /* metrics not enabled or not registered */ }

    // Clean up log hooks before disposing services
    try {
      const cleanups = this.resolve<(() => void)[]>('_logHookCleanups');
      cleanups.forEach(fn => fn());
    } catch { /* hooks not yet wired */ }

    const registry = this.services.get('SessionContainerRegistry')?.instance as SessionContainerRegistry | undefined;
    const blockReceipts = await registry?.shutdownUserScopes() ?? [];
    const rootEnforcer = this.services.get('DangerZoneEnforcer')?.instance as DangerZoneEnforcer | undefined;
    if (rootEnforcer) blockReceipts.push(await rootEnforcer.shutdown());
    if (blockReceipts.some(saved => !saved)) {
      logger.error('Block-state storage did not finish saving before shutdown');
    }
    const disposalPromises = this.buildDisposalPromises();
    const results = await Promise.allSettled(disposalPromises.map(d => d.promise));
    this.reportDisposalFailures(disposalPromises, results);
    } finally {
      // A follower can wait on its leader longer than the stdio deadline.
      // Finish local block-state, metrics and log saves before that wait.
      await this.releaseConsole(this.stdioConsole).catch((error: unknown) => {
        logger.warn('[Container] Console cleanup failed', { error });
      });
      this.stdioConsole = undefined;
      if (this.securityMonitorInstance) {
        SecurityMonitor.clearInstance(this.securityMonitorInstance);
      }
    }
  }

  private buildDisposalPromises(): Array<{ name: string; promise: Promise<void> }> {
    const promises: Array<{ name: string; promise: Promise<void> }> = [];
    for (const [name, service] of this.services) {
      if (!service.instance) continue;
      const instance = service.instance as any;
      // Priority: dispose > close > destroy > cleanup
      // dispose: standard DI lifecycle
      // close: stream-like objects (LogManager, MetricsManager)
      // destroy: timer-bearing objects (VerificationStore, ChallengeStore)
      // cleanup: sweep operations (non-destructive)
      if (typeof instance.dispose === 'function') {
        promises.push({ name, promise: Promise.resolve().then(() => instance.dispose()) });
      } else if (typeof instance.close === 'function') {
        promises.push({ name, promise: Promise.resolve().then(() => instance.close()) });
      } else if (typeof instance.destroy === 'function') {
        promises.push({ name, promise: Promise.resolve().then(() => instance.destroy()) });
      } else if (typeof instance.cleanup === 'function') {
        promises.push({ name, promise: Promise.resolve().then(() => instance.cleanup()) });
      }
    }
    return promises;
  }

  private reportDisposalFailures(
    disposalPromises: Array<{ name: string; promise: Promise<void> }>,
    results: PromiseSettledResult<void>[],
  ): void {
    const failures: string[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        const serviceName = disposalPromises[index].name;
        const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
        failures.push(serviceName);
        logger.warn(`Failed to dispose service '${serviceName}'`, { error });
      }
    }
    if (failures.length > 0) {
      logger.warn(`Container disposal completed with ${failures.length} failure(s) out of ${disposalPromises.length} services`);
    }
  }

  private async initializeCollectionCache(): Promise<void> {
    try {
      const collectionCache = this.resolve<CollectionCache>('CollectionCache');
      const isCacheValid = await collectionCache.isCacheValid();
      if (isCacheValid) {
        const stats = await collectionCache.getCacheStats();
        logger.debug(`Collection cache already valid with ${stats.itemCount} items`);
      } else {
        logger.info("Initializing collection cache with seed data...");
        const { CollectionSeeder } = await import("../collection/CollectionSeeder.js");
        const seedData = CollectionSeeder.getSeedData();
        await collectionCache.saveCache(seedData);
        logger.info(`Collection cache initialized with ${seedData.length} items`);
      }
    } catch (error) {
      ErrorHandler.logError("DollhouseContainer.initializeCollectionCache", error);
    }
  }
}
