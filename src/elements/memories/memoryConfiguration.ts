import { MEMORY_CONSTANTS } from './constants.js';
import { markContentRejection } from '../../security/contentRejection.js';

/** Recognized duration text from the established MemoryManager loader. */
export function memoryDurationDays(retention: string): number | undefined {
    if (retention === 'permanent' || retention === 'perpetual') return 999999;
    const normalized = retention.toLowerCase();
    let cursor = 0;
    while (cursor < normalized.length) {
      if (normalized[cursor] < '0' || normalized[cursor] > '9') {
        cursor++;
        continue;
      }
      const digitStart = cursor;
      while (cursor < normalized.length && normalized[cursor] >= '0' && normalized[cursor] <= '9') {
        cursor++;
      }
      let suffixStart = cursor;
      while (suffixStart < normalized.length && normalized[suffixStart].trim().length === 0) {
        suffixStart++;
      }
      if (normalized.startsWith('day', suffixStart)) {
        return Number.parseInt(normalized.slice(digitStart, cursor));
      }
    }
    return undefined;
}

/** Preserve the loader's historical fallback for unrecognized duration text. */
export function parseMemoryRetentionDays(retention: string | number): number {
  if (typeof retention === 'number') return retention;
  if (typeof retention !== 'string') throw markContentRejection(new Error('Invalid memory retention policy'), 'retention_policy.default');
  return memoryDurationDays(retention) ?? MEMORY_CONSTANTS.DEFAULT_RETENTION_DAYS;
}

/** Preserve the loader's snake_case precedence and null/empty defaults. */
export function resolveMemoryStorageBackend<T>(source: {storage_backend?: T; storageBackend?: T}): T | typeof MEMORY_CONSTANTS.DEFAULT_STORAGE_BACKEND {
  if (source.storage_backend) return source.storage_backend;
  if (source.storageBackend) return source.storageBackend;
  return MEMORY_CONSTANTS.DEFAULT_STORAGE_BACKEND;
}
