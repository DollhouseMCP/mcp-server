import { skillProcedureIssues } from '../../services/validation/SkillElementValidator.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { prepareCreationName } from '../../storage/ElementNameKeys.js';
/**
 * FIX: DMCP-SEC-006 - Security audit suppression
 * This file delegates element creation to specialized managers.
 * Audit logging happens in the managers themselves (PersonaManager, SkillManager, etc.).
 * @security-audit-suppress DMCP-SEC-006
 */

import { ElementType } from '../../portfolio/PortfolioManager.js';
import { SECURITY_LIMITS, VALIDATION_PATTERNS } from '../../security/constants.js';
import { sanitizeInput, validateContentSize, validateCategory } from '../../security/InputValidator.js';
import {
  sanitizeMetadata,
  normalizeElementTypeInput,
  formatValidElementTypesList,
  detectUnknownMetadataProperties,
  formatUnknownPropertyWarnings,
  formatElementResolutionWarnings,
  findRequestDescriptionIssues,
  resolveRequestElementTypes,
  formatGatekeeperValidationMessage,
} from './helpers.js';
import type { ElementCrudContext } from './types.js';
import { logger } from '../../utils/logger.js';
// FIX: Issue #281 - SecurityMonitor import removed, persona logging now in PersonaManager.create()
import {
  formatSimpleErrorResponse,
  formatDuplicateError,
  formatExceptionError
} from './responseFormatter.js';
import type { McpToolResponse } from './responseFormatter.js';
import type { EnsembleElement } from '../../elements/ensembles/types.js';

import { collectGatekeeperAuthoringIssues, validateRawRequestTextFields } from '../../services/validation/GenericElementValidator.js';
import { ElementRequestValidationError, refuseElementRequest, refuseElementRequestIssues } from '../../services/validation/ElementRequestValidationError.js';

const DUPLICATE_ELEMENT_ERROR_FRAGMENT = 'already exists';
const CATEGORY_TYPES = new Set([
  ElementType.PERSONA,
  ElementType.SKILL,
  ElementType.TEMPLATE,
  ElementType.MEMORY,
]);

/**
 * Arguments for creating a new element.
 *
 * @example
 * // Create a persona
 * { name: 'helper', type: 'persona', description: 'A helpful assistant', instructions: 'Be helpful' }
 *
 * @example
 * // Create an ensemble with elements
 * {
 *   name: 'my-ensemble',
 *   type: 'ensemble',
 *   description: 'A coordinated group',
 *   elements: [{ name: 'skill1', type: 'skill', role: 'primary', priority: 100, activation: 'always' }]
 * }
 *
 * @example
 * // Create a V2 agent with goal configuration
 * {
 *   name: 'task-runner',
 *   type: 'agent',
 *   description: 'Executes tasks autonomously',
 *   goal: {
 *     template: 'Complete the following task: {objective}',
 *     parameters: [{ name: 'objective', type: 'string', required: true }],
 *     successCriteria: ['Task completed successfully', 'Results documented']
 *   },
 *   activates: { skills: ['code-review'], personas: ['developer'] }
 * }
 */
export interface CreateElementArgs {
  name: string;
  type: string;
  description: string;
  /** Reference material, knowledge, context (informational). For templates: template body. */
  content?: string;
  /** Behavioral directives (command voice). For personas: behavioral profile. For skills: how to apply. For agents: agent behavioral protocol. */
  instructions?: string;
  metadata?: Record<string, unknown>;
  /**
   * For ensembles - array of element references.
   * Issue #278: LLMs often pass elements at top level, not inside metadata.
   */
  elements?: EnsembleElement[];

  // V2 Agent fields (can also be passed in metadata)
  /**
   * For V2 agents - goal configuration with template and parameters.
   * Can be passed as a simple string (will be converted to V2 format)
   * or as a full V2 config object.
   *
   * @since v2.0.0 - Agent V2 Infrastructure
   *
   * @example
   * // Simple string goal (auto-converted to V2 format)
   * goal: 'Complete the analysis task'
   *
   * @example
   * // Full V2 config with parameters
   * goal: {
   *   template: 'Analyze {target} for {purpose}',
   *   parameters: [
   *     { name: 'target', type: 'string', required: true },
   *     { name: 'purpose', type: 'string', required: true }
   *   ],
   *   successCriteria: ['Analysis complete', 'Report generated']
   * }
   */
  goal?: string | {
    template: string;
    parameters?: Array<{
      name: string;
      type: 'string' | 'number' | 'boolean';
      required: boolean;
      description?: string;
      default?: string | number | boolean;
    }>;
    successCriteria?: string[];
  };
  /**
   * For V2 agents - elements to activate when agent executes.
   * @since v2.0.0 - Agent V2 Infrastructure
   */
  activates?: {
    personas?: string[];
    skills?: string[];
    memories?: string[];
    templates?: string[];
    ensembles?: string[];
    [key: string]: string[] | undefined;
  };
  /**
   * For V2 agents - tool configuration (informational).
   * @since v2.0.0 - Agent V2 Infrastructure
   */
  tools?: {
    allowed: string[];
    denied?: string[];
  };
  /**
   * For V2 agents - custom system prompt for LLM context.
   * @since v2.0.0 - Agent V2 Infrastructure
   */
  systemPrompt?: string;
}

