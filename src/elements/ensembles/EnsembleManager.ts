import { refuseElementRequest } from '../../services/validation/ElementRequestValidationError.js';
import { ensembleValues } from '../base/definitionFields.js';
/**
 * EnsembleManager - Implementation of IElementManager for Ensemble elements
 *
 * Handles CRUD operations and lifecycle management for ensembles implementing IElement
 *
 * ARCHITECTURE:
 * - Extends BaseElementManager for unified element management
 * - Follows template method pattern (parseMetadata, createElement hooks)
 * - Pure manager layer - delegates business logic to Ensemble class
 * - Uses DI for dependencies (PortfolioManager, FileLockManager)
 *
 * SECURITY:
 * - Uses FileLockManager for atomic file operations
 * - Path validation prevents directory traversal attacks
 * - Input sanitization for all user data
 * - Security event logging for audit trails
 * - SecureYamlParser for safe YAML parsing
 */

import type {ActivationStrategy, ConflictResolutionStrategy, ElementRole, ActivationMode} from './types.js';
import {EnsembleMemberLifecycle} from './EnsembleMemberLifecycle.js';

import type { ElementManagerLookup } from '../ElementManagerLookup.js';
import { markContentRejection } from '../../security/contentRejection.js';
import { storedEnsembleFields, authoredResourceLimits, effectiveEnsembleMemberName, isConditionLength, normalizeEnsembleContextSharing } from './ensembleConfiguration.js';
import { ELEMENT_FILE_EXTENSIONS, resolveNamedCandidate } from '../../storage/ElementNameKeys.js';
import { BoundedDiagnosticMap } from '../../utils/BoundedDiagnosticMap.js';
import type { ActivationMetricsTracker } from '../../metrics/ActivationMetricsTracker.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { EnsembleMetadata, EnsembleElement } from './Ensemble.js';
import { Ensemble } from './Ensemble.js';
import { isValidCondition } from './conditionEvaluator.js';
import type { ElementValidationResult } from '../../types/elements/IElement.js';
import { ElementType } from '../../portfolio/types.js';
import { toSingularLabel } from '../../utils/elementTypeNormalization.js';
import { BaseElementManager, type DefinitionIntent, type ElementManagerDeps } from '../base/BaseElementManager.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { logger } from '../../utils/logger.js';
import {
  ENSEMBLE_DEFAULTS,
  getEffectiveLimits,
  ENSEMBLE_LIMITS,
  ENSEMBLE_SECURITY_EVENTS,
  ENSEMBLE_ERRORS,
  ACTIVATION_STRATEGIES,
  CONFLICT_STRATEGIES,
  ELEMENT_ROLES,
  ACTIVATION_MODES
} from './constants.js';
import type { ValidationService } from '../../services/validation/ValidationService.js';
import type { SerializationService } from '../../services/SerializationService.js';
import type { MetadataService } from '../../services/MetadataService.js';
import { VALIDATION_PATTERNS, SECURITY_LIMITS } from '../../security/constants.js';
import { sanitizeGatekeeperPolicy } from '../../handlers/mcp-aql/policies/ElementPolicies.js';
import { SecureYamlParser } from '../../security/secureYamlParser.js';

// Issue #466: Shared element type resolver — re-exported for backward compatibility
export { resolveElementTypes, type ElementManagersForResolution } from '../../utils/elementTypeResolver.js';

/** @deprecated Use resolveElementTypes from '../../utils/elementTypeResolver.js' */
export { resolveElementTypes as resolveEnsembleElementTypes } from '../../utils/elementTypeResolver.js';

const LEGACY_ELEMENT_FIELD_REPLACEMENTS = {
  name: 'element_name',
  type: 'element_type',
} as const;

type LegacyElementField = keyof typeof LEGACY_ELEMENT_FIELD_REPLACEMENTS;

interface ConditionPolicy {
  trial?: boolean;
  source: 'stored' | 'import';
  limit: number;
}

const LEGACY_ELEMENT_ROLES: ReadonlyMap<string, ElementRole> = new Map([
  ['foundation', 'primary'],
  ['coordinator', 'primary'],
  ['output', 'support'],
]);

export interface EnsembleManagerDeps extends ElementManagerDeps {
  activationMetricsTracker: ActivationMetricsTracker;
}

// Eviction only permits another migration warning on the caller's next load.
export const MAX_LEGACY_FIELD_WARNINGS = 1024;

/**
 * EnsembleManager - Manages ensemble element lifecycle
 *
 * Extends BaseElementManager to provide ensemble-specific operations:
 * - YAML parsing with both snake_case and camelCase support
 * - Ensemble creation and validation
 * - Element reference management
 * - Import/export in multiple formats
 */
export class EnsembleManager extends BaseElementManager<Ensemble> {
  private readonly lifecycle: EnsembleMemberLifecycle;
  private readonly validationService: ValidationService;
  private readonly serializationService: SerializationService;
  private readonly metadataService: MetadataService;
  private readonly legacyElementFieldWarnings: BoundedDiagnosticMap<boolean> = new BoundedDiagnosticMap(MAX_LEGACY_FIELD_WARNINGS);
  private readonly activationMetricsTracker: ActivationMetricsTracker;

