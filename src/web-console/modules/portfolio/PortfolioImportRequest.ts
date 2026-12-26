import { normalizeLocalEntry, validLocalEntry } from '../../ui/portfolio-import-memory.js';
import { importDate } from '../../ui/portfolio-import-dates.js';
import { SECURITY_LIMITS, VALIDATION_PATTERNS } from '../../../security/constants.js';
import { diagnostic, isRecord, lineAt, type ImportDiagnostic } from './PortfolioImportDiagnostics.js';
import { SecureYamlParser, YamlSyntaxError } from '../../../security/secureYamlParser.js';
import { prepareCreationName } from '../../../storage/ElementNameKeys.js';
import { unsafePortfolioYamlOffset } from '../../ui/yaml-safety.js';
import type { ConsoleHandlerResult } from '../../platform/ConsolePlatformTypes.js';
import {
  CONSOLE_PORTFOLIO_ELEMENT_TYPES,
  isConsolePortfolioElementType,
  PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES,
  type ConsolePortfolioElementCreateInput,
} from '../../stores/IPortfolioElementStore.js';

export const PORTFOLIO_IMPORT_PATH = '/api/v1/me/portfolio/import';
export const PORTFOLIO_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const PORTFOLIO_IMPORT_MAX_ITEMS = 200;

type ImportMode = 'dry_run' | 'commit';
type ConflictPolicy = 'skip' | 'overwrite' | 'rename';
export type ImportElement = Omit<ConsolePortfolioElementCreateInput, 'userId' | 'now' | 'writeIntent'>;

export interface PortfolioImportRequest {
  readonly mode: ImportMode;
  readonly onConflict: ConflictPolicy;
  readonly portable: boolean;
  readonly items: readonly unknown[];
  readonly cleanOnly?: boolean;
}

export function isPortfolioImportCommit(body: unknown): boolean {
  return isRecord(body) && body.mode === 'commit';
}

export function importProblem(status: number, code: string, detail: string): ConsoleHandlerResult {
  return { status, body: { type: 'about:blank', title: 'Portfolio import', status, code, detail } };
}

export function parsePortfolioImport(body: unknown): PortfolioImportRequest | ConsoleHandlerResult {
  if (!isRecord(body)) return importProblem(400, 'invalid_request', 'Expected a JSON object.');
  const mode = body.mode === undefined ? 'dry_run' : body.mode;
  const onConflict = body.onConflict === undefined ? 'skip' : body.onConflict;
  if (mode !== 'dry_run' && mode !== 'commit') {
    return importProblem(400, 'invalid_request', 'mode must be dry_run or commit.');
  }
  if (onConflict !== 'skip' && onConflict !== 'overwrite' && onConflict !== 'rename') {
    return importProblem(400, 'invalid_request', 'onConflict must be skip, overwrite, or rename.');
  }
  const portable = Object.hasOwn(body, 'format');
  const items = portable ? body.elements : body.items;
  if (!Array.isArray(items) || !validEnvelope(body, portable, items.length)) {
    return importProblem(400, 'invalid_request', 'Expected an export bundle or an items array.');
  }
  if (items.length > PORTFOLIO_IMPORT_MAX_ITEMS) {
    return importProblem(413, 'portfolio_import_too_large', `Send at most ${PORTFOLIO_IMPORT_MAX_ITEMS} elements per request.`);
  }
  return { mode, onConflict, portable, items };
}

function validEnvelope(body: Record<string, unknown>, portable: boolean, itemCount: number): boolean {
  if (!portable) return onlyFields(body, ['mode', 'onConflict', 'items']);
  return body.format === 'dollhouse.portfolio.export.v1' &&
    onlyFields(body, ['mode', 'onConflict', 'format', 'exported_at', 'total_elements', 'counts_by_type', 'elements']) &&
    typeof body.exported_at === 'string' && Number.isFinite(Date.parse(body.exported_at)) &&
    body.total_elements === itemCount && validTypeCounts(body.counts_by_type, itemCount);
}

