/**
 * ElementManagerServiceRegistrar
 *
 * Owns the DI wiring for all element manager services: the portfolio
 * manager, element-type managers (persona, skill, template, agent,
 * memory, ensemble), import/export, converters, and related services.
 *
 * Responsibilities:
 * - PortfolioManager
 * - PersonaImporter (with circular dep closure)
 * - PersonaManager, InitializationService, PersonaIndicatorService
 * - MigrationManager, BackupService, PolicyExportService
 * - SkillManager, TemplateManager, TemplateRenderer
 * - AgentManager, MemoryManager, EnsembleManager
 * - ElementEventDispatcher
 * - AnthropicToDollhouseConverter, DollhouseToAnthropicConverter
 *
 * @module di/registrars/ElementManagerServiceRegistrar
 */

import * as path from 'node:path';
import { DatabaseTenantMemoryRegistry } from '../../storage/DatabaseTenantMemoryRegistry.js';

import { PACKAGE_VERSION } from '../../generated/version.js';
import { getValidatedMaxBackupsPerElement, STORAGE_LAYER_CONFIG } from '../../config/performance-constants.js';
import { assertDefinitionReadable, type DefinitionAdmission } from '../../elements/base/ElementLoader.js';
import { MemoryDefinitionReader } from '../../elements/memories/MemoryDefinitionReader.js';
import { PortfolioManager, ElementType } from '../../portfolio/PortfolioManager.js';
import { MigrationManager } from '../../portfolio/MigrationManager.js';
import { PersonaManager } from '../../persona/PersonaManager.js';
import { PersonaImporter } from '../../persona/export-import/index.js';
import { InitializationService } from '../../services/InitializationService.js';
import { PersonaIndicatorService } from '../../services/PersonaIndicatorService.js';
import { BackupService } from '../../services/BackupService.js';
import { createActivePolicyCollector } from '../../services/policy/ActivePolicyCollector.js';
import { PolicyExportService } from '../../services/PolicyExportService.js';
import { SkillManager } from '../../elements/skills/index.js';
import { TemplateManager } from '../../elements/templates/TemplateManager.js';
import { TemplateRenderer } from '../../utils/TemplateRenderer.js';
import { AgentManager } from '../../elements/agents/AgentManager.js';
import type { AdmittedDatabaseMemoryManagerFactory } from '../../storage/DatabaseStorageLayerFactory.js';
import type { BaseElementManager, ElementManagerDeps } from '../../elements/base/BaseElementManager.js';
import { MemoryManager } from '../../elements/memories/MemoryManager.js';
import { EnsembleManager } from '../../elements/ensembles/EnsembleManager.js';
import { createElementManagerLookup, type ElementManagerLookup } from '../../elements/ElementManagerLookup.js';
import { ElementEventDispatcher } from '../../events/ElementEventDispatcher.js';
import {
  AnthropicToDollhouseConverter,
  DollhouseToAnthropicConverter,
} from '../../converters/index.js';
import type { IStorageLayerFactory } from '../../storage/IStorageLayerFactory.js';
import {
  AGENT_STATE_MAX_YAML_SIZE,
  FileAgentStateStore,
} from '../../storage/FileAgentStateStore.js';
import type { IAgentStateStore } from '../../storage/IAgentStateStore.js';
import type { ElementCRUDHandler } from '../../handlers/ElementCRUDHandler.js';
import type { DiContainerFacade } from '../DiContainerFacade.js';
import type { SessionContainerRegistry } from '../SessionContainerRegistry.js';
import type { DangerZoneBlocker } from '../../elements/agents/types.js';
import type { UserIdResolver } from '../../database/UserContext.js';

export type DatabaseMemoryManagerDepsFactory = (factory: IStorageLayerFactory, resolver: UserIdResolver) => ElementManagerDeps;

