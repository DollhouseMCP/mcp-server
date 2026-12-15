import { deepMerge, DANGEROUS_PROPERTIES } from './deepMerge.js';

export const EDIT_READ_ONLY_FIELDS = new Set([
  'id', 'unique_id', 'type', 'filePath', 'filename', '_status', '_isDirty'
]);
const MERGE_OPTIONS = { skipProperties: DANGEROUS_PROPERTIES, readOnlyFields: EDIT_READ_ONLY_FIELDS };

/** The merge used both to judge a request and to apply it. Arrays replace. */
export function mergeElementChanges<T extends object>(target: T, changes: Record<string, unknown>): T {
  return deepMerge(target, changes, MERGE_OPTIONS);
}
