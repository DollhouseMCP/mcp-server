/**
 * EnsembleElementValidator - Specialized validator for Ensemble elements
 *
 * Extends GenericElementValidator to add Ensemble-specific validation:
 * - Element type validation against valid types
 * - Circular dependency detection
 * - Nested ensemble depth validation
 * - Activation strategy validation
 * - Conflict resolution validation
 */

import { effectiveEnsembleMemberName, ensembleMemberTypeIssues, isConditionLength, normalizeEnsembleContextSharing } from '../../elements/ensembles/ensembleConfiguration.js';
import { isValidCondition } from '../../elements/ensembles/conditionEvaluator.js';
import { snakeCaseAliases } from './requestTypeFields.js';
import { ElementType } from '../../portfolio/types.js';
import { GenericElementValidator } from './GenericElementValidator.js';
import { ValidationResult, ValidatorHelpers, ElementValidationOptions } from './ElementValidator.js';
import { ValidationService } from './ValidationService.js';
import { TriggerValidationService } from './TriggerValidationService.js';
import { MetadataService } from '../MetadataService.js';
import {
  ACTIVATION_STRATEGIES,
  CONFLICT_STRATEGIES,
  ELEMENT_ROLES,
  ACTIVATION_MODES,
  ENSEMBLE_LIMITS,
  getEffectiveLimits,
  ENSEMBLE_DEFAULTS
} from '../../elements/ensembles/constants.js';

const VALID_ELEMENT_TYPES: ElementType[] = [
  ElementType.PERSONA,
  ElementType.SKILL,
  ElementType.TEMPLATE,
  ElementType.AGENT,
  ElementType.MEMORY,
  ElementType.ENSEMBLE
];

/**
 * Map singular type names to their plural ElementType equivalents
 * Allows users to specify 'skill' instead of 'skills', etc.
 */
const SINGULAR_TO_PLURAL_TYPE_MAP: Record<string, ElementType> = {
  'persona': ElementType.PERSONA,
  'skill': ElementType.SKILL,
  'template': ElementType.TEMPLATE,
  'agent': ElementType.AGENT,
  'memory': ElementType.MEMORY,
  'ensemble': ElementType.ENSEMBLE,
  // Also include plural forms for direct lookup
  'personas': ElementType.PERSONA,
  'skills': ElementType.SKILL,
  'templates': ElementType.TEMPLATE,
  'agents': ElementType.AGENT,
  'memories': ElementType.MEMORY,
  'ensembles': ElementType.ENSEMBLE
};

/**
 * Normalize element type to ElementType enum value
 * Accepts both singular ('skill') and plural ('skills') forms
 */
function normalizeElementType(type: unknown): ElementType | null {
  if (typeof type !== 'string') return null;
  const normalized = type.toLowerCase();
  return Object.hasOwn(SINGULAR_TO_PLURAL_TYPE_MAP, normalized) ? SINGULAR_TO_PLURAL_TYPE_MAP[normalized] : null;
}

interface EnsembleElement {
  // Support both new (element_name/element_type) and legacy (name/type) field names
  element_name?: string;
  element_type?: string;
  name?: string;  // Legacy - deprecated
  type?: string;  // Legacy - deprecated
  role?: string;
  activation?: string;
  condition?: string;
  dependencies?: string[];
  purpose?: string;
}

interface EnsembleValidationContext {
  elements: unknown[];
  allowNested: unknown;
  maxNestingDepth: unknown;
  conditionLimit: number;
  storedOmissions: ReadonlySet<string>;
  elementNames: Set<string>;
  dependencies: Map<string, Set<string>>;
  errors: string[];
  warnings: string[];
}

