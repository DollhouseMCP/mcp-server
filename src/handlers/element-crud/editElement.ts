import { ElementType } from '../../portfolio/PortfolioManager.js';
import { Ensemble } from '../../elements/ensembles/Ensemble.js';
import { ENSEMBLE_PATTERNS } from '../../elements/ensembles/constants.js';
import type { EnsembleElementInput } from '../../elements/ensembles/types.js';
import { resolveElementTypes, rewriteMemberDependencies } from '../../utils/elementTypeResolver.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { ElementCrudContext } from './types.js';
import { generateMemoryId } from '../../elements/memories/utils.js';
import { MEMORY_CONSTANTS } from '../../elements/memories/constants.js';
import { logger } from '../../utils/logger.js';
import { BaseElement, normalizeVersion } from '../../elements/BaseElement.js';
import { ValidationService, type ValidationFieldType } from '../../services/validation/ValidationService.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { ContentValidator } from '../../security/contentValidator.js';
import { ElementNotFoundError } from '../../utils/ErrorHandler.js';
import { deepMerge, DANGEROUS_PROPERTIES } from '../../utils/deepMerge.js';
import type { ElementManagerOperations } from './helpers.js';
import {
  normalizeElementTypeInput,
  formatValidElementTypesList,
  getElementFilename,
  getElementTypeLabel,
  resolveElementByName,
  KNOWN_METADATA_PROPERTIES,
  detectUnknownMetadataProperties,
  formatUnknownPropertyWarnings,
  formatElementResolutionWarnings,
  collectGatekeeperAuthoringErrors,
  findOversizedDescriptionFields,
  formatGatekeeperValidationMessage,
} from './helpers.js';
import type { ResolveElementTypesResult } from '../../utils/elementTypeResolver.js';

type ElementManagerWithPersistence<T> = ElementManagerOperations<T> & {
  save(element: T, filePath: string): Promise<void>;
  delete?(filePath: string): Promise<void>;
};

/**
 * GraphQL-aligned input for editing elements.
 * Uses nested objects (like create_element) instead of MongoDB-style dot notation.
 *
 * @example
 * // Update description and nested metadata
 * {
 *   name: "my-skill",
 *   type: "skills",
 *   input: {
 *     description: "Updated description",
 *     metadata: {
 *       triggers: ["code", "review"],
 *       settings: { theme: "dark" }
 *     }
 *   }
 * }
 */
export interface EditElementArgs {
  name: string;
  type: string;
  /** Nested input object - fields are deep-merged with existing element */
  input: unknown;
}

// Read-only fields that cannot be modified through the edit API
const READ_ONLY_FIELDS = new Set([
  'id',
  'type',
  'filePath',
  'filename',
  '_status',
  '_isDirty'
]);

function hasOwnRecordProperty(value: unknown, key: string): boolean {
  return typeof value === 'object' &&
    value !== null &&
    Object.hasOwn(value, key);
}

function getMaxLengthForFieldType(fieldType: ValidationFieldType): number {
  switch (fieldType) {
    case 'name':
      return SECURITY_LIMITS.MAX_NAME_LENGTH;
    case 'description':
      return SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH;
    case 'content':
      return SECURITY_LIMITS.MAX_CONTENT_LENGTH;
    case 'filename':
      return SECURITY_LIMITS.MAX_COMMAND_ARG_LENGTH;
  }
}

/**
 * Issue #662: Systematic field type validation at the editElement boundary.
 *
 * Defines expected types for known metadata fields across all element types.
 * Prevents silent data corruption when LLMs send wrong types (e.g., dict instead of array).
 *
 * Key: field name, Value: { expected: type description, check: validator function }
 */
const FIELD_TYPE_RULES: Partial<Record<string, {
  expected: string;
  check: (value: unknown) => boolean;
  elementTypes?: ElementType[];
}>> = {
  // Array fields (across multiple types)
  tags: { expected: 'array of strings', check: (v) => Array.isArray(v) },
  triggers: { expected: 'array of strings', check: (v) => Array.isArray(v) },
  domains: { expected: 'array of strings', check: (v) => Array.isArray(v) },
  examples: { expected: 'array', check: (v) => Array.isArray(v) },
  prerequisites: { expected: 'array of strings', check: (v) => Array.isArray(v) },
  capabilities: { expected: 'array', check: (v) => Array.isArray(v) },
  goals: { expected: 'array', check: (v) => Array.isArray(v) },
  constraints: { expected: 'array', check: (v) => Array.isArray(v) },
  actions: { expected: 'array', check: (v) => Array.isArray(v) },
  skills: { expected: 'array', check: (v) => Array.isArray(v) },
  // Issue #724: activates and tools are objects for agents (not arrays)
  activates: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  tools: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  variables: { expected: 'array', check: (v) => Array.isArray(v), elementTypes: [ElementType.TEMPLATE] },
  entries: { expected: 'array', check: (v) => Array.isArray(v), elementTypes: [ElementType.MEMORY] },
  // elements handled separately by validateAndNormalizeEnsembleElements (accepts dict too)

  // Object fields
  extensions: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v) },
  goal: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  autonomy: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  resilience: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  gatekeeper: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v) },
  retentionPolicy: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.MEMORY] },
  retention_policy: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.MEMORY] },

  // String fields
  // Issue #724: systemPrompt was missing from field type rules.
  // Both camelCase and snake_case variants accepted because LLMs frequently
  // pass snake_case keys; normalization to camelCase happens downstream in
  // AgentManager.parseMetadata() (Issue #722).
  systemPrompt: { expected: 'string', check: (v) => typeof v === 'string', elementTypes: [ElementType.AGENT] },
  system_prompt: { expected: 'string', check: (v) => typeof v === 'string', elementTypes: [ElementType.AGENT] },
  name: { expected: 'string', check: (v) => typeof v === 'string' },
  description: { expected: 'string', check: (v) => typeof v === 'string' },
  author: { expected: 'string', check: (v) => typeof v === 'string' },
  version: { expected: 'string or number', check: (v) => typeof v === 'string' || typeof v === 'number' },
  category: { expected: 'string', check: (v) => typeof v === 'string' },
  domain: { expected: 'string', check: (v) => typeof v === 'string' },
  tone: { expected: 'string', check: (v) => typeof v === 'string' },

  // Number fields
  maxEntries: { expected: 'number', check: (v) => typeof v === 'number', elementTypes: [ElementType.MEMORY] },
  max_entries: { expected: 'number', check: (v) => typeof v === 'number', elementTypes: [ElementType.MEMORY] },
  priority: { expected: 'number', check: (v) => typeof v === 'number' },
};

