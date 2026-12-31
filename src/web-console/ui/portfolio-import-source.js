import { memoryTags, normalizeLocalEntry, normalizeLocalTag } from './portfolio-import-memory.js';
import { sourceDates } from './portfolio-import-dates.js';
import { normalizeBodyKeys } from './body-keys.js';
import { sourceLocations, locateDiagnostic, normalizeSourceLocations } from './portfolio-import-locations.js';
import { credentialInValue, credentialSpan, maskCredentialText, redactCredentialSource, redactCredentialValue } from './portfolio-import-secrets.js';
import { parseBrowserYaml, unsafePortfolioYamlOffset } from './yaml-safety.js';

export const PORTFOLIO_IMPORT_PATH = '/me/portfolio/import';
export const PORTFOLIO_TYPES = new Set(['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles']);
export const IMPORT_FILE_BYTES = 1100000;
export const IMPORT_CHUNK_BYTES = Math.floor(1.8 * 1024 * 1024);
const MAX_ITEMS = 200;
const MAX_NODES = 55_000;
const MAX_ITEM_DEPTH = 62; // The chunk envelope and its array add two levels.
const EXPORT_FORMAT = 'dollhouse.portfolio.export.v1';
const EXTENSIONS = new Set(['md', 'markdown', 'yaml', 'yml', 'json']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown']);
const encoder = new TextEncoder();

export class ImportSourceError extends Error {}
export class ImportFileTooLargeError extends Error {}
class ImportMemoryScanError extends Error {
  constructor(cause) {
    super('The browser could not safely scan this memory. Split the definition or check that YAML support is available.', { cause });
  }
}

export function isPortfolioBackupDirectory(name) {
  const lower = name.toLowerCase();
  return lower === 'backup' || lower === 'backups';
}

export function classifyPortfolioFile(path) {
  const [type, ...parts] = path.split('/');
  if (!PORTFOLIO_TYPES.has(type)) return null;
  if (parts.some(part => !part || part.startsWith('.'))) return null;
  const filename = parts.pop();
  if (!filename || filename === '_index.json' || parts.some(isPortfolioBackupDirectory)) return null;
  const dot = filename.lastIndexOf('.');
  const extension = filename.slice(dot + 1).toLowerCase();
  if (dot < 1 || !EXTENSIONS.has(extension)) return null;
  return { type, stem: filename.slice(0, dot), extension };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function markdownDefinition(source) {
  // Scan delimiter lines with offsets so the body retains its original line endings.
  const opening = source.indexOf('\n');
  if (opening < 0 || source.slice(0, opening).trimEnd() !== '---') return null;
  let start = opening + 1;
  while (start < source.length) {
    const next = source.indexOf('\n', start);
    const end = next < 0 ? source.length : next;
    if (source.slice(start, end).trimEnd() === '---') {
      return { header: source.slice(opening + 1, start), body: source.slice(end + 1),
        bodyLine: source.slice(0, end + 1).split('\n').length };
    }
    start = end + 1;
  }
  return null;
}

function memoryContent(record, config, body) {
  if (body === undefined && typeof record.content === 'string' && !Object.hasOwn(record, 'entries')) {
    return record.content;
  }
  const fallback = body?.trim() ? [{ content: body }] : [];
  const entries = Object.hasOwn(record, 'entries') ? record.entries : fallback;
  const { extensions, instructions } = record;
  return JSON.stringify({ metadata: config, entries: Array.isArray(entries) ? entries.map(normalizeLocalEntry) : entries,
    extensions, instructions });
}

function readLocalRecord(text, extension, yaml, offset) {
  const locations = sourceLocations(text, offset);
  if (extension === 'json') {
    const data = readLocalJson(text);
    try {
      parseBrowserYaml(text, { yaml, schema: 'json', maxBytes: IMPORT_FILE_BYTES, listener: locations.listener });
    } catch {
      // Some valid JSON cannot be mapped by the YAML reader. Keep field paths.
      return { data, fields: new Map() };
    }
    return { data, fields: locations.collect() };
  }
  const unsafe = unsafePortfolioYamlOffset(text);
  if (unsafe !== undefined) {
    throw new LocalDiagnostic('unsafe_yaml', 'YAML safety', 'Remove YAML tags, anchors, aliases, or reserved keys.',
      'metadata', offset + text.slice(0, unsafe).split('\n').length);
  }
  try {
    const data = parseBrowserYaml(text, { yaml, schema: 'json', maxBytes: IMPORT_FILE_BYTES, listener: locations.listener });
    return { data, fields: locations.collect() };
  } catch (error) {
    throw new LocalDiagnostic('yaml_syntax', 'YAML syntax', yamlGuidance(error), 'metadata',
      error.mark ? error.mark.line + 1 + offset : undefined);
  }
}

function readLocalJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const position = /\bposition (\d+)\b/u.exec(error.message);
    const line = position ? text.slice(0, Number(position[1])).split('\n').length : undefined;
    throw new LocalDiagnostic('json_syntax', 'JSON syntax', 'Check the JSON values, quotes, brackets, and commas.', 'item', line);
  }
}

