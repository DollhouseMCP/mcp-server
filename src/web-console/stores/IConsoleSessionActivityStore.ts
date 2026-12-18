export const MAX_AUDIT_RETENTION_DAYS = 90;

// In-memory activity has no entitlement lookup. Use the global ceiling.
export const DEFAULT_SESSION_ACTIVITY_RETENTION_MS = MAX_AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface IConsoleSessionActivityStore {
  /** Delete activity rows older than the retention window relative to `before`. Returns rows removed. */
  sweepExpired(before: Date): Promise<number>;
}

export class InMemoryConsoleSessionActivityStore implements IConsoleSessionActivityStore {
  private readonly rows: { readonly userId: string; readonly occurredAt: Date }[] = [];

  constructor(private readonly retentionMs: number = DEFAULT_SESSION_ACTIVITY_RETENTION_MS) {}

  seed(userId: string, occurredAt: Date): void {
    this.rows.push({ userId, occurredAt });
  }

  size(): number {
    return this.rows.length;
  }

  sweepExpired(before: Date): Promise<number> {
    const cutoff = before.getTime() - this.retentionMs;
    const kept = this.rows.filter(row => row.occurredAt.getTime() >= cutoff);
    const removed = this.rows.length - kept.length;
    this.rows.length = 0;
    this.rows.push(...kept);
    return Promise.resolve(removed);
  }
}