function validTypeCounts(value: unknown, itemCount: number): boolean {
  if (!isRecord(value) || !onlyFields(value, CONSOLE_PORTFOLIO_ELEMENT_TYPES)) return false;
  const counts = CONSOLE_PORTFOLIO_ELEMENT_TYPES.map(type => value[type]);
  return counts.every((count): count is number => Number.isSafeInteger(count) && Number(count) >= 0) &&
    counts.reduce((sum, count) => sum + count, 0) === itemCount;
}

const ITEM_FIELDS = ['type', 'name', 'display_name', 'metadata', 'content', 'tags'];
const CONSENT_FIELDS = ['source_created_at', 'source_modified_at', 'trust_acknowledgment', 'acknowledgment', 'accepted_name', 'proposed_name', 'raw_note'];
const EXPORT_FIELDS = [...ITEM_FIELDS, 'version', 'updated_at', 'validation_status'];

type ImportItemShapeReason = 'invalid_item_shape' | 'invalid_name' | 'invalid_metadata' | 'invalid_tags';

export function parseImportElement(value: unknown, portable: boolean, now = new Date()): ImportElement | ImportItemShapeReason {
  if (!isRecord(value) || !onlyFields(value, [...(portable ? EXPORT_FIELDS : ITEM_FIELDS), ...CONSENT_FIELDS])) return 'invalid_item_shape';
  const { type, name, display_name: displayName = null, metadata = {}, content = '', tags = [] } = value;
  if (!validImportOptions(value, portable)) return 'invalid_item_shape';
  if (typeof type !== 'string' || !isConsolePortfolioElementType(type) ||
      (portable && !validExportElement(value))) return 'invalid_item_shape';
  if (!validImportName(name) || (displayName !== null && !validImportName(displayName))) return 'invalid_name';
  if (!isRecord(metadata)) return 'invalid_metadata';
  if (typeof content !== 'string') return 'invalid_item_shape';
  if (!Array.isArray(tags) || !tags.every((tag): tag is string => typeof tag === 'string')) return 'invalid_tags';
  const dates = parseSourceDates(value, portable, now);
  if (dates === null) return 'invalid_item_shape';
  return { type, name, displayName, metadata, content, tags, ...dates };
}

function parseSourceDates(value: Record<string, unknown>, portable: boolean, now: Date) {
  if (value.source_created_at === null || value.source_modified_at === null) return null;
  const modified = value.source_modified_at ?? (portable ? value.updated_at : undefined);
  const created = value.source_created_at ?? (portable && isRecord(value.metadata) ? importDate(value.metadata.created) : undefined);
  if (modified === undefined && created === undefined) return {};
  const start = importDate(created ?? modified);
  const end = importDate(modified ?? created);
  if (!start || !end) return null;
  const latest = Math.min(Date.parse(end), now.getTime());
  return { importDates: { created: new Date(Math.min(Date.parse(start), latest)), modified: new Date(latest) } };
}

function validImportOptions(value: Record<string, unknown>, portable: boolean): boolean {
  const { acknowledgment, trust_acknowledgment: trust, accepted_name: acceptedName, proposed_name: proposedName, raw_note: rawNote } = value;
  return (trust === undefined || acknowledgment === undefined && typeof trust === 'string' && trust.length <= 80) &&
    (acknowledgment === undefined || typeof acknowledgment === 'string' && acknowledgment.length <= 80) &&
    (acceptedName === undefined || validImportName(acceptedName) && acceptedName.length <= 200) &&
    (proposedName === undefined || acceptedName === undefined && !rawNote &&
      validImportName(proposedName) && proposedName.length <= SECURITY_LIMITS.MAX_NAME_LENGTH) &&
    (rawNote === undefined || !portable && rawNote === true && value.type === 'memories');
}