/**
 * Issue #662: Validate field types in input before applying to element.
 *
 * Checks each field in the input against `FIELD_TYPE_RULES`. Fields not in the
 * rules map are skipped (they'll be caught by unknown-property detection later).
 * Element-type-scoped rules only apply when the target type matches.
 *
 * @param input - The edit input object containing fields to validate
 * @param elementType - The normalized element type being edited
 * @returns Array of error messages for fields with wrong types (empty if all valid)
 */
function validateFieldTypes(
  input: Record<string, unknown>,
  elementType: ElementType
): string[] {
  const errors: string[] = [];

  for (const [field, value] of Object.entries(input)) {
    if (value === undefined || (value === null && field !== 'extensions')) continue;

    const rule = FIELD_TYPE_RULES[field];
    if (!rule) continue;

    // Skip if rule doesn't apply to this element type
    if (rule.elementTypes && !rule.elementTypes.includes(elementType)) continue;

    if (!rule.check(value)) {
      errors.push(`Field '${field}' expects ${rule.expected}, got ${editFieldValueType(value)}`);
    }
  }

  return errors;
}

function editFieldValueType(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

// Merge options for secure deep merging
const MERGE_OPTIONS = {
  skipProperties: DANGEROUS_PROPERTIES,
  readOnlyFields: READ_ONLY_FIELDS
};
const SPECIAL_ROUTE_FIELDS = new Set(['instructions', 'content', 'elements', 'metadata', 'entries', 'version']);
const CONTENT_CONTEXT_BY_TYPE: Partial<Record<ElementType, 'persona' | 'skill' | 'template' | 'agent' | 'memory'>> = {
  [ElementType.AGENT]: 'agent',
  [ElementType.SKILL]: 'skill',
  [ElementType.TEMPLATE]: 'template',
  [ElementType.PERSONA]: 'persona',
  [ElementType.MEMORY]: 'memory',
};

/**
 * Map field names to their appropriate validation field types.
 * This ensures consistent validation between edit (input) and load (output).
 */
function getFieldTypeForValidation(fieldName: string): ValidationFieldType | null {
  // Normalize field name (handle both 'description' and 'metadata.description')
  const normalizedField = fieldName.replace(/^metadata\./, '');

  switch (normalizedField) {
    case 'name':
      return 'name';
    case 'description':
      return 'description';
    case 'content':
      return 'content';
    default:
      return null; // No special validation needed
  }
}

/**
 * Validate a field value before setting it on an element.
 * Returns null if valid, or an error message if invalid.
 *
 * @param validationService - Injected validation service for testability
 * @param field - The field name being validated
 * @param value - The value to validate
 */
function validateFieldValue(
  validationService: ValidationService,
  field: string,
  value: unknown
): string | null {
  // Only validate string values for text fields
  if (typeof value !== 'string') {
    return null; // Non-string values (arrays, objects, booleans, numbers) skip text validation
  }

  const fieldType = getFieldTypeForValidation(field);
  if (!fieldType) {
    return null; // No validation rules for this field
  }

  const maxLength = getMaxLengthForFieldType(fieldType);

  const result = validationService.validateAndSanitizeInput(value, {
    maxLength,
    allowSpaces: true,
    fieldType
  });

  if (!result.isValid) {
    return result.errors?.join(', ') || 'Validation failed';
  }

  return null; // Valid
}

/**
 * Validate and normalize ensemble elements input.
 *
 * Issue #658: LLMs often send elements in dict-keyed format instead of array format.
 * This function normalizes both formats to a valid array of EnsembleElement-like objects.
 *
 * Accepted formats:
 * - Array: [{ element_name: "foo", element_type: "memory", ... }]
 * - Dict:  { "foo": { type: "memory", ... } }  → converted to array
 *
 * @param value - The elements input to validate
 * @returns Object with success flag, normalized elements array, and optional error
 */
function validateAndNormalizeEnsembleElements(value: unknown): {
  success: boolean;
  elements: EnsembleElementInput[];
  error?: string;
} {
  if (Array.isArray(value)) {
    return normalizeEnsembleElementArray(value);
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return normalizeEnsembleElementDictionary(value as Record<string, unknown>);
  }

  // Case 3: Invalid type
  return {
    success: false,
    elements: [],
    error: `'elements' must be an array of objects or a dict-keyed object. Got: ${typeof value}`
  };
}

function normalizeEnsembleElementArray(value: unknown[]): {
  success: boolean;
  elements: EnsembleElementInput[];
  error?: string;
} {
  const errors: string[] = [];
  const normalized: EnsembleElementInput[] = [];
  for (let index = 0; index < value.length; index++) {
    const result = normalizeEnsembleArrayItem(value[index], index);
    if (result.error) {
      errors.push(result.error);
    } else if (result.element) {
      normalized.push(result.element);
    }
  }
  return errors.length > 0
    ? { success: false, elements: [], error: errors.join('; ') }
    : { success: true, elements: normalized };
}

function normalizeEnsembleArrayItem(
  item: unknown,
  index: number
): { element?: EnsembleElementInput; error?: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { error: `Element at index ${index} must be an object with element_name and element_type` };
  }
  const object = item as Record<string, unknown>;
  const name = object.element_name || object.name;
  const type = object.element_type || object.type;
  if (typeof name !== 'string' || name.length === 0) {
    return { error: `Element at index ${index} is missing element_name (or name)` };
  }
  if (type !== undefined && typeof type !== 'string') {
    return { error: `Element '${name}' has invalid element_type (or type) — must be a string` };
  }
  if ('_remove' in object && typeof object._remove !== 'boolean') {
    return { error: `Element '${name}' has invalid _remove value — must be boolean true, got ${typeof object._remove}` };
  }
  const element: EnsembleElementInput = { ...object, element_name: name };
  if (type) {
    element.element_type = type;
  }
  return { element };
}

