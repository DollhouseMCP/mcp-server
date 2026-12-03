/**
 * Element version syntax shared by authoring validation and serialized field checks.
 * Stored metadata requires a string with major.minor and optional patch/prerelease.
 * Edit preflight also permits numeric/major-only shorthand for managers that normalize
 * it before serialization; type validators and the writer still enforce stored form.
 */
export function isElementVersion(value: unknown, mode: 'stored' | 'edit-input' = 'stored'): boolean {
  if (typeof value !== 'string' && !(mode === 'edit-input' && typeof value === 'number')) return false;
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[a-zA-Z0-9.-]+)?$/.exec(String(value));
  return match !== null && (mode === 'edit-input' || match[2] !== undefined);
}