export function importOptions(value: unknown) {
  if (!isRecord(value)) return {};
  const { acknowledgment, trust_acknowledgment: trust, accepted_name: acceptedName, proposed_name: proposedName, raw_note: rawNote } = value;
  return {
    trust: typeof trust === 'string' ? trust : undefined,
    acknowledgment: typeof acknowledgment === 'string' ? acknowledgment : undefined,
    acceptedName: typeof acceptedName === 'string' ? acceptedName : undefined,
    proposedName: typeof proposedName === 'string' ? proposedName : undefined,
    rawNote: rawNote === true,
  };
}

export function validImportName(value: unknown): value is string {
  if (typeof value !== 'string' || /[/\\]|\.\./u.test(value)) return false;
  const { eligible, display } = prepareCreationName(value, SECURITY_LIMITS.MAX_NAME_LENGTH, VALIDATION_PATTERNS.SAFE_NAME);
  return !!display && VALIDATION_PATTERNS.SAFE_NAME.test(eligible);
}

function validExportElement(value: Record<string, unknown>): boolean {
  return EXPORT_FIELDS.every(field => Object.hasOwn(value, field)) &&
    Number.isSafeInteger(value.version) && Number(value.version) > 0 &&
    typeof value.updated_at === 'string' && Number.isFinite(Date.parse(value.updated_at)) &&
    typeof value.validation_status === 'string' && ['valid', 'invalid', 'unknown'].includes(value.validation_status);
}

