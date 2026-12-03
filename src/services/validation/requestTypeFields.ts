import { isDeepStrictEqual } from 'node:util';
import { InputNormalizer } from '../../security/InputNormalizer.js';
import { mergeElementChanges } from '../../utils/mergeElementChanges.js';

/** Closed gatekeeper controls are shared by every element type. */
export const GATEKEEPER_CONTROL_FIELDS = [
  'gatekeeper.externalRestrictions.approvalPolicy.requireApproval.*',
  'gatekeeper.externalRestrictions.approvalPolicy.defaultScope',
] as const;

export type FieldAliases = Readonly<Record<string, string>>;

function recordAt(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function fieldAt(record: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => {
    const fields = recordAt(value);
    return Object.hasOwn(fields, key) ? fields[key] : undefined;
  }, record);
}

function setField(record: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  let target = record;
  for (const key of keys) {
    target[key] = { ...recordAt(target[key]) };
    target = target[key] as Record<string, unknown>;
  }
  target[last] = value;
}

function removeField(record: Record<string, unknown>, path: string): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  let target = record;
  for (const key of keys) {
    if (target[key] === null || typeof target[key] !== 'object' || Array.isArray(target[key])) return;
    target[key] = { ...recordAt(target[key]) };
    target = target[key] as Record<string, unknown>;
  }
  delete target[last];
}

/** Canonicalize only a copy; callers still validate each supplied shadowed alias. */
export function canonicalTypeFields(record: Record<string, unknown>, aliases: FieldAliases): Record<string, unknown> {
  const result = { ...record };
  for (const [alias, canonical] of Object.entries(aliases).sort((a, b) => a[1].split('.').length - b[1].split('.').length)) {
    const value = fieldAt(result, alias);
    if (value !== undefined && fieldAt(result, canonical) === undefined) setField(result, canonical, value);
  }
  for (const alias of Object.keys(aliases)) removeField(result, alias);
  return result;
}

/** Expand canonical paths through every accepted alias, including parent aliases. */
function suppliedFieldPaths(field: string, aliases: FieldAliases): string[] {
  const paths = new Set([field]);
  for (const path of paths) {
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (path === canonical || path.startsWith(`${canonical}.`) || path.startsWith(`${canonical}[`)) {
        paths.add(alias + path.slice(canonical.length));
      }
    }
  }
  return [...paths];
}

export function typeFieldVariants(record: Record<string, unknown>, aliases: FieldAliases): Record<string, unknown>[] {
  const canonical = canonicalTypeFields(record, aliases);
  const variants = [canonical];
  for (const field of new Set(Object.values(aliases))) {
    for (const path of suppliedFieldPaths(field, aliases)) {
      const value = fieldAt(record, path);
      if (value === undefined || value === fieldAt(canonical, field)) continue;
      const variant = { ...canonical };
      setField(variant, field, value);
      // A shadowed parent can itself contain aliases. Resolve those before rules run.
      variants.push(canonicalTypeFields(variant, aliases));
    }
  }
  return variants;
}

/** Include only touched fields and the dependencies of touched groups. */
export function effectiveTypeFields(
  element: Record<string, unknown>, changes: Record<string, unknown>,
  aliases: FieldAliases, groups: readonly (readonly string[])[],
): Record<string, unknown> {
  const stored = canonicalTypeFields({ ...element, ...recordAt(element.metadata) }, aliases);
  const fields = new Set(Object.keys(changes));
  for (const group of groups) {
    if (group.some(field => fields.has(field))) for (const field of group) fields.add(field);
  }
  const baseline: Record<string, unknown> = {};
  for (const field of fields) {
    const storedValue = Object.hasOwn(stored, field) ? stored[field] : undefined;
    const value = storedValue === undefined && Object.hasOwn(element, field) ? element[field] : storedValue;
    if (value !== undefined) baseline[field] = value;
  }
  return mergeElementChanges(baseline, changes);
}

/** Manager-compatible snake_case spellings, preserving the canonical parent path. */
export function snakeCaseAliases(...fields: string[]): FieldAliases {
  return Object.fromEntries(fields.map(field => {
    const path = field.split('.');
    const name = path.pop()!;
    path.push(name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`));
    return [path.join('.'), field];
  }));
}

/** Preserve independently supplied fields when a later layer shadows them. */
export function requestRepresentations(...layers: Record<string, unknown>[]): Record<string, unknown>[] {
  const effective = layers.reduce<Record<string, unknown>>((result, layer) => ({ ...result, ...layer }), {});
  return [effective, ...layers.map(layer => Object.fromEntries(Object.entries(layer)
    .filter(([key, value]) => value !== effective[key])))];
}

/** Refuse changed controls. `*` selects map/array values; `[]` selects array entries only. */
export function requestControlNormalizationIssues(
  record: Record<string, unknown>, fields: readonly string[], aliases: FieldAliases = {},
): {path: string; message: string}[] {
  const issues = new Map<string, {path: string; message: string}>();
  const visit = (value: unknown, keys: string[], path: string): void => {
    if (keys.length === 0) {
      if (typeof value === 'string' && InputNormalizer.normalize(value).data !== value) {
        issues.set(path, {path, message: 'Control value must be supplied in its exact form; Unicode normalization would change it'});
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    const [key, ...rest] = keys;
    if (key === '[]' && !Array.isArray(value)) return;
    const entries = key === '*' || key === '[]' ? Object.entries(value) : Object.entries(value).filter(([name]) => name === key);
    for (const [name, child] of entries) {
      const propertyPath = path ? `${path}.${name}` : name;
      const childPath = Array.isArray(value) ? `${path}[${name}]` : propertyPath;
      visit(child, rest, childPath);
    }
  };
  for (const field of fields) {
    for (const path of suppliedFieldPaths(field, aliases)) visit(record, path.split('.'), '');
  }
  return [...issues.values()];
}

/** Recover authored spellings for a canonical type-rule issue, including parent aliases. */
export function suppliedTypeIssuePaths(path: string, changes: Record<string, unknown>, effective: Record<string, unknown>, aliases: FieldAliases): string[] {
  const expected = suppliedRequestFieldValue(effective, path);
  const paths = suppliedFieldPaths(path, aliases).filter(field => {
    const value = suppliedRequestFieldValue(changes, field);
    return value !== undefined && isDeepStrictEqual(value, expected);
  });
  return paths.length ? paths : [path];
}

/** Read an issue path using actual keys first, including literal dots/brackets. */
export function suppliedRequestFieldValue(record: unknown, path: string): unknown {
  if (record === null || typeof record !== 'object') return undefined;
  const fields = record as Record<string, unknown>;
  if (Array.isArray(record)) path = path.replace(/^\[(\d+)\]/, '$1');
  const keys = Object.keys(fields).sort((left, right) => right.length - left.length);
  for (const key of keys) {
    if (path === key) return fields[key];
    if (!key.length) continue;
    if (path.startsWith(`${key}.`)) return suppliedRequestFieldValue(fields[key], path.slice(key.length + 1));
    if (path.startsWith(`${key}[`)) return suppliedRequestFieldValue(fields[key], path.slice(key.length));
  }
  return undefined;
}
