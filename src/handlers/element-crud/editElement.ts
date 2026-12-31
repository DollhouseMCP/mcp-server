import { normalizeAuthoredAgentGoals } from '../../elements/agents/agentGoalInput.js';
import { authoredResourceLimits, effectiveEnsembleMemberName } from '../../elements/ensembles/ensembleConfiguration.js';
import { isDeepStrictEqual } from 'node:util';
import { DefinitionIdentityChangeError, assertDefinitionIdentity } from '../../elements/base/DefinitionIdentityChangeError.js';
import { validateRawRequestTextFields } from '../../services/validation/GenericElementValidator.js';
import { indexMemoryEntries, type MemoryEntryIndex, prepareAuthoredMemoryEntry, storedMemoryEntries } from '../../elements/memories/memoryEntryAuthoring.js';
import { isElementVersion } from '../../utils/elementVersion.js';
import { normalizeAgentAliases } from '../../elements/agents/agentFields.js';
import { ElementRequestValidationError, withIssuePaths, refuseElementRequest as refuseEdit, refuseElementRequestIssues as refuseEditIssues } from '../../services/validation/ElementRequestValidationError.js';
import { requestRepresentations, suppliedRequestFieldValue } from '../../services/validation/requestTypeFields.js';
import { elementUpdateErrorMessage, findElementUpdateTarget } from './elementUpdateErrors.js';
import type { BaseElementManager, ElementUpdateTarget } from '../../elements/base/BaseElementManager.js';
import { ElementType } from '../../portfolio/PortfolioManager.js';
import { Memory } from '../../elements/memories/Memory.js';
import { Ensemble } from '../../elements/ensembles/Ensemble.js';
import { ENSEMBLE_PATTERNS } from '../../elements/ensembles/constants.js';
import type { EnsembleElementInput } from '../../elements/ensembles/types.js';
import { rewriteMemberDependencies } from '../../utils/elementTypeResolver.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { ElementCrudContext } from './types.js';
import { appendMemoryPriorityWarning, earlyMemoryWarning, deferMemorySettings, withoutMemorySettings, overlayMemoryRequest, assertMemoryValues, editedMemoryMirrors, memoryRequestPatch } from '../../elements/memories/memoryValues.js';
import { generateMemoryId } from '../../elements/memories/utils.js';
import { logger } from '../../utils/logger.js';
import { BaseElement, normalizeVersion } from '../../elements/BaseElement.js';
import { ValidationService, type ValidationFieldType } from '../../services/validation/ValidationService.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { normalizeEditText, formatRequestWarnings } from '../../services/validation/normalizeRequestText.js';
import { ElementNotFoundError } from '../../utils/ErrorHandler.js';
import { DANGEROUS_PROPERTIES } from '../../utils/deepMerge.js';
import { mergeElementChanges, EDIT_READ_ONLY_FIELDS as READ_ONLY_FIELDS } from '../../utils/mergeElementChanges.js';
import type { ElementManagerOperations } from './helpers.js';
import {
  findRequestDescriptionIssues,
  assertRequestMemberTypes,
  resolveRequestElementTypes,
  normalizeElementTypeInput,
  formatValidElementTypesList,
  getElementTypeLabel,
  resolveElementByName,
  KNOWN_METADATA_PROPERTIES,
  detectUnknownMetadataProperties,
  formatUnknownPropertyWarnings,
  formatElementResolutionWarnings,
  collectGatekeeperAuthoringIssues,
  findOversizedDescriptionIssues,
  formatGatekeeperValidationMessage,
} from './helpers.js';
import type { ResolveElementTypesResult } from '../../utils/elementTypeResolver.js';