export class ElementManagerServiceRegistrar {
  public register(container: DiContainerFacade): void {
    container.register('ElementEventDispatcher', () => new ElementEventDispatcher(
      container.resolve('ContextTracker'),
      {
        activeDispatcherProvider: () =>
          container.resolve<SessionContainerRegistry>('SessionContainerRegistry')
            .getRegisteredSession()
            ?.resolve<ElementEventDispatcher>('SessionElementEventDispatcher'),
      },
    ));

    container.register('SessionElementEventDispatcher', () => container.resolve('ElementEventDispatcher'), { scope: 'session' });

    // PORTFOLIO & MANAGERS
    container.register<DefinitionAdmission>('DefinitionAdmission', () => async (type, content, reference, attempt = {}, stored = false) => {
      if (type === ElementType.MEMORY && container.hasRegistration('DatabaseTenantMemoryRegistry')) {
        const reader = new MemoryDefinitionReader({
          validationRegistry: container.resolve('ValidationRegistry'),
          serializationService: container.resolve('SerializationService'),
          metadataService: container.resolve('MetadataService'),
        });
        return assertDefinitionReadable(reader, content, reference, attempt, stored);
      }
      const manager = container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type as ElementType);
      return manager.assertDefinitionReadable(content, reference, attempt, stored);
    });

    container.register('PortfolioManager', () => {
      // Phase 4.5 follow-up: inject PathService + ContextTracker so
      // getElementDir(type) routes through the per-user resolver when a
      // session context is active. Flat-layout resolvers return the
      // shared base path (byte-identical to legacy behavior). Without
      // these injections — e.g. in standalone CLI / test harnesses that
      // skip PathService registration — PortfolioManager falls back to
      // the legacy flat path.
      const hasPathService = container.hasRegistration('PathService');
      const pathService = hasPathService
        ? container.resolve<import('../../paths/PathService.js').PathService>('PathService')
        : undefined;
      const config = hasPathService
        ? { baseDir: pathService!.resolveDataDir('portfolio-root') }
        : undefined;
      const contextTracker = container.hasRegistration('ContextTracker')
        ? container.resolve<import('../../security/encryption/ContextTracker.js').ContextTracker>('ContextTracker')
        : null;
      return new PortfolioManager(
        container.resolve('FileOperationsService'),
        config,
        { pathService, contextTracker, admitDefinition: container.resolve('DefinitionAdmission') },
      );
    });

    container.register('PersonaImporter', () => {
      const portfolioManager = container.resolve<PortfolioManager>('PortfolioManager');
      const personasDir = portfolioManager.getElementDir(ElementType.PERSONA);
      // This is a bit of a hack to break the circular dependency. We resolve PersonaManager inside the provider function.
      const currentUserProvider = () => container.resolve<PersonaManager>('PersonaManager').getCurrentUserForAttribution();
      return new PersonaImporter(
        personasDir,
        currentUserProvider,
        undefined,
        container.resolve('FileOperationsService')
      );
    });

    const resolveActiveOrRoot = <T>(serviceName: string): T => {
      const registry = container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
      const activeContainer = registry.getActiveContainer();
      return (activeContainer ?? container).resolve<T>(serviceName);
    };
    const dangerZoneEnforcerProxy: DangerZoneBlocker = {
      block: (...args) => resolveActiveOrRoot<DangerZoneBlocker>('DangerZoneEnforcer').block(...args),
    };
    const agentStateStoreProxy: IAgentStateStore = {
      load: (key, options) => resolveActiveOrRoot<IAgentStateStore>('AgentStateStore').load(key, options),
      reclaimOrphaned: (key, options) =>
        resolveActiveOrRoot<IAgentStateStore>('AgentStateStore').reclaimOrphaned(key, options),
      save: (key, state, expectedVersion, options) =>
        resolveActiveOrRoot<IAgentStateStore>('AgentStateStore').save(key, state, expectedVersion, options),
      delete: (key) => resolveActiveOrRoot<IAgentStateStore>('AgentStateStore').delete(key),
    };
    const verificationStoreProxy = {
      set: (id: string, challenge: { code: string; expiresAt: number; reason: string }) =>
        resolveActiveOrRoot<{ set: (id: string, challenge: { code: string; expiresAt: number; reason: string }) => void }>('ChallengeStore')
          .set(id, challenge),
    };
    const backupServiceProvider = () => resolveActiveOrRoot<BackupService>('BackupService');

