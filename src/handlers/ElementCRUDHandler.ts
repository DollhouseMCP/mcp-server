import {withMemoryManager, type ElementManagerLookup} from '../elements/ElementManagerLookup.js';
import { ElementRequestValidationError } from '../services/validation/ElementRequestValidationError.js';
import type { PolicyReport, PolicyReadFailure } from '../services/policy/PolicyReport.js';
import type { CollectionReport } from '../elements/base/CollectionReport.js';
import { ElementIndeterminateError, ElementReadError, clientReadFailureReason, type ElementReadFailure } from '../elements/base/ElementReadError.js';
import { PolicyUnavailableError } from '../services/policy/PolicyUnavailableError.js';
import { ValidationError } from '../security/errors.js';
/**
 * ElementCRUDHandler - Handles all generic element CRUD operations
 *
 * Provides create, edit, validate, and delete operations for all element types
 * (personas, skills, templates, agents, memories).
 *
 * Uses dependency injection for all services:
 * - InitializationService for setup tasks
 * - PersonaIndicatorService for persona indicator formatting
 * - Element managers (SkillManager, TemplateManager, AgentManager, MemoryManager)
 * - PersonaManager for persona operations
 * - PortfolioManager for portfolio operations
 *
 * FIX: DMCP-SEC-006 - Security audit suppression
 * This handler delegates all operations to specialized element managers.
 * Audit logging happens in the element managers themselves.
 * @security-audit-suppress DMCP-SEC-006
 */

import {
  createActivePolicyCollector, normalizeLookupValue,
  toPolicyElementType, policyElementKey, mapPolicyLookups,
  type ActivePolicyCollector, type ActivePolicyCollectorFactory,
  type PolicyElement, type PolicyMemberElement, type IndexedPolicyManagers,
} from '../services/policy/ActivePolicyCollector.js';
import { InstructionRecovery, type InstructionOptions } from './strategies/InstructionRecovery.js';
import { ActivationLookupError } from './strategies/ActivationLookupError.js';
import { ActivationRecoveryError } from './mcp-aql/policies/ActivationRecovery.js';
import { atDeletionCommit, currentDeletedActivations, recordedActivation, type DeletionCleanup, captureDeletedActivations, findStoredActivation, type DeletionTarget } from './element-crud/deletionActivation.js';
import { ElementType, PortfolioManager } from '../portfolio/PortfolioManager.js';
import os from 'node:os';
import path from 'node:path';
import { SkillManager } from '../elements/skills/index.js';
import { TemplateManager } from '../elements/templates/TemplateManager.js';
import { TemplateRenderer } from '../utils/TemplateRenderer.js';
import { AgentManager, type AgentMemoryOperationBinding } from '../elements/agents/AgentManager.js';
import { MemoryManager } from '../elements/memories/MemoryManager.js';
import { TenantMemoryOperationProvider, type BoundMemoryOperation } from '../storage/TenantMemoryOperationProvider.js';
import { EnsembleManager } from '../elements/ensembles/EnsembleManager.js';
import { logger } from '../utils/logger.js';
import { ElementNotFoundError } from '../utils/ErrorHandler.js';
import { createElement as createElementCommand } from './element-crud/createElement.js';
import { deleteElement as deleteElementCommand } from './element-crud/deleteElement.js';
import { editElement as editElementCommand } from './element-crud/editElement.js';
import { upgradeElement as upgradeElementCommand } from './element-crud/upgradeElement.js';
import { listElements as listElementsCommand } from './element-crud/listElements.js';
import { sanitizeMetadata as sanitizeMetadataRecord } from './element-crud/helpers.js';
import { validateElement as validateElementCommand } from './element-crud/validateElement.js';
import { ElementCrudContext } from './element-crud/types.js';
import { InitializationService } from '../services/InitializationService.js';
import { PersonaIndicatorService } from '../services/PersonaIndicatorService.js';
import { PersonaManager } from '../persona/PersonaManager.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { ELEMENT_TYPE_MAP, toSingularLabel, normalizeElementType, normalizeElementTypeLenient } from '../utils/elementTypeNormalization.js';
import type { IFileOperationsService } from '../services/FileOperationsService.js';
import type { ElementActivationStrategy, MCPResponse } from './strategies/index.js';
import {
  TemplateActivationStrategy,
  SkillActivationStrategy,
  AgentActivationStrategy,
  MemoryActivationStrategy,
  PersonaActivationStrategy,
  EnsembleActivationStrategy
} from './strategies/index.js';
import { ElementQueryService } from '../services/query/ElementQueryService.js';
import { ValidationRegistry } from '../services/validation/ValidationRegistry.js';
import type { IActivationStateStore, PersistedActivation, PersistedActivationStateSnapshot } from '../state/IActivationStateStore.js';
import type { BackupService } from '../services/BackupService.js';
import type { PolicyExportService } from '../services/PolicyExportService.js';
import type { SessionActivationRegistry } from '../state/SessionActivationState.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
import type { ActivationMetricsTracker } from '../metrics/ActivationMetricsTracker.js';
import type { BaseElementManager } from '../elements/base/BaseElementManager.js';
import { formatUnavailableElementError, formatUnreadableElementError } from './element-crud/responseFormatter.js';
import {
  findConfirmAdvisoryElements,
  findConfirmDenyingElement,
  getGatekeeperDiagnostics,
} from './mcp-aql/policies/ElementPolicies.js';

type DeadlockReliefElement = {
  type: string;
  name: string;
  activationIdentifier?: string;
};

export interface ElementCRUDHandlerOptions {
  readonly managerLookup: ElementManagerLookup;
  readonly policyCollectorFactory?: ActivePolicyCollectorFactory;
  readonly activationStore?: IActivationStateStore;
  readonly backupService?: BackupService;
  readonly policyExportService?: PolicyExportService;
  readonly activationRegistry?: SessionActivationRegistry;
  readonly contextTracker?: ContextTracker;
  readonly memoryProvider?: TenantMemoryOperationProvider;
  readonly forkOnEditStrategy?: import('../collection/shared-pool/ForkOnEditStrategy.js').ForkOnEditStrategy;
}

export class ElementCRUDHandler {
  private readonly managerLookup: ElementManagerLookup;
  private readonly policyCollector: ActivePolicyCollector;
  private readonly policyCollectorFactory: ActivePolicyCollectorFactory;
  private readonly strategies: Map<string, ElementActivationStrategy>;
  private activePolicySnapshots = new Map<string, Promise<PolicyElement[]>>();
  private activePolicyReports = new Map<string, Promise<PolicyReport<PolicyElement>>>();
  private readonly tenantPolicySnapshots = new WeakMap<MemoryManager, Map<string, Promise<PolicyElement[]>>>();
  private readonly tenantPolicyReports = new WeakMap<MemoryManager, Map<string, Promise<PolicyReport<PolicyElement>>>>();
  private readonly memoryProvider?: TenantMemoryOperationProvider;
  private readonly forkOnEditStrategy?: import('../collection/shared-pool/ForkOnEditStrategy.js').ForkOnEditStrategy;
  private operationCheck?: () => void;
  private readonly activationStore?: IActivationStateStore;
  private readonly backupService?: BackupService;
  private readonly policyExportService?: PolicyExportService;
  private readonly activationRegistry?: SessionActivationRegistry;
  private readonly contextTracker?: ContextTracker;

  private get memoryManager(): MemoryManager {
    this.operationCheck?.();
    if (this.memoryProvider || !this.fixedMemoryManager) throw new Error('Bound memory operation required');
    return this.fixedMemoryManager;
  }

