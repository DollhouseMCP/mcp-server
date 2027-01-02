import { UnicodeValidator } from './unicodeValidator.js';

type NormalizeText = (text: string, isKey: boolean) => string;

/** Walk the same keys and values for dispatch and policy inspection, without mutating the request. */
export function normalizeArgumentsUnicode(args: unknown,
  normalize: NormalizeText = text => UnicodeValidator.previewNormalizedText(text)): unknown {
  if (typeof args === 'string') return normalize(args, false);
  if (Array.isArray(args)) return args.map(item => normalizeArgumentsUnicode(item, normalize));
  if (!args || typeof args !== 'object') return args;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    normalized[normalize(key, true)] = normalizeArgumentsUnicode(value, normalize);
  }
  return normalized;
}
