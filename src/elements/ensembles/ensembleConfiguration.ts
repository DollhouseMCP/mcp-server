import type { EnsembleElement, ResourceLimits } from './types.js';

/** Visit dependencies first, preserving declaration order for independent members. */
export function sequentialActivationOrder(members: readonly EnsembleElement[]): EnsembleElement[] {
  const byName = new Map(members.map(member => [member.element_name, member]));
  const visited = new Set<string>();
  const order: EnsembleElement[] = [];

  const visit = (member: EnsembleElement) => {
    // Validation reports cycles and missing dependencies. Skip those edges as activation does.
    if (visited.has(member.element_name)) return;
    visited.add(member.element_name);
    for (const name of member.dependencies ?? []) {
      const dependency = byName.get(name);
      if (dependency) visit(dependency);
    }
    order.push(member);
  };

  for (const member of members) visit(member);
  return order;
}

/** Positive integer overrides are clamped to the configured bounds by getEffectiveLimits. */
export function isConditionLength(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

type Fields = Record<string, unknown>;

/** Mirror the loader's historical falsy fallbacks and discard request-only limits. */
export function storedEnsembleFields(fields: Fields): Fields {
  const raw = fields.resource_limits || fields.resourceLimits;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fields;
  const limits = {...raw} as Fields;
  const memory = limits.max_memory_mb || limits.maxMemoryMb;
  const execution = limits.max_execution_time_ms || limits.maxExecutionTimeMs;
  for (const key of ['memoryMB', 'executionTimeMs', 'maxConcurrent', 'max_memory_mb', 'max_execution_time_ms',
    'maxMemoryMb', 'maxExecutionTimeMs']) delete limits[key];
  if (memory !== undefined) limits.maxMemoryMb = memory;
  if (execution) limits.maxExecutionTimeMs = execution;
  const {resource_limits: _legacy, ...rest} = fields;
  return {...rest, resourceLimits: limits};
}

/** Persist the same condition limit that request validation resolved from either spelling. */
export function authoredResourceLimits(metadata: Record<string, unknown>): ResourceLimits | undefined {
  const raw = (metadata.resourceLimits ?? metadata.resource_limits) as
    (ResourceLimits & { max_condition_length?: number }) | undefined;
  if (raw?.max_condition_length === undefined) return raw;
  const { max_condition_length, ...limits } = raw;
  return { ...limits, maxConditionLength: limits.maxConditionLength ?? max_condition_length };
}

/** Legacy boolean context-sharing values accepted by the ensemble loader. */
export function normalizeEnsembleContextSharing(value: unknown): unknown {
  if (typeof value !== 'boolean') return value;
  return value ? 'full' : 'none';
}

/** Reject runtime member shapes before resolution or string normalization. */
export function ensembleMemberTypeIssues(elements: unknown): {path: string; message: string}[] {
  if (!Array.isArray(elements)) return [];
  // Array.from also visits sparse slots; each issue retains the submitted index.
  return Array.from(elements, (member: unknown, index) => {
    const path = `elements[${index}]`;
    if (!member || typeof member !== 'object' || Array.isArray(member)) {
      return [{path, message: `${path} must be an object`}];
    }
    const record = member as Record<string, unknown>;
    return [
      ...['element_type', 'type', 'element_name', 'name'].flatMap(field => memberFieldIssues(record, field, path)),
      ...['condition', 'purpose'].flatMap(field => memberTextFieldIssues(record[field], `${path}.${field}`)),
      ...memberDependencyIssues(record.dependencies, path),
    ];
  }).flat();
}

function memberFieldIssues(record: Record<string, unknown>, field: string, parent: string): {path: string; message: string}[] {
  if (!Object.hasOwn(record, field) || record[field] === undefined || record[field] === null || typeof record[field] === 'string') return [];
  const isName = field === 'element_name' || field === 'name';
  if (isName && typeof record[field] === 'number') return [];
  const path = `${parent}.${field}`;
  return [{path, message: `${path} must be ${isName ? 'a string or number' : 'a string'}`}];
}

/** Match the loader's legacy-name fallback, then project an admitted numeric name. */
export function effectiveEnsembleMemberName(member: {element_name?: unknown; name?: unknown}): unknown {
  const name = member.element_name || member.name;
  return typeof name === 'number' && name !== 0 ? String(name) : name;
}

function memberDependencyIssues(value: unknown, parent: string): {path: string; message: string}[] {
  if (value === undefined || value === null) return [];
  const path = `${parent}.dependencies`;
  if (!Array.isArray(value)) return [{path, message: `${path} must be an array of strings`}];
  return Array.from(value, (item: unknown, index) => typeof item === 'string' ? [] : [{
    path: `${path}[${index}]`, message: `${path}[${index}] must be a string`,
  }]).flat();
}

/** Optional prose may be omitted or null, but other supplied values must be strings. */
function memberTextFieldIssues(value: unknown, path: string): {path: string; message: string}[] {
  return value === undefined || value === null || typeof value === 'string' ? [] : [{path, message: `${path} must be a string`}];
}
