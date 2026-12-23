import type { DefinitionError } from '../../services/validation/definitionMessages.js';
import type { EnsembleElement, CircularDependency } from '../ensembles/types.js';
import type { IElement, ElementValidationResult, ValidationWarning } from '../../types/elements/IElement.js';
import type { MEMORY_CONSTANTS } from '../memories/constants.js';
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
    if (metadata.proficiency_level < 0 || metadata.proficiency_level > 100) {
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

export function agentErrors(extensions: Readonly<Record<string, unknown>> | undefined, frameworks: readonly string[], risks: readonly string[]): DefinitionError[] {
  const errors: DefinitionError[] = [];
  // Validate decision framework
  if (extensions?.decisionFramework && !frameworks.includes(extensions.decisionFramework as string)) {
    errors.push({
      field: 'extensions.decisionFramework', code: 'INVALID_DECISION_FRAMEWORK',
      message: `Invalid decision framework. Must be one of: ${frameworks.join(', ')}`
    });
  }

  // Validate risk tolerance
  if (extensions?.riskTolerance && !risks.includes(extensions.riskTolerance as string)) {
    errors.push({
      field: 'extensions.riskTolerance', code: 'INVALID_RISK_TOLERANCE',
      message: `Invalid risk tolerance. Must be one of: ${risks.join(', ')}`
    });
  }

  return errors;
}

export function memoryErrors(
  retentionDays: number,
  maxEntries: number,
  limits: Pick<typeof MEMORY_CONSTANTS, 'MIN_RETENTION_DAYS' | 'MAX_RETENTION_DAYS' | 'MAX_ENTRIES_DEFAULT'>,
): DefinitionError[] {
  const errors: DefinitionError[] = [];
  // Additional memory-specific validation

  if (retentionDays < limits.MIN_RETENTION_DAYS || retentionDays > limits.MAX_RETENTION_DAYS) {
    errors.push({
      field: 'retentionDays', code: 'INVALID_RETENTION_DAYS',
      message: `Retention days must be between ${limits.MIN_RETENTION_DAYS} and ${limits.MAX_RETENTION_DAYS}`,
      severity: 'error'
    });
  }

  if (maxEntries < 1 || maxEntries > limits.MAX_ENTRIES_DEFAULT) {
    errors.push({
      field: 'maxEntries', code: 'INVALID_MAX_ENTRIES',
      message: `Max entries must be between 1 and ${limits.MAX_ENTRIES_DEFAULT}`,
      severity: 'error'
    });
  }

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