  constructor(deps: EnsembleManagerDeps) {
    super(
      ElementType.ENSEMBLE,
      deps.portfolioManager,
      deps.fileLockManager,
      {
        eventDispatcher: deps.eventDispatcher,
        fileWatchService: deps.fileWatchService,
        memoryBudget: deps.memoryBudget,
        backupService: deps.backupService,
        backupServiceProvider: deps.backupServiceProvider,
        contextTracker: deps.contextTracker,
        activationRegistry: deps.activationRegistry,
        storageLayerFactory: deps.storageLayerFactory,
        getCurrentUserId: deps.getCurrentUserId,
        publicElementDiscovery: deps.publicElementDiscovery,
      },
      deps.fileOperationsService,
      deps.validationRegistry,
    );
    this.lifecycle = new EnsembleMemberLifecycle({manager: this, refresh: () => this.scanAndEvict(),
      findForDeactivation: identifier => this.findForDeactivation(identifier),
      isActive: name => this.getActivationSet().has(name), activeNames: () => this.getActivationSet().values(),
      publish: name => this.getActivationSet().add(name), release: name => this.getActivationSet().delete(name),
      pressure: () => this.reportActiveSetPressure(), metrics: deps.activationMetricsTracker}, () => this.resolveSessionState());
    this.activationMetricsTracker = deps.activationMetricsTracker;
    this.metadataService = deps.metadataService;
    this.validationService = deps.validationRegistry.getValidationService();
    this.serializationService = deps.serializationService;
  }

  /** Issue #1946: Per-session activation state via base class helper. */
  private getActivationSet(): Set<string> {
    return this.resolveActivationSet('ensembles');
  }

  protected override getElementLabel(): string {
    return 'ensemble';
  }

  /**
   * Clear in-memory warn-once state for legacy ensemble element fields.
   *
   * Useful for long-lived processes or tests that intentionally want to
   * observe the warning path again after a maintenance boundary.
   */
  public clearLegacyElementWarningHistory(): void {
    this.legacyElementFieldWarnings.clear();
  }

  protected override clearCacheBookkeeping(): void {
    super.clearCacheBookkeeping();
    this.clearLegacyElementWarningHistory();
  }

  /**
   * Warn once per ensemble/index/field combination when a legacy nested field
   * is encountered while loading or parsing an ensemble.
   *
   * Fingerprinting keeps the warning visible for each distinct legacy field
   * without re-emitting the same deprecation notice on every re-parse.
   *
   * @param ensembleName - Name of the ensemble containing the legacy field
   * @param index - Zero-based index of the element within the ensemble
   * @param field - Legacy nested field name that should be migrated
   */
  private warnOnceForLegacyElementField(
    ensembleName: string,
    index: number,
    field: LegacyElementField,
  ): void {
    const replacement = LEGACY_ELEMENT_FIELD_REPLACEMENTS[field];
    this.warnOnceForLegacyElement(
      [ensembleName, index, field],
      `Ensemble '${ensembleName}' element at index ${index} uses deprecated '${field}' field. Use '${replacement}' instead.`,
    );
  }

  private warnOnceForLegacyElement(parts: (string | number)[], message: string): void {
    const fingerprint = this.getScopedCacheKey(JSON.stringify(parts));
    if (this.legacyElementFieldWarnings.get(fingerprint)) {
      return;
    }

    this.legacyElementFieldWarnings.set(fingerprint, true);
    logger.warn(message);
  }

  private hasLegacyElementFields(elementsRaw: unknown): boolean {
    if (!Array.isArray(elementsRaw)) {
      return false;
    }

    return elementsRaw.some((elem) =>
      elem
      && typeof elem === 'object'
      && (
        ('name' in (elem as Record<string, unknown>) && !('element_name' in (elem as Record<string, unknown>)))
        || ('type' in (elem as Record<string, unknown>) && !('element_type' in (elem as Record<string, unknown>)))
      )
    );
  }

  /**
   * Rewrite legacy ensemble element field names (`name`/`type`) to the
   * canonical `element_name`/`element_type` form by loading and resaving
   * affected ensembles.
   */
  async repairLegacyElementFields(): Promise<{
    scanned: number;
    repaired: number;
    errors: number;
    repairedEnsembles: Array<{ name: string; path: string }>;
  }> {
    const result = {
      scanned: 0,
      repaired: 0,
      errors: 0,
      repairedEnsembles: [] as Array<{ name: string; path: string }>,
    };

    const snapshot = await this.readCollectionEvicting();
    for (const [reference] of snapshot.unindexed) {
      result.scanned++;
      result.errors++;
      logger.error(`[EnsembleManager] Cannot repair legacy element fields in '${reference}': the definition is not readable`);
    }
    await visitSequentially(snapshot.entries.map(entry => entry.filePath)[Symbol.iterator](), async (file) => {
      result.scanned++;
      try {
        const raw = await this.storageLayer.readContent(file);
        const parsed = SecureYamlParser.safeMatter(raw);

        if (!this.hasLegacyElementFields(parsed.data.elements)) {
          return;
        }

        const ensemble = await this.loadStoredReference(file);
        await this.save(ensemble, file);

        result.repaired++;
        result.repairedEnsembles.push({
          name: ensemble.metadata.name,
          path: file,
        });
      } catch (error) {
        result.errors++;
        logger.error(`[EnsembleManager] Failed to repair legacy element fields in '${file}':`, error);
      }
    });

    return result;
  }