function normalizeEnsembleElementDictionary(value: Record<string, unknown>): {
  success: boolean;
  elements: EnsembleElementInput[];
  error?: string;
} {
  const normalized: EnsembleElementInput[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        success: false,
        elements: [],
        error: `Element '${key}' in dict format must be an object with at least element_type (or type). ` +
          `Expected: { "${key}": { type: "memory", role: "support", ... } }`,
      };
    }
    const inner = item as Record<string, unknown>;
    const name = inner.element_name || inner.name || key;
    const type = inner.element_type || inner.type;
    if (typeof name !== 'string' || typeof type !== 'string') {
      return {
        success: false,
        elements: [],
        error: `Element '${key}' in dict format must use string element_name/name and element_type/type values`,
      };
    }
    normalized.push({
      ...inner,
      element_name: name,
      element_type: type,
      role: (inner.role as EnsembleElementInput['role']) || 'support',
      activation: (inner.activation as EnsembleElementInput['activation']) || 'always',
      priority: (inner.priority as number | null | undefined) ?? 50,
    });
  }
  return { success: true, elements: normalized };
}

/**
 * Merge incoming ensemble elements with existing elements.
 *
 * Issue #658/#662: Unified collection editing semantics — each item in the input
 * declares its own intent via its properties:
 *
 * - Existing element with updates → merge properties (incoming wins)
 * - New element (not found by name) → appended
 * - Element with `_remove: true` → dropped from collection
 * - Existing elements not in incoming → preserved unchanged
 *
 * This pattern extends to any future grouping type (workflows, pipelines, teams).
 *
 * @param existing - Current elements array from the ensemble
 * @param incoming - New/updated/removed elements from the edit input
 * @returns Object with merged array and any warnings
 */
function mergeEnsembleElements(
  existing: EnsembleElementInput[],
  incoming: EnsembleElementInput[]
): { elements: EnsembleElementInput[]; warnings: string[] } {
  const result: EnsembleElementInput[] = existing.map(e => ({ ...e }));
  const warnings: string[] = [];

  for (const inc of incoming) {
    const name = String(inc.element_name || inc.name || '');
    if (!name) continue;

    const existingIndex = result.findIndex(
      e => String(e.element_name || e.name || '') === name
    );

    // Issue #662: _remove marker — drop element from collection
    if (inc._remove === true) {
      if (existingIndex >= 0) {
        result.splice(existingIndex, 1);
      } else {
        warnings.push(`Element '${name}' not found in ensemble — nothing to remove`);
      }
      continue;
    }

    // Strip transient/alias fields that shouldn't be persisted
    const { _remove: _discardRemove, name: _discardName, type: _discardType, ...persistable } = inc;

    if (existingIndex >= 0) {
      // Upsert: merge incoming properties into existing (incoming wins)
      result[existingIndex] = { ...result[existingIndex], ...persistable };
    } else {
      // Append new element
      result.push({ ...persistable });
    }
  }

  return { elements: result, warnings };
}

/**
 * Validate, normalize, and merge ensemble elements into the update object.
 * Extracted to avoid duplication between the top-level `elements` key handler
 * and the `metadata.elements` key handler (Claude review).
 *
 * @returns An error string if validation fails, or null on success
 */