    container.register('PersonaManager', () => new PersonaManager({
      activationMetricsTracker: container.resolve('ActivationMetricsTracker'),
      portfolioManager: container.resolve('PortfolioManager'),
      indicatorConfig: container.resolve('IndicatorConfig'),
      fileLockManager: container.resolve('FileLockManager'),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService: container.resolve('MetadataService'),
      eventDispatcher: container.resolve('ElementEventDispatcher'),
      personaImporter: container.resolve('PersonaImporter'),
      notifier: container.resolve('StateChangeNotifier'),
      contextTracker: container.resolve('ContextTracker'),
      activationRegistry: container.resolve('SessionActivationRegistry'),
      fileWatchService: container.resolve('FileWatchService'),
      memoryBudget: container.resolve('CacheMemoryBudget'),
      backupServiceProvider,
      storageLayerFactory: container.resolve<IStorageLayerFactory>('StorageLayerFactory'),
      getCurrentUserId: container.hasRegistration('UserIdResolver') ? container.resolve('UserIdResolver') : undefined,
      publicElementDiscovery: container.hasRegistration('PublicElementDiscovery') ? container.resolve('PublicElementDiscovery') : undefined,
    }));

    container.register('InitializationService', () => new InitializationService(
      container.resolve('PersonaManager')
    ));

    container.register('PersonaIndicatorService', () => new PersonaIndicatorService(
      container.resolve('PersonaManager'),
      container.resolve('IndicatorConfig'),
      container.resolve('StateChangeNotifier'),
      container.resolve('SessionElementEventDispatcher')
    ));

    container.register('MigrationManager', () => new MigrationManager(
      container.resolve('PortfolioManager'),
      container.resolve('FileLockManager'),
      container.resolve('FileOperationsService'),
      container.resolve('ElementManagerLookup'),
    ));

    // BACKUP SERVICE (Issue #659: Universal backup for all element types)
    container.register('BackupService', () => new BackupService(
      container.resolve('FileOperationsService'),
      {
        backupRootDir: path.join(container.resolve<PortfolioManager>('PortfolioManager').getBaseDir(), '.backups'),
        maxBackupsPerElement: getValidatedMaxBackupsPerElement(),
        enabled: STORAGE_LAYER_CONFIG.BACKUPS_ENABLED,
      }
    ), { scope: 'user' });

    container.register('ActivePolicyCollectorFactory', () => createActivePolicyCollector);

    // One type-to-manager lookup for every consumer that must ask the owning manager
    // (the installer's existence preflight). Managers resolve lazily so
    // the lookup never forces construction order. Memories under a tenant registry have
    // no unattributed root manager; a bound caller substitutes its operation's manager.
    container.register<ElementManagerLookup>('ElementManagerLookup', () => createElementManagerLookup({
      [ElementType.PERSONA]: () => container.resolve<BaseElementManager<any>>('PersonaManager'),
      [ElementType.SKILL]: () => container.resolve<BaseElementManager<any>>('SkillManager'),
      [ElementType.TEMPLATE]: () => container.resolve<BaseElementManager<any>>('TemplateManager'),
      [ElementType.AGENT]: () => container.resolve<BaseElementManager<any>>('AgentManager'),
      [ElementType.MEMORY]: () => {
        if (container.hasRegistration('DatabaseTenantMemoryRegistry')) throw new Error('Bound memory operation required');
        return container.resolve<BaseElementManager<any>>('MemoryManager');
      },
      [ElementType.ENSEMBLE]: () => container.resolve<BaseElementManager<any>>('EnsembleManager'),
    }));