  /**
   * Parse metadata from YAML frontmatter
   *
   * NAMING CONVENTION SUPPORT:
   * - TypeScript interfaces use camelCase (activationStrategy, conflictResolution)
   * - YAML files can use snake_case (activation_strategy, conflict_resolution)
   * - This method maps snake_case → camelCase for user convenience
   *
   * @param data - Raw YAML data from frontmatter
   * @param source - Only existing definitions may retain legacy condition syntax for repair.
   * @returns Validated EnsembleMetadata
   */
  protected override parseStoredMetadata(data: Record<string, unknown>, trial?: boolean): Promise<EnsembleMetadata> {
    return this.parseMetadata(data, 'stored', trial);
  }

  protected override storedRequestFields(fields: Record<string, unknown>): Record<string, unknown> {
    this.validateSourceMetadata(fields, true);
    return storedEnsembleFields(fields);
  }

  protected override validateSourceMetadata(raw: Record<string, unknown>, stored = false): void {
    const fields = stored ? {...storedEnsembleFields(raw), max_nesting_depth: undefined, maxNestingDepth: declaredNestingDepth(raw)} : raw;
    const issue = ensembleValues(fields)[0];
    if (issue) {
      const name = typeof raw.name === 'string' ? raw.name : 'unnamed';
      refuseElementRequest('metadata.' + issue.field, `Ensemble '${name}' ${issue.field}: ${issue.message}`);
    }
  }

  protected override parseMetadata(data: any, source: ConditionPolicy['source'] = 'stored', trial = false): Promise<EnsembleMetadata> {
    const name = this.parseName(data);
    const activationStrategy = this.parseActivationStrategy(data);
    const conflictResolution = this.parseConflictResolution(data);
    const contextSharing = this.parseContextSharing(data);
    if (source === 'import') this.validateSourceMetadata(data, true);
    const resourceLimits = this.parseResourceLimits(data, source);
    const { MAX_CONDITION_LENGTH } = getEffectiveLimits({ maxConditionLength: resourceLimits?.maxConditionLength });
    const elements = this.parseElements(data, name, { source, limit: MAX_CONDITION_LENGTH, trial });
    if (elements.length > ENSEMBLE_LIMITS.MAX_ELEMENTS) {
      throw markContentRejection(new Error(ENSEMBLE_ERRORS.TOO_MANY_ELEMENTS), 'elements');
    }

    return Promise.resolve({
      unique_id: data.unique_id,
      name,
      description: this.parseDescription(data),
      version: data.version || '1.0.0',
      author: data.author,
      created: data.created,
      modified: data.modified || new Date().toISOString(),
      tags: this.parseTags(data),
      instructions: typeof data.instructions === 'string' ? data.instructions : undefined,
      activationStrategy,
      conflictResolution,
      contextSharing,
      resourceLimits,
      allowNested: this.parseAllowNested(data),
      maxNestingDepth: declaredNestingDepth(data),
      elements,
      gatekeeper: sanitizeGatekeeperPolicy(data.gatekeeper, name, 'ensemble', data as Record<string, unknown>),
    });
  }

  private parseName(data: any): string {
    const nameResult = this.validationService.validateMetadataField('name', data.name, {
      required: true,
      maxLength: SECURITY_LIMITS.MAX_NAME_LENGTH
    });
    const name = this.requireSanitizedValue(nameResult, 'Validation failed', 'name');
    if (!name) {
      throw markContentRejection(new Error('Ensemble metadata must include a name'), 'name');
    }
    return name;
  }

  private parseDescription(data: any): string {
    if (!data.description) {
      return '';
    }
    const result = this.validationService.validateMetadataField('description', data.description, {
      required: false,
      maxLength: SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH,
      pattern: VALIDATION_PATTERNS.SAFE_DESCRIPTION
    });
    return this.requireSanitizedValue(result, 'Validation failed', 'description');
  }

  private parseActivationStrategy(data: any): ActivationStrategy {
    const raw = data.activation_strategy || data.activationStrategy || ENSEMBLE_DEFAULTS.ACTIVATION_STRATEGY;
    const activationStrategy = this.sanitizeEnumValue(raw, 'activation strategy');
    if (!ACTIVATION_STRATEGIES.includes(activationStrategy as any)) {
      throw markContentRejection(new Error(`${ENSEMBLE_ERRORS.INVALID_STRATEGY}: ${activationStrategy}`), 'activationStrategy');
    }
    return activationStrategy as ActivationStrategy;
  }

  private parseConflictResolution(data: any): ConflictResolutionStrategy {
    const raw = data.conflict_resolution || data.conflictResolution || ENSEMBLE_DEFAULTS.CONFLICT_RESOLUTION;
    const conflictResolution = this.sanitizeEnumValue(raw, 'conflict resolution strategy');
    if (!CONFLICT_STRATEGIES.includes(conflictResolution as any)) {
      throw markContentRejection(new Error(`${ENSEMBLE_ERRORS.INVALID_CONFLICT_RESOLUTION}: ${conflictResolution}`), 'conflictResolution');
    }
    return conflictResolution as ConflictResolutionStrategy;
  }