function isEnsembleElementInput(value: unknown): value is EnsembleElementInput {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function applyEnsembleElementsUpdate(
  elementsInput: unknown,
  element: unknown,
  updateObj: Record<string, unknown>,
  collectionWarnings: string[],
  context: ElementCrudContext,
): Promise<string | null> {
  const validated = validateAndNormalizeEnsembleElements(elementsInput);
  if (!validated.success) {
    return `Invalid 'elements' format: ${validated.error}`;
  }
  const elementRecord = element as Record<string, unknown>;
  const metadata = elementRecord.metadata as Record<string, unknown> | undefined;
  const rawElements = metadata?.elements;
  const existingTyped: EnsembleElementInput[] = Array.isArray(rawElements)
    ? rawElements.filter(isEnsembleElementInput).map(e => ({ ...e }))
    : [];
  // Resolve display names before matching incoming edits to the stored member keys.
  const incoming: EnsembleElementInput[] = [];
  const aliases = new Map<string, string>();
  await visitSequentially(validated.elements.values(), async entry => {
    const name = entry.element_name || entry.name;
    if (name && !ENSEMBLE_PATTERNS.ELEMENT_NAME_PATTERN.test(name)) {
      const resolution = await resolveElementTypes([entry], context);
      const resolved: EnsembleElementInput = resolution.resolved[0] ?? entry;
      const canonical = resolved.element_name;
      if (canonical && canonical !== name) aliases.set(name, canonical);
      incoming.push(resolved);
    } else {
      incoming.push(entry);
    }
  });
  const mergeResult = mergeEnsembleElements(existingTyped, rewriteMemberDependencies(incoming, aliases));
  collectionWarnings.push(...mergeResult.warnings);
  if (!updateObj.metadata) {
    updateObj.metadata = {};
  }
  (updateObj.metadata as Record<string, unknown>).elements = mergeResult.elements;
  return null;
}

function hasEnsembleElementsUpdate(input: Record<string, unknown>): boolean {
  return hasOwnRecordProperty(input, 'elements') ||
    hasOwnRecordProperty(input.metadata, 'elements');
}

/**
 * Sync ensemble elements from metadata after an update.
 *
 * Ensembles store their element references in metadata.elements,
 * and need to sync the internal elements array when that changes.
 *
 * Issue #466: Before syncing, resolve any missing element_type fields
 * by searching the portfolio via the context managers.
 *
 * @param element - The ensemble element to sync
 * @param input - The input object to check for element updates
 * @param context - Element CRUD context with managers for type resolution
 */
async function syncEnsembleElementsIfNeeded(
  element: unknown,
  input: Record<string, unknown>,
  context?: ElementCrudContext
): Promise<ResolveElementTypesResult | undefined> {
  const hasElementsUpdate = hasEnsembleElementsUpdate(input);

  if (hasElementsUpdate && element instanceof Ensemble) {
    // Issue #466: Resolve missing element_type via portfolio lookup before sync
    if (context && Array.isArray(element.metadata.elements)) {
      const result = await resolveElementTypes(element.metadata.elements, context);
      element.metadata.elements = result.resolved;
      element.syncElementsFromMetadata();
      return result;
    }

    element.syncElementsFromMetadata();
  }
  return undefined;
}

/**
 * Handle memory entry updates with validation and normalization.
 *
 * Memory entries require special handling because they:
 * - Need ID generation if missing
 * - Require timestamp parsing and validation
 * - Use a Map structure internally
 *
 * @param entries - Array of memory entries from input
 * @returns Result with success status, optional error message, and normalized entries map
 */
function handleMemoryEntryUpdate(entries: unknown[]): {
  success: boolean;
  message?: string;
  entriesMap: Map<string, unknown>;
} {
  const entriesMap = new Map();
  const errors: string[] = [];

  for (let i = 0; i < entries.length; i++) {
    const result = normalizeMemoryEntry(entries[i], i);
    if (result.error) {
      errors.push(result.error);
    } else if (result.id && result.entry) {
      entriesMap.set(result.id, result.entry);
    }
  }

  if (errors.length > 0) {
    return { success: false, message: errors.join('\n'), entriesMap };
  }

  return { success: true, entriesMap };
}

function normalizeMemoryEntry(
  entry: unknown,
  index: number
): { id?: string; entry?: Record<string, unknown>; error?: string } {
  if (!entry || typeof entry !== 'object') {
    return { error: `Entry at index ${index} is not a valid object` };
  }
  const entryObject = entry as Record<string, unknown>;
  if (!entryObject.id) {
    entryObject.id = generateMemoryId();
  }
  try {
    const timestamp = entryObject.timestamp ? new Date(entryObject.timestamp as string) : new Date();
    if (Number.isNaN(timestamp.getTime())) {
      throw new TypeError('Invalid timestamp');
    }
    return {
      id: entryObject.id as string,
      entry: {
        ...entryObject,
        timestamp,
        tags: Array.isArray(entryObject.tags) ? entryObject.tags : [],
        metadata: typeof entryObject.metadata === 'object' && entryObject.metadata !== null
          ? entryObject.metadata
          : {},
      },
    };
  } catch {
    return { error: `Entry '${String(entryObject.id)}' has invalid timestamp` };
  }
}

async function resolveForkedElement(
  context: ElementCrudContext,
  manager: ElementManagerWithPersistence<any>,
  normalizedType: ElementType,
  name: string,
  element: any
): Promise<any> {
  if (!context.forkOnEditStrategy) {
    return element;
  }
  const forkResult = await context.forkOnEditStrategy.evaluateAndFork({
    element: element as { metadata: { name: string }; id?: string; getFilePath?: () => string; rawContent?: string },
    elementType: normalizedType,
    userElementDir: context.portfolioManager.getElementDir(normalizedType),
  });
  if (!forkResult.forked) {
    return element;
  }
  // A fork that the post-fork lookup cannot certify is a failed edit, never an edit of the shared original.
  const forked = await resolveElementByName(manager, name);
  if (!forked) throw new ElementNotFoundError(getElementTypeLabel(normalizedType), name);
  return forked;
}

function collectUnknownEditProperties(
  normalizedType: ElementType,
  input: Record<string, unknown>
): ReturnType<typeof detectUnknownMetadataProperties> {
  const { extensions: _extensions, ...metadataInput } = input;
  const warnings = detectUnknownMetadataProperties(normalizedType, metadataInput);
  if (input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)) {
    warnings.push(...detectUnknownMetadataProperties(
      normalizedType,
      input.metadata as Record<string, unknown>
    ));
  }
  return warnings;
}