export class EnsembleElementValidator extends GenericElementValidator {
  protected override readonly typeControlFields = [
    'activationStrategy', 'conflictResolution', 'contextSharing', 'elements.*.element_type',
    'elements.*.type', 'elements.*.role', 'elements.*.activation', 'elements.*.condition'
  ];
  protected override readonly typeFieldAliases = {
    ...snakeCaseAliases(
      'activationStrategy', 'conflictResolution', 'contextSharing',
      'resourceLimits', 'resourceLimits.maxConditionLength', 'allowNested', 'maxNestingDepth',
    ),
    'resourceLimits.max_memory_mb': 'resourceLimits.memoryMB',
    'resourceLimits.maxMemoryMb': 'resourceLimits.memoryMB',
    'resourceLimits.max_execution_time_ms': 'resourceLimits.executionTimeMs',
    'resourceLimits.maxExecutionTimeMs': 'resourceLimits.executionTimeMs',
  };
  protected override readonly typeDependencyGroups = [['elements', 'allowNested', 'maxNestingDepth', 'resourceLimits']];

  constructor(
    validationService: ValidationService,
    triggerValidationService: TriggerValidationService,
    metadataService: MetadataService
  ) {
    super(ElementType.ENSEMBLE, validationService, triggerValidationService, metadataService);
  }

  /**
   * Override validateCreate to add ensemble-specific validation
   */
  override async validateCreate(
    data: unknown,
    options?: ElementValidationOptions
  ): Promise<ValidationResult> {
    // First run generic validation
    const baseResult = await super.validateCreate(data, options);
    const suggestions = [...(baseResult.suggestions || [])];

    if (!data || typeof data !== 'object') {
      return baseResult;
    }

    const record = data as Record<string, unknown>;

    // Ensemble-specific suggestions
    if (!record.elements || (Array.isArray(record.elements) && record.elements.length === 0)) {
      baseResult.warnings.push('Ensemble has no elements defined');
    }

    if (!record.conflictResolution && !record.conflict_resolution) {
      suggestions.push('Consider specifying a conflict resolution strategy');
    }

    baseResult.suggestions = suggestions.length ? suggestions : undefined;
    return baseResult;
  }

  protected override validateTypeFields(
    record: Record<string, unknown>, errors: string[], warnings: string[],
    issues: {path: string; message: string}[] = [], element?: Record<string, unknown>
  ): void {
    const memberIssues = ensembleMemberTypeIssues(record.elements);
    if (memberIssues.length) {
      issues.push(...memberIssues);
      errors.push(...memberIssues.map(issue => issue.message));
      return;
    }
    // Validate activation strategy
    if (record.activationStrategy || record.activation_strategy) {
      const strategy = record.activationStrategy || record.activation_strategy;
      const strategyResult = this.validateActivationStrategy(strategy);
      this.appendValidationResult(strategyResult, errors, warnings);
    }

    // Validate conflict resolution
    if (record.conflictResolution || record.conflict_resolution) {
      const resolution = record.conflictResolution || record.conflict_resolution;
      const resolutionResult = this.validateConflictResolution(resolution);
      this.appendValidationResult(resolutionResult, errors, warnings);
    }

    // Validate context sharing
    if (record.contextSharing || record.context_sharing) {
      const sharing = record.contextSharing || record.context_sharing;
      const sharingResult = this.validateContextSharing(sharing);
      this.appendValidationResult(sharingResult, errors, warnings);
    }

    // Include the stored override on partial member edits and recheck members on limit changes.
    const limits = record.resourceLimits as Record<string, unknown> | undefined;
    const override = limits?.maxConditionLength;
    const maxConditionLength = isConditionLength(override) ? override : undefined;
    if (override !== undefined && maxConditionLength === undefined) {
      errors.push('Maximum condition length must be a positive integer');
    }

    // Validate ensemble elements
    if (record.elements) {
      // Use ternary to properly handle falsy values (|| treats false/0 as falsy)
      const allowNested = record.allowNested !== undefined ? record.allowNested : record.allow_nested;
      const maxNestingDepth = record.maxNestingDepth !== undefined ? record.maxNestingDepth : record.max_nesting_depth;
      const elementsResult = this.validateEnsembleElements(
        record.elements, allowNested, maxNestingDepth, maxConditionLength, element
      );
      this.appendValidationResult(elementsResult, errors, warnings);
    }

    // Validate resource limits if present
    if (limits) {
      const limitsResult = this.validateResourceLimits(limits);
      this.appendValidationResult(limitsResult, errors, warnings);
    }
  }

