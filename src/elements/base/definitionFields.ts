import type { DefinitionError } from '../../services/validation/definitionMessages.js';
import type { EnsembleElement, CircularDependency } from '../ensembles/types.js';
import type { IElement, ElementValidationResult, ValidationWarning } from '../../types/elements/IElement.js';
import { AGENT_LIMITS } from '../agents/constants.js';
import { ENSEMBLE_HARD_LIMITS } from '../ensembles/constants.js';
import type { SkillMetadata } from '../skills/Skill.js';
import type { TemplateMetadata } from '../templates/Template.js';

/** Each reference needs a URI; a title is recommended. */
function validateReferences(element: IElement, errors: DefinitionError[], warnings: ValidationWarning[]): void {
  if (element.references) {
    element.references.forEach((ref, index) => {
      if (!ref.uri || ref.uri.trim() === '') {
        errors.push({
          field: `references[${index}].uri`, code: 'MISSING_REFERENCE_URI',
          message: 'Reference URI is required'
        });
      }
      if (!ref.title || ref.title.trim() === '') {
        warnings.push({
          field: `references[${index}].title`,
          message: 'Reference title is recommended',
          severity: 'low'
        });
      }
    });
  }
}

/**
 * Core validation that all elements share.
 * Used by ordinary validation and prior to serialization.
 */
export function baseValidation(element: IElement): ElementValidationResult {
  const errors: DefinitionError[] = [];
  const warnings: ValidationWarning[] = [];
  const suggestions: string[] = [];

  // Validate required fields
  if (!element.id) {
    errors.push({ field: 'id', code: 'MISSING_ID', message: 'Element ID is required' });
  }

  if (!element.metadata.name || element.metadata.name.trim() === '') {
    errors.push({ field: 'metadata.name', code: 'MISSING_NAME', message: 'Element name is required' });
  }

  if (!element.metadata.description || element.metadata.description.trim() === '') {
    warnings.push({
      field: 'metadata.description',
      message: 'Element description is recommended',
      severity: 'medium'
    });
  }

  // Validate version format - more flexible to support LLM-generated content
  // Previously: Strict semver regex requiring X.Y.Z format caused skills activation failures
  // Now: Accept common version patterns that LLMs and humans naturally use
  // Note: Leading zeros are allowed (e.g., "01.02.03") but will be normalized to "1.2.3"
  // Security: No injection risk as version is just metadata, not executed
  const flexibleVersionRegex = /^\d+(\.\d+)?(\.\d+)?(-[a-zA-Z0-9.-]+)?(\+[a-zA-Z0-9.-]+)?$/;
  if (!flexibleVersionRegex.test(element.version)) {
    errors.push({
      field: 'version',
      message: 'Version must start with numbers in format: MAJOR[.MINOR][.PATCH][-PRERELEASE][+BUILD]. Valid examples: "1", "1.0", "1.0.0", "2.1", "1.0.0-beta", "1.0.0-alpha.1", "1.0.0+build123". The major version is required, minor and patch are optional. Note: Leading zeros (e.g., "01.02") are accepted but will be normalized to "1.2".',
      code: 'INVALID_VERSION_FORMAT'
    });
  }

  // Validate references
  validateReferences(element, errors, warnings);

  // Validate ratings if present
  if (element.ratings) {
    if (element.ratings.aiRating < 0 || element.ratings.aiRating > 5) {
      errors.push({
        field: 'ratings.aiRating', code: 'INVALID_AI_RATING',
        message: 'AI rating must be between 0 and 5'
      });
    }
    if (element.ratings.userRating !== undefined &&
        (element.ratings.userRating < 0 || element.ratings.userRating > 5)) {
      errors.push({
        field: 'ratings.userRating', code: 'INVALID_USER_RATING',
        message: 'User rating must be between 0 and 5'
      });
    }
  }

  // Add suggestions
  if (!element.metadata.tags || element.metadata.tags.length === 0) {
    suggestions.push('Consider adding tags to improve discoverability');
  }

  if (!element.metadata.author) {
    suggestions.push('Consider adding author information');
  }

  return {
    valid: errors.length === 0,
    errors: errors.length > 0 ? errors : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    suggestions: suggestions.length > 0 ? suggestions : undefined
  };
}

export function personaErrors(effectiveInstructions: string): DefinitionError[] {
  const errors: DefinitionError[] = [];
  if (!effectiveInstructions || effectiveInstructions.trim().length === 0) {
    errors.push({
      field: 'instructions',
      message: 'Persona instructions cannot be empty',
      code: 'EMPTY_INSTRUCTIONS', validationCode: 'EMPTY_PERSONA_INSTRUCTIONS'
    });
  }

  return errors;
}

