import { ElementType } from '../../portfolio/types.js';
import { ContentValidator, type ContentValidatorOptions } from '../../security/contentValidator.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
const CONTENT_CONTEXT_BY_TYPE: Partial<Record<ElementType, 'persona' | 'skill' | 'template' | 'agent' | 'memory'>> = {
  [ElementType.AGENT]: 'agent',
  [ElementType.SKILL]: 'skill',
  [ElementType.TEMPLATE]: 'template',
  [ElementType.PERSONA]: 'persona',
  [ElementType.MEMORY]: 'memory',
};

/** Keep create/edit text normalization, but refuse failures before fork or mutation. */
export function normalizeEditText(input: Record<string, unknown>, normalizedType: ElementType, issues?: {path: string; message: string}[]): string | undefined {
  const contentContext = Object.hasOwn(CONTENT_CONTEXT_BY_TYPE, normalizedType) ? CONTENT_CONTEXT_BY_TYPE[normalizedType] : undefined;
  const nested = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? { ...input.metadata as Record<string, unknown> } : undefined;
  if (nested) input.metadata = nested;
  for (const [record, prefix] of [[input, ''], [nested, 'metadata.']] as const) {
    if (!record) continue;
    const error = normalizeTextRecord(record, contentContext, prefix, issues);
    if (error) return error;
  }
  return undefined;
}

function normalizeTextRecord(record: Record<string, unknown>, contentContext: ContentValidatorOptions['contentContext'], prefix: string,
  issues?: {path: string; message: string}[]): string | undefined {
  for (const field of ['instructions', 'content']) {
    const value = record[field];
    if (typeof value !== 'string') continue;
    const validation = ContentValidator.validateAndSanitize(value, {
      maxLength: SECURITY_LIMITS.MAX_CONTENT_LENGTH,
      contentContext,
    });
    if (!validation.isValid) {
      const message = validation.detectedPatterns?.join('\n') || 'Content validation failed';
      issues?.push({path:`${prefix}${field}`, message});
      return message;
    }
    record[field] = validation.sanitizedContent ?? '';
  }
  return undefined;
}

export function formatRequestWarnings(warnings: readonly string[]): string {
  return warnings.length ? ['⚠️ **Metadata Warnings:**', ...warnings.map(message => `   • ${message}`), '', ''].join('\n') : '';
}