type ElementManagerWithPersistence<T> = ElementManagerOperations<T> & {
  validateEditRequest: BaseElementManager<any>['validateEditRequest'];
  validatePreparedRequest: BaseElementManager<any>['validatePreparedRequest'];
  findForUpdate: BaseElementManager<any>['findForUpdate'];
  replaceEditedElement: BaseElementManager<any>['replaceEditedElement'];
  writeOrdinaryDefinitionContent: BaseElementManager<any>['writeOrdinaryDefinitionContent'];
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
  goal: { expected: 'string or object', check: (v) => typeof v === 'string' || (typeof v === 'object' && v !== null && !Array.isArray(v)), elementTypes: [ElementType.AGENT] },
  autonomy: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  resilience: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v), elementTypes: [ElementType.AGENT] },
  gatekeeper: { expected: 'object', check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v) },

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
  priority: { expected: 'number', check: (v) => typeof v === 'number',
    elementTypes: Object.values(ElementType).filter(type => type !== ElementType.MEMORY) },
};

function getFieldTypeRule(key: string) {
  return Object.hasOwn(FIELD_TYPE_RULES, key) ? FIELD_TYPE_RULES[key] : undefined;
}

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
  elementType: ElementType, prefix = ''
): {path: string; message: string}[] {
  const errors: {path: string; message: string}[] = [];

  for (const [field, value] of Object.entries(input)) {
    if (value === undefined || (value === null && field !== 'extensions')) continue;

    const ruleKey = elementType === ElementType.AGENT && field === 'goals' ? 'goal' : field;
    const rule = getFieldTypeRule(ruleKey);
    if (!rule) continue;

    // Skip if rule doesn't apply to this element type
    if (rule.elementTypes && !rule.elementTypes.includes(elementType)) continue;

    if (!rule.check(value)) {
      errors.push({path:`${prefix}${field}`, message:`Field '${field}' expects ${rule.expected}, got ${editFieldValueType(value)}`});
    }
  }

  return errors;
}