  private parseContextSharing(data: any): 'none' | 'selective' | 'full' {
    const raw = data.context_sharing || data.contextSharing || ENSEMBLE_DEFAULTS.CONTEXT_SHARING;
    const contextSharingValue = String(normalizeEnsembleContextSharing(raw));
    const contextSharing = this.sanitizeEnumValue(contextSharingValue, 'context sharing mode');
    if (!['none', 'selective', 'full'].includes(contextSharing)) {
      throw markContentRejection(new Error(`Invalid context sharing mode: ${contextSharing}`), 'contextSharing');
    }
    return contextSharing as 'none' | 'selective' | 'full';
  }

  private sanitizeEnumValue(raw: unknown, label: string): string {
    const result = this.validationService.validateAndSanitizeInput(String(raw), {
      maxLength: SECURITY_LIMITS.MAX_ENUM_FIELD_LENGTH,
      allowSpaces: false
    });
    return this.requireSanitizedValue(result, `Invalid ${label}`);
  }

  private parseResourceLimits(data: any, source: ConditionPolicy['source']): EnsembleMetadata['resourceLimits'] {
    const resourceLimitsRaw = storedEnsembleFields(data).resourceLimits as Record<string, any> | undefined;
    if (!resourceLimitsRaw) {
      return undefined;
    }
    let maxConditionLength = resourceLimitsRaw.max_condition_length === undefined
      ? resourceLimitsRaw.maxConditionLength : resourceLimitsRaw.max_condition_length;
    if (maxConditionLength !== undefined && !isConditionLength(maxConditionLength)) {
      if (source === 'import') {
        throw markContentRejection(new Error('Invalid condition length limit'), 'resourceLimits.maxConditionLength');
      }
      this.warnStoredCondition('Ignoring invalid stored condition length limit');
      maxConditionLength = undefined;
    }
    return {
      maxActiveElements: resourceLimitsRaw.max_active_elements || resourceLimitsRaw.maxActiveElements || ENSEMBLE_LIMITS.MAX_ELEMENTS,
      maxMemoryMb: resourceLimitsRaw.maxMemoryMb,
      maxConditionLength,
      maxExecutionTimeMs: resourceLimitsRaw.maxExecutionTimeMs || ENSEMBLE_LIMITS.MAX_ACTIVATION_TIME
    };
  }

  private parseElements(data: any, ensembleName: string, policy: ConditionPolicy): EnsembleElement[] {
    const elementsRaw = data.elements || [];
    if (!Array.isArray(elementsRaw)) {
      throw markContentRejection(new TypeError('Ensemble elements must be an array'), 'elements');
    }
    return elementsRaw.map((element: any, index: number) =>
      this.parseElement(element, index, ensembleName, policy));
  }

  private parseElement(element: any, index: number, ensembleName: string, policy: ConditionPolicy): EnsembleElement {
    const elementName = this.parseElementName(element, index, ensembleName, policy.trial);
    const role = this.parseElementRole(element.role, index, ensembleName, elementName, policy.trial);
    const activation = this.parseElementActivation(element, index);
    return {
      element_name: elementName,
      element_type: this.parseElementType(element, index, ensembleName, policy.trial),
      role,
      priority: this.parseElementPriority(element),
      activation,
      condition: this.parseElementCondition(element.condition, activation, index, policy),
      dependencies: this.parseElementDependencies(element, index),
      purpose: this.parseElementPurpose(element, index)
    };
  }

  private parseElementName(element: any, index: number, ensembleName: string, trial = false): string {
    const rawName = effectiveEnsembleMemberName(element);
    if (!rawName) {
      throw markContentRejection(new Error(`Element at index ${index} must have element_name (or name for backwards compatibility)`), 'elements');
    }
    if (!trial && element.name && !element.element_name) {
      this.warnOnceForLegacyElementField(ensembleName, index, 'name');
    }
    return this.sanitizeText(rawName, SECURITY_LIMITS.MAX_NAME_LENGTH, true, `Invalid element name at index ${index}`);
  }

  private parseElementType(element: any, index: number, ensembleName: string, trial = false): string {
    const rawType = element.element_type || element.type || 'skill';
    if (!trial && element.type && !element.element_type) {
      this.warnOnceForLegacyElementField(ensembleName, index, 'type');
    }
    return this.sanitizeText(rawType, SECURITY_LIMITS.MAX_TAG_LENGTH, false, `Invalid element type at index ${index}`);
  }

  private parseElementRole(rawRole: unknown, index: number, ensembleName: string, elementName: string, trial = false): ElementRole {
    const role = this.sanitizeText(
      rawRole || ENSEMBLE_DEFAULTS.ELEMENT_ROLE,
      SECURITY_LIMITS.MAX_ENUM_FIELD_LENGTH,
      false,
      `Invalid element role at index ${index}`,
    );
    const replacement = LEGACY_ELEMENT_ROLES.get(role);
    if (replacement) {
      if (trial) return replacement;
      this.warnOnceForLegacyElement(
        [ensembleName, elementName, role],
        `Ensemble '${ensembleName}' element '${elementName}' uses deprecated role '${role}'. Use '${replacement}' instead.`,
      );
      return replacement;
    }
    if (!ELEMENT_ROLES.includes(role as any)) {
      throw markContentRejection(new Error(`${ENSEMBLE_ERRORS.INVALID_ELEMENT_ROLE}: ${role}`), 'elements');
    }
    return role as ElementRole;
  }

