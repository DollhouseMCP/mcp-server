/** Hosted presentation default; invalid operator overrides do not prevent startup. */
export function defaultConnectionName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value) || /\s/u.test(value)) return 'dollhouse';
  return value;
}