  // Partial edits project the entire member array. An omitted legacy condition on
  // another member must not block a repair or allow a new omission.
  private storedConditionOmissions(element?: Record<string, unknown>): Set<string> {
    const members = (element?.metadata as { elements?: EnsembleElement[] } | undefined)?.elements;
    const omitted = new Set<string>();
    if (Array.isArray(members)) {
      for (const member of members) {
        if (member?.activation === 'conditional' && member.condition === undefined && member.element_name) {
          omitted.add(member.element_name);
        }
      }
    }
    return omitted;
  }

  /**
   * Validate activation strategy
   */
  private validateActivationStrategy(strategy: unknown): ValidationResult {
    if (typeof strategy !== 'string') {
      return ValidatorHelpers.fail(['Activation strategy must be a string']);
    }

    if (!ACTIVATION_STRATEGIES.includes(strategy as any)) {
      return ValidatorHelpers.fail([
        `Invalid activation strategy '${strategy}'. Valid options: ${ACTIVATION_STRATEGIES.join(', ')}`
      ]);
    }

    return ValidatorHelpers.pass();
  }

  /**
   * Validate conflict resolution strategy
   */
  private validateConflictResolution(resolution: unknown): ValidationResult {
    if (typeof resolution !== 'string') {
      return ValidatorHelpers.fail(['Conflict resolution must be a string']);
    }

    if (!CONFLICT_STRATEGIES.includes(resolution as any)) {
      return ValidatorHelpers.fail([
        `Invalid conflict resolution '${resolution}'. Valid options: ${CONFLICT_STRATEGIES.join(', ')}`
      ]);
    }

    return ValidatorHelpers.pass();
  }

  /**
   * Validate context sharing mode
   */
  private validateContextSharing(value: unknown): ValidationResult {
    const sharing = normalizeEnsembleContextSharing(value);
    if (typeof sharing !== 'string') {
      return ValidatorHelpers.fail(['Context sharing must be a string']);
    }

    if (!['none', 'selective', 'full'].includes(sharing as any)) {
      return ValidatorHelpers.fail([
        `Invalid context sharing mode '${sharing}'. Valid options: ${['none', 'selective', 'full'].join(', ')}`
      ]);
    }

    return ValidatorHelpers.pass();
  }

  /**
   * Validate ensemble elements array
   */
  private validateEnsembleElements(
    elements: unknown,
    allowNested: unknown,
    maxNestingDepth: unknown,
    maxConditionLength?: number,
    element?: Record<string, unknown>
  ): ValidationResult {
    if (!Array.isArray(elements)) {
      return ValidatorHelpers.fail(['Elements must be an array']);
    }

    const errors: string[] = [];
    const warnings: string[] = [];

    if (elements.length === 0) {
      warnings.push('Ensemble has no elements');
      return { isValid: true, errors, warnings };
    }

    if (elements.length > ENSEMBLE_LIMITS.MAX_ELEMENTS) {
      errors.push(`Ensemble cannot have more than ${ENSEMBLE_LIMITS.MAX_ELEMENTS} elements`);
    }

    // Track element names for circular dependency detection
    const elementNames = new Set<string>();
    const dependencies = new Map<string, Set<string>>();
    const context: EnsembleValidationContext = {
      elements, allowNested, maxNestingDepth, elementNames, dependencies, errors, warnings,
      conditionLimit: getEffectiveLimits({ maxConditionLength }).MAX_CONDITION_LENGTH,
      storedOmissions: this.storedConditionOmissions(element)
    };

    for (let i = 0; i < elements.length; i++) {
      this.validateEnsembleMember(elements[i], i, context);
    }

    // Detect circular dependencies
    const circularDeps = this.detectCircularDependencies(dependencies);
    if (circularDeps.length > 0) {
      errors.push(`Circular dependencies detected: ${circularDeps.join(' -> ')}`);
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings
    };
  }