export function validProficiency(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function validGoalCount(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= AGENT_LIMITS.MAX_GOALS;
}

export function validRisk(value: unknown, risks: readonly string[]): boolean {
  return typeof value === 'string' && risks.includes(value);
}

export const parameterTypes = {
  skill: ['string', 'number', 'boolean', 'enum', 'array'],
  agent: ['string', 'number', 'boolean'],
};

export function validParameterType(kind: keyof typeof parameterTypes, value: unknown): boolean {
  return typeof value === 'string' && parameterTypes[kind].includes(value);
}

export function skillErrors(instructions: string, metadata: SkillMetadata): DefinitionError[] {
  const errors: DefinitionError[] = [];
  // Instructions should not be empty
  if (!instructions || instructions.trim().length === 0) {
    errors.push({
      field: 'instructions',
      message: 'Skill instructions cannot be empty',
      code: 'EMPTY_INSTRUCTIONS', validationCode: 'EMPTY_SKILL_INSTRUCTIONS'
    });
  }

  const validComplexity = ['beginner', 'intermediate', 'advanced', 'expert'];
  if (metadata.complexity && !validComplexity.includes(metadata.complexity)) {
    errors.push({
      field: 'complexity',
      message: `Complexity must be one of: ${validComplexity.join(', ')}`,
      code: 'INVALID_COMPLEXITY'
    });
  }

  // Validate proficiency level
  if (metadata.proficiency_level !== undefined) {
    if (!validProficiency(metadata.proficiency_level)) {
      errors.push({
        field: 'proficiency_level',
        message: 'Proficiency level must be between 0 and 100',
        code: 'INVALID_PROFICIENCY'
      });
    }
  }

  // Validate parameters
  if (metadata.parameters) {
    metadata.parameters.forEach((param, index) => {
      if (!param.name || param.name.trim() === '') {
        errors.push({
          field: `parameters[${index}].name`,
          message: 'Parameter name is required',
          code: 'MISSING_PARAMETER_NAME'
        });
      }

      if (param.type !== undefined && !validParameterType('skill', param.type)) {
        errors.push({field: `parameters[${index}].type`, code: 'INVALID_PARAMETER_TYPE', message: 'Invalid parameter type'});
      }
      if (param.type === 'enum' && (!param.options || param.options.length === 0)) {
        errors.push({
          field: `parameters[${index}].options`,
          message: 'Enum parameter must have options defined',
          code: 'MISSING_ENUM_OPTIONS'
        });
      }
    });
  }

  return errors;
}

export function templateErrors(content: string, metadata: TemplateMetadata): DefinitionError[] {
  const errors: DefinitionError[] = [];
  // Template.validate() checks unmatched placeholders on the constructed trial template.
  if (!content || content.trim().length === 0) {
    errors.push({
      field: 'content',
      message: 'Template content cannot be empty',
      code: 'EMPTY_CONTENT'
    });
  }

  // Validate variables
  if (metadata.variables) {
    const variableNames = new Set<string>();

    metadata.variables.forEach((variable, index) => {
      // Check for duplicate names
      if (variableNames.has(variable.name)) {
        errors.push({
          field: `variables[${index}].name`,
          message: `Duplicate variable name '${variable.name}'`,
          code: 'DUPLICATE_VARIABLE'
        });
      }
      variableNames.add(variable.name);

      // Validate regex patterns
      if (variable.validation) {
        try {
          new RegExp(variable.validation);
        } catch (e) {
          errors.push({
            field: `variables[${index}].validation`,
            message: `Invalid regex pattern: ${e}`,
            code: 'INVALID_REGEX'
          });
        }
      }
    });
  }

  return errors;
}

export function agentErrors(extensions: Readonly<Record<string, unknown>> | undefined, frameworks: readonly string[], risks: readonly string[], metadata: object = {}): DefinitionError[] {
  const errors = agentValues(metadata, risks);
  // Validate decision framework
  if (extensions?.decisionFramework && !frameworks.includes(extensions.decisionFramework as string)) {
    errors.push({
      field: 'extensions.decisionFramework', code: 'INVALID_DECISION_FRAMEWORK',
      message: `Invalid decision framework. Must be one of: ${frameworks.join(', ')}`
    });
  }

  // Validate risk tolerance
  if (extensions?.riskTolerance && !validRisk(extensions.riskTolerance, risks)) {
    errors.push({
      field: 'extensions.riskTolerance', code: 'INVALID_RISK_TOLERANCE',
      message: `Invalid risk tolerance. Must be one of: ${risks.join(', ')}`
    });
  }

  return errors;
}

const limitNames: Record<string, string> = {
  maxMemoryMb: 'Memory limit', max_memory_mb: 'Memory limit', memoryMB: 'Memory limit',
  maxExecutionTimeMs: 'Execution time limit', max_execution_time_ms: 'Execution time limit',
  executionTimeMs: 'Execution time limit', maxConcurrent: 'Max concurrent',
};

export function resourceLimitErrors(limits: Record<string, unknown>): DefinitionError[] {
  return Object.entries(limitNames).flatMap(([key, label]) => {
    const value = limits[key];
    if (value === undefined || (typeof value === 'number' && Number.isFinite(value) && value > 0)) return [];
    return [{field: 'resourceLimits.' + key, code: 'INVALID_RESOURCE_LIMIT', message: label + ' must be a positive number'}];
  });
}

export function ensembleValues(metadata: object): DefinitionError[] {
  const fields = metadata as Record<string, unknown>;
  const errors: DefinitionError[] = [];
  for (const depth of [fields.maxNestingDepth, fields.max_nesting_depth]) {
    if (depth !== undefined && (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 1 || depth > ENSEMBLE_HARD_LIMITS.MAX_NESTING_DEPTH)) {
      errors.push({field: 'maxNestingDepth', code: 'INVALID_NESTING_DEPTH', message: 'maxNestingDepth must be an integer between 1 and 10'});
    }
  }
  for (const limits of [fields.resourceLimits, fields.resource_limits]) {
    if (limits && typeof limits === 'object') errors.push(...resourceLimitErrors(limits as Record<string, unknown>));
  }
  return errors;
}

function agentValues(metadata: object, risks: readonly string[]): DefinitionError[] {
  const {maxConcurrentGoals: max, riskTolerance, goal} = metadata as {
    maxConcurrentGoals?: number; riskTolerance?: string; goal?: {parameters?: Array<{type?: string}>};
  };
  const errors: DefinitionError[] = [];
  if (max !== undefined && !validGoalCount(max)) {
    errors.push({field: 'maxConcurrentGoals', code: 'INVALID_MAX_CONCURRENT_GOALS', message: 'Invalid maximum concurrent goal count'});
  }
  if (riskTolerance !== undefined && !validRisk(riskTolerance, risks)) {
    errors.push({field: 'riskTolerance', code: 'INVALID_RISK_TOLERANCE', message: 'Invalid risk tolerance'});
  }
  if (Array.isArray(goal?.parameters)) goal.parameters.forEach((parameter, index) => {
    if (parameter?.type !== undefined && !validParameterType('agent', parameter.type)) {
      errors.push({field: `goal.parameters[${index}].type`, code: 'INVALID_GOAL_PARAMETER_TYPE', message: 'Invalid goal parameter type'});
    }
  });
  return errors;
}

function detectAllCircularDependencies(elements: readonly EnsembleElement[]): CircularDependency[] {
  const cycles: CircularDependency[] = [];
  const visited = new Set<string>();
  const recursionStack = new Set<string>();
  const pathStack: string[] = [];

  const findCycles = (node: string): void => {
    visited.add(node);
    recursionStack.add(node);
    pathStack.push(node);

    const element = elements.find(item => item.element_name === node);
    if (element?.dependencies) {
      for (const dep of element.dependencies) {
        if (!elements.some(item => item.element_name === dep)) continue;

        if (!visited.has(dep)) {
          findCycles(dep);
        } else if (recursionStack.has(dep)) {
          // Found a cycle
          const cycleStart = pathStack.indexOf(dep);
          const cyclePath = [...pathStack.slice(cycleStart), dep];
          cycles.push({
            path: cyclePath,
            message: `circular dependency: ${cyclePath.join(' -> ')}`
          });
        }
      }
    }

    pathStack.pop();
    recursionStack.delete(node);
  };

  for (const element of elements) {
    if (!visited.has(element.element_name)) {
      findCycles(element.element_name);
    }
  }

  return cycles;
}

export function graphErrors(elements: readonly EnsembleElement[]): DefinitionError[] {
  const errors: DefinitionError[] = [];
  // Check for circular dependencies
  const circular = detectAllCircularDependencies(elements);
  for (const cycle of circular) {
    errors.push({
      field: 'dependencies', code: 'CIRCULAR_DEPENDENCY',
      memberIndex: elements.findIndex(member => member.element_name === cycle.path[0]),
      message: cycle.message,
      severity: 'high'
    });
  }

  // Check for orphaned dependencies
  for (const [index, element] of elements.entries()) {
    for (const dep of element.dependencies ?? []) {
      if (!elements.some(item => item.element_name === dep)) {
        errors.push({
          memberIndex: index,
          field: `${element.element_name}.dependencies`, code: 'MISSING_DEPENDENCY',
          message: `Dependency '${dep}' not found in ensemble`,
          severity: 'medium'
        });
      }
    }
  }

  return errors;
}