  private parseElementActivation(element: any, index: number): ActivationMode {
    const activation = this.sanitizeText(
      element.activation || 'always',
      SECURITY_LIMITS.MAX_ENUM_FIELD_LENGTH,
      false,
      `Invalid element activation at index ${index}`,
    );
    if (!ACTIVATION_MODES.includes(activation as any)) {
      throw markContentRejection(new Error(`${ENSEMBLE_ERRORS.INVALID_ACTIVATION_MODE}: ${activation}`), 'elements');
    }
    return activation as ActivationMode;
  }

  private parseElementPriority(element: any): number {
    const rawPriority = element.priority ?? ENSEMBLE_DEFAULTS.PRIORITY;
    const priority = typeof rawPriority === 'string' ? Number.parseInt(rawPriority, 10) : rawPriority;
    return Math.max(0, Math.min(100, priority));
  }

  private warnStoredCondition(details: string): void {
    SecurityMonitor.logSecurityEvent({
      type: ENSEMBLE_SECURITY_EVENTS.SUSPICIOUS_CONDITION,
      severity: 'MEDIUM',
      source: 'EnsembleManager.parseMetadata',
      details
    });
  }

  private parseElementCondition(raw: unknown, activation: ActivationMode, index: number, policy: ConditionPolicy): string | undefined {
    if (raw === undefined || (raw === null && activation !== 'conditional')) {
      return undefined;
    }
    const stored = policy.source === 'stored';
    if (stored && (raw === null || (typeof raw === 'string' && !raw.trim()))) {
      return undefined;
    }
    // YAML can contain unquoted literals. Never coerce objects or strip operators.
    const condition = typeof raw === 'boolean' || (stored && typeof raw === 'number') ? String(raw) : raw;
    if (typeof condition !== 'string') {
      throw markContentRejection(new Error(`Invalid condition at index ${index}`), 'elements');
    }
    if (!isValidCondition(condition, policy.limit)) {
      if (!stored) {
        throw markContentRejection(new Error(`Invalid condition at index ${index}`), 'elements');
      }
      // Keep the full text for repair. Activation re-parses it and skips invalid conditions.
      this.warnStoredCondition(`Invalid stored condition at index ${index}`);
    }
    return condition;
  }

  private parseElementDependencies(element: any, index: number): string[] | undefined {
    if (!Array.isArray(element.dependencies)) {
      return undefined;
    }
    return element.dependencies
      .slice(0, ENSEMBLE_LIMITS.MAX_DEPENDENCIES)
      .map((dependency: unknown) => this.sanitizeText(
        dependency,
        SECURITY_LIMITS.MAX_NAME_LENGTH,
        true,
        `Invalid dependency "${String(dependency)}" at index ${index}`,
      ));
  }

  private parseElementPurpose(element: any, index: number): string | undefined {
    if (!element.purpose) {
      return undefined;
    }
    const result = this.validationService.validateAndSanitizeInput(String(element.purpose), {
      maxLength: SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH,
      allowSpaces: true,
      fieldType: 'description'
    });
    return this.requireSanitizedValue(result, `Invalid purpose at index ${index}`);
  }

  private sanitizeText(raw: unknown, maxLength: number, allowSpaces: boolean, errorMessage: string): string {
    const result = this.validationService.validateAndSanitizeInput(String(raw), { maxLength, allowSpaces });
    return this.requireSanitizedValue(result, errorMessage);
  }

  private requireSanitizedValue(
    result: { isValid: boolean; sanitizedValue?: string; errors?: string[] },
    errorMessage: string,
    fieldPath = 'metadata',
  ): string {
    if (!result.isValid || typeof result.sanitizedValue !== 'string') {
      throw markContentRejection(new Error(`${errorMessage}: ${result.errors?.join(', ')}`), fieldPath);
    }
    return result.sanitizedValue;
  }

  private parseAllowNested(data: any): boolean {
    if (data.allow_nested !== undefined) {
      return Boolean(data.allow_nested);
    }
    if (data.allowNested !== undefined) {
      return Boolean(data.allowNested);
    }
    return ENSEMBLE_DEFAULTS.ALLOW_NESTED;
  }

  private parseTags(data: any): string[] {
    if (!Array.isArray(data.tags)) {
      return [];
    }
    return data.tags.map((tag: unknown) =>
      this.sanitizeText(tag, SECURITY_LIMITS.MAX_TAG_LENGTH, true, `Invalid tag "${String(tag)}"`));
  }

  /**
   * Create an Ensemble instance from parsed metadata
   *
   * @param metadata - Validated ensemble metadata
   * @param content - Markdown content (ensemble instructions/documentation)
   * @returns New Ensemble instance
   */
  protected override createElement(metadata: EnsembleMetadata, content: string): Ensemble {
    delete (metadata as any).format_version;  // Fix #912: Strip marker from runtime metadata
    const instructions = metadata.instructions;
    delete metadata.instructions;
    const ensemble = new Ensemble(metadata, metadata.elements, this.metadataService);
    // Extract instructions from metadata if present (v2 dual-field)
    if (instructions) {
      ensemble.instructions = instructions;
    }
    ensemble.content = content;
    return ensemble;
  }