    // POLICY EXPORT SERVICE (Issue #762: Export policies to bridge)
    container.register('PolicyExportService', () => new PolicyExportService({
      getActiveElementsForPolicy: async () => {
        const handler = container.resolve<ElementCRUDHandler>('ElementCRUDHandler');
        return handler.getActiveElementsForPolicyReport();
      },
      getServerVersion: () => PACKAGE_VERSION,
    }));

    // ELEMENT MANAGERS
    container.register('SkillManager', () => new SkillManager({
      activationMetricsTracker: container.resolve('ActivationMetricsTracker'),
      portfolioManager: container.resolve('PortfolioManager'),
      fileLockManager: container.resolve('FileLockManager'),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService: container.resolve('MetadataService'),
      fileWatchService: container.resolve('FileWatchService'),
      memoryBudget: container.resolve('CacheMemoryBudget'),
      backupServiceProvider,
      eventDispatcher: container.resolve('ElementEventDispatcher'),
      contextTracker: container.resolve('ContextTracker'),
      activationRegistry: container.resolve('SessionActivationRegistry'),
      storageLayerFactory: container.resolve<IStorageLayerFactory>('StorageLayerFactory'),
      getCurrentUserId: container.hasRegistration('UserIdResolver') ? container.resolve('UserIdResolver') : undefined,
      publicElementDiscovery: container.hasRegistration('PublicElementDiscovery') ? container.resolve('PublicElementDiscovery') : undefined,
    }));

    container.register('TemplateManager', () => new TemplateManager({
      portfolioManager: container.resolve('PortfolioManager'),
      fileLockManager: container.resolve('FileLockManager'),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService: container.resolve('MetadataService'),
      fileWatchService: container.resolve('FileWatchService'),
      memoryBudget: container.resolve('CacheMemoryBudget'),
      backupServiceProvider,
      eventDispatcher: container.resolve('ElementEventDispatcher'),
      storageLayerFactory: container.resolve<IStorageLayerFactory>('StorageLayerFactory'),
      getCurrentUserId: container.hasRegistration('UserIdResolver') ? container.resolve('UserIdResolver') : undefined,
      publicElementDiscovery: container.hasRegistration('PublicElementDiscovery') ? container.resolve('PublicElementDiscovery') : undefined,
    }));

    container.register('TemplateRenderer', () => new TemplateRenderer(container.resolve('TemplateManager')));

    container.register('AgentStateStore', () => {
      const portfolioManager = container.resolve<PortfolioManager>('PortfolioManager');
      return new FileAgentStateStore({
        stateDir: path.join(portfolioManager.getElementDir(ElementType.AGENT), '.state'),
        fileLockManager: container.resolve('FileLockManager'),
        fileOperations: container.resolve('FileOperationsService'),
        serializationService: container.resolve('SerializationService'),
        stateCache: new Map(),
        maxYamlSize: AGENT_STATE_MAX_YAML_SIZE,
      });
    }, { scope: 'user' });

    container.register('AgentManager', () => new AgentManager({
      ...(container.hasRegistration('DatabaseTenantMemoryRegistry')
        ? { memoryRegistry: container.resolve<DatabaseTenantMemoryRegistry>('DatabaseTenantMemoryRegistry') } : {}),
      portfolioManager: container.resolve('PortfolioManager'),
      fileLockManager: container.resolve('FileLockManager'),
      baseDir: container.resolve<PortfolioManager>('PortfolioManager').getBaseDir(),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService: container.resolve('MetadataService'),
      fileWatchService: container.resolve('FileWatchService'),
      memoryBudget: container.resolve('CacheMemoryBudget'),
      backupServiceProvider,
      eventDispatcher: container.resolve('ElementEventDispatcher'),
      contextTracker: container.resolve('ContextTracker'),
      activationRegistry: container.resolve('SessionActivationRegistry'),
      // Issue #1948: Instance-injected dependencies (replaces static resolvers)
      elementManagerResolver: (name: string) => container.resolve(name) as import('../../elements/agents/AgentManager.js').ResolvedElementManager,
      dangerZoneEnforcer: dangerZoneEnforcerProxy,
      verificationStore: verificationStoreProxy,
      stateStore: agentStateStoreProxy,
      storageLayerFactory: container.resolve<IStorageLayerFactory>('StorageLayerFactory'),
      getCurrentUserId: container.hasRegistration('UserIdResolver') ? container.resolve('UserIdResolver') : undefined,
      publicElementDiscovery: container.hasRegistration('PublicElementDiscovery') ? container.resolve('PublicElementDiscovery') : undefined,
    }));

