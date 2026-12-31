/** Only use declared description fields, including wrapped import metadata. */
export function elementDescription(source: { readonly description?: unknown; readonly metadata?: unknown },
  preferNested = false): string {
  const direct = Object.hasOwn(source, 'description') ? source.description : undefined;
  const nested = Object.hasOwn(source, 'metadata') ? source.metadata : undefined;
  const wrapped = nested && typeof nested === 'object' && !Array.isArray(nested) && Object.hasOwn(nested, 'description')
    ? (nested as Record<string, unknown>).description : undefined;
  const candidates = preferNested ? [wrapped, direct] : [direct, wrapped];
  return candidates.find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? '';
}
