import type { DefinitionCode } from '../../services/validation/definitionMessages.js';

interface RefusedField {
  path: string;
  validationCode?: DefinitionCode;
}

/** Field attribution for trial reconstruction is independent of content rejection. */
const fields = new WeakMap<Error, RefusedField>();

export function markRefusedField<T extends Error>(error: T, path: string, validationCode?: DefinitionCode): T {
  fields.set(error, validationCode ? {path, validationCode} : {path});
  return error;
}

export function refusedField(error: unknown): RefusedField | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    const field = fields.get(current);
    if (field) return field;
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}