function logUnknownEditProperties(
  normalizedType: ElementType,
  name: string,
  warnings: ReturnType<typeof detectUnknownMetadataProperties>
): void {
  if (warnings.length === 0) {
    return;
  }
  logger.warn('[editElement] Unknown properties detected', {
    elementType: normalizedType,
    elementName: name,
    warningCount: warnings.length,
    unknownProperties: warnings.map(warning => ({
      property: warning.property,
      suggestion: warning.suggestion,
    })),
  });
}

function validateEditInput(
  input: Record<string, unknown>,
  normalizedType: ElementType,
  validator: ValidationService
): string | undefined {
  if (normalizedType === ElementType.MEMORY && 'content' in input) {
    return `Memory content cannot be modified via edit_element. ` +
      `Memory uses an append-only architecture. ` +
      `Use the 'addEntry' operation to add new entries to this memory.`;
  }

  const onFullError = normalizedType === ElementType.MEMORY
    ? validateMemoryOnFullEditInput(input)
    : undefined;
  if (onFullError) {
    return onFullError;
  }

  const typeErrors = validateFieldTypes(input, normalizedType);
  if (typeErrors.length > 0) {
    const formattedErrors = typeErrors.map(typeError => `  • ${typeError}`).join('\n');
    return `Field type validation failed:\n${formattedErrors}`;
  }
  const gatekeeperErrors = collectGatekeeperAuthoringErrors(input, input.metadata);
  if (gatekeeperErrors.length > 0) {
    return formatGatekeeperValidationMessage(gatekeeperErrors);
  }
  const oversizedDescriptionFields = findOversizedDescriptionFields(input);
  if (oversizedDescriptionFields.length > 0) {
    const formattedErrors = oversizedDescriptionFields
      .map(descriptionError => `  • ${descriptionError}`)
      .join('\n');
    return `Description length validation failed:\n${formattedErrors}`;
  }

  for (const [field, value] of Object.entries(input)) {
    if (typeof value !== 'string') {
      continue;
    }
    const validationError = validateFieldValue(validator, field, value);
    if (validationError) {
      return `Invalid value for '${field}': ${validationError}`;
    }
  }
  return undefined;
}

function validateMemoryOnFullEditInput(input: Record<string, unknown>): string | undefined {
  const nested = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? input.metadata as Record<string, unknown>
    : undefined;
  const allowed = MEMORY_CONSTANTS.ON_FULL_POLICIES as readonly string[];
  for (const candidate of [input, nested]) {
    if (candidate && Object.hasOwn(candidate, 'on_full')) {
      return "Use 'onFull' when editing a memory policy; choose 'error' or 'evict_oldest'.";
    }
    if (candidate && Object.hasOwn(candidate, 'onFull') && !allowed.includes(candidate.onFull as string)) {
      return "Invalid onFull policy: use 'error' or 'evict_oldest'.";
    }
  }
  return undefined;
}

interface EditUpdatePlan {
  updateObject: Record<string, unknown>;
  unrecognizedFieldWarnings: string[];
  collectionWarnings: string[];
  appliedFields: string[];
  skippedFields: string[];
  error?: string;
}

interface EditRoutingState {
  context: ElementCrudContext;
  normalizedType: ElementType;
  name: string;
  element: any;
  metadataFields: ReadonlySet<string>;
  updateObject: Record<string, unknown>;
  unrecognizedFieldWarnings: string[];
  collectionWarnings: string[];
}