  constructor(
    private readonly skillManager: SkillManager,
    private readonly templateManager: TemplateManager,
    private readonly templateRenderer: TemplateRenderer,
    private readonly agentManager: AgentManager,
    private readonly fixedMemoryManager: MemoryManager | undefined,
    private readonly ensembleManager: EnsembleManager,
    private readonly personaManager: PersonaManager,
    private readonly portfolioManager: PortfolioManager,
    private readonly initService: InitializationService,
    private readonly indicatorService: PersonaIndicatorService,
    private readonly fileOperations: IFileOperationsService,
    private readonly elementQueryService: ElementQueryService,
    private readonly validationRegistry: ValidationRegistry,
    private readonly activationMetricsTracker: ActivationMetricsTracker,
    options: ElementCRUDHandlerOptions,
  ) {
    this.managerLookup = withMemoryManager(options.managerLookup, () => this.memoryManager);
    this.policyCollectorFactory = options.policyCollectorFactory ?? createActivePolicyCollector;
    this.policyCollector = this.policyCollectorFactory({
      personaManager, skillManager, agentManager, ensembleManager,
      getManagerForType: type => this.getManagerForType(type),
      ensureInitialized: () => this.ensureInitialized(),
    });
    this.activationStore = options.activationStore;
    this.backupService = options.backupService;
    this.policyExportService = options.policyExportService;
    this.activationRegistry = options.activationRegistry;
    this.contextTracker = options.contextTracker;
    this.forkOnEditStrategy = options.forkOnEditStrategy;
    if ('memoryProvider' in options) {
      if (!(options.memoryProvider instanceof TenantMemoryOperationProvider)) {
        throw new TypeError('Actual trusted memory provider required');
      }
      options.memoryProvider.assertContextTracker(options.contextTracker);
      this.memoryProvider = options.memoryProvider;
    }
    if (!fixedMemoryManager && !this.memoryProvider) throw new Error('Memory manager or trusted provider required');
    // Composed handlers never construct memory strategies from a cached root manager.
    // Bound per-invocation handlers install them using the selected actual manager.
    // Initialize strategy map with all element type strategies
    this.strategies = new Map<string, ElementActivationStrategy>([
      [ElementType.PERSONA, new PersonaActivationStrategy(personaManager, indicatorService)],
      [ElementType.SKILL, new SkillActivationStrategy(skillManager)],
      [ElementType.TEMPLATE, new TemplateActivationStrategy(templateManager)],
      [ElementType.AGENT, new AgentActivationStrategy(agentManager)]
    ]);
    if (fixedMemoryManager && !this.memoryProvider) {
      this.strategies.set(ElementType.MEMORY, new MemoryActivationStrategy(fixedMemoryManager));
      this.strategies.set(ElementType.ENSEMBLE, new EnsembleActivationStrategy(
        ensembleManager, this.managerLookup));
    }
  }

  private agentMemoryBinding?: AgentMemoryOperationBinding;

  private requireAgentMemoryComposition(): AgentMemoryOperationBinding | undefined {
    // A bound handler must retain the exact authentic operation for nested agent reads.
    if (this.memoryProvider || this.operationCheck && !this.agentMemoryBinding) {
      throw new Error('Tenant-bound agent memory composition is required');
    }
    this.operationCheck?.();
    return this.agentMemoryBinding;
  }

  private async bindMemoryOperation(): Promise<ElementCRUDHandler> {
    if (!this.memoryProvider) throw new Error('Trusted memory provider required');
    const capture = this.memoryProvider.capture();
    const operation = await this.memoryProvider.resolve(capture);
    return this.bindCapturedMemoryOperation(this.memoryProvider, operation);
  }

  /** Internal same-provider caller composition. Never accepts a structural manager or reselects. */
  bindCapturedMemoryOperation(provider: TenantMemoryOperationProvider, operation: BoundMemoryOperation): ElementCRUDHandler {
    if (provider !== this.memoryProvider) throw new Error('Memory caller provider binding mismatch');
    provider.assertOperation(operation);
    const bound = new ElementCRUDHandler(this.skillManager, this.templateManager, this.templateRenderer,
      this.agentManager, operation.manager, this.ensembleManager, this.personaManager,
      this.portfolioManager, this.initService, this.indicatorService, this.fileOperations,
      this.elementQueryService, this.validationRegistry, this.activationMetricsTracker, {
        managerLookup: this.managerLookup,
        policyCollectorFactory: this.policyCollectorFactory,
        activationStore: this.activationStore,
        backupService: this.backupService,
        policyExportService: this.policyExportService,
        activationRegistry: this.activationRegistry,
        contextTracker: this.contextTracker,
        forkOnEditStrategy: this.forkOnEditStrategy
      });
    bound.operationCheck = operation.assertCurrent;
    bound.agentMemoryBinding = Object.freeze({provider,operation});
    let snapshots = this.tenantPolicySnapshots.get(operation.manager);
    if (!snapshots) {
      snapshots = new Map(); this.tenantPolicySnapshots.set(operation.manager, snapshots);
    }
    bound.activePolicySnapshots = snapshots;
    let reports = this.tenantPolicyReports.get(operation.manager);
    if (!reports) {
      reports = new Map(); this.tenantPolicyReports.set(operation.manager, reports);
    }
    bound.activePolicyReports = reports;
    return bound;
  }

  /**
   * Resolve the current session's ActivationStore for persistence.
   * Falls back to the singleton activationStore when no registry is available.
   * Issue #1946: Per-session activation persistence.
   */
  private getSessionActivationStore(): IActivationStateStore | undefined {
    this.operationCheck?.();
    if (this.activationRegistry && this.contextTracker) {
      const sessionId = this.contextTracker.getSessionContext()?.sessionId
        ?? this.activationRegistry.getDefaultSessionId();
      const state = this.activationRegistry.get(sessionId);
      if (state?.activationStore) return state.activationStore;
    }
    // Fallback: singleton store (backward compat for tests, stdio without registry)
    return this.activationStore;
  }

  private async ensureInitialized(): Promise<void> {
    this.operationCheck?.();
    await this.initService.ensureInitialized();
  }

  private getPersonaIndicator(): string {
    return this.indicatorService.getPersonaIndicator();
  }

  private getContext(): ElementCrudContext {
    this.operationCheck?.();
    return {
      ensureInitialized: () => this.ensureInitialized(),
      prepareElementDeletion: (type, name, filename, target) => this.prepareDeletedActivation(type, name, filename, target),
      getPersonaIndicator: () => this.getPersonaIndicator(),
      skillManager: this.skillManager,
      templateManager: this.templateManager,
      templateRenderer: this.templateRenderer,
      agentManager: this.agentManager,
      memoryManager: this.memoryManager,
      ensembleManager: this.ensembleManager,
      portfolioManager: this.portfolioManager,
      personaManager: this.personaManager,
      fileOperations: this.fileOperations,
      elementQueryService: this.elementQueryService,
      validationRegistry: this.validationRegistry,
      backupService: this.backupService,
      forkOnEditStrategy: this.forkOnEditStrategy,
      getManagerForType: type => this.getManagerForType(type),
    };
  }

  /**
   * Sanitize metadata object to prevent prototype pollution
   * Helper method extracted from index.ts:390-410
   */
  private sanitizeMetadata(metadata: Record<string, any>): Record<string, any> {
    return sanitizeMetadataRecord(metadata);
  }

  private hasGatekeeperPolicy(metadata: Record<string, unknown> | undefined): boolean {
    return Boolean(metadata?.['gatekeeper'] || getGatekeeperDiagnostics(metadata));
  }

  private getPolicySnapshotScope(): string {
    this.operationCheck?.();
    return this.contextTracker?.getSessionContext()?.sessionId
      ?? this.getSessionActivationStore()?.getSessionId()
      ?? 'default';
  }