/**
 * Helper to add persona indicator prefix to response
 */
function addPersonaIndicator(response: McpToolResponse, indicator: string) {
  return {
    ...response,
    content: response.content.map(c => ({
      ...c,
      text: `${indicator}${c.text}`
    }))
  };
}

interface ValidatedCreateInput {
  intent: 'authoring' | 'import';
  validatedName: string;
  validatedDescription: string;
  content?: string;
  instructions?: string;
  sanitized: Record<string, any>;
  warningText: string;
}

function formatCreatedResponse(
  context: ElementCrudContext,
  warningText: string,
  successMessage: string
): McpToolResponse {
  return {
    content: [{
      type: 'text',
      text: `${context.getPersonaIndicator()}${warningText}✅ ${successMessage}`,
    }],
  };
}

function formatCreateError(
  context: ElementCrudContext,
  error: unknown,
  elementType: ElementType,
  name: string
): McpToolResponse {
  if (error instanceof ElementRequestValidationError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (elementType === ElementType.PERSONA && message.includes('instructions are required')) {
    refuseElementRequest('instructions', message);
  }
  const errorResponse = message.includes(DUPLICATE_ELEMENT_ERROR_FRAGMENT)
    ? formatDuplicateError(elementType, name)
    : formatExceptionError(error, 'create', elementType, name);
  return addPersonaIndicator(errorResponse, context.getPersonaIndicator());
}

function validateCreateTextSize(
  value: string | undefined,
  label: 'Content' | 'Instructions'
): void {
  if (!value) {
    return;
  }
  try {
    validateContentSize(value, SECURITY_LIMITS.MAX_CONTENT_LENGTH);
    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const maximum = label === 'Content'
      ? `${SECURITY_LIMITS.MAX_CONTENT_LENGTH} characters (${Math.floor(SECURITY_LIMITS.MAX_CONTENT_LENGTH / 1024)}KB)`
      : `${SECURITY_LIMITS.MAX_CONTENT_LENGTH} characters`;
    const refusal = `${label} too large: ${message}. Maximum allowed size is ${maximum}.`;
    throw new ElementRequestValidationError([refusal], [{path: label.toLowerCase(), message: refusal}]);
  }
}

function validateCreateTextFields(
  content: string | undefined,
  instructions: string | undefined
): void {
  validateCreateTextSize(content, 'Content');
  validateCreateTextSize(instructions, 'Instructions');
}

function validateCreateCategory(
  category: unknown,
  normalizedType: ElementType
): void {
  if (!category || !CATEGORY_TYPES.has(normalizedType)) {
    return;
  }
  try {
    validateCategory(category as string);
    return;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    refuseElementRequest('metadata.category', `Invalid category '${formatCategoryValue(category)}': ${message}`);
  }
}

function formatCategoryValue(category: unknown): string {
  if (typeof category === 'string') {
    return category;
  }
  if (category === null) {
    return 'null';
  }
  if (typeof category === 'number' || typeof category === 'boolean' || typeof category === 'bigint') {
    return category.toString();
  }
  if (category === undefined || typeof category === 'function') {
    return typeof category;
  }
  if (typeof category === 'symbol') {
    return category.description ? `Symbol(${category.description})` : 'Symbol';
  }
  try {
    return JSON.stringify(category) || 'object';
  } catch {
    return 'object';
  }
}

function logUnknownCreateMetadata(
  normalizedType: ElementType,
  name: string,
  unknownPropertyWarnings: ReturnType<typeof detectUnknownMetadataProperties>
): void {
  if (unknownPropertyWarnings.length === 0) {
    return;
  }
  logger.warn('[createElement] Unknown metadata properties detected', {
    elementType: normalizedType,
    elementName: name,
    warningCount: unknownPropertyWarnings.length,
    unknownProperties: unknownPropertyWarnings.map(warning => ({
      property: warning.property,
      suggestion: warning.suggestion,
    })),
  });
}

async function createPersona(
  context: ElementCrudContext,
  input: ValidatedCreateInput
): Promise<McpToolResponse> {
  try {
    const persona = await context.personaManager.create({
      ...input.sanitized,
      name: input.validatedName,
      description: input.validatedDescription,
      instructions: input.instructions,
      content: input.content,
    }, input.intent);
    return formatCreatedResponse(
      context,
      input.warningText,
      `Created persona '${persona.metadata.name}' successfully`
    );
  } catch (error) {
    return formatCreateError(context, error, ElementType.PERSONA, input.validatedName);
  }
}

async function createSkill(
  context: ElementCrudContext,
  input: ValidatedCreateInput
): Promise<McpToolResponse> {
  try {
    const skill = await context.skillManager.create({
      ...input.sanitized,
      name: input.validatedName,
      description: input.validatedDescription,
      instructions: input.instructions,
      content: input.content || '',
    }, input.intent);
    return formatCreatedResponse(
      context,
      input.warningText,
      `Created skill '${skill.metadata.name}' successfully`
    );
  } catch (error) {
    return formatCreateError(context, error, ElementType.SKILL, input.validatedName);
  }
}

async function createTemplate(
  context: ElementCrudContext,
  input: ValidatedCreateInput
): Promise<McpToolResponse> {
  try {
    const template = await context.templateManager.create({
      name: input.validatedName,
      description: input.validatedDescription,
      instructions: input.instructions,
      content: input.content || '',
      metadata: input.sanitized,
    }, input.intent);
    return formatCreatedResponse(
      context,
      input.warningText,
      `Created template '${template.metadata.name}' successfully`
    );
  } catch (error) {
    return formatCreateError(context, error, ElementType.TEMPLATE, input.validatedName);
  }
}

async function createAgent(
  context: ElementCrudContext,
  input: ValidatedCreateInput
): Promise<McpToolResponse> {
  try {
    const agent = await context.agentManager.create(
      input.validatedName,
      input.validatedDescription,
      input.instructions || '',
      { ...input.sanitized, content: input.content || '' },
      input.intent
    );
    if (!agent.success) {
      const failureReason = agent.message || 'Unknown error';
      return formatSimpleErrorResponse(`Failed to create agent: ${failureReason}`);
    }
    const baseMessage = agent.element ? "Created agent '" + agent.element.metadata.name + "' successfully" : 'Agent created successfully';
    return formatCreatedResponse(context, input.warningText, baseMessage);
  } catch (error) {
    return formatCreateError(context, error, ElementType.AGENT, input.validatedName);
  }
}

async function createMemory(
  context: ElementCrudContext,
  input: ValidatedCreateInput
): Promise<McpToolResponse> {
  try {
    const memory = await context.memoryManager.create({
      ...input.sanitized,
      name: input.validatedName,
      description: input.validatedDescription,
      content: input.content,
      instructions: input.instructions,
    }, input.intent);
    return formatCreatedResponse(
      context,
      input.warningText,
      `Created memory '${memory.metadata.name}' successfully`
    );
  } catch (error) {
    return formatCreateError(context, error, ElementType.MEMORY, input.validatedName);
  }
}

async function createEnsemble(
  context: ElementCrudContext,
  input: ValidatedCreateInput
): Promise<McpToolResponse> {
  try {
    const members = input.sanitized.elements ?? [];
    if (!Array.isArray(members)) refuseElementRequest('metadata.elements', 'Ensemble elements must be an array');
    const rawMembers = validateRawRequestTextFields({metadata: {elements: members}}, ElementType.ENSEMBLE);
    if (!rawMembers.isValid) throw new ElementRequestValidationError(rawMembers.errors, rawMembers.issues);
    const resolutionResult = await resolveRequestElementTypes(members, context, ['metadata.elements']);
    const resolutionWarningText = formatElementResolutionWarnings(resolutionResult);
    const ensemble = await context.ensembleManager.create({
      ...input.sanitized,
      name: input.validatedName,
      description: input.validatedDescription,
      elements: resolutionResult.resolved,
      instructions: input.instructions,
      content: input.content,
    }, input.intent);
    return formatCreatedResponse(
      context,
      `${input.warningText}${resolutionWarningText}`,
      `Created ensemble '${ensemble.metadata.name}' successfully`
    );
  } catch (error) {
    return formatCreateError(context, error, ElementType.ENSEMBLE, input.validatedName);
  }
}

function createNormalizedElement(
  context: ElementCrudContext,
  normalizedType: ElementType,
  input: ValidatedCreateInput,
  originalType: string
): Promise<McpToolResponse> | McpToolResponse {
  switch (normalizedType) {
    case ElementType.PERSONA:
      return createPersona(context, input);
    case ElementType.SKILL:
      return createSkill(context, input);
    case ElementType.TEMPLATE:
      return createTemplate(context, input);
    case ElementType.AGENT:
      return createAgent(context, input);
    case ElementType.MEMORY:
      return createMemory(context, input);
    case ElementType.ENSEMBLE:
      return createEnsemble(context, input);
    default:
      refuseElementRequest('type', `Element type '${originalType}' is not yet supported for creation`);
  }
}

function createDisplayName(name: string): string {
  if (!name || typeof name !== 'string') refuseElementRequest('name', 'Name is required');
  const {eligible, display: validatedName} = prepareCreationName(name, SECURITY_LIMITS.MAX_NAME_LENGTH, VALIDATION_PATTERNS.SAFE_NAME);
  if (!validatedName || !VALIDATION_PATTERNS.SAFE_NAME.test(eligible)) {
    refuseElementRequest('name', 'Invalid element name: empty or contains invalid characters');
  }
  // Managers run authored script checks before folding. A folded Cyrillic
  // spelling can contain Latin letters absent from the original request.
  return name !== validatedName && !UnicodeValidator.hasMixedScripts(name) && UnicodeValidator.hasMixedScripts(validatedName)
    ? name : validatedName;
}

export async function createElement(context: ElementCrudContext, args: CreateElementArgs, intent: 'authoring' | 'import' = 'authoring') {
  await context.ensureInitialized();

  try {
    const { name, type, description, content, instructions, metadata } = args;

    const { type: normalizedType } = normalizeElementTypeInput(type);

    if (!normalizedType) {
      refuseElementRequest('type', `Invalid element type '${type}'. Valid types: ${formatValidElementTypesList()}`);
    }

    refuseElementRequestIssues(findRequestDescriptionIssues({description, metadata}), 'Description too large:');

    const rawSecurity = validateRawRequestTextFields({name, description, metadata: {name: metadata?.name, category: metadata?.category}}, normalizedType);
    if (!rawSecurity.isValid) throw new ElementRequestValidationError(rawSecurity.errors, rawSecurity.issues);
    const validatedName = createDisplayName(name);
    const validatedDescription = sanitizeInput(description, SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH);

    validateCreateTextFields(content, instructions);

    // Element-specific fields (ensemble elements, agent V2 fields) are merged into
    // metadata by the dispatcher (MCPAQLHandler). createElement just sanitizes and delegates.
    const sanitized = {...sanitizeMetadata(metadata)};
    delete sanitized.name;
    if (normalizedType === ElementType.SKILL) {
      refuseElementRequestIssues(skillProcedureIssues(args), 'Invalid skill instructions');
    }

    const gatekeeperIssues = collectGatekeeperAuthoringIssues({ ...args }, sanitized, undefined, intent === 'import');
    if (gatekeeperIssues.length > 0) {
      throw new ElementRequestValidationError([formatGatekeeperValidationMessage(gatekeeperIssues.map(issue => issue.message))], gatekeeperIssues);
    }

    validateCreateCategory(sanitized.category, normalizedType);

    // Detect unknown metadata properties and generate warnings for LLM feedback
    const unknownPropertyWarnings = detectUnknownMetadataProperties(
      normalizedType,
      metadata as Record<string, unknown>
    );
    const warningText = formatUnknownPropertyWarnings(unknownPropertyWarnings);

    logUnknownCreateMetadata(normalizedType, name, unknownPropertyWarnings);
    // The dispatch owns manager error formatting; keep its typed refusals intact.
    return createNormalizedElement(context, normalizedType, {
      intent,
      validatedName,
      validatedDescription,
      content,
      instructions,
      sanitized,
      warningText,
    }, type);
  } catch (error) {
    if (error instanceof ElementRequestValidationError) throw error;
    logger.error('ElementCRUDHandler.createElement', error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    const indicator = context.getPersonaIndicator();
    return {
      content: [{
        type: "text",
        text: `${indicator}❌ Failed to create element: ${message}`
      }]
    };
  }
}