  /**
   * Serialize an ensemble to file content
   *
   * Format: Markdown with YAML frontmatter
   * - Frontmatter: Ensemble metadata + element references
   * - Content: Instructions/documentation for the ensemble
   *
   * @param element - Ensemble to serialize
   * @returns File content (markdown with frontmatter)
   */
  protected override serializeElement(element: Ensemble): Promise<string> {
    const metadata = element.metadata;

    // Build frontmatter data (using camelCase)
    const frontmatter: any = {
      name: metadata.name,
      type: toSingularLabel(ElementType.ENSEMBLE),
      format_version: 'v2',  // Fix #912: Explicit format marker
      unique_id: element.id,
      description: metadata.description,
      version: metadata.version,
      author: metadata.author,
      created: metadata.created,
      modified: new Date().toISOString(),
      tags: metadata.tags || [],
      activationStrategy: metadata.activationStrategy,
      conflictResolution: metadata.conflictResolution,
      contextSharing: metadata.contextSharing,
      allowNested: metadata.allowNested,
      maxNestingDepth: metadata.maxNestingDepth
    };

    // v2.0 dual-field: write instructions to YAML frontmatter if present
    if (element.instructions) {
      frontmatter.instructions = element.instructions;
    }

    // Include resource limits if specified
    if (metadata.resourceLimits) {
      frontmatter.resourceLimits = metadata.resourceLimits;
    }

    // Issue #524 — Gatekeeper policy (all element types)
    if (metadata.gatekeeper) {
      frontmatter.gatekeeper = metadata.gatekeeper;
    }

    // Include elements array (using element_name/element_type for API consistency)
    frontmatter.elements = metadata.elements.map(elem => {
      const elemData: any = {
        element_name: elem.element_name,
        element_type: elem.element_type,
        role: elem.role,
        priority: elem.priority,
        activation: elem.activation
      };

      if (elem.condition !== undefined) {
        elemData.condition = elem.condition;
      }

      if (elem.dependencies && elem.dependencies.length > 0) {
        elemData.dependencies = elem.dependencies;
      }

      if (elem.purpose) {
        elemData.purpose = elem.purpose;
      }

      return elemData;
    });

    // Use SerializationService for frontmatter creation
    // Use CORE_SCHEMA to support numbers (priority) and booleans (allowNested)
    const body = element.content || this.buildDefaultBody(element);
    return Promise.resolve(this.serializationService.createFrontmatter({ ...this.serializationService.cleanMetadata(frontmatter, { strategy: 'remove-both' }),
        ...element.persistedExtensionFields() }, body, {
      exactBody: true, method: 'manual',
      schema: 'json',  // Fix #914: standardize on JSON schema across all managers
      cleanMetadata: false,  // Fix #913: standardize across all managers
      cleaningStrategy: 'remove-both',
      sortKeys: true,
      lineWidth: 100,
      skipInvalid: false  // Don't skip invalid - we want to catch errors
    }));
  }

  private buildDefaultBody(element: Ensemble): string {
    const name = element.metadata.name.trim();
    const description = element.metadata.description.trim();
    const lines: string[] = [];
    if (name) {
      lines.push(`# ${name}`, '');
    }
    if (description) {
      lines.push(description);
    }
    return lines.join('\n');
  }

  /**
   * Get file extension for ensemble files
   */
  override getFileExtension(): string {
    return ELEMENT_FILE_EXTENSIONS.ensembles;
  }

  /**
   * Import an ensemble from external format
   *
   * Supports:
   * - YAML: Frontmatter-style metadata with optional markdown content
   * - JSON: Direct ensemble structure
   * - Markdown: YAML frontmatter + markdown content
   *
   * @param data - String containing ensemble data
   * @param format - Format of the data (json, yaml, markdown)
   * @returns Promise resolving to imported Ensemble
   */
  override async importElement(
    data: string,
    format: 'json' | 'yaml' | 'markdown' = 'markdown'
  ): Promise<Ensemble> {
    try {
      let parsed: any;
      let content = '';

      if (format === 'json') {
        parsed = this.serializationService.parseJson(data, {
          source: 'EnsembleManager.importElement'
        });
        content = typeof parsed.content === 'string' ? parsed.content : '';
      } else {
        // Parse YAML/Markdown using SerializationService
        const result = this.serializationService.parseFrontmatter(data, {
          maxYamlSize: 50000, // 50KB limit for ensemble files
          validateContent: true,
          source: 'EnsembleManager.importElement'
        });

        parsed = result.data;
        content = result.content;
      }

      // Parse metadata
      const metadata = await this.parseMetadata(parsed, 'import');

      // Create ensemble
      const ensemble = this.createElement(metadata, content);
      ensemble.importDefinitionExtensions(parsed.extensions);

      // Log successful import
      SecurityMonitor.logSecurityEvent({
        type: ENSEMBLE_SECURITY_EVENTS.IMPORTED,
        severity: 'LOW',
        source: 'EnsembleManager.importElement',
        details: `Imported ensemble: ${metadata.name} with ${metadata.elements.length} elements`
      });

      return ensemble;

    } catch (error) {
      SecurityMonitor.logSecurityEvent({
        type: ENSEMBLE_SECURITY_EVENTS.IMPORTED,
        severity: 'MEDIUM',
        source: 'EnsembleManager.importElement',
        details: `Failed to import ensemble: ${error}`
      });
      throw new Error(`Failed to import ensemble: ${error}`);
    }
  }