  private invalidateActivePolicySnapshot(): void {
    const scope = this.getPolicySnapshotScope();
    this.activePolicySnapshots.delete(scope);
    this.activePolicyReports.delete(scope);
  }

  /**
   * Create a new element
   * Extracted from index.ts:1492-1631 (140 lines - exact copy)
   */
  async createElement(args: {name: string; type: string; description: string; content?: string; instructions?: string; metadata?: Record<string, any>}, errorFormat: 'text' | 'typed' = 'text') {
    try {
      if (!this.memoryProvider) {
        this.operationCheck?.();
        return await this.performCreateElement(args);
      }
      const bound = await this.bindMemoryOperation();
      const result = await bound.performCreateElement(args);
      bound.operationCheck?.();
      return result;
    } catch (error) {
      return this.requestRefusal(error, errorFormat, 'Create');
    }
  }

  private requestRefusal(error: unknown, errorFormat: 'text' | 'typed', operation: string) {
    if (!(error instanceof ElementRequestValidationError) || errorFormat === 'typed') throw error;
    return {isError: true, structuredContent: {success: false, code: error.code, issues: error.issues},
      content: [{type: 'text' as const, text: `❌ ${operation} refused: ${error.message}`}],
    };
  }

  private async performCreateElement(args: {name: string; type: string; description: string; content?: string; instructions?: string; metadata?: Record<string, any>}) {
    return createElementCommand(this.getContext(), args);
  }

  /**
   * Edit an existing element using GraphQL-aligned nested input objects.
   *
   * @example
   * await handler.editElement({
   *   name: 'my-skill',
   *   type: 'skills',
   *   input: {
   *     description: 'Updated',
   *     metadata: { triggers: ['code'] }
   *   }
   * });
   */
  async editElement(args: {name: string; type: string; input: Record<string, unknown>}, errorFormat: 'text' | 'typed' = 'text') {
    try {
      if (!this.memoryProvider) {
        this.operationCheck?.();
        return await this.performEditElement(args);
      }
      const bound = await this.bindMemoryOperation();
      const result = await bound.performEditElement(args);
      bound.operationCheck?.();
      return result;
    } catch (error) {
      return this.requestRefusal(error, errorFormat, 'Edit');
    }
  }

  private async performEditElement(args: {name: string; type: string; input: Record<string, unknown>}) {
    return editElementCommand(this.getContext(), args);
  }

  /**
   * Upgrade element from v1 single-body to v2 dual-field format (instructions + content)
   */
  async upgradeElement(args: {name: string; type: string; dry_run?: boolean; instructions_override?: string; content_override?: string}, errorFormat: 'text' | 'typed' = 'text') {
    try {
      if (!this.memoryProvider) {
        this.operationCheck?.();
        return await this.performUpgradeElement(args);
      }
      const bound = await this.bindMemoryOperation();
      const result = await bound.performUpgradeElement(args);
      bound.operationCheck?.();
      return result;
    } catch (error) {
      return this.requestRefusal(error, errorFormat, 'Upgrade');
    }
  }

  private async performUpgradeElement(args: {name: string; type: string; dry_run?: boolean; instructions_override?: string; content_override?: string}) {
    return upgradeElementCommand(this.getContext(), args);
  }