async function buildElementUpdate(
  input: Record<string, unknown>,
  normalizedType: ElementType,
  name: string,
  element: any,
  context: ElementCrudContext,
): Promise<EditUpdatePlan> {
  const plan: EditUpdatePlan = {
    updateObject: {},
    unrecognizedFieldWarnings: [],
    collectionWarnings: [],
    appliedFields: [],
    skippedFields: [],
  };
  const state: EditRoutingState = {
    context,
    normalizedType,
    name,
    element,
    metadataFields: KNOWN_METADATA_PROPERTIES[normalizedType],
    updateObject: plan.updateObject,
    unrecognizedFieldWarnings: plan.unrecognizedFieldWarnings,
    collectionWarnings: plan.collectionWarnings,
  };

  for (const [key, value] of Object.entries(input)) {
    if (DANGEROUS_PROPERTIES.includes(key)) {
      plan.skippedFields.push(key);
      continue;
    }
    if (READ_ONLY_FIELDS.has(key)) {
      logger.warn(`[editElement] Skipping read-only field: ${key}`);
      plan.skippedFields.push(key);
      continue;
    }
    const routeResult = await routeEditField(key, value, state);
    if (routeResult.error) {
      plan.error = routeResult.error;
      return plan;
    }
    if (routeResult.applied) {
      plan.appliedFields.push(key);
    }
  }
  return plan;
}

function applyTextFieldUpdate(key: string, value: unknown, state: EditRoutingState): boolean {
  if (key === 'instructions' && typeof value === 'string') {
    applyInstructionsUpdate(value, state.normalizedType, state.element);
    return true;
  }
  if (key === 'content' && typeof value === 'string') {
    applyContentUpdate(value, state.normalizedType, state.element);
    return true;
  }
  return false;
}

async function routeEditField(
  key: string,
  value: unknown,
  state: EditRoutingState
): Promise<{ applied: boolean; error?: string }> {
  if (state.metadataFields.has(key) && !SPECIAL_ROUTE_FIELDS.has(key)) {
    const metadata = ensureUpdateMetadata(state.updateObject);
    metadata[key] = value;
    return { applied: true };
  }
  if (key === 'extensions') {
    state.updateObject.extensions = value;
    return { applied: true };
  }
  if (key === 'elements' && state.normalizedType === ElementType.ENSEMBLE) {
    const updateError = await applyEnsembleElementsUpdate(
      value,
      state.element,
      state.updateObject,
      state.collectionWarnings,
      state.context,
    );
    return updateError ? { applied: true, error: updateError } : { applied: true };
  }
  if (key === 'metadata' && typeof value === 'object' && value !== null) {
    const updateError = await routeNestedMetadata(value as Record<string, unknown>, state);
    return updateError ? { applied: true, error: updateError } : { applied: true };
  }
  if (applyTextFieldUpdate(key, value, state)) {
    return { applied: true };
  }
  if (SPECIAL_ROUTE_FIELDS.has(key)) {
    return { applied: false };
  }

  state.updateObject[key] = value;
  state.unrecognizedFieldWarnings.push(
    `Field '${key}' is not a recognized metadata property for ${getElementTypeLabel(state.normalizedType)} — it may not persist after save.`
  );
  logger.warn(`[editElement] Unrecognized field '${key}' for ${state.normalizedType}, routing to element object`, {
    elementType: state.normalizedType,
    elementName: state.name,
    field: key,
  });
  return { applied: true };
}

function ensureUpdateMetadata(updateObject: Record<string, unknown>): Record<string, unknown> {
  if (!updateObject.metadata) {
    updateObject.metadata = {};
  }
  return updateObject.metadata as Record<string, unknown>;
}

async function routeNestedMetadata(
  metadataValue: Record<string, unknown>,
  state: EditRoutingState
): Promise<string | undefined> {
  if (state.normalizedType !== ElementType.ENSEMBLE || !hasOwnRecordProperty(metadataValue, 'elements')) {
    state.updateObject.metadata = deepMerge(
      (state.updateObject.metadata || {}) as Record<string, unknown>,
      metadataValue,
      MERGE_OPTIONS
    );
    return undefined;
  }

  const updateError = await applyEnsembleElementsUpdate(
    metadataValue.elements,
    state.element,
    state.updateObject,
    state.collectionWarnings,
    state.context,
  );
  if (updateError) {
    return updateError;
  }
  const { elements: _extracted, ...restMetadata } = metadataValue;
  if (Object.keys(restMetadata).length > 0) {
    state.updateObject.metadata = deepMerge(
      state.updateObject.metadata as Record<string, unknown>,
      restMetadata,
      MERGE_OPTIONS
    );
  }
  return undefined;
}

function applyInstructionsUpdate(value: string, normalizedType: ElementType, element: any): void {
  const validation = ContentValidator.validateAndSanitize(value, {
    maxLength: SECURITY_LIMITS.MAX_CONTENT_LENGTH,
    contentContext: CONTENT_CONTEXT_BY_TYPE[normalizedType],
  });
  const sanitizedInstructions = validation.sanitizedContent || '';
  element.instructions = sanitizedInstructions;
  if (normalizedType === ElementType.AGENT) {
    element.extensions ??= {};
    element.extensions.instructions = sanitizedInstructions;
  }
}

function applyContentUpdate(value: string, normalizedType: ElementType, element: any): void {
  const validation = ContentValidator.validateAndSanitize(value, {
    maxLength: SECURITY_LIMITS.MAX_CONTENT_LENGTH,
    contentContext: CONTENT_CONTEXT_BY_TYPE[normalizedType],
  });
  element.content = validation.sanitizedContent || '';
}