  /**
   * Export an ensemble to external format
   *
   * @param element - Ensemble to export
   * @param format - Output format (json, yaml, markdown)
   * @returns Promise resolving to serialized string
   */
  override async exportElement(
    element: Ensemble,
    format: 'json' | 'yaml' | 'markdown' = 'markdown'
  ): Promise<string> {
    if (format === 'json') {
      return JSON.stringify(element.definitionExportData(JSON.parse(element.serializeToJSON())), null, 2);
    }

    // For YAML and Markdown, use the same format (frontmatter + content)
    return this.serializeElement(element);
  }

  /**
   * Create a new ensemble with metadata
   *
   * @param metadata - Partial metadata for the ensemble
   * @returns Promise resolving to new Ensemble instance
   */
  async create(metadata: Partial<EnsembleMetadata> & { instructions?: string; content?: string }, intent?: DefinitionIntent): Promise<Ensemble> {
    // Use specialized validator for input validation
    // Note: element_type resolution is handled by the handler layer before calling create().
    // Elements should already have element_type set when they arrive here.
    this.validateSourceMetadata(metadata);
    const resourceLimits = authoredResourceLimits(metadata);
    const validationResult = await this.validateAuthoredCreate(metadata, {
      name: metadata.name,
      description: metadata.description,
      elements: metadata.elements || [],
      resourceLimits,
      allowNested: metadata.allowNested,
      maxNestingDepth: metadata.maxNestingDepth
    }, intent);

    if (!validationResult.isValid) {
      throw new Error(`Validation failed: ${validationResult.errors.join(', ')}`);
    }

    // Log warnings if any
    if (validationResult.warnings.length > 0) {
      logger.warn(`Ensemble creation warnings: ${validationResult.warnings.join(', ')}`);
    }

    // Ensure required fields
    if (!metadata.name) {
      throw new Error('Ensemble must have a name');
    }
    const ensembleName = metadata.name;

    let rawElements = metadata.elements || [];

    // Migrate legacy element fields (name -> element_name, type -> element_type)
    // This ensures backwards compatibility with API calls using old field names
    const migratedElements: EnsembleElement[] = rawElements.map((elem: any, index: number) => {
      // Support both element_name (new standard) and name (legacy)
      const elementName = effectiveEnsembleMemberName(elem);
      if (typeof elementName !== 'string' || !elementName) {
        throw new Error(`Element at index ${index} must have element_name (or name for backwards compatibility)`);
      }
      // Log deprecation warning if using legacy 'name' field
      if (elem.name && !elem.element_name) {
        this.warnOnceForLegacyElementField(ensembleName, index, 'name');
      }

      // Support both element_type (new standard) and type (legacy)
      // Issue #466: No longer defaults to 'skill' — callers must provide type
      // or pass managers for portfolio resolution
      const elementType = elem.element_type || elem.type;
      if (!elementType) {
        throw new Error(
          `Element '${elementName}' at index ${index} has no element_type. ` +
          `Provide element_type explicitly or ensure the element exists in the portfolio.`
        );
      }
      // Log deprecation warning if using legacy 'type' field
      if (elem.type && !elem.element_type) {
        this.warnOnceForLegacyElementField(ensembleName, index, 'type');
      }

      return {
        element_name: elementName,
        element_type: elementType,
        role: elem.role || ENSEMBLE_DEFAULTS.ELEMENT_ROLE,
        priority: elem.priority ?? ENSEMBLE_DEFAULTS.PRIORITY,
        activation: elem.activation || 'always',
        condition: elem.condition,
        dependencies: elem.dependencies,
        purpose: elem.purpose
      } as EnsembleElement;
    });

    // Set defaults for optional fields
    const fullMetadata: EnsembleMetadata = {
      name: metadata.name,
      description: metadata.description || '',
      version: metadata.version || '1.0.0',
      author: metadata.author,
      created: metadata.created || new Date().toISOString(),
      modified: metadata.modified || new Date().toISOString(),
      tags: metadata.tags || [],
      activationStrategy: metadata.activationStrategy || (metadata as any).activation_strategy || ENSEMBLE_DEFAULTS.ACTIVATION_STRATEGY,
      conflictResolution: metadata.conflictResolution || (metadata as any).conflict_resolution || ENSEMBLE_DEFAULTS.CONFLICT_RESOLUTION,
      contextSharing: metadata.contextSharing || ENSEMBLE_DEFAULTS.CONTEXT_SHARING,
      resourceLimits,
      allowNested: metadata.allowNested ?? ENSEMBLE_DEFAULTS.ALLOW_NESTED,
      maxNestingDepth: declaredNestingDepth(metadata),
      elements: migratedElements,
      // Issue #524 — Gatekeeper policy (symmetric with buildMetadata deserialization)
      gatekeeper: sanitizeGatekeeperPolicy((metadata as any).gatekeeper, metadata.name, 'ensemble', metadata as unknown as Record<string, unknown>),
    };

    // Use inherited getElementFilename() for consistent filename normalization
    const filename = this.getElementFilename(fullMetadata.name);

    const ensemble = await this.saveNewElement(fullMetadata.name, async options => {
      // Create ensemble
      const ensemble = new Ensemble(fullMetadata, fullMetadata.elements, this.metadataService);

      // Set instructions and content if provided (v2.0 dual-field architecture)
      if (metadata.instructions) {
        ensemble.instructions = metadata.instructions;
      }
      if (metadata.content) {
        ensemble.content = metadata.content;
      }

      // Save to disk
      await this.validatePreparedRequest(ensemble, filename, 'metadata.');
      await this.save(ensemble, filename, options);
      return ensemble;
    });
    // Note: No reload() here — save() caches the element correctly.
    // See Issue #491 for why PersonaManager's reload-after-create was removed.

    // Log creation
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'EnsembleManager.create',
      details: `Created ensemble: ${ensemble.metadata.name}`,
      additionalData: {
        elementCount: ensemble.metadata.elements.length,
        activationStrategy: ensemble.metadata.activationStrategy,
        conflictResolution: ensemble.metadata.conflictResolution
      }
    });

    return ensemble;
  }

  /**
   * Validate an ensemble
   * Delegates to ensemble's own validate method
   *
   * @param element - Ensemble to validate
   * @returns Validation result
   */
  override validate(element: Ensemble): ElementValidationResult {
    return element.validate();
  }

  /** Emit the completed deletion once for every deletion entry point. */
  protected override afterDelete(filePath: string, displayName?: string): Promise<void> {
    const label = displayName ? `${displayName} (${filePath})` : filePath;
    SecurityMonitor.logSecurityEvent({
      type: ENSEMBLE_SECURITY_EVENTS.DELETED,
      severity: 'LOW',
      source: 'EnsembleManager.afterDelete',
      details: `Successfully deleted ensemble: ${label}`
    });
    return Promise.resolve();
  }

  /**
   * Apply listed active status based on the per-session activation set
   */
  protected override async decorateListed(ensembles: Ensemble[]): Promise<void> {
    // Apply ACTIVE status to ensembles in the per-session activation set
    await visitSequentially(ensembles[Symbol.iterator](), async (ensemble) => {
      if (this.getActivationSet().has(ensemble.metadata.name)) {
        // Call activate() to set status to ACTIVE
        await ensemble.activate();
      }
    });
  }

  activateEnsemble(identifier: string, lookup: ElementManagerLookup) { return this.lifecycle.activate(identifier, lookup); }
  deactivateEnsemble(identifier: string, lookup: ElementManagerLookup) { return this.lifecycle.deactivate(identifier, lookup); }
  restoreEnsemble(identifier: string, lookup: ElementManagerLookup) { return this.lifecycle.restore(identifier, lookup); }
  /** Stateless templates have no live key. Only expose those prepared in this session. */
  hasPreparedTemplate(ensemble: Ensemble, reference: string): boolean {
    const receipt = this.lifecycle.getReceipt(this.storageReferenceOf(ensemble));
    if (!receipt) return false;
    return Array.from(receipt.members.values()).some(member =>
      member.type === ElementType.TEMPLATE && member.reference === reference);
  }

  rebuildRestoredReceipts(lookup: ElementManagerLookup) { return this.lifecycle.rebuild(lookup); }

  override prepareDeletedActivation(locator: string, name: string): (() => boolean) | undefined {
    const clear = super.prepareDeletedActivation(locator, this.lifecycle.getReceipt(locator)?.name ?? name);
    const drop = this.lifecycle.captureReceiptDeletion(locator);
    return () => {
      const released = clear?.() ?? true;
      if (released) drop();
      return released;
    };
  }

  protected override afterActivationReleased(key: string, result: ReturnType<BaseElementManager<Ensemble>['releaseActivationReference']>): ReturnType<BaseElementManager<Ensemble>['releaseActivationReference']> {
    // The shared selector names the cached definition the key refers to; an ambiguous key gives no advice.
    const cached = this.getCachedElementsForCurrentNamespace().map(item => ({ reference: item.id, name: item.metadata.name, item }));
    const members = resolveNamedCandidate(key, cached).selected?.item.metadata.elements;
    const memberNames = members?.map(member => `${member.element_type} ${JSON.stringify(member.element_name)}`).join(', ');
    const memberAdvice = memberNames ? ` Known members: ${memberNames}.` : '';
    return { ...result, message: `Ensemble ${JSON.stringify(key)} reference cleared, but its definition could not be loaded or no longer exists; ` +
      `its members were NOT deactivated. Deactivate any you no longer need individually.${memberAdvice}` };
  }

  /**
   * Get all active ensembles
   *
   * @returns List of active ensembles
   */
  async getActiveEnsembles(): Promise<Ensemble[]> {
    return this.resolveActiveReferences();
  }

  /** Report pressure and await retained-reference notices only at the cleanup threshold. */
  private reportActiveSetPressure(): Promise<string[]> {
    return this.reportActivationPressure('ensembles', 'EnsembleManager.reportActiveSetPressure', () => this.collectRetainedReferenceNotices(), true);
  }

  /** A failed or empty lookup is uncertainty, never authority to deactivate a reference. */
  private collectRetainedReferenceNotices(): Promise<string[]> {
    return this.retainedReferenceNotices('ensemble', async key => !!await this.findByName(key), this.activationMetricsTracker,
      'While it fails to load, policy evaluation is unavailable.');
  }
}

function declaredNestingDepth(data: {max_nesting_depth?: number; maxNestingDepth?: number}): number {
  if (data.max_nesting_depth) return data.max_nesting_depth;
  if (data.maxNestingDepth !== undefined) return data.maxNestingDepth;
  if (data.max_nesting_depth !== undefined) return data.max_nesting_depth;
  return ENSEMBLE_DEFAULTS.MAX_NESTING_DEPTH;
}