function yamlGuidance(error) {
  if (typeof error.reason !== 'string') return 'Use a bounded YAML object with plain keys and values.';
  if (error.reason.includes('duplicate')) return 'Remove the duplicate YAML key.';
  if (error.reason.includes('indent')) return 'Check the indentation of the keys and values.';
  return 'Check the key or value syntax. Close any open string, list, or mapping.';
}

class LocalDiagnostic extends Error {
  constructor(ruleId, category, detail, fieldPath, line) {
    super(detail);
    this.diagnostic = { stage: 'source', ruleId, category, detail, fieldPath, severity: 'error',
      disposition: 'blocked_structure', line };
  }
}

function localElement(source, file, yaml) {
  const markdown = file.extension === 'json' ? null : markdownDefinition(source);
  if (!markdown && MARKDOWN_EXTENSIONS.has(file.extension)) {
    throw new LocalDiagnostic('missing_frontmatter', 'Title and description',
      'This file is missing a title and description.',
      'metadata', 1);
  }
  const { data: record, fields } = readLocalRecord(markdown?.header ?? source, file.extension, yaml, markdown ? 1 : 0);
  if (!isRecord(record)) throw new LocalDiagnostic('invalid_definition', 'Definition schema',
    'Supply an object with the element metadata and body.', 'metadata');
  const body = markdown && { line: markdown.bodyLine, endLine: source.split('\n').length, literal: true };
  return {
    item: normalizedDefinition(record, file, markdown?.body),
    locations: normalizeSourceLocations(fields, body, file.type),
  };
}

function localMemoryRecord(record) {
  const { data, ...outer } = record;
  if (record.metadata !== undefined && !isRecord(record.metadata)) {
    throw new LocalDiagnostic('invalid_memory_structure', 'Memory schema', 'Memory metadata must be an object.', 'metadata');
  }
  if (!isRecord(data) || !Object.hasOwn(data, 'entries')) return record;
  if (Object.hasOwn(record, 'entries') || !Array.isArray(data.entries)) {
    throw new LocalDiagnostic('invalid_memory_structure', 'Memory schema', 'Supply one array of entries.', 'entries');
  }
  return { ...data, ...outer };
}

// Match the index's precedence without reading body text or memory entries.
export function declaredDescription(record, type) {
  if (!isRecord(record)) return undefined;
  const root = Object.hasOwn(record, 'description') ? record.description : undefined;
  const metadata = Object.hasOwn(record, 'metadata') ? record.metadata : undefined;
  const wrapped = isRecord(metadata) && Object.hasOwn(metadata, 'description') ? metadata.description : undefined;
  const candidates = type === 'memories' ? [wrapped, root] : [root, wrapped];
  return candidates.find(value => typeof value === 'string' && value.trim());
}

