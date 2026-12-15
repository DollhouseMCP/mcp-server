import { TRUST_LEVELS } from './constants.js';

/** BackgroundValidator owns these fields; they are evidence about the old entry. */
export const MEMORY_ENTRY_SYSTEM_FIELDS: readonly string[] = ['trustLevel', 'sanitizedContent', 'sanitizedPatterns'];

export function initialMemoryEntryTrust() {
  return {trustLevel: TRUST_LEVELS.UNTRUSTED};
}

/** Empty sanitized evidence is equivalent to the absence assigned by addEntry. */
export function matchesInitialMemoryEntryState(field: string, value: unknown): boolean {
  const initial: Record<string, unknown> = initialMemoryEntryTrust();
  const empty = field === 'sanitizedContent' && value === ''
    || field === 'sanitizedPatterns' && Array.isArray(value) && value.length === 0;
  return memorySavedForm(empty ? undefined : value) === memorySavedForm(initial[field]);
}

export function memoryEntryRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Stable saved-form comparison uses code-point order, independent of host locale. */
function compareMemorySavedKeys(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function memorySavedForm(value: unknown): string {
  return JSON.stringify({value}, (_key, field: unknown) => memoryEntryRecord(field)
    ? Object.fromEntries(Object.keys(field).sort(compareMemorySavedKeys).map(key => [key, field[key]])) : field);
}

export function storedMemoryEntries(element?: Record<string, unknown>): Record<string, unknown>[] {
  const entries: unknown = typeof element?.getAllEntries === 'function'
    ? Reflect.apply(element.getAllEntries, element, []) : element?.entries;
  return Array.isArray(entries) ? entries.filter(memoryEntryRecord) : [];
}

export type MemoryEntryIndex = ReadonlyMap<string, Record<string, unknown> | undefined>;

/** Ambiguous ids deliberately have no match, even when the duplicated entries are equal. */
export function indexMemoryEntries(stored: readonly Record<string, unknown>[]): MemoryEntryIndex {
  const index = new Map<string, Record<string, unknown> | undefined>();
  for (const entry of stored) {
    if (typeof entry.id === 'string') index.set(entry.id, index.has(entry.id) ? undefined : entry);
  }
  return index;
}

export function matchingMemoryEntry(entry: Record<string, unknown>, stored: MemoryEntryIndex): Record<string, unknown> | undefined {
  return typeof entry.id === 'string' ? stored.get(entry.id) : undefined;
}

/** Only the entry timestamp has Date semantics; metadata and other strings remain exact. */
export function memoryEntrySavedForm(entry: Record<string, unknown>): string {
  const timestamp = entry.timestamp;
  const date = typeof timestamp === 'string' || timestamp instanceof Date ? new Date(timestamp) : undefined;
  return memorySavedForm(date && !Number.isNaN(date.getTime()) ? {...entry, timestamp: date.toISOString()} : entry);
}

export function authoredMemoryEntryFields(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !MEMORY_ENTRY_SYSTEM_FIELDS.includes(key)));
}

/** Called only after authored-field validation; stored/replicated entries never enter it. */
export function prepareAuthoredMemoryEntry(entry: Record<string, unknown>, stored: MemoryEntryIndex): Record<string, unknown> {
  const previous = matchingMemoryEntry(entry, stored);
  if (previous && memoryEntrySavedForm(previous) === memoryEntrySavedForm(entry)) return {...entry};
  return {...authoredMemoryEntryFields(entry), ...initialMemoryEntryTrust()};
}