  /**
   * Detect circular dependencies in element graph
   */
  private detectCircularDependencies(dependencies: Map<string, Set<string>>): string[] {
    const visited = new Set<string>();
    const recursionStack = new Set<string>();
    const path: string[] = [];

    const hasCycle = (node: string): boolean => {
      visited.add(node);
      recursionStack.add(node);
      path.push(node);

      const deps = dependencies.get(node);
      if (deps) {
        for (const dep of deps) {
          if (!visited.has(dep)) {
            if (hasCycle(dep)) {
              return true;
            }
          } else if (recursionStack.has(dep)) {
            // Found cycle
            return true;
          }
        }
      }

      recursionStack.delete(node);
      path.pop();
      return false;
    };

    for (const node of dependencies.keys()) {
      if (!visited.has(node)) {
        if (hasCycle(node)) {
          // Return the cycle path
          const cycleStart = path.findIndex(n => path.lastIndexOf(n) !== path.indexOf(n));
          if (cycleStart >= 0) {
            return path.slice(cycleStart);
          }
          return path;
        }
      }
    }

    return [];
  }

  /**
   * Validate resource limits
   */
  private validateResourceLimits(limits: unknown): ValidationResult {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
      return ValidatorHelpers.fail(['Resource limits must be an object']);
    }

    const limitsObj = limits as Record<string, unknown>;
    const warnings: string[] = [];

    const memoryResult = this.validateMemoryLimit(limitsObj, warnings);
    if (memoryResult) return memoryResult;

    // Validate execution time
    if (limitsObj.executionTimeMs !== undefined) {
      if (typeof limitsObj.executionTimeMs !== 'number' || limitsObj.executionTimeMs <= 0) {
        return ValidatorHelpers.fail(['Execution time limit must be a positive number']);
      }
      if (limitsObj.executionTimeMs > 60000) {
        warnings.push(`Long execution time limit (${limitsObj.executionTimeMs}ms) may cause timeouts`);
      }
    }

    // Validate concurrent activations
    if (limitsObj.maxConcurrent !== undefined) {
      if (typeof limitsObj.maxConcurrent !== 'number' || limitsObj.maxConcurrent <= 0) {
        return ValidatorHelpers.fail(['Max concurrent must be a positive number']);
      }
      if (limitsObj.maxConcurrent > 10) {
        warnings.push(`High concurrent limit (${limitsObj.maxConcurrent}) may cause resource contention`);
      }
    }

