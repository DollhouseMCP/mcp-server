import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CONSOLE_ADMIN_AUDIT_RESULTS } from '../../audit/IAdminAuditWriter.js';
import type { ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import { ConsoleStoreValidationError } from '../../stores/ConsoleStoreValidation.js';
import type { AuditListQuery } from './AuditQueries.js';
import type { AdminAuditEventDto, ApprovalAuditEventDto, AuthenticationAuditEventDto, AuditPageDto } from './AuditDtos.js';

// Match AuditModule's NFC policy before validation and cursor fingerprinting.
// Folding lookalikes would change exact actor and operation filters.
const text = z.string().trim().normalize('NFC');
const token = text.max(200).regex(/^[\p{L}\p{N}_.:@/+ -]+$/u);
const actor = text.max(320).regex(/^[\p{L}\p{N}_.:@/+|=-]+$/u);
const common = {
  limit: z.string().regex(/^\d{1,9}$/).transform(value => Math.min(100, Math.max(1, Number(value)))).optional(),
  cursor: z.string().max(256).optional(),
  page: z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  q: text.min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
};
const schemas = {
  admin: z.strictObject({
    ...common,
    sortBy: z.enum(['occurred_at', 'actor', 'operation', 'capability', 'target', 'result']).optional(),
    operation: token.optional(), actor: actor.optional(), result: z.enum(CONSOLE_ADMIN_AUDIT_RESULTS).optional(),
  }),
  approvals: z.strictObject({
    ...common,
    sortBy: z.enum(['occurred_at', 'tool_name', 'operation', 'decision_source', 'result']).optional(),
    tool_name: token.optional(), operation: token.optional(), decision_source: token.optional(),
    session_id: text.min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional(),
    correlation_id: text.min(1).max(200).regex(/^[\w.:~-]+$/u).optional(),
    result: z.enum(['approved', 'denied', 'errored', 'allow', 'deny', 'ask', 'outage']).optional(),
  }),
  authentication: z.strictObject({
    ...common,
    sortBy: z.enum(['occurred_at', 'event', 'actor', 'result', 'error_code', 'client_ip']).optional(),
    event: token.optional(), actor: actor.optional(), result: token.optional(),
  }),
};
export type AuditFeed = keyof typeof schemas;
type SortField = NonNullable<z.infer<typeof schemas[AuditFeed]>['sortBy']>;
export interface AuditBrowse {
  readonly sortBy: SortField;
  readonly sortDir: 'asc' | 'desc';
  readonly filters: Readonly<Record<string, string>>;
  readonly q?: string;
  readonly from?: string;
  readonly to?: string;
  readonly page: number;
  readonly snapshot?: number;
  readonly fingerprint: string;
}

// Only these projected fields participate in search. In particular, never
// search raw identity details, private approval state or chain material.
export const searchFields = {
  admin: ['actor_sub', 'actor_user_id', 'actor_capability_role', 'operation', 'endpoint', 'capability',
    'resource_kind', 'resource_id', 'target_user_id', 'result', 'error_code', 'correlation_id',
    'args_redacted', 'result_detail_redacted', 'client_ip'],
  approvals: ['tool_name', 'operation', 'decision_source', 'result', 'session_id', 'correlation_id', 'account_correlation_id'],
  authentication: ['event', 'actor_sub', 'actor_user_id', 'result', 'error_code', 'correlation_id', 'client_ip', 'user_agent'],
};

function invalid(message: string): never {
  throw new ConsoleStoreValidationError(message);
}

function position(cursor: string, fingerprint: string) {
  const match = /^v1\.(\w+)\.(\d{1,16})\.([1-9]\d{0,6})$/.exec(cursor);
  if (match?.[1] !== fingerprint || !Number.isSafeInteger(Number(match[2]))) {
    invalid('Invalid audit cursor for this query.');
  }
  return { snapshot: Number(match[2]), page: Number(match[3]) };
}

export function parseListQuery(req: ConsoleRequest, feed: AuditFeed): AuditListQuery {
  const parsed = schemas[feed].safeParse(req.query);
  if (!parsed.success) invalid('Invalid audit filter, sort or page.');
  const { limit = 100, cursor = null, page, sortBy, sortDir, q, from, to, ...filters } = parsed.data;
  // Preserve sequence seek for existing clients, exports and the chain health probe.
  if (Object.keys(req.query).every(key => key === 'limit' || key === 'cursor') && !cursor?.startsWith('v1.')) {
    return { limit, cursor };
  }
  if (from && to && Date.parse(from) > Date.parse(to)) invalid('Start time must precede end time.');
  const criteria = { sortBy: sortBy ?? 'occurred_at', sortDir: sortDir ?? 'desc', q, from, to, filters };
  // The elevated console:admin:audit audience is deployment-wide. A cursor
  // only remembers position, never grants access or determines user scope.
  const fingerprint = createHash('sha256').update(JSON.stringify([
    feed, req.consoleAuthentication?.userId, limit, criteria,
  ])).digest('hex').slice(0, 24);
  const previous = cursor ? position(cursor, fingerprint) : undefined;
  return {
    limit, cursor,
    browse: { ...criteria, fingerprint, page: page ?? previous?.page ?? 1, snapshot: previous?.snapshot },
  };
}

export function browsePage<T>(
  rows: readonly T[], query: AuditListQuery, browse: AuditBrowse, snapshot: number,
): AuditPageDto<T> {
  const next = rows.length > query.limit && browse.page < 9_999_999;
  return {
    items: rows.slice(0, query.limit),
    page: {
      limit: query.limit,
      cursor: query.cursor,
      next_cursor: next ? `v1.${browse.fingerprint}.${snapshot}.${browse.page + 1}` : null,
    },
  };
}

type AuditRecord = AdminAuditEventDto | ApprovalAuditEventDto | AuthenticationAuditEventDto;

function field(row: AuditRecord, key: string): string {
  if (key === 'actor' && 'actor_sub' in row) return row.actor_sub ?? row.actor_user_id ?? '';
  if (key === 'target' && 'target_user_id' in row) return row.target_user_id ?? row.resource_id ?? '';
  const value: unknown = row[key as keyof AuditRecord];
  if (value == null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function matches(row: AuditRecord, feed: AuditFeed, browse: AuditBrowse): boolean {
  const time = Date.parse(row.occurred_at);
  if (browse.from && time < Date.parse(browse.from)) return false;
  if (browse.to && time > Date.parse(browse.to)) return false;
  for (const [key, value] of Object.entries(browse.filters)) {
    if (field(row, key) !== value && !(key === 'actor' && field(row, 'actor_user_id') === value)) return false;
  }
  const needle = browse.q?.toLowerCase();
  return !needle || searchFields[feed].some(key => field(row, key).toLowerCase().includes(needle));
}

function watermark(row: AuditRecord): number {
  return 'sequence_id' in row ? row.sequence_id : Date.parse(row.occurred_at);
}

function compare(a: string | number, b: string | number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function browseMemory<T extends AuditRecord>(
  rows: readonly T[], feed: AuditFeed, query: AuditListQuery, browse: AuditBrowse,
): AuditPageDto<T> {
  const snapshot = browse.snapshot ?? rows.reduce((max, row) => Math.max(max, watermark(row)), 0);
  const filtered = rows.filter(row => watermark(row) <= snapshot && matches(row, feed, browse));
  const sortedValue = (row: T) => browse.sortBy === 'occurred_at'
    ? Date.parse(row.occurred_at) : field(row, browse.sortBy).toLowerCase();
  const tie = (row: T) => 'sequence_id' in row ? row.sequence_id : row.id;
  const direction = browse.sortDir === 'asc' ? 1 : -1;
  filtered.sort((a, b) => direction * (compare(sortedValue(a), sortedValue(b)) || compare(tie(a), tie(b))));
  const start = (browse.page - 1) * query.limit;
  return browsePage(filtered.slice(start, start + query.limit + 1), query, browse, snapshot);
}
