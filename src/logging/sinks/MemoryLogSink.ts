import { EvictingQueue } from '../../utils/EvictingQueue.js';
import type {
  ILogSink,
  LogCategory,
  LogQueryCursor,
  LogQueryOptions,
  LogQueryResult,
  UnifiedLogEntry,
} from '../types.js';
import { LOG_LEVEL_PRIORITY } from '../types.js';

export interface MemoryLogSinkOptions {
  appCapacity: number;
  securityCapacity: number;
  perfCapacity: number;
  telemetryCapacity: number;
}

const CATEGORY_KEY: Record<LogCategory, keyof MemoryLogSinkOptions> = {
  application: 'appCapacity',
  security: 'securityCapacity',
  performance: 'perfCapacity',
  telemetry: 'telemetryCapacity',
};

type LogKey = Pick<UnifiedLogEntry, 'timestamp' | 'id'>;

// UTC ISO timestamps sort chronologically. For equal timestamps compare ID
// length first so LOG-{millis}-10 follows LOG-{millis}-9 in the live tail.
function newestFirst(a: LogKey, b: LogKey): number {
  if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
  if (a.id.length !== b.id.length) return b.id.length - a.id.length;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

// The boundary may have been evicted between requests. Compare its value
// using exactly the same ordering as the sort, never its array position.
function seek(entries: UnifiedLogEntry[], cursor: LogQueryCursor): UnifiedLogEntry[] {
  return cursor.direction === 'newer'
    ? entries.filter(entry => newestFirst(entry, cursor) < 0)
    : entries.filter(entry => newestFirst(entry, cursor) > 0);
}

export class MemoryLogSink implements ILogSink {
  private readonly queues: Map<LogCategory, EvictingQueue<UnifiedLogEntry>>;
  private readonly evictionCounts: Map<LogCategory, number> = new Map();

  constructor(options: MemoryLogSinkOptions) {
    this.queues = new Map<LogCategory, EvictingQueue<UnifiedLogEntry>>();
    for (const [category, key] of Object.entries(CATEGORY_KEY)) {
      this.queues.set(
        category as LogCategory,
        new EvictingQueue<UnifiedLogEntry>(options[key]),
      );
      this.evictionCounts.set(category as LogCategory, 0);
    }
  }

  write(entry: UnifiedLogEntry): void {
    const queue = this.queues.get(entry.category);
    if (queue) {
      if (queue.size >= queue.capacity) {
        this.evictionCounts.set(
          entry.category,
          (this.evictionCounts.get(entry.category) ?? 0) + 1,
        );
      }
      queue.push(entry);
    }
  }

  async flush(): Promise<void> {
    // No-op — in-memory, nothing to flush.
  }

  async close(): Promise<void> {
    for (const queue of this.queues.values()) {
      queue.clear();
    }
  }

  query(options?: LogQueryOptions): LogQueryResult {
    const category = options?.category ?? 'all';
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 10000));
    const offset = Math.max(0, options?.offset ?? 0);

    let entries = this.collectEntries(category);
    // Scope by owner and seek before doing substring searches on messages.
    if (options?.userId) {
      const uid = options.userId;
      entries = entries.filter(e => e.userId === uid);
    }
    if (options?.cursor) {
      entries = seek(entries, options.cursor);
    }

    if (options?.level) {
      const minPriority = LOG_LEVEL_PRIORITY[options.level];
      entries = entries.filter(e => LOG_LEVEL_PRIORITY[e.level] >= minPriority);
    }
    if (options?.source) {
      const needle = options.source.toLowerCase();
      entries = entries.filter(e => e.source.toLowerCase().includes(needle));
    }
    if (options?.message) {
      const needle = options.message.toLowerCase();
      entries = entries.filter(e => e.message.toLowerCase().includes(needle));
    }
    if (options?.since) {
      const since = options.since;
      entries = entries.filter(e => e.timestamp > since);
    }
    if (options?.until) {
      const until = options.until;
      entries = entries.filter(e => e.timestamp < until);
    }
    if (options?.correlationId) {
      const corrId = options.correlationId;
      entries = entries.filter(e => e.correlationId === corrId);
    }
    if (options?.sessionId) {
      const sid = options.sessionId;
      entries = entries.filter(e => e.sessionId === sid);
    }

    // For live polls take the nearest newer entries first so a burst
    // larger than one page cannot skip rows. Always return newest first.
    const total = entries.length;
    entries.sort(newestFirst);
    if (options?.cursor?.direction === 'newer') {
      const end = Math.max(0, total - offset);
      entries = entries.slice(Math.max(0, end - limit), end);
    } else {
      entries = entries.slice(offset, offset + limit);
    }

    return {
      entries,
      total,
      hasMore: offset + limit < total,
      limit,
      offset,
    };
  }

  private collectEntries(category: LogCategory | 'all'): UnifiedLogEntry[] {
    // Sorting must never reorder the queue's read-only FIFO backing array.
    if (category !== 'all') return this.queues.get(category)?.toArray().slice() ?? [];
    return Array.from(this.queues.values()).flatMap(queue => queue.toArray());
  }

  getStats(): Record<LogCategory, { size: number; capacity: number; evictions: number }> {
    const stats = {} as Record<LogCategory, { size: number; capacity: number; evictions: number }>;
    for (const [category, queue] of this.queues) {
      stats[category] = {
        size: queue.size,
        capacity: queue.capacity,
        evictions: this.evictionCounts.get(category) ?? 0,
      };
    }
    return stats;
  }
}