function applyMergedElementUpdate(
  element: any,
  updateObject: Record<string, unknown>,
  normalizedType: ElementType,
  input: Record<string, unknown>
): string | undefined {
  const mergedData = deepMerge(element, updateObject, MERGE_OPTIONS);
  const descriptionErrors = findOversizedDescriptionFields(mergedData.metadata, 'element.metadata');
  if (descriptionErrors.length > 0) {
    const formattedErrors = descriptionErrors
      .map(descriptionError => `  • ${descriptionError}`)
      .join('\n');
    return `Description length validation failed:\n${formattedErrors}`;
  }
  for (const [key, value] of Object.entries(mergedData)) {
    if (key !== 'metadata' && !(key === 'extensions' && element instanceof BaseElement)) {
      element[key] = value;
    }
  }
  if (element instanceof BaseElement && Object.hasOwn(updateObject, 'extensions')) {
    element.importDefinitionExtensions(deepMerge(
      element.definitionExtensionsForWrite() ?? {},
      updateObject.extensions as Record<string, unknown>,
      MERGE_OPTIONS
    ));
  }
  if (mergedData.metadata && element.metadata) {
    element.metadata = deepMerge(
      element.metadata,
      mergedData.metadata as Record<string, unknown>,
      MERGE_OPTIONS
    );
  }
  if (normalizedType === ElementType.MEMORY && input.entries && Array.isArray(input.entries)) {
    const memoryResult = handleMemoryEntryUpdate(input.entries);
    if (!memoryResult.success) {
      return `Memory entry validation errors:\n${memoryResult.message}\n\nValid entries were saved.`;
    }
    element.entries = memoryResult.entriesMap;
  }
  return undefined;
}

function normalizeEditedMetadata(element: any): void {
  if (!element.metadata) {
    return;
  }
  // An edited name takes the element's own name rule, as a constructed or loaded one does.
  if (element instanceof BaseElement && typeof element.metadata.name === 'string') element.assignName(element.metadata.name);
  element.metadata.description ??= '';
  element.metadata.tags ??= [];
  element.metadata.modified = new Date().toISOString();
}

function applyEditVersion(element: any, inputVersion: unknown): string | undefined {
  if (inputVersion === undefined) {
    autoIncrementVersion(element);
    return undefined;
  }
  if (typeof inputVersion !== 'string' && typeof inputVersion !== 'number') {
    return 'Invalid version format: version must be a string or number';
  }
  const update = updateVersionExplicit(element, inputVersion.toString());
  return update.success ? undefined : update.message || 'Failed to update version';
}

async function saveEditedElement(
  manager: ElementManagerWithPersistence<any>,
  element: any,
  normalizedType: ElementType,
  name: string
): Promise<string | undefined> {
  const filePathCandidate = typeof element.getFilePath === 'function'
    ? element.getFilePath()
    : (element.filePath || element.filename);
  const filename = typeof filePathCandidate === 'string' && filePathCandidate.length > 0
    ? filePathCandidate
    : getElementFilename(normalizedType, element.metadata?.name || name);
  try {
    await manager.save(element, filename);
    return undefined;
  } catch (saveError) {
    return `Failed to save element: ${saveError instanceof Error ? saveError.message : 'Unknown error'}`;
  }
}

function formatEditWarningSection(title: string, warnings: string[]): string {
  if (warnings.length === 0) {
    return '';
  }
  return [`⚠️ **${title}:**`, ...warnings.map(warning => `   • ${warning}`), ''].join('\n');
}

function formatEditSuccess(
  normalizedType: ElementType,
  name: string,
  element: any,
  warningText: string,
  resolutionWarningText: string,
  plan: EditUpdatePlan
) {
  const label = getElementTypeLabel(normalizedType);
  const displayName = element.metadata?.name || name;
  if (plan.appliedFields.length === 0 && plan.skippedFields.length > 0) {
    return {
      content: [{
        type: 'text',
        text: `⚠️ No fields applied to ${label} '${displayName}'. ` +
          `Skipped: ${plan.skippedFields.join(', ')} (dangerous or read-only fields are not editable).`,
      }],
    };
  }
  const unrecognizedWarningText = formatEditWarningSection(
    'Unrecognized Field Warnings',
    plan.unrecognizedFieldWarnings
  );
  const collectionWarningText = formatEditWarningSection('Collection Warnings', plan.collectionWarnings);
  const skippedText = plan.skippedFields.length > 0
    ? `\n⚠️ Skipped: ${plan.skippedFields.join(', ')} (dangerous or read-only)`
    : '';
  return {
    content: [{
      type: 'text',
      text: `${warningText}${resolutionWarningText}${unrecognizedWarningText}${collectionWarningText}✅ Updated ${label} '${displayName}' - fields: ${plan.appliedFields.join(', ')}${skippedText}`,
    }],
  };
}

/**
 * Edit an existing element using GraphQL-aligned nested input.
 *
 * @param context - Element CRUD context with managers
 * @param args - Edit arguments (name, type, input)
 * @param validationService - Optional validation service for DI (creates default if not provided)
 */
