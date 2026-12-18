import type { LogQueryCursor } from '../../../logging/types.js';
import { readLogCursor, signLogCursor } from './LogCursor.js';
import type {
  ConsoleHandlerResult,
  ConsoleModuleDescriptor,
  ConsoleRequest,
} from '../../platform/ConsolePlatformTypes.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import {
  arrayValue,
  nullableStringField,
  numberField,
  objectValue,
  stringField,
} from '../../platform/ConsoleProjectorHelpers.js';
import { boundedLimit, boundedString, firstString } from '../../platform/ConsoleQueryParams.js';

const SELF_CAPABILITY = 'console:self';

/**
 * Backend-agnostic log-query seam. The Logs tab reads the server's own logs from
 * whatever logging backend is configured (today the in-memory MemoryLogSink) via
 * this port — NOT from the storage backend. The module depends only on this
 * interface, so the log source is swappable without touching the route.
 */
export interface ConsoleLogFilters {
  readonly userId: string;
  readonly level: string | null;
  readonly category: string | null;
  readonly source: string | null;
  readonly message: string | null;
  readonly correlationId: string | null;
  readonly sessionId: string | null;
  readonly since: string | null;
  readonly until: string | null;
}

export interface ConsoleLogQueryOptions extends ConsoleLogFilters {
  readonly limit: number;
  readonly cursor?: LogQueryCursor;
}

export interface ConsoleLogEntry {
  readonly id: string;
  readonly ts: string;
  readonly level: string;
  readonly category: string;
  readonly source: string;
  readonly message: string;
  readonly correlation_id: string | null;
  readonly session_id: string | null;
}

export interface ConsoleLogPage {
  readonly entries: readonly ConsoleLogEntry[];
  readonly has_more: boolean;
}

/** History walks backwards by default. tail_cursor starts a forward walk. */
export interface ConsoleLogPageDto {
  readonly items: readonly ConsoleLogEntry[];
  readonly page: {
    readonly limit: number;
    readonly cursor: string | null;
    readonly next_cursor: string | null;
    readonly has_more: boolean;
    readonly tail_cursor: string | null;
  };
}

export interface IConsoleLogSource {
  queryUserLogs(options: ConsoleLogQueryOptions): ConsoleLogPage;
}

export interface MeLogsModuleOptions {
  readonly logSource: IConsoleLogSource;
}

export function createMeLogsModule(options: MeLogsModuleOptions): ConsoleModuleDescriptor {
  const { logSource } = options;
  return {
    id: 'me-logs',
    apiVersion: 'v1',
    capabilities: [SELF_CAPABILITY],
    routes: [
      {
        method: 'GET',
        // The authenticated user's own logs, across all their sessions. Scoped
        // solely by actor.userId — the log source filters to that user.
        path: '/api/v1/me/logs',
        audience: 'self',
        requiredCapability: SELF_CAPABILITY,
        ownership: 'authenticated_user',
        elevation: 'none',
        privacyClass: 'self_private',
        idempotency: 'not_applicable',
        privacyProjector: projectConsoleLogPageDto,
        handler: (req): ConsoleHandlerResult => {
          const actor = requireConsoleAuthentication(req);
          const filters = parseLogFilters(req, actor.userId);
          if (!filters) return invalidQuery('invalid_time_range', 'Use ISO timestamps for since and until.');
          const limit = boundedLimit(firstString(req.query.limit), 200, 500);
          const token = req.query.cursor;
          const cursor = typeof token === 'string' ? readLogCursor(token, filters) : undefined;
          if (token !== undefined && !cursor) {
            return invalidQuery('invalid_cursor', 'Restart pagination with the current log filters.');
          }
          const result = logSource.queryUserLogs({ ...filters, limit, cursor });
          const tail = result.entries[0];
          const last = result.entries.at(-1);
          const tailCursor = tail ? signLogCursor(tail, 'newer', filters) : null;
          let nextCursor: string | null = null;
          if (result.has_more && last) {
            nextCursor = cursor?.direction === 'newer' ? tailCursor : signLogCursor(last, 'older', filters);
          }
          const body: ConsoleLogPageDto = {
            items: result.entries,
            page: {
              limit,
              cursor: typeof token === 'string' ? token : null,
              next_cursor: nextCursor,
              has_more: nextCursor !== null,
              tail_cursor: tailCursor,
            },
          };
          return { status: 200, body };
        },
      },
    ],
  };
}

function invalidQuery(code: string, detail: string): ConsoleHandlerResult {
  return { status: 400, body: { type: 'about:blank', title: 'Invalid request', status: 400, code, detail } };
}

// The sink compares UTC ISO strings. Normalize offsets and fractional seconds
// before both filtering and signing so equivalent instants compare equally.
function timeBound(value: unknown): string | null {
  const time = boundedString(firstString(value), 64);
  if (!time) return null;
  const millis = Date.parse(time);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

function parseLogFilters(req: ConsoleRequest, userId: string): ConsoleLogFilters | null {
  const since = timeBound(req.query.since);
  const until = timeBound(req.query.until);
  if ((req.query.since && !since) || (req.query.until && !until)) return null;
  return {
    userId,
    category: boundedString(firstString(req.query.category), 32),
    level: boundedString(firstString(req.query.level), 16),
    source: boundedString(firstString(req.query.source), 120),
    message: boundedString(firstString(req.query.message), 200),
    correlationId: boundedString(firstString(req.query.correlation_id), 128),
    sessionId: boundedString(firstString(req.query.session_id), 200),
    since,
    until,
  };
}

function projectConsoleLogPageDto(value: unknown): ConsoleLogPageDto {
  const record = objectValue(value);
  const page = objectValue(record.page);
  return {
    items: arrayValue(record.items).map(projectConsoleLogEntry),
    page: {
      limit: numberField(page, 'limit'),
      cursor: nullableStringField(page, 'cursor'),
      next_cursor: nullableStringField(page, 'next_cursor'),
      has_more: page.has_more === true,
      tail_cursor: nullableStringField(page, 'tail_cursor'),
    },
  };
}

function projectConsoleLogEntry(value: unknown): ConsoleLogEntry {
  const record = objectValue(value);
  return {
    id: stringField(record, 'id'),
    ts: stringField(record, 'ts'),
    level: stringField(record, 'level'),
    category: stringField(record, 'category'),
    source: stringField(record, 'source'),
    message: stringField(record, 'message'),
    correlation_id: nullableStringField(record, 'correlation_id'),
    session_id: nullableStringField(record, 'session_id'),
  };
}
