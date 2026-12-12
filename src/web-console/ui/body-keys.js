const RESERVED_NORMALIZED_KEYS = new Set([
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

export function assertCanWriteNormalizedKey(seen, key) {
  if (RESERVED_NORMALIZED_KEYS.has(key)) {
    throw new Error('Request contains a reserved Unicode-normalized field');
  }
  if (seen.has(key)) {
    throw new Error('Request contains duplicate Unicode-equivalent fields');
  }
  seen.add(key);
}

/**
 * Normalize JSON body keys without rewriting string values. Element content and
 * metadata can contain free-form user text that must round-trip exactly.
 */
export function normalizeBodyKeys(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(item => normalizeBodyKeys(item));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const normalized = Object.create(null);
    const seen = new Set();
    for (const [key, item] of Object.entries(value)) {
      const normalizedKey = key.normalize('NFC');
      assertCanWriteNormalizedKey(seen, normalizedKey);
      Object.defineProperty(normalized, normalizedKey, {
        value: normalizeBodyKeys(item),
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }
    return normalized;
  }
  return value;
}