function normalizedDefinition(record, file, body) {
  if (file.type === 'memories') record = localMemoryRecord(record);
  const { metadata, content, display_name: displayName } = record;
  const config = { ...record, ...(isRecord(metadata) ? metadata : {}) };
  // Preserve malformed fields for validation, even when a fallback exists.
  const description = declaredDescription(record, file.type);
  if (description && (config.description == null || typeof config.description === 'string')) config.description = description;
  for (const key of ['metadata', 'content', 'display_name', 'entries', 'stats']) delete config[key];
  const name = config.name ?? file.stem;
  if (file.type === 'memories' && config.tags !== undefined) config.tags = memoryTags(config.tags);
  else if (Array.isArray(config.tags)) config.tags = config.tags.map(normalizeLocalTag);
  const tags = config.tags ?? [];
  return {
    type: file.type, name, display_name: displayName ?? null, metadata: config, tags,
    content: file.type === 'memories' ? memoryContent(record, config, body) : body ?? content ?? '',
  };
}

function sourceText(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/**
 * @typedef {{path: string, displayPath?: string, lastModified?: number, size?: number, text: () => Promise<string>}} LocalFile
 * @typedef {{type: string, reason: 'unreadable' | 'too_large', path?: string, diagnostics?: object[], repairs?: any[], editor?: any}} LocalIssue
 * @typedef {{items: ReturnType<typeof localElement>[], exportedAt: string | null, issues: LocalIssue[],
 *   paths?: WeakMap<object, string>, editors?: WeakMap<object, any>, plainNotes?: WeakSet<object>, locations?: WeakMap<object, Map<string, any>>, exportName?: string}} ImportSource
 * @typedef {Pick<typeof import('js-yaml'), 'load' | 'CORE_SCHEMA' | 'JSON_SCHEMA' | 'FAILSAFE_SCHEMA'>} YamlParser
 */

/** @returns {LocalIssue} */
function localIssue(type, reason, path) {
  return path === undefined ? { type, reason } : { type, reason, path };
}

function structuralIssue(file, path, ruleId, detail) {
  const category = ruleId === 'content_too_large' ? 'Size limit' : 'Definition schema';
  return { ...localIssue(file.type, ruleId === 'content_too_large' ? 'too_large' : 'unreadable', path),
    diagnostics: [new LocalDiagnostic(ruleId, category, detail, 'content').diagnostic] };
}

function blockedCredential(file, path, found, repair) {
  const diagnostic = { stage: 'source', ruleId: 'plausible_credential', category: 'Credentials',
    detail: 'Possible credential masked. Redact it locally or edit the file, then preview again.',
    fieldPath: found.field, line: found.line, severity: 'error', disposition: 'blocked_credential' };
  return { ...localIssue(file.type, 'unreadable', path), diagnostics: [diagnostic], repairs: repair ? [repair] : [] };
}

function credentialRepair(raw, entry, file, yaml) {
  const candidate = redactCredentialSource(raw);
  if (!candidate) return undefined;
  return { label: 'Redact secret',
    preview: `Line ${candidate.line}: [credential masked] → [credential redacted]`,
    apply: () => readLocalDefinition({ ...entry, size: undefined, text: async () => candidate.text }, file, yaml) };
}

function rawCredential(raw, entry, file, path, yaml) {
  const span = credentialSpan(raw.normalize('NFKC'));
  if (!span) return undefined;
  const prefix = raw.slice(0, span.start);
  const field = /(?:^|\s)([a-z_][a-z_ ]{0,25}):[^\n]*$/iu.exec(prefix.split('\n').at(-1))?.[1]?.trim();
  const safe = ['name', 'description', 'instructions', 'content'].includes(field) ? field : 'content';
  return blockedCredential(file, path, { field: safe, line: prefix.split('\n').length }, credentialRepair(raw, entry, file, yaml));
}

function localRepairs(error, source, entry, file, yaml, path) {
  const repairs = [];
  if (error.diagnostic?.ruleId === 'missing_frontmatter') {
    repairs.push({ details: true, title: maskCredentialText(file.stem),
      apply: ({ title, description }) => addDetails(source, entry, file, yaml, title, description) });
  }
  if (error.diagnostic?.ruleId !== 'unsafe_yaml') {
    repairs.push({ label: 'Import as plain note', apply: () => plainNote(source, path, maskCredentialText(file.stem)) });
  }
  return repairs;
}

export function plainNote(source, path, title) {
  return { item: { type: 'memories', name: title || 'Plain import note', display_name: null,
    metadata: { description: 'Plain note for review' }, content: source, tags: [], raw_note: true },
  plainNote: true, path, locations: new Map([['content', { line: 1, endLine: source.split('\n').length, literal: true }]]) };
}

function addDetails(source, entry, file, yaml, title, description) {
  const header = `---\nname: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---\n`;
  return readLocalDefinition({ ...entry, size: undefined, text: async () => header + source }, file, yaml);
}

function localEditor(text, entry, file, yaml) {
  return { text, apply: edited => readLocalDefinition({ ...entry, size: undefined, text: async () => edited }, file, yaml) };
}

function oversizedIssue(file, path) {
  return structuralIssue(file, path, 'content_too_large', 'Trim or split this file before importing it.');
}

async function readLocalDefinition(entry, file, yaml) {
  const path = maskCredentialText(entry.displayPath ?? entry.path);
  let raw;
  const replacement = localEditor('', entry, file, yaml);
  try {
    if (entry.size > IMPORT_FILE_BYTES) throw new ImportFileTooLargeError();
    raw = sourceText(await entry.text());
    if (encoder.encode(raw).byteLength > IMPORT_FILE_BYTES) throw new ImportFileTooLargeError();
    const credential = rawCredential(raw, entry, file, path, yaml);
    if (credential) return { issue: { ...credential, editor: replacement } };
    const definition = localElement(raw, file, yaml);
    Object.assign(definition.item, sourceDates(definition.item.metadata, entry.lastModified));
    return { ...definition, path, editor: localEditor(raw, entry, file, yaml) };
  } catch (error) {
    return { issue: localReadIssue(error, raw, entry, file, yaml, path, replacement) };
  }
}

function localReadIssue(error, raw, entry, file, yaml, path, replacement) {
  if (error instanceof ImportFileTooLargeError) return { ...oversizedIssue(file, path), editor: replacement };
  if (!(error instanceof LocalDiagnostic)) return localIssue(file.type, 'unreadable', path);
  return { ...localIssue(file.type, 'unreadable', path), diagnostics: [error.diagnostic],
    repairs: localRepairs(error, raw, entry, file, yaml, path), editor: localEditor(raw, entry, file, yaml) };
}

/**
 * @param {Iterable<LocalFile> | AsyncIterable<LocalFile>} files
 * @param {YamlParser} [yaml]
 * @returns {Promise<ImportSource & {skippedCount: number}>}
 */
export async function readPortfolioFolder(files, yaml) {
  const items = [];
  /** @type {LocalIssue[]} */
  const issues = [];
  const paths = new WeakMap();
  const locations = new WeakMap();
  const editors = new WeakMap();
  let skippedCount = 0;
  for await (const entry of files) {
    const file = classifyPortfolioFile(entry.path);
    if (!file) {
      skippedCount += 1;
      continue;
    }
    const { item, path, issue, editor, locations: fields } = await readLocalDefinition(entry, file, yaml);
    if (issue) issues.push({ ...issue, ...sourceDates({}, entry.lastModified) });
    else {
      items.push(item);
      if (path) paths.set(item, path);
      if (fields) locations.set(item, fields);
      if (editor) editors.set(item, editor);
    }
  }
  return { items, exportedAt: null, issues, paths, locations, editors, skippedCount };
}

function countTypes(items) {
  const counts = Object.fromEntries(Array.from(PORTFOLIO_TYPES, type => [type, 0]));
  for (const item of items) {
    if (Object.hasOwn(counts, item?.type)) counts[item.type] += 1;
  }
  return counts;
}

function validBundle(bundle) {
  if (bundle?.format !== EXPORT_FORMAT || !Array.isArray(bundle.elements) ||
      typeof bundle.exported_at !== 'string' || !Number.isFinite(Date.parse(bundle.exported_at)) || bundle.total_elements !== bundle.elements.length) return false;
  const actual = countTypes(bundle.elements);
  const counts = bundle.counts_by_type;
  return isRecord(counts) && Object.keys(counts).length === PORTFOLIO_TYPES.size &&
    Object.entries(actual).every(([type, count]) => counts[type] === count) &&
    Object.values(actual).reduce((sum, count) => sum + count, 0) === bundle.total_elements;
}

/**
 * @param {string} text
 * @param {string} [exportName]
 * @returns {ImportSource}
 */
export function parsePortfolioBundle(text, exportName) {
  let bundle;
  try {
    bundle = JSON.parse(sourceText(text));
  } catch {
    throw new ImportSourceError('Choose a valid portfolio export JSON file.');
  }
  if (!validBundle(bundle)) throw new ImportSourceError('Choose a complete Dollhouse portfolio export from Billing.');
  /** @type {LocalIssue[]} */
  const issues = [];
  const locations = bundleLocations(text, bundle.elements);
  const paths = new WeakMap();
  if (exportName) bundle.elements.forEach((item, index) => paths.set(item, `${maskCredentialText(exportName)} · Item ${index + 1}`));
  return { items: bundle.elements, exportedAt: bundle.exported_at, issues, exportName, paths, locations };
}

function bundleLocations(text, items) {
  const locations = new WeakMap();
  try {
    const mapper = sourceLocations(text);
    globalThis.jsyaml?.load(text, { schema: globalThis.jsyaml.JSON_SCHEMA, listener: mapper.listener });
    const byIndex = new Map();
    for (const [path, position] of mapper.collect()) {
      const match = /^elements\[(\d+)\]\.(.*)$/u.exec(path);
      if (!match) continue;
      const index = Number(match[1]);
      if (!byIndex.has(index)) byIndex.set(index, new Map());
      byIndex.get(index).set(match[2], position);
    }
    for (const [index, fields] of byIndex) locations.set(items[index], fields);
  } catch {
    // The bundle was already parsed as JSON. Keep diagnostics at field level.
  }
  return locations;
}

/** @param {YamlParser} [yaml] */
export function readMemoryImportData(item, yaml) {
  if (item?.type !== 'memories' || typeof item.content !== 'string') return null;
  try {
    const parsed = JSON.parse(item.content);
    if (countNodes(parsed) > MAX_NODES) throw new Error('Memory data exceeds the node limit.');
    return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw new ImportMemoryScanError(error);
    return readMemoryImportYaml(item.content, yaml);
  }
}

function readMemoryImportYaml(content, yaml) {
  try {
    const parsed = parseBrowserYaml(content, { schema: 'json', maxBytes: IMPORT_FILE_BYTES, requireObject: false, yaml });
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    // Both import paths accept ordinary text, including text that is not valid YAML.
    if (error?.name === 'YAMLException') return null;
    throw new ImportMemoryScanError(error);
  }
}

/** @param {YamlParser} [yaml] */
export function credentialInImportItem(item, yaml) {
  const data = readMemoryImportData(item, yaml);
  return credentialInValue(data) ?? credentialInValue(item);
}

function redactedItem(item, yaml) {
  const data = readMemoryImportData(item, yaml);
  if (!credentialInValue(data)) return redactCredentialValue(item);
  const redacted = redactCredentialValue(data);
  return redacted === data ? item : { ...item, content: JSON.stringify(redacted) };
}

function secretItemIssue(item, path, found, yaml) {
  const redacted = redactedItem(item, yaml);
  const repair = redacted === item ? undefined : {
    label: 'Redact secret',
    preview: `${found.field}: [credential masked] → [credential redacted]`,
    replace: () => redacted,
  };
  return { ...blockedCredential(item, path, found, repair), original: item };
}

function locateLocalCredential(found, locations) {
  const diagnostic = locateDiagnostic({ fieldPath: found.field, line: found.line }, locations);
  return { field: found.field, line: diagnostic.line };
}

export function importRequest(items, exportedAt, mode, onConflict) {
  if (exportedAt === null) return { mode, onConflict, items };
  return {
    mode, onConflict, format: EXPORT_FORMAT, exported_at: exportedAt,
    total_elements: items.length, counts_by_type: countTypes(items), elements: items,
  };
}

function countNodes(value, depth = 0) {
  if (depth > MAX_ITEM_DEPTH) throw new Error('Element exceeds the nesting limit.');
  if (!value || typeof value !== 'object') return 1;
  let nodes = 1;
  for (const child of Object.values(value)) {
    nodes += countNodes(child, depth + 1);
    if (nodes > MAX_NODES) break;
  }
  return nodes;
}

function measureItem(item) {
  const nodes = countNodes(item);
  const normalized = normalizeBodyKeys(item);
  const bytes = encoder.encode(JSON.stringify(normalized)).byteLength + 420; // Reserve the comma and optional acknowledgment / name selection.
  return { normalized, nodes, bytes };
}

function prepareChunkItem(item, path, locations, overhead, envelopeNodes, yaml) {
  try {
    const size = measureItem(item);
    const credential = credentialInImportItem(item, yaml);
    if (credential) return { issue: secretItemIssue(item, path, locateLocalCredential(credential, locations), yaml) };
    if (size.bytes + overhead >= IMPORT_CHUNK_BYTES || size.nodes + envelopeNodes > MAX_NODES) {
      return { issue: { ...structuralIssue(item, path, 'content_too_large', 'Trim or split this item before importing it.'), original: item } };
    }
    return { size };
  } catch (error) {
    if (error instanceof ImportMemoryScanError) {
      return { issue: { ...structuralIssue(item, path, 'memory_scan_incomplete', error.message), original: item } };
    }
    return { issue: localIssue(item.type, 'unreadable', path) };
  }
}

function needsNewChunk(chunk, bytes, nodes, changesEnvelope) {
  return chunk.length > 0 && (chunk.length === MAX_ITEMS || bytes >= IMPORT_CHUNK_BYTES ||
    nodes > MAX_NODES || changesEnvelope);
}

/**
 * Plan once, using the largest mode, policy, and count fields the chunk can have.
 * @param {ImportSource} source
 * @param {YamlParser} [yaml]
 */
export function chunkPortfolio({ items, exportedAt, issues: sourceIssues, paths, locations, exportName, plainNotes }, yaml) {
  const envelope = importRequest([], exportedAt, 'dry_run', 'overwrite');
  if (envelope.counts_by_type) {
    envelope.total_elements = MAX_ITEMS;
    for (const type of PORTFOLIO_TYPES) envelope.counts_by_type[type] = MAX_ITEMS;
  }
  const overhead = encoder.encode(JSON.stringify(envelope)).byteLength;
  const envelopeNodes = countNodes(envelope);
  const chunks = [];
  const localDefinitions = new WeakMap();
  const chunkPaths = new WeakMap();
  const chunkLocations = new WeakMap();
  const originals = new WeakMap();
  const issues = [...sourceIssues];
  let chunk = [];
  let bytes = overhead;
  let nodes = envelopeNodes;
  for (const item of items) {
    const path = paths?.get(item);
    const fields = locations?.get(item);
    const { size, issue } = prepareChunkItem(item, path ?? exportName, fields, overhead, envelopeNodes, yaml);
    if (issue) {
      issues.push({ ...issue, source_modified_at: item.source_modified_at ?? item.updated_at });
      continue;
    }
    const local = exportedAt !== null && Boolean(plainNotes?.has(item));
    if (needsNewChunk(chunk, bytes + size.bytes, nodes + size.nodes, local !== localDefinitions.get(chunk[0]))) {
      chunks.push(chunk);
      chunk = [];
      bytes = overhead;
      nodes = envelopeNodes;
    }
    if (path !== undefined) chunkPaths.set(size.normalized, path);
    if (fields) chunkLocations.set(size.normalized, fields);
    originals.set(size.normalized, item);
    localDefinitions.set(size.normalized, local);
    chunk.push(size.normalized);
    bytes += size.bytes;
    nodes += size.nodes;
  }
  if (chunk.length) chunks.push(chunk);
  return { chunks, exportedAt, issues, paths: chunkPaths, locations: chunkLocations, originals, localDefinitions };
}
