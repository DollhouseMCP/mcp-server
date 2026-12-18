import { UnicodeValidator } from './validators/unicodeValidator.js';

/**
 * Normalize document text without stripping Markdown punctuation, indentation
 * or line breaks. UnicodeValidator removes C0/C1 controls except TAB, LF and
 * CR, bidi overrides and zero-width marks. Also remove the Arabic letter mark,
 * word joiner and invisible operators. Bound the result after normalization.
 *
 * Use sanitizeInput for identifiers. Prose still needs output-specific encoding
 * (for example, HTML escaping) when inserted into a document.
 */
export function sanitizeProseContent(input: string, maxLength?: number): string {
  if (typeof input !== 'string') return '';
  return UnicodeValidator.normalize(input).normalizedContent
    .replaceAll(/[\u061C\u2060-\u2064]/g, '')
    .slice(0, maxLength);
}
