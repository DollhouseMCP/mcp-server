import { isDeepStrictEqual } from 'node:util';
import { deepMerge, DANGEROUS_PROPERTIES } from '../../utils/deepMerge.js';
import { logger } from '../../utils/logger.js';
import { definitionMessage, type DefinitionCode, type DefinitionError } from '../../services/validation/definitionMessages.js';
import { ElementRequestValidationError } from '../../services/validation/ElementRequestValidationError.js';
import { MEMORY_CONSTANTS as limits } from './constants.js';
import { parseMemoryRetentionDays, resolveMemoryStorageBackend } from './memoryConfiguration.js';

type Fields = Record<string, unknown>;
const backends = new Set(['memory', 'file', 'indexed', 'sqlite', 'hybrid']);
const permanent = limits.DEFAULT_RETENTION_DAYS;
const digits = /^\d+$/u;
const duration = /^(\d+) days?$/u;

function inRange(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

export function directDays(value: unknown): unknown {
  return typeof value === 'string' && digits.test(value) ? Number(value) : value;
}

function policyDays(value: unknown): number {
  if (value === 'permanent') return permanent;
  return typeof value === 'string' ? Number(duration.exec(value)?.[1]) : Number.NaN;
}

function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const rules: Record<string, [DefinitionCode, (value: unknown) => boolean]> = {
  storageBackend: ['INVALID_STORAGE_BACKEND', v => typeof v === 'string' && backends.has(v.toLowerCase())],
  privacyLevel: ['INVALID_PRIVACY_LEVEL', v => (limits.PRIVACY_LEVELS as readonly unknown[]).includes(v)],
  onFull: ['INVALID_ON_FULL', v => (limits.ON_FULL_POLICIES as readonly unknown[]).includes(v)],
  maxEntries: ['INVALID_MAX_ENTRIES', v => inRange(v, limits.MAX_ENTRIES_DEFAULT)],
  priority: ['INVALID_MEMORY_PRIORITY', v => inRange(v, 99)],
  retentionDays: ['INVALID_RETENTION_DAYS', v => inRange(directDays(v), limits.MAX_RETENTION_DAYS)],
};
const aliases = [['storageBackend','storage_backend'], ['privacyLevel','privacy_level'], ['onFull','on_full']] as const;

function issue(field: string, code: DefinitionCode): DefinitionError {
  return {field, code, message: definitionMessage(code)!, severity: 'error'};
}

export function memoryErrors(input: object, authoredNames = false): DefinitionError[] {
  const fields = input as Fields;
  const errors: DefinitionError[] = [];
  for (const [key, [code, valid]] of Object.entries(rules)) {
    if (fields[key] !== undefined && !valid(fields[key])) errors.push(issue(key, code));
  }
  for (const [key, alias] of aliases) {
    const value = fields[alias];
    if (value !== undefined && (!rules[key][1](value) || (fields[key] !== undefined && value !== fields[key]))) {
      errors.push(issue(authoredNames ? alias : key, rules[key][0]));
    }
  }
  const policy = fields.retention_policy;
  if (policy !== undefined && !validPolicy(policy, fields.retentionDays)) {
    errors.push(issue('retention_policy.default', 'INVALID_RETENTION_POLICY'));
  }
  return errors;
}

function validPolicy(policy: unknown, days: unknown): boolean {
  if (!record(policy)) return false;
  if (policy.default === undefined) return true;
  const value = policyDays(policy.default);
  return inRange(value, limits.MAX_RETENTION_DAYS) && (days === undefined || value === directDays(days));
}

const warnedRetentionFields = new WeakMap<object, string>();

export function retentionBlocked(metadata: {name?: string}): boolean {
  const errors = memoryErrors(metadata);
  if (!errors.length) {
    warnedRetentionFields.delete(metadata);
    return false;
  }
  const fields = errors.map(issue => issue.field).join(', ');
  if (warnedRetentionFields.get(metadata) === fields) return true;
  warnedRetentionFields.set(metadata, fields);
  logger.warn(`Skipping retention for memory '${metadata.name ?? 'unnamed'}'. Repair ${fields} before cleanup.`);
  return true;
}

export function assertMemoryValues(fields: object, source: 'stored' | 'create' | 'edit' = 'stored'): void {
  const prefix = source === 'create' ? '' : 'metadata.';
  const issues = memoryErrors(fields, source !== 'stored').map(({field, message, code}) => ({
    path: prefix + field, message, validationCode: code, reason: 'definition_invalid' as const,
  }));
  if (issues.length) throw new ElementRequestValidationError(issues.map(i => i.path + ': ' + i.message), issues);
}

/** Preserve invalid declarations for repair. Only stored documents can use historical defaults. */
function storedDays(value: unknown): unknown {
  if (value === 0) return value;
  if (!value) return permanent;
  if (typeof value !== 'string') return value;
  return Number.isNaN(Number(value)) ? permanent : directDays(value);
}

function storedCapacity(value: unknown): unknown {
  if (!value) return limits.MAX_ENTRIES_DEFAULT;
  if (typeof value !== 'number' && typeof value !== 'string') return value;
  const bounded = Math.min(Number(value), limits.MAX_ENTRIES_DEFAULT);
  return inRange(bounded, limits.MAX_ENTRIES_DEFAULT) ? bounded : value;
}

function correctRetention(fields: Fields): void {
  const policy = fields.retention_policy;
  const raw = record(policy) ? policy.default : undefined;
  const days = raw ? parseMemoryRetentionDays(raw as string | number) || permanent : storedDays(fields.retentionDays);
  if (fields.retentionDays !== undefined) fields.retentionDays = days;
  if (policy === undefined || (record(policy) && raw === undefined)) return;
  if (inRange(days, limits.MAX_RETENTION_DAYS) && policyDays(raw) !== days) {
    fields.retention_policy = {...(record(policy) ? policy : {}), default: days === permanent ? 'permanent' : String(days) + ' days'};
  }
}

export function correctStoredMemory(document: Fields): void {
  dropMemoryRequestKeys(document);
  const fields = record(document.metadata) ? document.metadata : document;
  const previous = {...fields};
  if (fields.maxEntries !== undefined) fields.maxEntries = storedCapacity(fields.maxEntries);
  correctRetention(fields);
  const privacy = fields.privacy_level || fields.privacyLevel;
  const full = Object.hasOwn(fields, 'onFull') ? fields.onFull : fields.on_full;
  const values: Fields = {
    storageBackend: resolveMemoryStorageBackend(fields),
    privacyLevel: rules.privacyLevel[1](privacy) ? privacy : 'private',
    onFull: rules.onFull[1](full) ? full : 'error',
  };
  for (const [key, alias] of aliases) {
    if (fields[key] !== undefined) fields[key] = values[key];
    if (fields[alias] !== undefined) fields[alias] = values[key];
  }
  correctMirrors(document.extensions, fields, previous);
}

const mirroredFields = ['privacyLevel', 'maxEntries', 'retentionDays', 'onFull'] as const;

/** The strict prospective reader must not accept a stale configuration copy. */
export function checkMemoryMirrors(mirror: unknown, decoded: object): void {
  if (!record(mirror)) return;
  const fields = decoded as Fields;
  for (const key of mirroredFields) {
    if (Object.hasOwn(mirror, key) && fields[key] !== undefined && !Object.is(fields[key], mirror[key])) {
      throw new Error('Memory extension does not match ' + key);
    }
  }
}

export function editedMemoryMirrors(mirror: Fields, patch: Fields): Fields {
  const changes = {...patch};
  applyMemoryValues(changes, patch);
  return memoryMirrorsForWrite(mirror, changes);
}

/** Update only the existing copies of the supplied settings. */
export function memoryMirrorsForWrite(mirror: Fields, metadata: object): Fields {
  const fields = metadata as Fields;
  const result = {...mirror};
  for (const key of mirroredFields) {
    if (Object.hasOwn(result, key) && fields[key] !== undefined) result[key] = fields[key];
  }
  return result;
}

function correctMirrors(mirror: unknown, fields: Fields, previous: Fields): void {
  if (!record(mirror)) return;
  const policy = fields.retention_policy;
  if (previous.retention_policy !== policy && record(policy) && Object.hasOwn(mirror, 'retentionDays')) {
    mirror.retentionDays = policyDays(policy.default);
  }
  for (const key of mirroredFields) {
    const alias = aliases.find(pair => pair[0] === key)?.[1] ?? key;
    if (Object.is(previous[key], fields[key]) && Object.is(previous[alias], fields[alias])) continue;
    const value = fields[key] ?? fields[alias];
    if (value !== undefined && Object.hasOwn(mirror, key)) mirror[key] = value;
  }
}

/** Request-only names must never participate in stored decoding or replication. */
export const memoryRequestAliases: Readonly<Record<string, string>> = {
  ...Object.fromEntries(aliases.map(([key, alias]) => [alias, key])),
  max_entries: 'maxEntries', retention_days: 'retentionDays', retentionPolicy: 'retention_policy',
};

export const requestOnlyMemoryKeys = Object.keys(memoryRequestAliases).filter(name =>
  !aliases.some(([, stored]) => stored === name));

function dropRequestFields(fields: Fields): boolean {
  let changed = false;
  for (const name of requestOnlyMemoryKeys) {
    if (!Object.hasOwn(fields, name)) continue;
    if (memoryRequestAliases[name] === 'retention_policy' && record(fields[name])) {
      const parent = fields[name];
      if (!Object.hasOwn(parent, 'default')) continue;
      const {default: _ignored, ...siblings} = parent;
      if (Object.keys(siblings).length) {
        fields[name] = siblings;
        changed = true;
        continue;
      }
    }
    delete fields[name];
    changed = true;
  }
  return changed;
}

/** Strip request controls without applying any stored-value corrections to the read projection. */
export function dropMemoryRequestKeys(document: Fields): boolean {
  const root = dropRequestFields(document);
  const nested = record(document.metadata) && dropRequestFields(document.metadata);
  return root || nested;
}

interface RequestLayer {
  fields: Fields;
  before?: Fields;
  prefix: string;
}

interface Declaration {
  key: string;
  path: string;
  value: unknown;
  echo: boolean;
}

function policyParent(value: unknown, path: string): Fields {
  if (record(value)) return value;
  const message = 'Retention policy must be an object';
  throw new ElementRequestValidationError([path + ': ' + message], [{path, message}]);
}

/** Keep raw checks and unruled siblings, but leave settings to the original declaration paths. */
export function withoutMemorySettings(fields: Fields): Fields {
  const rest = {...fields};
  for (const name of Object.keys(fields)) {
    const key = memoryRequestAliases[name] ?? name;
    if (Object.hasOwn(rules, key)) delete rest[name];
    if (key !== 'retention_policy') continue;
    const parent = fields[name];
    delete rest[name];
    if (record(parent)) {
      const {default: _ignored, ...siblings} = parent;
      if (Object.keys(siblings).length) rest[name] = siblings;
    }
  }
  return rest;
}

export const earlyMemoryWarning = 'High priority (> 50) memories will load very early in the session';

export function appendMemoryPriorityWarning(record: Fields, warnings: string[]): void {
  if (record.autoLoad === true && typeof record.priority === 'number' && record.priority > 50) {
    warnings.push(earlyMemoryWarning);
  }
}

export function deferMemorySettings(fields: Fields): Promise<Fields> {
  const projected = withoutMemorySettings(fields);
  // Priority has no alias. Keep the submitted value for the autoLoad dependency check.
  if (Object.hasOwn(fields, 'priority')) projected.priority = fields.priority;
  return Promise.resolve(projected);
}

function declarations({fields, before, prefix}: RequestLayer): Declaration[] {
  const result: Declaration[] = [];
  for (const [name, raw] of Object.entries(fields)) {
    const key = memoryRequestAliases[name] ?? name;
    const policy = key === 'retention_policy';
    if (!policy && !Object.hasOwn(rules, key)) continue;
    const value = policy ? policyParent(raw, prefix + name).default : raw;
    if (value === undefined) continue;
    const baseline = before?.[name];
    const echo = !requestOnlyMemoryKeys.includes(name) &&
      Object.is(value, policy && record(baseline) ? baseline.default : baseline);
    result.push({key, path: prefix + name + (policy ? '.default' : ''), value, echo});
  }
  return result;
}

function checkedValue({key, path, value}: Declaration): unknown {
  const policy = key === 'retention_policy';
  const error = memoryErrors({[key]: policy ? {default: value} : value})[0];
  if (error) {
    throw new ElementRequestValidationError([path + ': ' + error.message], [{
      path, message: error.message, validationCode: error.code, reason: 'definition_invalid',
    }]);
  }
  if (policy) return policyDays(value);
  return key === 'retentionDays' ? directDays(value) : value;
}

function sameEffect(field: string, left: unknown, right: unknown): boolean {
  return field === 'storageBackend' && typeof left === 'string' && typeof right === 'string'
    ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function effectiveKey(key: string): string {
  return key === 'retention_policy' ? 'retentionDays' : key;
}

const policyParents = ['retention_policy', ...Object.keys(memoryRequestAliases)
  .filter(key => memoryRequestAliases[key] === 'retention_policy')];

function changedPolicyFields(submitted: Fields, captured: unknown): Fields {
  if (!record(captured)) return submitted;
  const changes = new Map<string, unknown>();
  for (const [key, value] of Object.entries(submitted)) {
    const prior = captured[key];
    if (record(value) && record(prior)) {
      // A partial echo has no changed leaves and must not replace an earlier layer.
      const nested = changedPolicyFields(value, prior);
      if (Object.keys(nested).length) changes.set(key, nested);
    } else if (!isDeepStrictEqual(value, prior)) {
      changes.set(key, value);
    }
  }
  return Object.fromEntries(changes);
}

function submittedChildren(name: string, {fields, before}: RequestLayer): Fields {
  const submitted = fields[name];
  if (!record(submitted)) return {};
  const {default: _ignored, ...siblings} = submitted;
  return changedPolicyFields(siblings, before?.[name]);
}

/** Build each policy once. A changed sibling neither selects nor displaces the winning default. */
function resolveRequestPolicies(layers: RequestLayer[], patch: Fields, defaultText: unknown): void {
  const capture = layers[0]?.before ?? {};
  const stored = {...(record(capture.metadata) ? capture.metadata : capture)};
  correctRetention(stored);
  for (const name of policyParents) {
    const changes = layers.map(layer => submittedChildren(name, layer));
    const canonical = name === 'retention_policy';
    const replacesDefault = canonical && patch.retentionDays !== undefined;
    if (!replacesDefault && !changes.some(fields => Object.keys(fields).length)) continue;
    const captured = stored[name];
    const policy = changes.reduce<Fields>((result, layer) =>
      deepMerge(result, layer, {skipProperties: DANGEROUS_PROPERTIES}),
      record(captured) ? {...captured} : {});
    if (replacesDefault) delete policy.default;
    if (canonical && defaultText !== undefined) policy.default = defaultText;
    if (Object.keys(policy).length) patch[name] = policy;
  }
}

/** Compare declarations across the submitted metadata and structured body before merging either. */
export function memoryRequestPatch(...layers: RequestLayer[]): Fields {
  const patch: Fields = {};
  const all = layers.flatMap(declarations);
  let defaultText: unknown;
  for (const declaration of all) {
    if (declaration.echo) continue;
    const {key, path, value} = declaration;
    const field = effectiveKey(key);
    const effective = checkedValue(declaration);
    if (Object.hasOwn(patch, field) && !sameEffect(field, patch[field], effective)) {
      const message = field === 'onFull' ? 'Conflicting onFull policies' : 'Conflicting values for ' + field;
      throw new ElementRequestValidationError([message], [{path, message}]);
    }
    patch[field] ??= effective;
    if (key === 'retention_policy') defaultText ??= value;
  }
  resolveRequestPolicies(layers, patch, defaultText);
  return patch;
}

/** Rebuild the settings from the captured record, never from the console's merged form. */
export function restoreMemorySettings(target: Fields, captured: Fields): void {
  const stored = structuredClone(captured);
  correctStoredMemory(stored);
  for (const key of [...Object.keys(rules), ...Object.keys(memoryRequestAliases)]) {
    if (memoryRequestAliases[key] === 'retention_policy') continue;
    if (Object.hasOwn(stored, key)) target[key] = stored[key];
    else delete target[key];
  }
  for (const name of policyParents) {
    const policy = stored[name];
    if (record(policy)) target[name] = policy;
    else delete target[name];
  }
}

export function overlayMemoryRequest(target: Fields, patch: Fields): void {
  dropMemoryRequestKeys(target);
  for (const name of policyParents) {
    if (record(patch[name])) target[name] = structuredClone(patch[name]);
  }
  for (const key of Object.keys(rules)) {
    if (patch[key] !== undefined) target[key] = patch[key];
  }
  applyMemoryValues(target, patch);
}

/** A supplied spelling replaces the other spelling without disturbing policy siblings. */
export function applyMemoryValues(target: Fields, patch: Fields): void {
  for (const [key, alias] of aliases) {
    if (patch[key] === undefined && patch[alias] === undefined) continue;
    target[key] = patch[key] !== undefined ? patch[key] : patch[alias];
    delete target[alias];
  }
  const policy = patch.retention_policy;
  if (record(policy) && policy.default !== undefined) {
    target.retentionDays = policyDays(policy.default);
  } else if (patch.retentionDays !== undefined) {
    target.retentionDays = directDays(patch.retentionDays);
    if (record(target.retention_policy)) delete target.retention_policy.default;
  }
}
