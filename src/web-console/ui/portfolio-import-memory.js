import { importDate } from './portfolio-import-dates.js';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Keep this list aligned with MEMORY_ENTRY_SYSTEM_FIELDS in memoryEntryAuthoring.ts.
const LOCAL_VALIDATION_FIELDS = ['trustLevel', 'sanitizedContent', 'sanitizedPatterns'];
const MAX_PRIOR_PATTERNS = 50;

// Do not coerce unknown authority claims or overwrite malformed metadata.
function knownLocalState({ trustLevel, sanitizedContent, sanitizedPatterns, metadata }) {
  if (trustLevel !== undefined && (typeof trustLevel !== 'string' || !/^(?:validated|flagged|untrusted|quarantined)$/iu.test(trustLevel))) return false;
  if (sanitizedContent !== undefined && typeof sanitizedContent !== 'string') return false;
  if (sanitizedPatterns !== undefined && !Array.isArray(sanitizedPatterns)) return false;
  return metadata === undefined || isRecord(metadata);
}

function retainLocalValidation(entry) {
  if (!isRecord(entry) || !LOCAL_VALIDATION_FIELDS.some(field => Object.hasOwn(entry, field))) return entry;
  const { trustLevel, sanitizedContent, sanitizedPatterns, ...authored } = entry;
  if (!knownLocalState(entry)) return entry;
  if (trustLevel === 'untrusted' && !sanitizedContent && !sanitizedPatterns?.length) return authored;
  const metadata = isRecord(authored.metadata) ? authored.metadata : {};
  const provenance = { authoritative: false };
  if (typeof trustLevel === 'string' && trustLevel.length > 0) provenance.prior_trust_level = trustLevel;
  if (Array.isArray(sanitizedPatterns)) {
    provenance.prior_sanitized_patterns = sanitizedPatterns
      .filter(pattern => typeof pattern === 'string').slice(0, MAX_PRIOR_PATTERNS);
  }
  if (typeof sanitizedContent === 'string' && sanitizedContent.length > 0) provenance.had_sanitized_content = true;
  if (Object.hasOwn(metadata, 'imported_local_validation')) {
    provenance.previous_provenance = metadata.imported_local_validation;
  }
  return { ...authored, metadata: { ...metadata, imported_local_validation: provenance } };
}

export function normalizeLocalTag(tag) {
  return typeof tag === 'boolean' || Number.isFinite(tag) ? String(tag) : tag;
}

function legacyTimestamp(value) {
  if (!Number.isSafeInteger(value)) return importDate(value);
  const date = new Date(value < 1e12 ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function memoryTags(tags) {
  const list = typeof tags === 'string' ? tags.split(',').map(tag => tag.trim()) : tags;
  return Array.isArray(list) ? list.map(normalizeLocalTag) : list;
}

export function normalizeLocalEntry(value) {
  if (!isRecord(value)) return value;
  const entry = retainLocalValidation(value);
  const date = entry.timestamp ?? entry.date ?? entry.created_at ?? entry.created;
  const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : legacyTimestamp(date);
  const normalized = { ...entry };
  if (date !== undefined) normalized.timestamp = timestamp ?? date;
  if (entry.tags !== undefined) normalized.tags = memoryTags(entry.tags);
  return normalized;
}

export function validLocalEntry(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!isRecord(value) || typeof value.content !== 'string') return false;
  const entry = normalizeLocalEntry(value);
  if (LOCAL_VALIDATION_FIELDS.some(field => Object.hasOwn(entry, field))) return false;
  if (entry.timestamp !== undefined && !importDate(entry.timestamp)) return false;
  return entry.tags === undefined || Array.isArray(entry.tags) && entry.tags.every(tag => typeof tag === 'string');
}
