import type { LogCategory, LogLevel, LogQueryOptions, LogQueryResult } from '../../../logging/types.js';
import type { ConsoleLogPage, ConsoleLogQueryOptions, IConsoleLogSource } from './MeLogsModule.js';

/** The in-memory log backend the console reads through the IConsoleLogSource port. */
interface QueryableLogSink {
  query(options?: LogQueryOptions): LogQueryResult;
}

/**
 * Adapt the in-memory MemoryLogSink to the console's backend-agnostic log port.
 * This is the ONLY place that knows the sink's shape; swapping the log backend
 * means swapping this adapter, not the module.
 */
export function createMemoryConsoleLogSource(sink: QueryableLogSink): IConsoleLogSource {
  return {
    queryUserLogs(options: ConsoleLogQueryOptions): ConsoleLogPage {
      const result = sink.query({
        userId: options.userId,
        category: (options.category ?? undefined) as LogCategory | undefined,
        level: (options.level ?? undefined) as LogLevel | undefined,
        source: options.source ?? undefined,
        message: options.message ?? undefined,
        correlationId: options.correlationId ?? undefined,
        sessionId: options.sessionId ?? undefined,
        since: options.since ?? undefined,
        until: options.until ?? undefined,
        limit: options.limit,
        cursor: options.cursor,
      });
      return {
        entries: result.entries.map(entry => ({
          id: entry.id,
          ts: entry.timestamp,
          level: entry.level,
          category: entry.category,
          source: entry.source,
          message: entry.message,
          correlation_id: entry.correlationId ?? null,
          session_id: entry.sessionId ?? null,
        })),
        has_more: result.hasMore,
      };
    },
  };
}