function editFieldValueType(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

const SPECIAL_ROUTE_FIELDS = new Set(['instructions', 'content', 'elements', 'metadata', 'entries', 'version']);

/**
 * Map field names to their appropriate validation field types.
 * This ensures consistent validation between edit (input) and load (output).
 */
function getFieldTypeForValidation(fieldName: string): ValidationFieldType | null {
  // Normalize field name (handle both 'description' and 'metadata.description')
  const normalizedField = fieldName.replace(/^metadata\./, '');

  return normalizedField === 'content' ? 'content' : null;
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
  const name = effectiveEnsembleMemberName(object);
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
    const name = effectiveEnsembleMemberName(inner) || key;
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
    const name = effectiveEnsembleMemberName(inc);
    if (typeof name !== 'string' || !name) continue;

    const existingIndex = result.findIndex(
      e => effectiveEnsembleMemberName(e) === name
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
  paths: readonly string[] = ['elements'],
): Promise<string | null> {
  assertRequestMemberTypes(elementsInput, paths);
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
    const name = effectiveEnsembleMemberName(entry);
    if (typeof name === 'string' && !ENSEMBLE_PATTERNS.ELEMENT_NAME_PATTERN.test(name)) {
      const resolution = await resolveRequestElementTypes([entry], context, paths);
      const resolved: EnsembleElementInput = resolution.resolved[0] ?? entry;
      const canonical = resolved.element_name;
      if (canonical && canonical !== name) aliases.set(name, canonical);
      incoming.push(resolved);
    } else {
      incoming.push(entry);
    }
  });
  const mergeResult = mergeEnsembleElements(existingTyped, rewriteMemberDependencies(incoming, aliases));
  // Infer after merging so a partial member edit retains its stored type.
  const resolution = await resolveRequestElementTypes(mergeResult.elements, context, paths);
  const invalidNames = resolution.resolved.filter(member =>
    typeof member.element_name !== 'string' || !ENSEMBLE_PATTERNS.ELEMENT_NAME_PATTERN.test(member.element_name));
  if (invalidNames.length) {
    const message = 'Invalid ensemble member name format. Use a listed display name or a canonical name matching ^[a-zA-Z0-9_-]+$.';
    throw new ElementRequestValidationError([message], paths.map(path => ({path, message})));
  }
  collectionWarnings.push(...mergeResult.warnings);
  if (!updateObj.metadata) {
    updateObj.metadata = {};
  }
  (updateObj.metadata as Record<string, unknown>).elements = resolution.resolved;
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
      const result = await resolveRequestElementTypes(element.metadata.elements, context, hasOwnRecordProperty(input.metadata, 'elements') ? ['metadata.elements'] : ['elements']);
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
function handleMemoryEntryUpdate(entries: unknown[], stored: readonly Record<string, unknown>[]): {
  success: boolean;
  message?: string;
  entriesMap: Map<string, unknown>;
} {
  const entriesMap = new Map();
  const errors: string[] = [];

  const storedIndex = indexMemoryEntries(stored);
  for (let i = 0; i < entries.length; i++) {
    const result = normalizeMemoryEntry(entries[i], i, storedIndex);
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
  index: number,
  stored: MemoryEntryIndex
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
        ...prepareAuthoredMemoryEntry(entryObject, stored),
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
  element: unknown
): Promise<void> {
  if (!context.forkOnEditStrategy) {
    return;
  }
  await context.forkOnEditStrategy.evaluateAndFork({
    element: element as { metadata: { name: string }; id?: string; getFilePath?: () => string; rawContent?: string },
    elementType: normalizedType,
    manager,
  });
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

function editInputRecords(input: Record<string, unknown>): {record: Record<string, unknown>; prefix: string}[] {
  const nested = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? input.metadata as Record<string, unknown> : {};
  return [{record:input, prefix:''}, {record:nested, prefix:'metadata.'}];
}

function validateEditInput(input: Record<string, unknown>, normalizedType: ElementType, validator: ValidationService): void {
  const records = editInputRecords(input);
  if (normalizedType === ElementType.MEMORY) {
    for (const {record, prefix} of records) {
      if ('content' in record) refuseEdit(`${prefix}content`,
        `Memory content cannot be modified via edit_element. Memory uses an append-only architecture. ` +
        `Use the 'addEntry' operation to add new entries to this memory.`);
    }
  }
  refuseEditIssues(records.flatMap(({record, prefix}) => validateFieldTypes(record, normalizedType, prefix)), 'Field type validation failed:');
  for (const {record, prefix} of records) {
    const rawVersion = validateRawRequestTextFields({version:record.version}, normalizedType);
    if (!rawVersion.isValid) throw new ElementRequestValidationError(rawVersion.errors,
      rawVersion.issues?.map(issue => ({...issue, path:`${prefix}${issue.path}`})));
    const versionError = validateEditVersion(record.version);
    if (versionError) refuseEdit(`${prefix}version`, versionError);
  }
  const gatekeeperIssues = collectGatekeeperAuthoringIssues(input, input.metadata);
  if (gatekeeperIssues.length) throw new ElementRequestValidationError(
    [formatGatekeeperValidationMessage(gatekeeperIssues.map(issue => issue.message))], gatekeeperIssues);
  const descriptionIssues = findRequestDescriptionIssues(input);
  refuseEditIssues(descriptionIssues, 'Description length validation failed:');
  for (const {record, prefix} of records) validateEditStringFields(record, validator, prefix);
}

function validateEditStringFields(input: Record<string, unknown>, validator: ValidationService, prefix = ''): void {
  for (const [field, value] of Object.entries(input)) {
    if (typeof value !== 'string') continue;
    const validationError = validateFieldValue(validator, field, value);
    if (validationError) refuseEdit(`${prefix}${field}`, `Invalid value for '${field}': ${validationError}`);
  }
}

interface EditUpdatePlan {
  memoryPatch?: Record<string, unknown>;
  updateObject: Record<string, unknown>;
  unrecognizedFieldWarnings: string[];
  collectionWarnings: string[];
  appliedFields: string[];
  skippedFields: string[];
  error?: string;
  resolution?: ResolveElementTypesResult;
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

  await visitSequentially(Object.entries(input).values(), async ([key, value]) => {
    if (DANGEROUS_PROPERTIES.includes(key)) {
      plan.skippedFields.push(key);
      return;
    }
    if (READ_ONLY_FIELDS.has(key)) {
      logger.warn(`[editElement] Skipping read-only field: ${key}`);
      plan.skippedFields.push(key);
      return;
    }
    const routeResult = await routeEditField(key, value, state);
    if (routeResult.error) {
      refuseEdit(key === 'metadata' ? 'metadata.elements' : key, routeResult.error);
    }
    if (routeResult.applied) {
      plan.appliedFields.push(key);
    }
  });
  if (normalizedType === ElementType.AGENT && plan.updateObject.metadata) {
    normalizeAgentAliases(plan.updateObject.metadata as Record<string, unknown>);
    plan.updateObject.metadata = normalizeAuthoredAgentGoals(plan.updateObject.metadata as Record<string, unknown>);
  }
  if (normalizedType === ElementType.ENSEMBLE && plan.updateObject.metadata) {
    const metadata = plan.updateObject.metadata as Record<string, unknown>;
    const limits = authoredResourceLimits(metadata);
    if (limits?.maxConditionLength !== undefined) {
      metadata.resourceLimits = limits;
      delete metadata.resource_limits;
    }
  }
  return plan;
}

function applyTextFieldUpdate(key: string, value: unknown, state: EditRoutingState): boolean {
  if (key === 'instructions' && typeof value === 'string') {
    state.updateObject.instructions = value;
    return true;
  }
  if (key === 'content' && typeof value === 'string') {
    state.updateObject.content = value;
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
    state.updateObject.metadata = mergeElementChanges(
      (state.updateObject.metadata || {}) as Record<string, unknown>,
      metadataValue
    );
    return undefined;
  }

  const updateError = await applyEnsembleElementsUpdate(
    metadataValue.elements,
    state.element,
    state.updateObject,
    state.collectionWarnings,
    state.context,
    ['metadata.elements'],
  );
  if (updateError) {
    return updateError;
  }
  const { elements: _extracted, ...restMetadata } = metadataValue;
  if (Object.keys(restMetadata).length > 0) {
    state.updateObject.metadata = mergeElementChanges(
      state.updateObject.metadata as Record<string, unknown>,
      restMetadata
    );
  }
  return undefined;
}

async function prepareEditTarget(
  context: ElementCrudContext, manager: ElementManagerWithPersistence<any>, normalizedType: ElementType,
  name: string, input: Record<string, unknown>, validator: ValidationService,
): Promise<{ target?: ElementUpdateTarget<any>; error?: string; plan?: EditUpdatePlan; warnings?: string[] }> {
  validateEditInput(input, normalizedType, validator);
  const observed = context.forkOnEditStrategy ? undefined : await findElementUpdateTarget(manager, name);
  if (observed?.error) return {error: observed.error};
  const candidate = observed ? observed.target?.element : await resolveElementByName(manager, name);
  if (!candidate) throw new ElementNotFoundError(getElementTypeLabel(normalizedType), name);
  const warnings: string[] = [];
  const reference = observed?.target?.path ?? context.forkOnEditStrategy?.previewReference?.(candidate) ?? candidate.filePath ?? candidate.getFilePath?.() ?? '';
  const admission = await prepareEditPlan(candidate, input, normalizedType, name, context, manager, { warnings, reference });
  if (admission.error || observed) return {...observed, ...admission, warnings};
  await resolveForkedElement(context, manager, normalizedType, candidate);
  const fresh = await findElementUpdateTarget(manager, name);
  if (fresh.error || !fresh.target) return fresh;
  // Snapshot evidence and any stored-value dependencies must describe the same read.
  const freshWarnings: string[] = [];
  return {...fresh, ...await prepareEditPlan(fresh.target.element, input, normalizedType, name, context, manager, { warnings: freshWarnings, reference: fresh.target.path }), warnings: freshWarnings};
}

async function prepareEditPlan(candidate: any, input: Record<string, unknown>, normalizedType: ElementType, name: string,
  context: ElementCrudContext, manager: ElementManagerWithPersistence<any>, {warnings, reference}: {warnings: string[]; reference: string}): Promise<{error?: string; plan?: EditUpdatePlan}> {
  if (normalizedType === ElementType.MEMORY) input = structuredClone(input);
  await validateEditRequestInput(manager, candidate, input, normalizedType, context, warnings);
  const patch = normalizedType === ElementType.MEMORY ? memoryRequestPatch(
    ...editInputRecords(input).map(({record: fields, prefix}) => ({fields, prefix, before: candidate.metadata}))) : undefined;
  const textIssues: {path: string; message: string}[] = [];
  const textError = normalizeEditText(input, normalizedType, textIssues);
  if (textError) throw new ElementRequestValidationError([textError], textIssues);

  const plan = await buildElementUpdate(input, normalizedType, name, candidate, context);
  if (patch) {
    const metadata = withoutMemorySettings(ensureUpdateMetadata(plan.updateObject));
    overlayMemoryRequest(metadata, patch);
    plan.updateObject.metadata = metadata;
    plan.memoryPatch = patch;
  }
  if (plan.error) return { error: plan.error };
  const planError = validateEditPlan(candidate, plan, input, normalizedType);
  if (planError) return { error: planError };
  const prepared = await prepareEditCandidate(candidate, plan, input, normalizedType, context);
  await preflightPreparedFields(candidate, prepared, plan, input, manager, reference);
  if (patch && editInputRecords(input).some(({record}) => Object.hasOwn(record, 'autoLoad') || Object.hasOwn(record, 'priority'))) {
    appendMemoryPriorityWarning(prepared.metadata, warnings);
  }
  return {plan};
}

/** Match final name/version and metadata normalization on a detached authoring object. */
async function preflightPreparedFields(element: any, candidate: any, plan: EditUpdatePlan, input: Record<string, unknown>,
  manager: ElementManagerWithPersistence<any>, reference: string): Promise<void> {
  normalizeEditedMetadata(candidate);
  const versionError = applyEditVersion(candidate, input.version);
  if (versionError) refuseEdit('version', versionError);
  try {
    assertDefinitionIdentity(element.metadata.name, candidate.metadata.name);
  } catch (error) {
    if (!(error instanceof DefinitionIdentityChangeError)) throw error;
    const changes = {name: (plan.updateObject.metadata as Record<string, unknown>)?.name};
    refuseEditIssues(suppliedEditIssuePaths('name', changes, input, input.metadata as Record<string, unknown> ?? {})
      .map(path => ({path, message: elementUpdateErrorMessage(error)!})), 'Identity change refused:');
  }
  try {
    await manager.validatePreparedRequest(candidate, reference);
  } catch (error) {
    if (!(error instanceof ElementRequestValidationError)) throw error;
    const nested = input.metadata as Record<string, unknown> ?? {};
    const changes = {...input, ...nested};
    const issues = error.issues.flatMap(issue => {
      if (issue.path === 'metadata') return [issue];
      const trial = issue.reason === 'definition_unreadable' || issue.reason === 'definition_invalid';
      const field = trial ? issue.path.replace(/^metadata\./, '') : issue.path;
      const derived = suppliedRequestFieldValue(changes, field) === undefined;
      if (trial && derived) return [issue];
      return suppliedEditIssuePaths(field, changes, input, nested)
        .map(path => ({...issue, path: derived ? `metadata.${path}` : path}));
    });
    throw withIssuePaths(error, issues);
  }
}

function detachedEditCandidate(element: any) {
  const prototype = Object.getPrototypeOf(element);
  if (element instanceof Ensemble) {
    // Keep member records independent and leave active context and method overrides behind.
    const state = Object.fromEntries(Object.entries(element).filter(([key, value]) =>
      typeof value !== 'function' && !['sharedContext', 'lastActivationResult'].includes(key)));
    return Object.assign(Object.create(prototype), structuredClone(state));
  }
  return Object.assign(Object.create(prototype), element, {
    metadata: structuredClone(element.metadata), extensions: structuredClone(element.extensions),
  });
}

/** Use the same detached state for member resolution and definition validation. */
async function prepareEditCandidate(element: any, plan: EditUpdatePlan, input: Record<string, unknown>,
  type: ElementType, context: ElementCrudContext) {
  const candidate = detachedEditCandidate(element);
  applyMergedElementUpdate(candidate, plan.updateObject, type, plan.memoryPatch);
  if (!(element instanceof Ensemble) || !hasEnsembleElementsUpdate(input)) return candidate;
  // Resolve storage-backed references separately from the pure member parser.
  if (Array.isArray(candidate.metadata.elements)) {
    plan.resolution = await resolveRequestElementTypes(candidate.metadata.elements, context, suppliedEditIssuePaths('elements', {...input, ...input.metadata as Record<string, unknown>}, input, input.metadata as Record<string, unknown> ?? {}));
    candidate.metadata.elements = plan.resolution.resolved;
  }
  await syncEnsembleElementsIfNeeded(candidate, input);
  ensureUpdateMetadata(plan.updateObject).elements = structuredClone(candidate.metadata.elements);
  return candidate;
}

/** Map a manager-relative path back to the representation the caller supplied. */
function suppliedEditIssuePaths(path: string, changes: Record<string, unknown>, topLevel: Record<string, unknown>, nested: Record<string, unknown>): string[] {
  const expected = suppliedRequestFieldValue(changes, path);
  if (expected === undefined) return [path];
  const paths: string[] = [];
  if (isDeepStrictEqual(expected, suppliedRequestFieldValue(topLevel, path))) paths.push(path);
  if (isDeepStrictEqual(expected, suppliedRequestFieldValue(nested, path))) paths.push(`metadata.${path}`);
  return paths.length ? paths : [path];
}

async function validateEditRequestInput(
  manager: ElementManagerWithPersistence<any>, element: any, input: Record<string, unknown>,
  type: ElementType, context: ElementCrudContext, warnings: string[],
): Promise<void> {
  const nested = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? input.metadata as Record<string, unknown> : {};
  const { metadata: _metadata, ...topLevel } = input;
  await visitSequentially(requestRepresentations(topLevel, nested).values(), async changes => {
    if (!Object.keys(changes).length) return;
    const prepareEditFields = type === ElementType.ENSEMBLE && Object.hasOwn(changes, 'elements')
      ? async (normalizedChanges: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const normalized: Record<string, unknown> = {};
        const memberError = await applyEnsembleElementsUpdate(normalizedChanges.elements, element, normalized, [], context, suppliedEditIssuePaths('elements', changes, topLevel, nested));
        if (memberError) throw new ElementRequestValidationError([memberError], suppliedEditIssuePaths('elements', changes, topLevel, nested).map(path => ({path, message:memberError})));
        return {...normalizedChanges, elements: (normalized.metadata as Record<string, unknown>).elements};
      } : undefined;
    // Only the explicit MCP version is stringified by applyEditVersion at publication.
    const storedChanges = typeof input.version === 'number' && changes.version === input.version
      ? {...changes, version: String(input.version)} : changes;
    const project = type === ElementType.MEMORY ? deferMemorySettings : prepareEditFields;
    const validation = project
      ? await manager.validateEditRequest(element, storedChanges, {prepareEditFields: project})
      : await manager.validateEditRequest(element, storedChanges);
    if (!validation.isValid) {
      const issues = validation.issues?.flatMap(issue => suppliedEditIssuePaths(issue.path, changes, topLevel, nested).map(path => ({...issue, path})));
      throw new ElementRequestValidationError(validation.errors, issues);
    }
    // Each representation can pair a change with an echo. Check this dependency on the prepared edit.
    warnings.push(...validation.warnings.filter(message =>
      !(type === ElementType.MEMORY && message === earlyMemoryWarning) && !warnings.includes(message)));
  });
}


function validateEditPlan(element: any, plan: EditUpdatePlan, input: Record<string, unknown>, type: ElementType): string | undefined {
  const mergedData = mergeElementChanges(element, plan.updateObject);
  const descriptionIssues = findOversizedDescriptionIssues(mergedData.metadata, 'element.metadata').map(issue => {
    const field = issue.path.replace(/^element\.metadata\.?/, '');
    let path = 'metadata';
    if (field) path = field.startsWith('[') ? `metadata${field}` : `metadata.${field}`;
    if (Object.hasOwn(input, field)) path = field;
    return {...issue, path};
  });
  refuseEditIssues(descriptionIssues, 'Description length validation failed:');
  if (type === ElementType.MEMORY && Array.isArray(input.entries)) {
    const result = handleMemoryEntryUpdate(input.entries.map(entry => entry && typeof entry === 'object' ? { ...entry } : entry), storedMemoryEntries(element));
    if (!result.success) refuseEdit('entries', `Memory entry validation errors:\n${result.message}`);
    plan.updateObject.entries = result.entriesMap;
  }
  return undefined;
}

function updateEditedMemoryState(element: unknown, patch: Record<string, unknown>): void {
  if (!(element instanceof BaseElement)) return;
  if (element instanceof Memory) element.applyEditedConfiguration(patch);
  const authored = element.persistedExtensionFields().extensions;
  if (authored) element.importDefinitionExtensions(editedMemoryMirrors(authored, patch));
}

function applyMergedElementUpdate(
  element: any,
  updateObject: Record<string, unknown>,
  type: ElementType, memoryPatch?: Record<string, unknown>,
): string | undefined {
  const mergedData = mergeElementChanges(element, updateObject);
  for (const [key, value] of Object.entries(mergedData)) {
    if (key !== 'metadata' && !(key === 'extensions' && element instanceof BaseElement)) {
      element[key] = value;
    }
  }
  if (element instanceof BaseElement && Object.hasOwn(updateObject, 'extensions')) {
    element.importDefinitionExtensions(mergeElementChanges(
      element.definitionExtensionsForWrite() ?? {},
      updateObject.extensions as Record<string, unknown>
    ));
  }
  if (mergedData.metadata && element.metadata) {
    element.metadata = mergeElementChanges(
      element.metadata,
      mergedData.metadata as Record<string, unknown>
    );
  }
  const patch = updateObject.metadata as Record<string, unknown> | undefined;
  if (memoryPatch) {
    assertMemoryValues(memoryPatch, 'edit');
    overlayMemoryRequest(element.metadata, memoryPatch);
    updateEditedMemoryState(element, memoryPatch);
  }
  if (patch && type === ElementType.ENSEMBLE) repairEnsembleLimits(element.metadata, patch);
  syncEditedDefinitionState(element, updateObject, type);
  return undefined;
}

function singleLimit(key: string, values: unknown[]): unknown {
  const supplied = values.filter(value => value !== undefined);
  if (supplied.some(value => !Object.is(value, supplied[0]))) refuseEdit(key, 'Conflicting values for ' + key);
  return supplied[0];
}

function repairEnsembleLimits(metadata: Record<string, unknown>, patch: Record<string, unknown>): void {
  const depth = singleLimit('maxNestingDepth', [patch.maxNestingDepth, patch.max_nesting_depth]);
  if (depth !== undefined) {
    metadata.maxNestingDepth = depth;
    delete metadata.max_nesting_depth;
  }
  const sources = [patch.resourceLimits, patch.resource_limits].filter(
    (value): value is Record<string, unknown> => !!value && typeof value === 'object');
  if (!sources.length) return;
  const merged: Record<string, unknown> = Object.assign({}, metadata.resourceLimits, ...sources);
  for (const [alias, key] of [['max_memory_mb','maxMemoryMb'], ['max_execution_time_ms','maxExecutionTimeMs']]) {
    const supplied = singleLimit('resourceLimits.' + key, sources.flatMap(source => [source[alias], source[key]]));
    if (supplied !== undefined) merged[key] = supplied;
    delete merged[alias];
  }
  delete metadata.resource_limits;
  metadata.resourceLimits = merged;
  patch.resourceLimits = merged;
}

function syncEditedDefinitionState(element: any, updateObject: Record<string, unknown>, type: ElementType): void {
  if (element instanceof Ensemble && (updateObject.metadata as Record<string, unknown>)?.resourceLimits) {
    element.invalidateLimitsCache();
  }
  // Agent instructions have a runtime extension mirror, not authored extension data.
  if (type === ElementType.AGENT && typeof updateObject.instructions === 'string') {
    element.extensions ??= {};
    element.extensions.instructions = updateObject.instructions;
  }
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
  const update = updateVersionExplicit(element, String(inputVersion));
  return update.success ? undefined : update.message || 'Failed to update version';
}

async function saveEditedElement(
  manager: ElementManagerWithPersistence<any>,
  element: any,
  target: ElementUpdateTarget<any>, input: Record<string, unknown>
): Promise<string | undefined> {
  try {
    await manager.replaceEditedElement(element, target);
    return undefined;
  } catch (saveError) {
    if (saveError instanceof ElementRequestValidationError) throw saveError;
    if (saveError instanceof DefinitionIdentityChangeError && (Object.hasOwn(input, 'name') || hasOwnRecordProperty(input.metadata, 'name'))) {
      refuseEdit(Object.hasOwn(input, 'name') ? 'name' : 'metadata.name', elementUpdateErrorMessage(saveError)!);
    }
    return elementUpdateErrorMessage(saveError) ?? `Failed to save element: ${saveError instanceof Error ? saveError.message : 'Unknown error'}`;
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
    refuseEdit('input', 'Guarded memory supports immediate append/clear and console UPDATE only');
  }
  await context.ensureInitialized();

  // Use injected validation service or create default
  const validator = validationService ?? new ValidationService();

  const { name, type, input: rawInput } = args;

  // Validate input is provided
  if (rawInput === null || typeof rawInput !== 'object') {
    refuseEdit('input', 'Missing or invalid input object. Provide fields to update as a nested object.');
  }
  const input = { ...(rawInput as Record<string, unknown>) };

  const { type: normalizedType } = normalizeElementTypeInput(type);

  if (!normalizedType) {
    refuseEdit('type', `Invalid element type '${type}'. Valid types: ${formatValidElementTypesList()}`);
  }

  const manager = getManagerForType(context, normalizedType);
  if (!manager) {
    const labelPlural = getElementTypeLabel(normalizedType, { plural: true });
    refuseEdit('type', `Element type '${labelPlural}' is not yet supported for editing`);
  }

  const { target, error: observationError, plan: updatePlan, warnings = [] } = await prepareEditTarget(context, manager, normalizedType, name, input, validator);
  if (observationError) return error(observationError);
  if (!target) throw new ElementNotFoundError(getElementTypeLabel(normalizedType), name);
  const element = target.element;

  const unknownPropertyWarnings = collectUnknownEditProperties(normalizedType, input);
  const warningText = formatUnknownPropertyWarnings(unknownPropertyWarnings);
  logUnknownEditProperties(normalizedType, name, unknownPropertyWarnings);

  if (!updatePlan) throw new Error('Edit plan missing after successful admission');
  applyMergedElementUpdate(element, updatePlan.updateObject, normalizedType, updatePlan.memoryPatch);

  // Sync ensemble elements from metadata (extracted for clarity)
  // Issue #466: Resolve element_type via portfolio lookup before sync, surface warnings
  let resolutionWarningText = '';
  if (normalizedType === ElementType.ENSEMBLE) {
    await syncEnsembleElementsIfNeeded(element, input);
    const resolutionResult = updatePlan.resolution;
    if (resolutionResult) {
      resolutionWarningText = formatElementResolutionWarnings(resolutionResult);
    }
  }

  normalizeEditedMetadata(element);
  const versionError = applyEditVersion(element, input.version);
  if (versionError) {
    return error(versionError);
  }
  const saveError = await saveEditedElement(manager, element, target, input);
  if (saveError) {
    return error(saveError);
  }
  return formatEditSuccess(
    normalizedType,
    name,
    element,
    warningText + formatRequestWarnings(warnings),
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

function validateEditVersion(version: unknown): string | undefined {
  if (version === undefined) return undefined;
  if (typeof version !== 'string' && typeof version !== 'number') return 'Invalid version format: version must be a string or number';
  return isElementVersion(version, 'edit-input') ? undefined
    : `Invalid version format: '${version}'. Please use format like 1.0.0, 1.0, or 1`;
}

function updateVersionExplicit(element: any, versionString: string) {
  const error = validateEditVersion(versionString);
  if (error) return { success: false, message: error };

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