    const memoryDeps = (factory: IStorageLayerFactory, resolver: UserIdResolver | undefined,
      filesystemWatcher: boolean): ElementManagerDeps => ({
        portfolioManager: container.resolve('PortfolioManager'),
        fileLockManager: container.resolve('FileLockManager'),
        fileOperationsService: container.resolve('FileOperationsService'),
        validationRegistry: container.resolve('ValidationRegistry'),
        serializationService: container.resolve('SerializationService'),
        metadataService: container.resolve('MetadataService'),
        memoryRetentionPolicyService: container.resolve('RetentionPolicyService'),
        memoryUpgradeLifecycle: container.resolve('MemoryUpgradeLifecycle'),
        fileWatchService: filesystemWatcher ? container.resolve('FileWatchService') : undefined,
        memoryBudget: container.resolve('CacheMemoryBudget'),
        backupServiceProvider,
        eventDispatcher: container.resolve('ElementEventDispatcher'),
        contextTracker: container.resolve('ContextTracker'),
        activationRegistry: container.resolve('SessionActivationRegistry'),
        storageLayerFactory: factory,
        getCurrentUserId: resolver,
        publicElementDiscovery: container.hasRegistration('PublicElementDiscovery') ? container.resolve('PublicElementDiscovery') : undefined,
      });
    container.register<DatabaseMemoryManagerDepsFactory>('DatabaseMemoryManagerDepsFactory', () =>
      (factory, resolver) => memoryDeps(factory, resolver, false));
    container.register('MemoryManager', () => {
      if (container.hasRegistration('DatabaseTenantMemoryRegistry')) {
        throw new Error('Configured database memory requires a trusted tenant operation');
      }
      const deps = memoryDeps(container.resolve<IStorageLayerFactory>('StorageLayerFactory'),
        container.hasRegistration('UserIdResolver') ? container.resolve<UserIdResolver>('UserIdResolver') : undefined, true);
      // Fixed-manager composition remains available only outside the configured
      // tenant registry; attributed database callers use its selected manager.
      if (container.hasRegistration('AdmittedDatabaseMemoryManagerFactory')) {
        return container.resolve<AdmittedDatabaseMemoryManagerFactory>('AdmittedDatabaseMemoryManagerFactory')(deps);
      }
      return new MemoryManager(deps);
    });

    container.register('EnsembleManager', () => new EnsembleManager({
      activationMetricsTracker: container.resolve('ActivationMetricsTracker'),
      portfolioManager: container.resolve('PortfolioManager'),
      fileLockManager: container.resolve('FileLockManager'),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService: container.resolve('MetadataService'),
      fileWatchService: container.resolve('FileWatchService'),
      memoryBudget: container.resolve('CacheMemoryBudget'),
      backupServiceProvider,
      eventDispatcher: container.resolve('ElementEventDispatcher'),
      contextTracker: container.resolve('ContextTracker'),
      activationRegistry: container.resolve('SessionActivationRegistry'),
      storageLayerFactory: container.resolve<IStorageLayerFactory>('StorageLayerFactory'),
      getCurrentUserId: container.hasRegistration('UserIdResolver') ? container.resolve('UserIdResolver') : undefined,
      publicElementDiscovery: container.hasRegistration('PublicElementDiscovery') ? container.resolve('PublicElementDiscovery') : undefined,
    }));

    // CONVERTERS
    container.register('AnthropicToDollhouseConverter', () => new AnthropicToDollhouseConverter());
    container.register('DollhouseToAnthropicConverter', () => new DollhouseToAnthropicConverter());
  }
}
