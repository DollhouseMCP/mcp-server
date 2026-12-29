import { sql } from 'drizzle-orm';
import { withSystemContext } from '../../database/admin.js';
import type { DatabaseInstance } from '../../database/connection.js';
import {
  approvalAuditEvents,
  dangerZoneBlocks,
  hookDecisions,
  sessionActivationEvents,
  sessionActivityEvents,
} from '../../database/schema/index.js';
import { MAX_AUDIT_RETENTION_DAYS } from './IConsoleSessionActivityStore.js';

const BATCH_SIZE = 500;
const MAX_BATCHES = 10;

const targets = {
  sessionActivityEvents: { table: sessionActivityEvents, timestamp: sql`event.occurred_at` },
  approvalAuditEvents: { table: approvalAuditEvents, timestamp: sql`event.occurred_at` },
  hookDecisions: { table: hookDecisions, timestamp: sql`event.created_at` },
  sessionActivationEvents: { table: sessionActivationEvents, timestamp: sql`event.occurred_at` },
  dangerZoneBlocks: { table: dangerZoneBlocks, timestamp: sql`event.blocked_at` },
};

export type AuditRetentionTarget = keyof typeof targets;

export class PostgresConsoleAuditRetentionStore {
  constructor(
    private readonly db: DatabaseInstance,
    private readonly target: AuditRetentionTarget,
  ) {}

  async sweepExpired(before: Date): Promise<number> {
    const { table, timestamp } = targets[this.target];
    const cutoff = before.toISOString();
    // The plan cutoff depends on a join. The one-day floor also gives the
    // global hook time index a fixed upper bound for each oldest-first batch.
    const hookWindow = this.target === 'hookDecisions'
      ? sql`AND ${timestamp} < ${cutoff}::timestamptz - INTERVAL '24 hours' ORDER BY ${timestamp}`
      : sql.empty();
    let removed = 0;
    // Each batch commits independently. CTIDs are only valid within this
    // statement and work for both single and composite primary keys.
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const result = await withSystemContext(this.db, tx => tx.execute(sql`
        WITH expired AS (
          SELECT event.ctid
          FROM ${table} AS event
          LEFT JOIN entitlements AS plan ON plan.user_id = event.user_id
          WHERE ${timestamp} < ${cutoff}::timestamptz - INTERVAL '24 hours'
            * LEAST(${MAX_AUDIT_RETENTION_DAYS}::int,
                    GREATEST(1, COALESCE(plan.retention_days, ${MAX_AUDIT_RETENTION_DAYS}::int)))
          ${hookWindow}
          LIMIT ${BATCH_SIZE}
          FOR UPDATE OF event SKIP LOCKED
        )
        DELETE FROM ${table} AS target
        USING expired
        WHERE target.ctid = expired.ctid
      `));
      removed += result.count;
      if (result.count < BATCH_SIZE) break;
    }
    return removed;
  }
}
