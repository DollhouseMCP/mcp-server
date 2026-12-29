import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sessionActivityEvents } from '../../../../src/database/schema/index.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';

const withSystemContextMock = jest.fn((db: unknown, cb: (tx: unknown) => unknown) => cb(db));
jest.unstable_mockModule('../../../../src/database/admin.js', () => ({
  withSystemContext: withSystemContextMock,
}));

const { PostgresConsoleAuditRetentionStore } = await import(
  '../../../../src/web-console/stores/PostgresConsoleAuditRetentionStore.js'
);
const { PostgresPortfolioActivityEventSink } = await import(
  '../../../../src/web-console/modules/portfolio/PortfolioActivityEvents.js'
);

const NOW = new Date('2026-07-07T12:00:00.000Z');
const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const CONTENT_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const CORRELATION_ID = '22222222-2222-4222-8222-222222222222';

describe('PostgresConsoleAuditRetentionStore.sweepExpired', () => {
  it.each([
    ['sessionActivityEvents', 'session_activity_events', 'occurred_at'],
    ['approvalAuditEvents', 'approval_audit_events', 'occurred_at'],
    ['hookDecisions', 'hook_decisions', 'created_at'],
    ['sessionActivationEvents', 'session_activation_events', 'occurred_at'],
    ['dangerZoneBlocks', 'danger_zone_blocks', 'blocked_at'],
  ] as const)('batches %s in separate system transactions and stops on a short batch', async (target, table, column) => {
    withSystemContextMock.mockClear();
    const execute = jest.fn<(_query: SQL) => Promise<{ count: number }>>()
      .mockResolvedValueOnce({ count: 500 }).mockResolvedValue({ count: 2 });
    const store = new PostgresConsoleAuditRetentionStore({ execute } as unknown as DatabaseInstance, target);

    await expect(store.sweepExpired(NOW)).resolves.toBe(502);

    expect(withSystemContextMock).toHaveBeenCalledTimes(2);
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
    expect(query.sql).toContain(`DELETE FROM "${table}"`);
    expect(query.sql).toContain(`event.${column} <`);
    expect(query.sql).toContain('FOR UPDATE OF event SKIP LOCKED');
    expect(query.sql).toContain('plan.user_id = event.user_id');
    const cutoff = NOW.toISOString();
    if (target === 'hookDecisions') {
      expect(query.sql).toContain("AND event.created_at < $4::timestamptz - INTERVAL '24 hours' ORDER BY event.created_at");
      expect(query.params).toEqual([cutoff, 90, 90, cutoff, 500]);
    } else {
      expect(query.params).toEqual([cutoff, 90, 90, 500]);
    }
  });

  it.each(['sessionActivityEvents', 'hookDecisions'] as const)('caps a full %s queue at ten batches', async target => {
    const execute = jest.fn(async () => ({ count: 500 }));
    const store = new PostgresConsoleAuditRetentionStore({ execute } as unknown as DatabaseInstance, target);
    await expect(store.sweepExpired(NOW)).resolves.toBe(5000);
    expect(execute).toHaveBeenCalledTimes(10);
  });
});

describe('PostgresPortfolioActivityEventSink.recordElementDeleted', () => {
  it('inserts a metadata-only activity row carrying the hash, never the content', async () => {
    let inserted: { table?: unknown; row?: Record<string, unknown> } = {};
    const db = {
      insert: (table: unknown) => ({
        values: (row: Record<string, unknown>) => {
          inserted = { table, row };
          return Promise.resolve();
        },
      }),
    };
    const sink = new PostgresPortfolioActivityEventSink(db as unknown as DatabaseInstance);

    await sink.recordElementDeleted({
      type: 'console.portfolio.element.deleted.v1',
      userId: USER_ID,
      consoleSessionId: 'a'.repeat(64),
      elementType: 'skills',
      canonicalName: 'review-helper',
      contentHash: CONTENT_HASH,
      correlationId: CORRELATION_ID,
      occurredAt: NOW,
    });

    expect(inserted.table).toBe(sessionActivityEvents);
    expect(inserted.row).toMatchObject({
      userId: USER_ID,
      sessionId: 'a'.repeat(64),
      occurredAt: NOW,
      level: 'info',
      subsystem: 'portfolio',
      event: 'console.portfolio.element.deleted.v1',
      message: `Deleted skills/review-helper (sha256:${CONTENT_HASH})`,
      correlationId: CORRELATION_ID,
      stableErrorCode: null,
    });
    expect(JSON.stringify(inserted.row)).not.toContain('Owner private content');
  });
});