    return {
      isValid: true,
      errors: [],
      warnings
    };
  }

  private validateMemberType(elem: EnsembleElement, elemName: string, allowNested: unknown, maxNestingDepth: unknown, errors: string[]): void {
    // Support both element_type (new) and type (legacy) field names
    const elemType = elem.element_type || elem.type;

    // Validate element type - accept both singular and plural forms
    const normalizedElemType = elemType ? normalizeElementType(elemType) : null;
    if (!elemType) {
      errors.push(`Element '${elemName}' is missing required 'element_type' (or 'type') field`);
    } else if (!normalizedElemType) {
      errors.push(
        `Element '${elemName}' has invalid type '${elemType}'. Valid types: ${VALID_ELEMENT_TYPES.join(', ')}`
      );
    }

    // Check for nested ensembles - normalize type for comparison
    if (normalizedElemType === ElementType.ENSEMBLE) {
      if (allowNested !== true) {
        errors.push(`Nested ensemble '${elemName}' not allowed (set allowNested: true to enable)`);
      } else {
        // Validate nesting depth
        const depth = typeof maxNestingDepth === 'number' ? maxNestingDepth : ENSEMBLE_LIMITS.MAX_NESTING_DEPTH;
        if (depth <= 0) {
          errors.push(`Maximum nesting depth exceeded for ensemble '${elemName}'`);
        }
      }
    }
  }

  private validateMemberActivation(elem: EnsembleElement, elemName: string, context: EnsembleValidationContext): void {
    const { errors, warnings, conditionLimit } = context;
    // Validate element role
    if (elem.role && !ELEMENT_ROLES.includes(elem.role as any)) {
      errors.push(
        `Element '${elemName}' has invalid role '${elem.role}'. Valid roles: ${ELEMENT_ROLES.join(', ')}`
      );
    } else if (!elem.role) {
      // Issue #365: Warn when role defaults are applied
      warnings.push(
        `Element '${elemName}' has no role specified, will default to '${ENSEMBLE_DEFAULTS.ELEMENT_ROLE}'. Valid roles: ${ELEMENT_ROLES.join(', ')}`
      );
    }

    // Validate activation mode
    if (elem.activation && !ACTIVATION_MODES.includes(elem.activation as any)) {
      errors.push(
        `Element '${elemName}' has invalid activation '${elem.activation}'. Valid modes: ${ACTIVATION_MODES.join(', ')}`
      );
    }

    const legacyOmission = elem.condition === undefined && context.storedOmissions.has(elemName);
    if (elem.activation === 'conditional' && !legacyOmission && !elem.condition?.trim()) {
      errors.push(`Element '${elemName}' has conditional activation but no condition specified`);
    } else if (elem.condition != null && !isValidCondition(elem.condition, conditionLimit)) {
      errors.push(`Element '${elemName}' has an invalid condition. Use an expression such as "priority > 40" within ${conditionLimit} characters.`);
    }
  }

  private validateMemberDependencies(elem: EnsembleElement, elemName: string, context: EnsembleValidationContext): void {
    const { dependencies, elementNames, elements, warnings, errors } = context;
    // Track dependencies for circular detection
    if (elem.dependencies && Array.isArray(elem.dependencies)) {
      dependencies.set(elemName, new Set(elem.dependencies));

      // Check that dependencies exist
      for (const dep of elem.dependencies) {
        const depExists = elementNames.has(dep) || elements.some(e => {
          if (e === null || typeof e !== 'object') return false;
          const el = e as EnsembleElement;
          return effectiveEnsembleMemberName(el) === dep;
        });
        if (!depExists) {
          warnings.push(`Element '${elemName}' depends on unknown element '${dep}'`);
        }
      }

      if (elem.dependencies.length > ENSEMBLE_LIMITS.MAX_DEPENDENCIES) {
        errors.push(
          `Element '${elemName}' has too many dependencies (${elem.dependencies.length} > ${ENSEMBLE_LIMITS.MAX_DEPENDENCIES})`
        );
      }
    }
  }

  private validateEnsembleMember(element: unknown, i: number, context: EnsembleValidationContext): void {
    const { allowNested, maxNestingDepth, elementNames, errors } = context;
    if (!element || typeof element !== 'object') {
      errors.push(`Element at index ${i} must be an object`);
      return;
    }

    const elem = element as EnsembleElement;

    // Support both element_name (new) and name (legacy) field names
    const elemName = effectiveEnsembleMemberName(elem);

    // Validate element name
    if (!elemName) {
      errors.push(`Element at index ${i} is missing required 'element_name' (or 'name') field`);
      return;
    }

    if (typeof elemName !== 'string') {
      errors.push(`Element at index ${i} 'element_name' (or 'name') must be a string or number`);
      return;
    }

    if (elementNames.has(elemName)) {
      errors.push(`Duplicate element name '${elemName}' at index ${i}`);
    }
    elementNames.add(elemName);

    this.validateMemberType(elem, elemName, allowNested, maxNestingDepth, errors);

    this.validateMemberActivation(elem, elemName, context);

    this.validateMemberDependencies(elem, elemName, context);
  }

  private validateMemoryLimit(limitsObj: Record<string, unknown>, warnings: string[]): ValidationResult | undefined {
    // Validate memory limit
    if (limitsObj.memoryMB !== undefined) {
      if (typeof limitsObj.memoryMB !== 'number' || limitsObj.memoryMB <= 0) {
        return ValidatorHelpers.fail(['Memory limit must be a positive number']);
      }
      if (limitsObj.memoryMB > 1024) {
        warnings.push(`High memory limit (${limitsObj.memoryMB}MB) may impact performance`);
      }
    }

    return undefined;
  }
}
