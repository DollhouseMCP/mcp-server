import { normalizeBodyKeys } from './body-keys.js';
import { parseBrowserYaml } from './yaml-safety.js';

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

export function classifyPortfolioFile(path) {
  const [type, ...parts] = path.split('/');
  if (!PORTFOLIO_TYPES.has(type) || parts.length === 0) return null;
  if (parts.some(part => !part || part.startsWith('.'))) return null;
  const filename = parts.at(-1);
  if (isPortfolioArtifact(path)) return null;
  const dot = filename.lastIndexOf('.');
  const extension = filename.slice(dot + 1).toLowerCase();
  if (dot < 1 || !EXTENSIONS.has(extension)) return null;
  return { type, stem: filename.slice(0, dot), extension };
}

export function isPortfolioArtifact(path) {
  return path === 'memories/backups' || path.startsWith('memories/backups/') ||
    path === 'memories/_index.json';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function markdownDefinition(source, parseYaml) {
  // Scan delimiter lines with offsets so the body retains its original line endings.
  const opening = source.indexOf('\n');
  if (opening < 0 || source.slice(0, opening).trimEnd() !== '---') return null;
  let start = opening + 1;
  while (start < source.length) {
    const next = source.indexOf('\n', start);
    const end = next < 0 ? source.length : next;
    if (source.slice(start, end).trimEnd() === '---') {
      return { record: parseYaml(source.slice(opening + 1, start)), body: source.slice(end + 1) };
    }
    start = end + 1;
  }
  return null;
}

function memoryContent(record, config, body) {
  if (body === undefined && typeof record.content === 'string' && !Object.hasOwn(record, 'entries')) {
    return record.content;
  }
  const entries = record.entries ?? (body?.trim() ? [{ content: body }] : []);
  const { extensions, instructions } = record;
  return JSON.stringify({ metadata: config, entries, extensions, instructions });
}

function localElement(source, file, yaml) {
  const parseYaml = text => parseBrowserYaml(text, { yaml, schema: 'json', maxBytes: IMPORT_FILE_BYTES });
  const markdown = file.extension === 'json' ? null : markdownDefinition(source, parseYaml);
  if (!markdown && MARKDOWN_EXTENSIONS.has(file.extension)) throw new Error('Missing frontmatter.');
  const record = markdown?.record ?? (file.extension === 'json' ? JSON.parse(source) : parseYaml(source));
  if (!isRecord(record)) throw new Error('Expected an element definition.');
  const { metadata, content, display_name: displayName } = record;
  const config = { ...record, ...(isRecord(metadata) ? metadata : {}) };
  for (const key of ['metadata', 'content', 'display_name', 'entries', 'stats']) delete config[key];
  const name = config.name ?? file.stem;
  const tags = config.tags ?? [];
  return {
    type: file.type, name, display_name: displayName ?? null, metadata: config, tags,
    content: file.type === 'memories' ? memoryContent(record, config, markdown?.body) : markdown?.body ?? content ?? '',
  };
}

function sourceText(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/**
 * @typedef {{path: string, displayPath?: string, size?: number, text: () => Promise<string>}} LocalFile
 * @typedef {{type: string, reason: 'unreadable' | 'too_large', path?: string}} LocalIssue
 * @typedef {{items: ReturnType<typeof localElement>[], exportedAt: string | null, issues: LocalIssue[],
 *   paths?: WeakMap<object, string>, exportName?: string}} ImportSource
 * @typedef {Pick<typeof import('js-yaml'), 'load' | 'CORE_SCHEMA' | 'JSON_SCHEMA' | 'FAILSAFE_SCHEMA'>} YamlParser
 */

/** @returns {LocalIssue} */
function localIssue(type, reason, path) {
  return path === undefined ? { type, reason } : { type, reason, path };
}

/**
 * @param {Iterable<LocalFile> | AsyncIterable<LocalFile>} files
 * @param {YamlParser} [yaml]
 */
async function* readLocalDefinitions(files, yaml) {
  for await (const entry of files) {
    const file = classifyPortfolioFile(entry.path);
    if (file) yield readLocalDefinition(entry, file, yaml);
  }
}

/** @param {LocalFile} entry */
async function readLocalDefinition(entry, file, yaml) {
  const path = entry.displayPath;
  if (entry.size > IMPORT_FILE_BYTES) return { issue: localIssue(file.type, 'too_large', path) };
  try {
    const source = sourceText(await entry.text());
    if (encoder.encode(source).byteLength > IMPORT_FILE_BYTES) {
      return { issue: localIssue(file.type, 'too_large', path) };
    }
    return { item: localElement(source, file, yaml), path };
  } catch (error) {
    const reason = error instanceof ImportFileTooLargeError ? 'too_large' : 'unreadable';
    return { issue: localIssue(file.type, reason, path) };
  }
}

/**
 * @param {Iterable<LocalFile> | AsyncIterable<LocalFile>} files
 * @param {YamlParser} [yaml]
 * @returns {Promise<ImportSource>}
 */
export async function readPortfolioFolder(files, yaml) {
  const items = [];
  /** @type {LocalIssue[]} */
  const issues = [];
  const paths = new WeakMap();
  for await (const { item, path, issue } of readLocalDefinitions(files, yaml)) {
    if (issue) issues.push(issue);
    else {
      items.push(item);
      if (path !== undefined) paths.set(item, path);
    }
  }
  return { items, exportedAt: null, issues, paths };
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
  return { items: bundle.elements, exportedAt: bundle.exported_at, issues, exportName };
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
  const bytes = encoder.encode(JSON.stringify(normalized)).byteLength + 1; // Reserve its comma.
  return { normalized, nodes, bytes };
}

/**
 * Plan once, using the largest mode, policy, and count fields the chunk can have.
 * @param {ImportSource} source
 */
export function chunkPortfolio({ items, exportedAt, issues: sourceIssues, paths, exportName }) {
  const envelope = importRequest([], exportedAt, 'dry_run', 'overwrite');
  if (envelope.counts_by_type) {
    envelope.total_elements = MAX_ITEMS;
    for (const type of PORTFOLIO_TYPES) envelope.counts_by_type[type] = MAX_ITEMS;
  }
  const overhead = encoder.encode(JSON.stringify(envelope)).byteLength;
  const envelopeNodes = countNodes(envelope);
  const chunks = [];
  const issues = [...sourceIssues];
  let chunk = [];
  let bytes = overhead;
  let nodes = envelopeNodes;
  for (const item of items) {
    let size;
    try {
      size = measureItem(item);
    } catch {
      issues.push(localIssue(item.type, 'unreadable', paths?.get(item) ?? exportName));
      continue;
    }
    if (size.bytes + overhead >= IMPORT_CHUNK_BYTES || size.nodes + envelopeNodes > MAX_NODES) {
      issues.push(localIssue(item.type, 'too_large', paths?.get(item) ?? exportName));
      continue;
    }
    if (chunk.length === MAX_ITEMS || bytes + size.bytes >= IMPORT_CHUNK_BYTES || nodes + size.nodes > MAX_NODES) {
      chunks.push(chunk);
      chunk = [];
      bytes = overhead;
      nodes = envelopeNodes;
    }
    chunk.push(size.normalized);
    bytes += size.bytes;
    nodes += size.nodes;
  }
  if (chunk.length) chunks.push(chunk);
  return { chunks, exportedAt, issues };
}
