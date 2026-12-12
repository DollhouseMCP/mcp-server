// Date-only frontmatter is UTC. Timestamps must carry an explicit offset.
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const TIME = /^T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

export function importDate(value) {
  if (typeof value !== 'string' || value.startsWith('0000')) return undefined;
  const day = value.slice(0, 10);
  const time = value.slice(10);
  if (!DAY.test(day) || time.startsWith('T24:') || time && !TIME.test(time)) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(day).toISOString().slice(0, 10) !== day) return undefined;
  return new Date(ms).toISOString();
}

export function sourceDates(metadata, lastModified) {
  const created = importDate(metadata.created);
  const modified = importDate(metadata.modified) ?? importDate(metadata.updated) ?? created;
  const fallback = Number.isSafeInteger(lastModified) && lastModified > 0 && lastModified <= 8640000000000000
    ? new Date(lastModified).toISOString() : undefined;
  const date = modified ?? fallback;
  return date ? { source_modified_at: date, source_created_at: created ?? date } : {};
}