export async function editElement(
  context: ElementCrudContext,
  args: EditElementArgs,
  validationService?: ValidationService
) {
  const { type: guardedType } = normalizeElementTypeInput(args.type);
  if (guardedType === ElementType.MEMORY && context.memoryManager.isGuardedHeadUpdateEnabled?.()) {
    return error('Guarded memory supports immediate append/clear and console UPDATE only');
  }
  await context.ensureInitialized();

  // Use injected validation service or create default
  const validator = validationService ?? new ValidationService();

  const { name, type, input: rawInput } = args;

  // Validate input is provided
  if (rawInput === null || typeof rawInput !== 'object') {
    return error('Missing or invalid input object. Provide fields to update as a nested object.');
  }
  const input = rawInput as Record<string, unknown>;

  const { type: normalizedType } = normalizeElementTypeInput(type);

  if (!normalizedType) {
    return error(`Invalid element type '${type}'. Valid types: ${formatValidElementTypesList()}`);
  }

  const manager = getManagerForType(context, normalizedType);
  if (!manager) {
    const labelPlural = getElementTypeLabel(normalizedType, { plural: true });
    return error(`Element type '${labelPlural}' is not yet supported for editing`);
  }

  let element = await resolveElementByName(manager, name);
  if (!element) {
    const label = getElementTypeLabel(normalizedType);
    throw new ElementNotFoundError(label, name);
  }

  element = await resolveForkedElement(context, manager, normalizedType, name, element);

  const editableElement = element;

  const unknownPropertyWarnings = collectUnknownEditProperties(normalizedType, input);
  const warningText = formatUnknownPropertyWarnings(unknownPropertyWarnings);
  logUnknownEditProperties(normalizedType, name, unknownPropertyWarnings);
  const validationError = validateEditInput(input, normalizedType, validator);
  if (validationError) {
    return error(validationError);
  }

  const updatePlan = await buildElementUpdate(input, normalizedType, name, editableElement, context);
  if (updatePlan.error) {
    return error(updatePlan.error);
  }

  const mergeError = applyMergedElementUpdate(
    editableElement,
    updatePlan.updateObject,
    normalizedType,
    input
  );
  if (mergeError) {
    return error(mergeError);
  }

  // Sync ensemble elements from metadata (extracted for clarity)
  // Issue #466: Resolve element_type via portfolio lookup before sync, surface warnings
  let resolutionWarningText = '';
  if (normalizedType === ElementType.ENSEMBLE) {
    const resolutionResult = await syncEnsembleElementsIfNeeded(element, input, context);
    if (resolutionResult) {
      resolutionWarningText = formatElementResolutionWarnings(resolutionResult);
    }
  }

  normalizeEditedMetadata(element);
  const versionError = applyEditVersion(element, input.version);
  if (versionError) {
    return error(versionError);
  }
  const saveError = await saveEditedElement(manager, element, normalizedType, name);
  if (saveError) {
    return error(saveError);
  }
  return formatEditSuccess(
    normalizedType,
    name,
    element,
    warningText,
    resolutionWarningText,
    updatePlan
  );
}

function error(message: string) {
  return {
    content: [{
      type: 'text',
      text: `❌ ${message}`
    }]
  };
}

function getManagerForType(context: ElementCrudContext, type: ElementType): ElementManagerWithPersistence<any> | null {
  return (context.getManagerForType(type) as ElementManagerWithPersistence<any> | undefined) ?? null;
}

function updateVersionExplicit(element: any, versionString: string) {
  const isValid = /^(\d+)(\.\d+)?(\.\d+)?(-[a-zA-Z0-9.-]+)?$/.test(versionString);
  if (!isValid) {
    return {
      success: false,
      message: `Invalid version format: '${versionString}'. Please use format like 1.0.0, 1.0, or 1`
    };
  }

  try {
    element.version = versionString;
    if (element.metadata) {
      element.metadata.version = versionString;
    }
    return { success: true };
  } catch (error) {
    logger.error('Failed to update version', { error });
    return {
      success: false,
      message: `Failed to update version: ${error instanceof Error ? error.message : 'Unknown error'}`
    };
  }
}

function autoIncrementVersion(element: any) {
  try {
    element.version = nextElementVersion(element.version);

    // Sync version to metadata
    if (element.metadata) {
      element.metadata.version = element.version;
    }
  } catch (error) {
    logger.error('Failed to auto-increment version', { error });
  }
}

function nextElementVersion(version: unknown): string {
  if (!version) {
    return '1.0.0';
  }
  if (typeof version !== 'string' && typeof version !== 'number') {
    return '1.0.1';
  }
  const normalized = normalizeVersion(version.toString());
  const preReleaseMatch = /^(\d+\.\d+\.\d+)(-([a-zA-Z0-9.-]+))?$/.exec(normalized);
  if (!preReleaseMatch) {
    return '1.0.1';
  }
  const baseVersion = preReleaseMatch[1];
  const preReleaseTag = preReleaseMatch[3];
  if (!preReleaseTag) {
    return incrementPatchVersion(baseVersion);
  }
  const preReleaseNumberMatch = /^([a-zA-Z]+)\.?(\d+)?$/.exec(preReleaseTag);
  if (!preReleaseNumberMatch) {
    return incrementPatchVersion(baseVersion);
  }
  const preReleaseType = preReleaseNumberMatch[1];
  const preReleaseNumber = Number.parseInt(preReleaseNumberMatch[2] || '0') + 1;
  return `${baseVersion}-${preReleaseType}.${preReleaseNumber}`;
}

function incrementPatchVersion(baseVersion: string): string {
  const [major, minor, patch] = baseVersion.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}
