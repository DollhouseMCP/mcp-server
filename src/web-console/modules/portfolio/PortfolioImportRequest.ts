import { SecureYamlParser } from '../../../security/secureYamlParser.js';
import { portfolioFilenameStem } from '../../../utils/portfolioName.js';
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
type ImportElement = Omit<ConsolePortfolioElementCreateInput, 'userId' | 'now' | 'writeIntent'>;

export interface PortfolioImportRequest {
  readonly mode: ImportMode;
  readonly onConflict: ConflictPolicy;
  readonly portable: boolean;
  readonly items: readonly unknown[];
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
const EXPORT_FIELDS = [...ITEM_FIELDS, 'version', 'updated_at', 'validation_status'];

export function parseImportElement(value: unknown, portable: boolean): ImportElement | null {
  if (!isRecord(value) || !onlyFields(value, portable ? EXPORT_FIELDS : ITEM_FIELDS)) return null;
  const identity = parseImportIdentity(value);
  if (!identity || (portable && !validExportElement(value))) return null;
  const metadata = value.metadata === undefined ? {} : value.metadata;
  const content = value.content === undefined ? '' : value.content;
  const tags = value.tags === undefined ? [] : value.tags;
  if (!isRecord(metadata) || typeof content !== 'string' || !Array.isArray(tags) ||
      !tags.every((tag): tag is string => typeof tag === 'string')) return null;
  return { ...identity, metadata, content, tags };
}

function parseImportIdentity(value: Record<string, unknown>): Pick<ImportElement, 'type' | 'name' | 'displayName'> | null {
  if (typeof value.type !== 'string' || !isConsolePortfolioElementType(value.type)) return null;
  if (typeof value.name !== 'string' || !validName(value.name)) return null;
  const displayName = value.display_name === undefined ? null : value.display_name;
  if (displayName !== null && (typeof displayName !== 'string' || !validName(displayName))) return null;
  return { type: value.type, name: value.name, displayName };
}

function validExportElement(value: Record<string, unknown>): boolean {
  return EXPORT_FIELDS.every(field => Object.hasOwn(value, field)) &&
    Number.isSafeInteger(value.version) && Number(value.version) > 0 &&
    typeof value.updated_at === 'string' && Number.isFinite(Date.parse(value.updated_at)) &&
    typeof value.validation_status === 'string' && ['valid', 'invalid', 'unknown'].includes(value.validation_status);
}

function validName(value: string): boolean {
  return !/[/\\]|\.\./u.test(value) && portfolioFilenameStem(value) !== '';
}

/** Markdown bodies remain text. Memory definitions can also be structured YAML or JSON. */
export function validImportContent(item: ImportElement, portable: boolean): boolean {
  const text = item.content.trimStart();
  if (item.type === 'memories') return validMemoryContent(text, portable);
  // Normalized items carry metadata separately. Refuse a second, ambiguous definition.
  return portable || !/^---[ \t]*\r?\n/u.test(text);
}

function validMemoryContent(text: string, portable: boolean): boolean {
  if (!text) return true;
  const explicit = /^---(?=\s|$)/u.test(text) ||
    /^['"]?(?:entries|metadata)['"]?[ \t]*:/mu.test(text) ||
    (text.startsWith('{') && /[{,]\s*['"]?(?:entries|metadata)['"]?\s*:/u.test(text));
  try {
    const data = SecureYamlParser.parseRawYaml(text, {
      maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, schema: 'json', contentPolicy: 'structure-only',
    });
    const hasEntries = Object.hasOwn(data, 'entries');
    const hasMetadata = Object.hasOwn(data, 'metadata');
    if (!hasEntries && !hasMetadata) return !explicit;
    // Console authoring supports metadata-only definitions. Portable exports carry entries.
    return (hasEntries ? Array.isArray(data.entries) : !portable) &&
      (!hasMetadata || isRecord(data.metadata));
  } catch {
    return !explicit;
  }
}

function onlyFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