  /**
   * Validate an element
   * Extracted from index.ts:1941-2054 (114 lines - exact copy)
   */
  async validateElement(args: {name: string; type: string; strict?: boolean}) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performValidateElement(args);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performValidateElement(args);
    bound.operationCheck?.();
    return result;
  }

  private async performValidateElement(args: {name: string; type: string; strict?: boolean}) {
    return validateElementCommand(this.getContext(), args);
  }

  /**
   * Delete an element
   * Extracted from index.ts:2056-2310 (255 lines - exact copy, split for readability)
   */
  async deleteElement(args: {name: string; type: string; deleteData?: boolean}) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performDeleteElement(args);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performDeleteElement(args);
    bound.operationCheck?.();
    return result;
  }

  private async performDeleteElement(args: {name: string; type: string; deleteData?: boolean}) {
    return deleteElementCommand(this.getContext(), args);
  }

  public normalizeElementType(type: string | undefined | null): string {
    return normalizeElementTypeLenient(type);
  }

  async listElements(type: string, options?: import('../services/query/types.js').QueryOptions) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performListElements(type, options);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performListElements(type, options);
    bound.operationCheck?.();
    return result;
  }

  private async performListElements(type: string, options?: import('../services/query/types.js').QueryOptions) {
    return listElementsCommand(this.getContext(), type, options);
  }

  /**
   * Get raw elements array for a given type.
   * Unlike listElements which returns MCPResponse format, this returns raw element objects.
   *
   * @param type - Element type (persona, skill, template, agent, memory, ensemble)
   * @returns Array of raw element objects
   */
  async getElements(type: string): Promise<CollectionReport<unknown>> {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performGetElements(type);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performGetElements(type);
    bound.operationCheck?.();
    return result;
  }

  private async performGetElements(type: string): Promise<CollectionReport<unknown>> {
    await this.ensureInitialized();
    const normalizedType = this.normalizeElementType(type);

    switch (normalizedType) {
      case ElementType.PERSONA:
        return this.personaManager.listReport();
      case ElementType.SKILL:
        return this.skillManager.listReport();
      case ElementType.TEMPLATE:
        return this.templateManager.listReport();
      case ElementType.AGENT:
        return this.agentManager.listReport();
      case ElementType.MEMORY:
        return this.memoryManager.listReport();
      case ElementType.ENSEMBLE:
        return this.ensembleManager.listReport();
      default:
        throw new Error(`Unknown element type: ${type}`);
    }
  }

  async activateElement(name: string, type: string, context?: Record<string, any>, instructions?: InstructionOptions) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performActivateElement(name, type, context, instructions);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performActivateElement(name, type, context, instructions);
    bound.operationCheck?.();
    return result;
  }

  private async performActivateElement(name: string, type: string, context?: Record<string, any>, instructions?: InstructionOptions) {
    try {
      // FIX: DMCP-SEC-006 - Add security audit logging for element activation
      SecurityMonitor.logSecurityEvent({
        type: 'ELEMENT_ACTIVATED',
        severity: 'LOW',
        source: 'ElementCRUDHandler.activateElement',
        details: `Element activation requested: ${type}/${name}`,
        additionalData: { elementType: type, elementName: name, contextProvided: !!context }
      });

      const normalizedType = this.normalizeElementType(type);
      const strategy = this.strategies.get(normalizedType);

      if (!strategy) {
        return {
          content: [{
            type: "text",
            text: `❌ Unknown element type '${type}'`
          }]
        };
      }

      const result = await strategy.activate(name, context, instructions);
      this.invalidateActivePolicySnapshot();

      // Issue #598, #1946: Persist activation state for session restore (per-session)
      const sessionStore = this.getSessionActivationStore();
      if (sessionStore && result.activationRecord) {
        sessionStore.recordActivation(
          normalizedType,
          result.activationRecord.name,
          result.activationRecord.filename,
          result.activationRecord.identity,
        );
      }

      if (result.activationTarget) {
        this.getManagerForType(normalizedType)?.recordPendingActivation?.(
          result.activationTarget,
          result.activationRecord && recordedActivation(sessionStore?.getActivations(normalizedType) ?? [], result.activationRecord),
        );
      }

      // Issue #762: Export policies to bridge after activation
      this.policyExportService?.exportPolicies().catch(error => {
        logger.warn('Failed to export policies after element activation', { error });
      });

      return { content: result.content };
    } catch (error) {
      if (error instanceof ActivationRecoveryError) throw error;
      logger.error(`Failed to activate element:`, { type, name, error });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to activate ${type} '${name}': ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  async getActiveElements(type?: string, instructions?: InstructionOptions) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performGetActiveElements(type, instructions);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performGetActiveElements(type, instructions);
    bound.operationCheck?.();
    return result;
  }

  private async performGetActiveElements(type?: string, instructions?: InstructionOptions) {
    try {
      const filter = type?.trim() ? normalizeElementType(type) : undefined;
      if (filter === null || (filter && !this.strategies.has(filter))) {
        return { content: [{ type: 'text', text: `❌ Unknown element type '${type}'` }] };
      }

      if (instructions) {
        const recovery = new InstructionRecovery(this.managerLookup, this.ensembleManager, instructions);
        const templates = !filter || filter === ElementType.TEMPLATE
          ? this.getSessionActivationStore()?.getActivations(ElementType.TEMPLATE) ?? [] : [];
        const text = await recovery.active(filter, templates);
        return { content: [{ type: 'text', text }] };
      }

      // Issue #501: When type is omitted, aggregate active elements across all types
      if (!filter) return this.aggregateActiveElements();
      return await this.strategies.get(filter)!.getActiveElements();
    } catch (error) {
      logger.error(`Failed to get active elements:`, { type, error });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to get active ${type || 'all'}: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Get raw active elements for Gatekeeper policy evaluation.
   * Returns active personas, skills, and ensembles with their metadata
   * mapped to the shape expected by the Gatekeeper's ActiveElement interface.
   *
   * Issue #452: Provides active element context for enforce() policy checks.
   */
  async getActiveElementsForPolicy(
    options: { allowCoalescing?: boolean } = {},
  ): Promise<PolicyElement[]> {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performGetActiveElementsForPolicy(options);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performGetActiveElementsForPolicy(options);
    bound.operationCheck?.();
    return result;
  }

  private async performGetActiveElementsForPolicy(
    options: { allowCoalescing?: boolean } = {},
  ): Promise<PolicyElement[]> {
    // Enforcement reads cannot join work that may have started before an
    // external policy edit. Reporting callers may share overlapping snapshots.
    if (options.allowCoalescing === false) {
      return this.policyCollector.collectActiveElementsForPolicy({ freshAfterInFlight: true });
    }

    const scope = this.getPolicySnapshotScope();
    const existing = this.activePolicySnapshots.get(scope);
    if (existing) return existing;

    const snapshot = this.policyCollector.collectActiveElementsForPolicy();
    this.activePolicySnapshots.set(scope, snapshot);

    try {
      return await snapshot;
    } finally {
      if (this.activePolicySnapshots.get(scope) === snapshot) {
        this.activePolicySnapshots.delete(scope);
      }
    }
  }

  /**
   * The active-policy report. Enforcement and recovery read it fresh (the default); an advisory
   * caller such as the prescriptive digest may pass `allowCoalescing` and share an overlapping
   * report, as getActiveElementsForPolicy does.
   */
  async getActiveElementsForPolicyReport(options: { allowCoalescing?: boolean } = {}): Promise<PolicyReport<PolicyElement>> {
    const bound = this.memoryProvider ? await this.bindMemoryOperation() : this;
    bound.operationCheck?.();
    const report = options.allowCoalescing ? await bound.coalescedPolicyReport() : await bound.policyCollector.collectActiveElementsForReport();
    bound.operationCheck?.();
    return report;
  }

  private async coalescedPolicyReport(): Promise<PolicyReport<PolicyElement>> {
    const scope = this.getPolicySnapshotScope();
    const existing = this.activePolicyReports.get(scope);
    if (existing) return existing;
    // The digest is advisory: it joins an in-flight report, or takes the collection refresh for the
    // active elements and the ensemble members alike, evicting only what that refresh reports changed.
    const report = this.policyCollector.collectActiveElementsForReport({ freshness: 'advisory' });
    this.activePolicyReports.set(scope, report);
    try {
      return await report;
    } finally {
      if (this.activePolicyReports.get(scope) === report) this.activePolicyReports.delete(scope);
    }
  }

  async getPolicyElementsForReport(
    sessionId?: string,
    options: { allowCoalescing?: boolean } = {},
  ): Promise<PolicyReport<PolicyElement & { sessionIds?: string[] }>> {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performGetPolicyElementsForReport(sessionId, options);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performGetPolicyElementsForReport(sessionId, options);
    bound.operationCheck?.();
    return result;
  }

  private async performGetPolicyElementsForReport(
    sessionId?: string,
    options: { allowCoalescing?: boolean } = {},
  ): Promise<PolicyReport<PolicyElement & { sessionIds?: string[] }>> {
    const failures: PolicyReadFailure[] = [];
    let complete = true;
    const merged = new Map<string, {
      type: string;
      name: string;
      metadata: Record<string, unknown>;
      sessionIds: Set<string>;
    }>();

    const addElement = (
      element: PolicyElement,
      sessionIds: string[] = [],
    ): void => {
      if (!this.hasGatekeeperPolicy(element.metadata)) {
        return;
      }

      const key = policyElementKey(element.type, element.name, element.storageIdentity);
      const existing = merged.get(key);
      if (existing) {
        sessionIds.forEach(id => existing.sessionIds.add(id));
        return;
      }

      merged.set(key, {
        type: element.type,
        name: element.name,
        metadata: element.metadata,
        sessionIds: new Set(sessionIds),
      });
    };

    const currentSessionId = this.activationStore?.getSessionId();
    const includeCurrentSession = !sessionId || !currentSessionId || currentSessionId === sessionId;
    const indexOptions = options.allowCoalescing === false
      ? { freshAfterInFlight: true }
      : {};

    if (includeCurrentSession) {
      const current = await this.policyCollector.collectActiveElementsForReport(indexOptions);
      complete = current.complete;
      failures.push(...current.failures);
      for (const activeElement of current.items) {
        addElement(activeElement, currentSessionId ? [currentSessionId] : []);
      }
    }

    if (this.activationStore?.isEnabled()) {
      const persistedFailures: PolicyReadFailure[] = [];
      const persistedStates = await this.activationStore.listPersistedActivationStates(sessionId);
      const indexedManagers: IndexedPolicyManagers = new Map();
      const persistedLookups = new Map<string, Promise<PolicyElement | null>>();

      const findPersistedElement = (
        type: string,
        activation: PersistedActivation,
      ): Promise<PolicyElement | null> => {
        const normalizedType = this.normalizeElementType(type);
        const normalizedName = normalizeLookupValue(activation.name);
        const normalizedFilename = normalizeLookupValue(activation.filename);
        const normalizedIdentity = normalizeLookupValue(activation.identity?.value);
        const lookupKey = `${normalizedType}:${activation.identity?.kind ?? ''}:${normalizedIdentity}:${normalizedName}:${normalizedFilename}`;
        const existing = persistedLookups.get(lookupKey);
        if (existing) return existing;

        const lookup = this.policyCollector.getIndexedPolicyManager(normalizedType, indexedManagers, indexOptions)
          .then(async (manager) => {
            if (!manager) throw new PolicyUnavailableError('Policy manager is unavailable');

            let found = normalizedIdentity !== ''
              ? await manager.findByStorageIdentity(normalizedIdentity) as PolicyMemberElement | undefined
              : undefined;
            if (!found && normalizedName !== '') {
              found = await manager.findByName(normalizedName) as PolicyMemberElement | undefined;
            }
            if (!found && normalizedFilename !== '') {
              found = await manager.findByName(normalizedFilename) as PolicyMemberElement | undefined;
            }

            if (!found) throw new PolicyUnavailableError('Persisted policy definition is missing');
            if (!found.metadata || !this.hasGatekeeperPolicy(found.metadata)) {
              return null;
            }

            let foundStorageIdentity: string | undefined;
            if (normalizedType === ElementType.AGENT) {
              foundStorageIdentity = found.filePath;
            } else if (normalizedType === ElementType.PERSONA) {
              foundStorageIdentity = found.filename ?? found.filePath ?? normalizedFilename;
            }

            return {
              type: toPolicyElementType(normalizedType),
              name: (found.metadata['name'] as string) ?? activation.name,
              metadata: found.metadata,
              ...(foundStorageIdentity ? { storageIdentity: foundStorageIdentity } : {}),
            };
          });
        persistedLookups.set(lookupKey, lookup);
        return lookup;
      };

      const mergeNext = async (iterator: Iterator<PersistedActivationStateSnapshot>): Promise<void> => {
        const next = iterator.next();
        if (next.done) return;
        await this.mergePersistedPolicyState(next.value, addElement, findPersistedElement, persistedFailures);
        await mergeNext(iterator);
      };
      await mergeNext(persistedStates.values());
      complete &&= persistedFailures.length === 0;
      failures.push(...persistedFailures);
    }

    const items = Array.from(merged.values()).map((entry) => ({
      type: entry.type,
      name: entry.name,
      metadata: entry.metadata,
      ...(entry.sessionIds.size > 0
        ? { sessionIds: Array.from(entry.sessionIds).sort((a, b) => a.localeCompare(b)) }
        : {}),
    }));
    return { items, failures, complete };
  }

  async releaseDeadlock(): Promise<{
    sessionId?: string;
    activeBeforeReset: Array<{ type: string; name: string }>;
    deactivated: Array<{ type: string; name: string }>;
    failed: Array<{ type: string; name: string; error: string }>;
    persistedStateCleared: boolean;
    likelyDeadlockCause: {
      sandboxingElement?: { type: string; name: string };
      advisoryElements: Array<{ type: string; name: string }>;
    };
    snapshotFile?: string;
  }> {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performReleaseDeadlock();
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performReleaseDeadlock();
    bound.operationCheck?.();
    return result;
  }

  private async performReleaseDeadlock(): Promise<{
    sessionId?: string;
    activeBeforeReset: Array<{ type: string; name: string }>;
    deactivated: Array<{ type: string; name: string }>;
    failed: Array<{ type: string; name: string; error: string }>;
    persistedStateCleared: boolean;
    likelyDeadlockCause: {
      sandboxingElement?: { type: string; name: string };
      advisoryElements: Array<{ type: string; name: string }>;
    };
    snapshotFile?: string;
  }> {
    const failed: Array<{ type: string; name: string; error: string }> = [];
    const activeElementTargets = await this.collectActiveElementsForDeadlockRelief(failed);
    const activeElements = activeElementTargets.map(({ type, name }) => ({ type, name }));
    const policyReport = await this.policyCollector.collectActiveElementsForReport();
    const activePolicyElements = policyReport.items;
    failed.push(...policyReport.failures.map(failure => ({ type: failure.type, name: failure.reference ?? 'collection', error: failure.reason })));
    const sandboxingElement = findConfirmDenyingElement(activePolicyElements);
    const advisoryElements = findConfirmAdvisoryElements(activePolicyElements);
    const deactivated: Array<{ type: string; name: string }> = [];

    const deactivateNext = async (iterator: Iterator<DeadlockReliefElement>): Promise<void> => {
      const next = iterator.next();
      if (next.done) return;
      const element = next.value;
      const strategy = this.strategies.get(element.type);
      if (!strategy) {
        failed.push({
          type: element.type,
          name: element.name,
          error: `No activation strategy registered for type '${element.type}'`,
        });
        return deactivateNext(iterator);
      }

      try {
        await strategy.deactivate(element.activationIdentifier ?? element.name);
        deactivated.push({ type: element.type, name: element.name });
      } catch (error) {
        failed.push({
          type: element.type,
          name: element.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await deactivateNext(iterator);
    };
    await deactivateNext(activeElementTargets.values());

    const persistedStateCleared = Boolean(this.activationStore?.isEnabled());
    const snapshotFile = await this.writeDeadlockReliefSnapshot({
      sessionId: this.activationStore?.getSessionId(),
      activeBeforeReset: activeElements,
      deactivated,
      failed,
      likelyDeadlockCause: {
        ...(sandboxingElement ? { sandboxingElement } : {}),
        advisoryElements,
      },
      persistedStateCleared,
    });

    this.activationStore?.clearAll();
    this.invalidateActivePolicySnapshot();
    this.policyExportService?.exportPolicies().catch(error => {
      logger.warn('Failed to export policies after deadlock relief', { error });
    });

    const failureSummary = failed.length > 0 ? ` with ${failed.length} failure(s)` : '';

    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_DEACTIVATED',
      severity: failed.length > 0 ? 'MEDIUM' : 'LOW',
      source: 'ElementCRUDHandler.releaseDeadlock',
      details: `Deadlock relief deactivated ${deactivated.length} element(s)${failureSummary}`,
      additionalData: {
        sessionId: this.activationStore?.getSessionId(),
        activeBeforeReset: activeElements,
        deactivated,
        failed,
        persistedStateCleared,
        likelyDeadlockCause: {
          ...(sandboxingElement ? { sandboxingElement } : {}),
          advisoryElements,
        },
        snapshotFile,
      },
    });

    return {
      ...(this.activationStore?.getSessionId()
        ? { sessionId: this.activationStore.getSessionId() }
        : {}),
      activeBeforeReset: activeElements,
      deactivated,
      failed,
      persistedStateCleared,
      likelyDeadlockCause: {
        ...(sandboxingElement ? { sandboxingElement } : {}),
        advisoryElements,
      },
      ...(snapshotFile ? { snapshotFile } : {}),
    };
  }

  private async collectForDeadlockRelief<T>(type: ElementType, collect: () => Promise<CollectionReport<T>>,
    failures: Array<{ type: string; name: string; error: string }>): Promise<T[]> {
    try {
      const report = await collect();
      failures.push(...report.failures.map(failure => ({ type, name: failure.reference ?? 'collection', error: failure.error.message })));
      return report.items;
    } catch (error) {
      failures.push({ type, name: 'collection', error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  private async collectActiveElementsForDeadlockRelief(failures: Array<{ type: string; name: string; error: string }>): Promise<DeadlockReliefElement[]> {
    const activeElements: DeadlockReliefElement[] = [];

    const activePersonas = await this.collectForDeadlockRelief(ElementType.PERSONA, () => this.personaManager.getActiveReferenceReport(), failures);
    activeElements.push(...activePersonas.map((persona) => ({
      type: ElementType.PERSONA,
      name: persona.metadata.name,
    })));

    const activeSkills = await this.collectForDeadlockRelief(ElementType.SKILL, () => this.skillManager.getActiveReferenceReport(), failures);
    activeElements.push(...activeSkills.map((skill) => ({
      type: ElementType.SKILL,
      name: skill.metadata.name,
    })));

    const activeAgents = await this.collectForDeadlockRelief(ElementType.AGENT, () => this.agentManager.getActiveReferenceReport(), failures);
    activeElements.push(...activeAgents.map((agent) => {
      const activationIdentifier = this.agentManager.getActivationIdentity(agent)?.value;
      return {
        type: ElementType.AGENT,
        name: agent.metadata.name,
        ...(activationIdentifier ? { activationIdentifier } : {}),
      };
    }));

    const activeMemories = await this.collectForDeadlockRelief(ElementType.MEMORY, () => this.memoryManager.getActiveReferenceReport(), failures);
    activeElements.push(...activeMemories.map((memory) => ({
      type: ElementType.MEMORY,
      name: memory.metadata.name,
    })));

    const activeEnsembles = await this.collectForDeadlockRelief(ElementType.ENSEMBLE, () => this.ensembleManager.getActiveReferenceReport(), failures);
    activeElements.push(...activeEnsembles.map((ensemble) => ({
      type: ElementType.ENSEMBLE,
      name: ensemble.metadata.name,
    })));

    const seen = new Set<string>();
    return activeElements.filter((element) => {
      const key = `${element.type}:${element.activationIdentifier ?? element.name}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  private async writeDeadlockReliefSnapshot(snapshot: {
    sessionId?: string;
    activeBeforeReset: Array<{ type: string; name: string }>;
    deactivated: Array<{ type: string; name: string }>;
    failed: Array<{ type: string; name: string; error: string }>;
    likelyDeadlockCause: {
      sandboxingElement?: { type: string; name: string };
      advisoryElements: Array<{ type: string; name: string }>;
    };
    persistedStateCleared: boolean;
  }): Promise<string | undefined> {
    const snapshotDir = path.join(os.homedir(), '.dollhouse', 'state', 'deadlock-relief');
    const safeSessionId = (snapshot.sessionId ?? 'session')
      .replaceAll(/[^a-zA-Z0-9_-]/g, '-')
      .slice(0, 64);
    const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const snapshotFile = path.join(snapshotDir, `deadlock-relief-${safeSessionId}-${timestamp}.json`);

    try {
      await this.fileOperations.createDirectory(snapshotDir);
      await this.fileOperations.writeFile(
        snapshotFile,
        JSON.stringify({
          createdAt: new Date().toISOString(),
          ...snapshot,
        }, null, 2),
        { source: 'ElementCRUDHandler.releaseDeadlock' },
      );
      return snapshotFile;
    } catch (error) {
      logger.warn('Failed to write deadlock relief snapshot', {
        snapshotFile,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async mergePersistedPolicyState(
    state: PersistedActivationStateSnapshot,
    addElement: (element: { type: string; name: string; metadata: Record<string, unknown> }, sessionIds?: string[]) => void,
    findPersistedElement: (type: string, activation: PersistedActivation) => Promise<{ type: string; name: string; metadata: Record<string, unknown> } | null>,
    failures: PolicyReadFailure[],
  ): Promise<void> {
    const candidates: Array<{ type: string; activation: PersistedActivation }> = [];

    for (const [type, activations] of Object.entries(state.activations)) {
      for (const activation of activations ?? []) {
        candidates.push({ type, activation });
      }
    }

    const resolved = await mapPolicyLookups(candidates, async (candidate) => {
      try {
        return await findPersistedElement(candidate.type, candidate.activation);
      } catch (cause) {
        failures.push({ type: candidate.type, reference: candidate.activation.name,
          reason: clientReadFailureReason(cause), sessionIds: [state.sessionId] });
        return null;
      }
    });

    for (const found of resolved) {
      if (found) addElement(found, [state.sessionId]);
    }
  }

  async deactivateElement(name: string, type: string) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performDeactivateElement(name, type);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performDeactivateElement(name, type);
    bound.operationCheck?.();
    return result;
  }

  private async performDeactivateElement(name: string, type: string) {
    try {
      SecurityMonitor.logSecurityEvent({
        type: 'ELEMENT_DEACTIVATED',
        severity: 'LOW',
        source: 'ElementCRUDHandler.deactivateElement',
        details: `Element deactivation requested: ${type}/${name}`,
        additionalData: { elementType: type, elementName: name }
      });

      const normalizedType = this.normalizeElementType(type);
      const strategy = this.strategies.get(normalizedType);

      if (!strategy) {
        return {
          content: [{
            type: "text",
            text: `❌ Unknown element type '${type}'`
          }]
        };
      }

      const result = await this.deactivateOrClearStoredReference(strategy, name, normalizedType);
      this.invalidateActivePolicySnapshot();

      // Issue #598, #1946: Persist deactivation state for session restore (per-session)
      const sessionStore = this.getSessionActivationStore();
      if (sessionStore) {
        sessionStore.recordDeactivation(
          normalizedType,
          result.activationRecord?.name ?? name,
          result.activationRecord?.filename,
          result.activationRecord?.identity,
        );
        this.activationMetricsTracker.forget(
          toSingularLabel(ELEMENT_TYPE_MAP[normalizedType]), result.activationRecord?.filename ?? result.activationRecord?.name ?? name,
        );
      }

      // Issue #762: Export policies to bridge after deactivation
      this.policyExportService?.exportPolicies().catch(error => {
        logger.warn('Failed to export policies after element deactivation', { error });
      });

      return { content: result.content };
    } catch (error) {
      // Re-throw ElementNotFoundError to propagate to MCP-AQL layer
      // This ensures operations return success=false instead of success=true with error text
      // Issue #275: Handlers return success=true for missing elements
      if (error instanceof ElementNotFoundError) {
        throw error;
      }

      // Also re-throw validation errors (e.g., missing required parameters)
      // so they result in success=false instead of success=true with error content
      if (error instanceof Error && error.message.includes('parameter is required')) {
        throw error;
      }

      logger.error(`Failed to deactivate element:`, { type, name, error });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to deactivate ${type} '${name}': ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Targeted remediation while policy definitions are unavailable: clear one exact failed active
   * reference without the full policy snapshot, and audit it as its own event.
   */
  async clearActivationReference(type: string, key: string, reason = 'Policy definitions are unavailable'): Promise<MCPResponse> {
    if (this.memoryProvider) {
      const bound = await this.bindMemoryOperation();
      const result = await bound.clearActivationReference(type, key, reason);
      bound.operationCheck?.();
      return result;
    }
    this.operationCheck?.();
    const normalizedType = this.normalizeElementType(type);
    const result = this.releaseStoredReference(normalizedType, key);
    SecurityMonitor.logSecurityEvent({
      type: 'POLICY_REFERENCE_RECOVERED',
      severity: 'MEDIUM',
      source: 'ElementCRUDHandler.clearActivationReference',
      details: `Cleared the active ${normalizedType} reference ${JSON.stringify(key)} without a complete policy snapshot`,
      additionalData: { elementType: normalizedType, key, reason },
    });
    const record = result.activationRecord;
    if (record) this.getSessionActivationStore()?.recordDeactivation(
      normalizedType, record.name, record.filename, record.identity,
    );
    this.invalidateActivePolicySnapshot();
    this.policyExportService?.exportPolicies().catch(error => {
      logger.warn('Failed to export policies after activation reference removal', { error });
    });
    return { content: result.content };
  }

  private releaseStoredReference(type: string, key: string): MCPResponse {
    const record = findStoredActivation(this.getSessionActivationStore()?.getActivations(type) ?? [], key);
    const liveKey = record?.identity?.value ?? record?.filename ?? record?.name ?? key;
    const release = this.getManagerForType(type)?.releaseActivationReference(liveKey);
    if (!release?.released && !record) throw new ElementNotFoundError(type, key);
    const label = toSingularLabel(ELEMENT_TYPE_MAP[type]);
    this.activationMetricsTracker.forget(label, liveKey);
    this.activationMetricsTracker.forget(label, key);
    if (record) this.activationMetricsTracker.forget(label, record.filename ?? record.name);
    return {
      content: [{ type: 'text', text: release?.message ?? `✅ Cleared stored ${type} reference ${JSON.stringify(key)}` }],
      activationRecord: record ?? { name: key, identity: release?.identity },
    };
  }

  private async prepareDeletedActivation(type: string, name: string, filename: string, target: DeletionTarget): Promise<DeletionCleanup> {
    this.operationCheck?.();
    if ('kind' in target && target.kind === 'repair') return this.prepareRepairDeletedActivation(type, filename);
    const manager = this.getManagerForType(type);
    const store = this.getSessionActivationStore();
    const pending = manager?.beginActivationDeletion?.(filename);
    try {
      const prepared = await captureDeletedActivations(store?.getActivations(type) ?? [], target, filename,
        reference => type === ElementType.PERSONA
          ? this.personaManager.findPersonaAsync(reference)
          : manager?.findByName(reference) ?? Promise.resolve(undefined), type);
      this.operationCheck?.();
      const cleanup = atDeletionCommit(() => {
        pending?.settle();
        const clearLive = [manager?.prepareDeletedActivation?.(filename, name),
          ...pending?.captureLive() ?? []].filter(clear => clear !== undefined);
        const current = store?.getActivations(type) ?? [];
        const enrolled = new Set([...pending?.activations.values() ?? []].flatMap(records => [...records]));
        const records = [...new Set([...currentDeletedActivations(current, prepared, filename),
          ...current.filter(record => enrolled.has(record))])];
        return () => this.completeDeletedActivation(type, name, filename, clearLive, records, store);
      });
      cleanup.settle = () => pending?.settle();
      return cleanup;
    } catch (error) {
      pending?.settle();
      throw error;
    }
  }

  private prepareRepairDeletedActivation(type: string, filename: string): DeletionCleanup {
    return atDeletionCommit(() => {
      this.operationCheck?.();
      const manager = this.getManagerForType(type);
      const clear = manager?.prepareDeletedActivation(filename, filename);
      if (clear) clear();
      else manager?.releaseActivationReference(filename);
      const store = this.getSessionActivationStore();
      for (const record of store?.getActivations(type) ?? []) {
        if ((record.identity?.value ?? record.filename ?? record.name) !== filename) continue;
        store?.recordDeactivation(type, record.name, record.filename, record.identity, record);
        this.activationMetricsTracker.forget(toSingularLabel(ELEMENT_TYPE_MAP[type]), record.filename ?? record.name);
      }
      this.activationMetricsTracker.forget(toSingularLabel(ELEMENT_TYPE_MAP[type]), filename);
      this.invalidateActivePolicySnapshot();
      return () => this.policyExportService?.exportPolicies() ?? Promise.resolve();
    });
  }

  private completeDeletedActivation(
    type: string, name: string, filename: string, clearLive: Array<() => boolean>,
    records: PersistedActivation[], store: IActivationStateStore | undefined,
  ): Promise<void> {
    return new Promise<void>(resolve => {
      this.operationCheck?.();
      if (clearLive.length > 0) {
        if (clearLive.map(clear => clear()).includes(false)) return resolve();
      } else {
        this.getManagerForType(type)?.releaseActivationReference(name);
      }
      for (const record of records) {
        store?.recordDeactivation(type, record.name, record.filename, record.identity, record);
        this.activationMetricsTracker.forget(toSingularLabel(ELEMENT_TYPE_MAP[type]), record.filename ?? record.name);
      }
      this.activationMetricsTracker.forget(toSingularLabel(ELEMENT_TYPE_MAP[type]), name);
      this.activationMetricsTracker.forget(toSingularLabel(ELEMENT_TYPE_MAP[type]), filename);
      this.invalidateActivePolicySnapshot();
      this.policyExportService?.exportPolicies().catch(error => {
        logger.warn('Failed to export policies after element deletion', { error });
      });
      resolve();
    });
  }

  private async deactivateOrClearStoredReference(
    strategy: ElementActivationStrategy, name: string, type: string,
  ): Promise<MCPResponse> {
    try {
      return await strategy.deactivate(name);
    } catch (error) {
      if (!(error instanceof ElementNotFoundError) && !(error instanceof ActivationLookupError) && !(error instanceof ElementReadError)) throw error;
      const record = findStoredActivation(this.getSessionActivationStore()?.getActivations(type) ?? [], name);
      if (!record) throw error;
      return this.releaseStoredReference(type, name);
    }
  }

  /**
   * Issue #708: Get the element manager for a normalized type.
   * Used to check invalid element records when an element is "not found".
   */
  private getManagerForType(normalizedType: string): BaseElementManager<any> | undefined {
    switch (normalizedType) {
      case ElementType.PERSONA: return this.personaManager as unknown as BaseElementManager<any>;
      case ElementType.SKILL: return this.skillManager;
      case ElementType.TEMPLATE: return this.templateManager;
      case ElementType.AGENT: return this.agentManager;
      case ElementType.MEMORY: return this.memoryManager;
      case ElementType.ENSEMBLE: return this.ensembleManager;
      default: return undefined;
    }
  }

  async getElementDetails(name: string, type: string, instructions?: InstructionOptions) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performGetElementDetails(name, type, instructions);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performGetElementDetails(name, type, instructions);
    bound.operationCheck?.();
    return result;
  }

  private async performGetElementDetails(name: string, type: string, instructions?: InstructionOptions) {
    try {
      const normalizedType = this.normalizeElementType(type);
      const strategy = this.strategies.get(normalizedType);

      if (!strategy) {
        return {
          content: [{
            type: "text",
            text: `❌ Unknown element type '${type}'`
          }]
        };
      }

      return await strategy.getElementDetails(name, instructions);
    } catch (error) {
      // Issue #708: When element is "not found", check if it actually exists
      // on disk but failed validation. Return a distinct error in that case.
      if (error instanceof ElementNotFoundError) return this.invalidElementDetails(name, type, error);
      const unreadable = this.readFailureDetails(name, type, error);
      if (unreadable) return unreadable;

      // A refused caller reference fails the operation like a missing element; it is not a result.
      if (error instanceof ValidationError) throw error;
      logger.error(`Failed to get element details:`, { type, name, error });
      return {
        content: [{
          type: "text",
          text: `❌ Failed to get ${type} details for '${name}': ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * A definition that could not be read answers with its client-safe reason and its own reference.
   * A definition whose content was rejected keeps the invalid-element text; a storage failure
   * establishes nothing about the file; an ambiguous name is not an invalid definition.
   */
  private readFailureDetails(name: string, type: string, error: unknown) {
    const ambiguous = error instanceof ElementIndeterminateError && error.ambiguous;
    const failures = error instanceof ElementReadError && error.kind !== 'absent' && !ambiguous ? error.failures : [];
    // Typed provenance decides: a definition whose content was rejected is invalid; any other
    // failure (storage, scan, indeterminate) is unavailable and claims nothing about the file.
    const failure = failures.find(candidate => candidate.contentRejected) ?? failures[0];
    if (!failure) return undefined;
    return this.definitionFailureDetails(name, type, failure);
  }

  private definitionFailureDetails(name: string, type: string, failure: ElementReadFailure) {
    const normalizedType = this.normalizeElementType(type) as ElementType;
    return failure.contentRejected
      ? formatUnreadableElementError(normalizedType, name, failure.reason, failure.reference)
      : formatUnavailableElementError(normalizedType, name, failure.reason, failure.reference);
  }

  /** A prior read failure carries the same content-rejection provenance as a current failure. */
  private invalidElementDetails(name: string, type: string, notFound: ElementNotFoundError) {
    const normalizedType = this.normalizeElementType(type);
    const invalidRecord = this.getManagerForType(normalizedType)?.getInvalidElement?.(name);
    if (!invalidRecord) throw notFound;
    return this.definitionFailureDetails(name, type, {
      reference: invalidRecord.filePath,
      reason: invalidRecord.clientSafeReason,
      ...(invalidRecord.contentRejected ? { contentRejected: true as const } : {}),
    });
  }

  /**
   * Reload elements of a specific type from the filesystem
   * Extracted from index.ts:609-679 (exact copy, adapted for handler pattern)
   */
  async reloadElements(type: string) {
    if (!this.memoryProvider) {
      this.operationCheck?.();
      return this.performReloadElements(type);
    }
    const bound = await this.bindMemoryOperation();
    const result = await bound.performReloadElements(type);
    bound.operationCheck?.();
    return result;
  }

  private async performReloadElements(type: string) {
    try {
      // Normalize the type to handle both plural and singular forms
      const normalizedType = this.normalizeElementType(type);

      switch (normalizedType) {
        case ElementType.PERSONA:
          return this.personaManager.reloadPersonas();

        case ElementType.SKILL: {
          this.skillManager.clearCache();
          const skills = await this.skillManager.list();
          return {
            content: [{
              type: "text",
              text: `🔄 Reloaded ${skills.length} skills from portfolio`
            }]
          };
        }

        case ElementType.TEMPLATE: {
          // Template manager doesn't have clearCache, just list
          const templates = await this.templateManager.list();
          return {
            content: [{
              type: "text",
              text: `🔄 Reloaded ${templates.length} templates from portfolio`
            }]
          };
        }

        case ElementType.AGENT: {
          // Agent manager doesn't have clearCache, just list
          const agents = await this.agentManager.list();
          return {
            content: [{
              type: "text",
              text: `🔄 Reloaded ${agents.length} agents from portfolio`
            }]
          };
        }

        case ElementType.MEMORY: {
          // Memory manager doesn't have clearCache, just list
          const memories = await this.memoryManager.list();
          return {
            content: [{
              type: "text",
              text: `🔄 Reloaded ${memories.length} memories from portfolio`
            }]
          };
        }

        case ElementType.ENSEMBLE: {
          // Ensemble manager doesn't have clearCache, just list
          const ensembles = await this.ensembleManager.list();
          return {
            content: [{
              type: "text",
              text: `🔄 Reloaded ${ensembles.length} ensembles from portfolio`
            }]
          };
        }

        default:
          return {
            content: [{
              type: "text",
              text: `❌ Unknown element type '${type}'`
            }]
          };
      }
    } catch (error) {
      logger.error(`Failed to reload ${type}:`, error);
      return {
        content: [{
          type: "text",
          text: `❌ Failed to reload ${type}: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Render a template with variables
   * Extracted from index.ts:682-701 (exact copy)
   *
   * @throws {ElementNotFoundError} When template does not exist
   * @see Issue #275 - Handlers return success=true for missing elements
   */
  async renderTemplate(name: string, variables: Record<string, any>) {
    // Use the new TemplateRenderer utility for cleaner code and better validation
    const result = await this.templateRenderer.render(name, variables);

    if (result.success && result.content) {
      return {
        content: [{
          type: "text",
          text: `📄 Rendered template '${name}':\n\n${result.content}`
        }]
      };
    } else {
      // Issue #275: Throw error for missing templates instead of returning content
      if (result.error?.includes('not found')) {
        throw new ElementNotFoundError('Template', name);
      }
      return {
        content: [{
          type: "text",
          text: `❌ ${result.error || 'Failed to render template'}`
        }]
      };
    }
  }

  /**
   * Execute an agent with goal parameters
   * Returns context for LLM to drive the agentic loop
   */
  async executeAgent(name: string, parameters: Record<string, any>): Promise<MCPResponse> {
    if (this.memoryProvider) return (await this.bindMemoryOperation()).executeAgent(name, parameters);
    const binding = this.requireAgentMemoryComposition();
    try {
      const result = binding ? await this.agentManager.executeAgent(name, parameters, {}, binding)
        : await this.agentManager.executeAgent(name, parameters);
      this.operationCheck?.();

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      if (binding) throw error;
      // FIX: Issue #275 - Re-throw ElementNotFoundError for consistent error handling
      if (error instanceof ElementNotFoundError) {
        throw error;
      }
      logger.error(`Failed to execute agent '${name}':`, error);
      return {
        content: [{
          type: "text",
          text: `❌ Failed to execute agent: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Record a step in agent execution
   */
  async recordAgentStep(args: {
    agentName: string;
    stepDescription: string;
    outcome: "success" | "failure" | "partial";
    findings?: string;
    confidence?: number;
    nextActionHint?: string;
    riskScore?: number;
  }) {
    try {
      const result = await this.agentManager.recordAgentStep(args);

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      // FIX: Issue #275 - Re-throw ElementNotFoundError for consistent error handling
      if (error instanceof ElementNotFoundError) {
        throw error;
      }
      logger.error(`Failed to record agent step for '${args.agentName}':`, error);
      return {
        content: [{
          type: "text",
          text: `❌ Failed to record step: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Complete an agent goal
   */
  async completeAgentGoal(args: {
    agentName: string;
    goalId?: string;
    outcome: "success" | "failure" | "partial";
    summary: string;
  }) {
    try {
      const result = await this.agentManager.completeAgentGoal(args);

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      // FIX: Issue #275 - Re-throw ElementNotFoundError for consistent error handling
      if (error instanceof ElementNotFoundError) {
        throw error;
      }
      logger.error(`Failed to complete agent goal for '${args.agentName}':`, error);
      return {
        content: [{
          type: "text",
          text: `❌ Failed to complete goal: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Get agent state
   */
  async getAgentState(args: {
    agentName: string;
    includeDecisionHistory?: boolean;
    includeContext?: boolean;
  }) {
    try {
      const result = await this.agentManager.getAgentState(args);

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      // FIX: Issue #275 - Re-throw ElementNotFoundError for consistent error handling
      if (error instanceof ElementNotFoundError) {
        throw error;
      }
      logger.error(`Failed to get agent state for '${args.agentName}':`, error);
      return {
        content: [{
          type: "text",
          text: `❌ Failed to get state: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Continue agent execution from previous state
   */
  async continueAgentExecution(args: {
    agentName: string;
    parameters?: Record<string, any>;
    previousStepResult?: string;
  }): Promise<MCPResponse> {
    if (this.memoryProvider) return (await this.bindMemoryOperation()).continueAgentExecution(args);
    const binding = this.requireAgentMemoryComposition();
    try {
      const result = binding ? await this.agentManager.continueAgentExecution(args, binding)
        : await this.agentManager.continueAgentExecution(args);
      this.operationCheck?.();

      return {
        content: [{
          type: "text",
          text: JSON.stringify(result, null, 2)
        }]
      };
    } catch (error) {
      if (binding) throw error;
      // FIX: Issue #275 - Re-throw ElementNotFoundError for consistent error handling
      if (error instanceof ElementNotFoundError) {
        throw error;
      }
      logger.error(`Failed to continue agent execution for '${args.agentName}':`, error);
      return {
        content: [{
          type: "text",
          text: `❌ Failed to continue execution: ${error instanceof Error ? error.message : 'Unknown error'}`
        }]
      };
    }
  }

  /**
   * Aggregate active elements across all registered element types.
   * Issue #501: Called when get_active_elements is invoked without element_type.
   */
  private async aggregateActiveElements(): Promise<MCPResponse> {
    const sections: string[] = [];

    const collectNext = async (iterator: Iterator<[string, ElementActivationStrategy]>): Promise<void> => {
      const next = iterator.next();
      if (next.done) return;
      const [elementType, strategy] = next.value;
      try {
        const result = await strategy.getActiveElements();
        const text = result.content.map(item => item.text).join('\n');
        if (text) {
          sections.push(`[${elementType}]\n${text}`);
        }
      } catch (err) {
        sections.push(`[${elementType}]\nListing unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      await collectNext(iterator);
    };
    await collectNext(this.strategies.entries());

    return {
      content: [{
        type: "text",
        text: sections.length > 0
          ? sections.join('\n\n')
          : 'No active elements found.'
      }]
    };
  }

}
