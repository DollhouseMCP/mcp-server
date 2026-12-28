import type { ValidationError } from '../../types/elements/IElement.js';
import { AGENT_LIMITS, DECISION_FRAMEWORKS, RISK_TOLERANCE_LEVELS } from '../../elements/agents/constants.js';
import { MEMORY_CONSTANTS } from '../../elements/memories/constants.js';

export const neutralMessage = 'The definition did not pass validation.';

// Admission and presentation use the same closed vocabulary. Neither needs
// to render the original validator diagnostic, which can contain source text.
const messages = {
  MISSING_PARAMETER_NAME: 'Parameter name is required',
  MISSING_ENUM_OPTIONS: 'Enum parameter must have options defined',
  EMPTY_CONTENT: 'Template content cannot be empty',
  UNMATCHED_TOKENS: 'Template has unmatched variable tokens',
  INVALID_COMPLEXITY: 'Complexity must be one of: beginner, intermediate, advanced, expert',
  INVALID_PROFICIENCY: 'Proficiency level must be between 0 and 100',
  UNSUPPORTED_EXPRESSION: 'Unsupported template expression. Use {{name}} or {{object.field}}. Handlebars blocks and helpers are not rendered.',
  MISSING_EXAMPLE: 'Provide at least one worked example with sample variables or output.',
  UNDECLARED_VARIABLE: 'Template uses an undefined variable.',
  UNUSED_REQUIRED: 'A required variable is never referenced.',
  DUPLICATE_VARIABLE: 'Duplicate variable name',
  INVALID_REGEX: 'Invalid regex pattern',
  INVALID_VERSION_FORMAT: 'Version must start with numbers in a supported version format.',
  INVALID_STORAGE_BACKEND: 'Invalid storage backend. Choose file, memory, indexed, sqlite or hybrid.',
  INVALID_PRIVACY_LEVEL: 'Invalid privacyLevel. Choose public, private or sensitive.',
  INVALID_ON_FULL: 'Invalid onFull policy. Choose error or evict_oldest.',
  INVALID_MEMORY_PRIORITY: 'Priority must be an integer between 1 and 99.',
  INVALID_RETENTION_POLICY: 'Use whole days such as "1 day" or "30 days", or "permanent".',
  INVALID_NESTING_DEPTH: 'maxNestingDepth must be an integer between 1 and 10.',
  INVALID_RESOURCE_LIMIT: 'Resource limit must be a positive number.',
  INVALID_PARAMETER_TYPE: 'Invalid parameter type. Choose string, number, boolean, enum or array.',
  INVALID_GOAL_PARAMETER_TYPE: 'Invalid goal parameter type. Choose string, number or boolean.',
  INVALID_MAX_ENTRIES: `Invalid maxEntries. Max entries must be between 1 and ${MEMORY_CONSTANTS.MAX_ENTRIES_DEFAULT}`,
  INVALID_RETENTION_DAYS: `Retention days must be between ${MEMORY_CONSTANTS.MIN_RETENTION_DAYS} and ${MEMORY_CONSTANTS.MAX_RETENTION_DAYS} whole days. Use retention_policy.default "permanent" for permanent retention.`,
  MISSING_ID: 'Element ID is required',
  MISSING_NAME: 'Element name is required',
  MISSING_REFERENCE_URI: 'Reference URI is required',
  INVALID_AI_RATING: 'AI rating must be between 0 and 5',
  INVALID_USER_RATING: 'User rating must be between 0 and 5',
  INVALID_MAX_CONCURRENT_GOALS: `Invalid range for maxConcurrentGoals. Use an integer from 1 to ${AGENT_LIMITS.MAX_GOALS}.`,
  INVALID_DECISION_FRAMEWORK: `Invalid decision framework. Must be one of: ${DECISION_FRAMEWORKS.join(', ')}`,
  INVALID_RISK_TOLERANCE: `Invalid risk tolerance. Must be one of: ${RISK_TOLERANCE_LEVELS.join(', ')}`,
  AGENT_STATE_TOO_LARGE: 'Agent state exceeds the size limit.',
  MEMORY_TOO_LARGE: 'Total memory size exceeds the limit.',
  CIRCULAR_DEPENDENCY: 'Circular dependencies detected in ensemble members.',
  MISSING_DEPENDENCY: 'A member dependency was not found.',
  EMPTY_PERSONA_INSTRUCTIONS: 'Persona instructions cannot be empty',
  EMPTY_SKILL_INSTRUCTIONS: 'Skill instructions cannot be empty',
} as const;

export type DefinitionCode = keyof typeof messages;

// Persona and skill share a legacy code but must supply a specific admission code.
export type DefinitionError = Omit<ValidationError, 'code' | 'validationCode'> & {
  severity?: 'error' | 'high' | 'medium';
} & (
  | {code: DefinitionCode; validationCode?: never}
  | {code: 'EMPTY_INSTRUCTIONS'; validationCode: Extract<DefinitionCode, 'EMPTY_PERSONA_INSTRUCTIONS' | 'EMPTY_SKILL_INSTRUCTIONS'>}
);

const descriptions = new Map(Object.entries(messages));

export function definitionMessage(code: string): string | undefined {
  return descriptions.get(code);
}