const EXPLICIT_MEMORY = [
  /^---(?=\s|$)/mu,
  /^['"]?(?:entries|metadata)['"]?[ \t]*:/mu,
  /^[ \t]*\{[\s\S]{0,50}['"]?(?:entries|metadata)['"]?\s*:/mu,
];

export function inspectUnsafeImportYaml(text: string): ImportDiagnostic | undefined {
  const offset = unsafePortfolioYamlOffset(text);
  if (offset === undefined) return undefined;
  return diagnostic('unsafe_yaml', 'YAML safety',
    'Remove YAML tags, anchors, aliases, merge keys, or reserved object keys before importing this definition.',
    'content', 'structure', 'blocked_structure', lineAt(text, offset));
}

interface ImportStructure {
  legacy?: boolean;
  issue?: ImportDiagnostic;
  data?: Record<string, unknown>;
  retainedFields?: Record<string, unknown>;
}

export function inspectImportStructure(item: ImportElement, portable: boolean): ImportStructure {
  if (item.type !== 'memories') {
    if (!portable && /^---[ \t]*\r?\n/u.test(item.content.trimStart())) {
      return { issue: diagnostic('invalid_frontmatter', 'Title and description',
        'Move the title and description to their own fields and leave the body in the content field.', 'content', 'structure', 'blocked_structure', 1) };
    }
    return {};
  }
  return inspectMemoryYaml(item.content, portable);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const data: unknown = JSON.parse(text);
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

function hasMemoryFields(data: Record<string, unknown> | undefined): boolean {
  return data !== undefined && (Object.hasOwn(data, 'entries') || Object.hasOwn(data, 'metadata') ||
    isRecord(data.data) && Object.hasOwn(data.data, 'entries'));
}

function inspectMemoryYaml(text: string, portable: boolean): ImportStructure {
  const source = text.trim();
  const json = parseJsonObject(source);
  const explicit = hasMemoryFields(json) || EXPLICIT_MEMORY.some(pattern => pattern.test(text));
  const unsafe = json ? undefined : inspectUnsafeImportYaml(text);
  if (unsafe) return { issue: unsafe };
  // Match the loader's bounded parse even when the text lacks an explicit YAML marker.
  let data;
  try {
    data = SecureYamlParser.parseRawYaml(source, {
      maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, schema: 'json', contentPolicy: 'structure-only',
    });
  } catch (error) {
    if (!explicit) return {};
    const lineOffset = lineAt(text, text.length - text.trimStart().length) - 1;
    return { issue: yamlDiagnostic(error, lineOffset) };
  }
  return inspectParsedMemory(data, explicit || hasMemoryFields(data), portable);
}

function inspectParsedMemory(data: Record<string, unknown>, structured: boolean, portable: boolean): ImportStructure {
  const decoded = structured ? data : retainedMemoryRootFields(data);
  if (!decoded) return {};
  if (hasReservedYamlKey(decoded)) {
    return { issue: diagnostic('unsafe_yaml', 'YAML safety', 'Remove reserved object and merge keys from the definition.', 'content') };
  }
  return structured ? checkMemoryFields(decoded, portable) : { retainedFields: decoded };
}

function retainedMemoryRootFields(data: Record<string, unknown>): Record<string, unknown> | undefined {
  // The loader retains these root fields alongside the plain text entry.
  const { instructions, extensions } = data;
  const text = typeof instructions === 'string' ? instructions : undefined;
  return text === undefined && extensions === undefined ? undefined : { instructions: text, extensions };
}

const RESERVED_YAML_KEYS = new Set(['__proto__', 'constructor', 'prototype', '<<']);

function hasReservedYamlKey(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => RESERVED_YAML_KEYS.has(key) || hasReservedYamlKey(child));
}

function checkMemoryFields(data: Record<string, unknown>, portable: boolean): ImportStructure {
  if (isRecord(data.data) && Object.hasOwn(data.data, 'entries')) {
    const { data: nested, ...outer } = data;
    const legacy = { ...nested, ...outer };
    if (!Object.hasOwn(outer, 'entries') && validMemoryFields(legacy, portable)) return { data: legacy, legacy: true };
  } else if (validMemoryFields(data, portable)) return { data };
  return { issue: diagnostic('invalid_memory_structure', 'Memory schema',
    'Check the entries array, text, dates, tags and local validation fields. Metadata must be an object.', 'entries') };
}

function validMemoryFields(data: Record<string, unknown>, portable: boolean): boolean {
  const hasEntries = Object.hasOwn(data, 'entries');
  const hasMetadata = Object.hasOwn(data, 'metadata');
  if (Array.isArray(data.entries) && !data.entries.every(validLocalEntry)) return false;
  return (hasEntries ? Array.isArray(data.entries) : hasMetadata && !portable) &&
    (!hasMetadata || isRecord(data.metadata));
}

// Scan the original decoded fields before demoting historical validation evidence.
export function normalizeImportMemory(element: ImportElement, portable: boolean): ImportElement {
  if (element.type !== 'memories') return element;
  const { data, legacy } = inspectImportStructure(element, portable);
  if (!data || !Array.isArray(data.entries)) return element;
  const entries = data.entries.map(normalizeLocalEntry);
  if (JSON.stringify(data.entries) === JSON.stringify(entries) && !legacy) return element;
  return { ...element, content: JSON.stringify({ ...data, entries }) };
}

function yamlDiagnostic(error: unknown, lineOffset: number): ImportDiagnostic {
  if (error instanceof YamlSyntaxError) {
    return diagnostic('yaml_syntax', 'YAML syntax', yamlSyntaxDetail(error.reason), 'content',
      'structure', 'blocked_structure', error.line === undefined ? undefined : error.line + 1 + lineOffset);
  }
  return diagnostic('unsafe_yaml', 'YAML safety',
    'Use a bounded YAML mapping with plain keys and values. Check hidden characters and nested definitions.', 'content');
}

function yamlSyntaxDetail(reason: string): string {
  if (reason.startsWith('duplicated mapping key')) return 'Remove the duplicate YAML key.';
  if (reason.includes('indent')) return 'Check the indentation of the YAML keys and values.';
  if (reason.includes('end') || reason.includes('flow')) return 'Close the YAML string, list, or mapping and check for missing separators.';
  return 'Check the YAML key and value syntax on this line.';
}

function onlyFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
