/**
 * ElementStorageUsageReporter — the single source of element storage usage.
 *
 * Quota totals (billing dashboards, usage snapshots) and per-write deltas
 * (element write admission) are measured by the same SQL over the same
 * column, `octet_length(elements.raw_content)`, so the two can never drift.
 * `raw_content` is the exact persisted representation of every element, so
 * no caller needs to re-serialize or estimate payload sizes.
 */

import { and, eq, sql } from 'drizzle-orm';
import type { DrizzleTx } from '../database/db-utils.js';
import { elements } from '../database/schema/elements.js';

export interface ElementStorageUsage {
  readonly elementCount: number;
  readonly storageBytes: number;
}

export interface ElementWriteUsageDelta {
  /** Elements added by the write: `1` for a new row, `0` when replacing one. */
  readonly elementDelta: number;
  /** Net stored bytes added by the write; negative when the write shrinks the row. */
  readonly storageDeltaBytes: number;
}

function toNonNegativeInteger(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error('Element storage usage could not be measured');
  }
  return parsed;
}

/** Total element count and stored bytes for one user, read inside `tx`. */
export async function measureElementStorageUsage(tx: DrizzleTx, userId: string): Promise<ElementStorageUsage> {
  const [row] = await tx
    .select({
      elementCount: sql<number>`COUNT(*)::bigint`,
      storageBytes: sql<number>`COALESCE(SUM(octet_length(${elements.rawContent})), 0)::bigint`,
    })
    .from(elements)
    .where(eq(elements.userId, userId));
  return {
    elementCount: toNonNegativeInteger(row?.elementCount),
    storageBytes: toNonNegativeInteger(row?.storageBytes),
  };
}

export interface ElementWriteDeltaTarget {
  readonly userId: string;
  readonly elementType: string;
  readonly elementName: string;
  /** Existing row UUID when the write replaces a specific row by ID (for example, a name-changing head replacement). */
  readonly existingElementId?: string;
}

/**
 * Usage delta of writing `incomingBytes` to one element identity: compares the
 * incoming size with whatever the row currently stores, read inside `tx`.
 */
export async function measureElementWriteDelta(
  tx: DrizzleTx,
  target: ElementWriteDeltaTarget,
  incomingBytes: number,
): Promise<ElementWriteUsageDelta> {
  const identityMatch = target.existingElementId === undefined
    ? eq(elements.name, target.elementName)
    : eq(elements.id, target.existingElementId);
  const [row] = await tx
    .select({ existingBytes: sql<number>`octet_length(${elements.rawContent})::bigint` })
    .from(elements)
    .where(and(
      eq(elements.userId, target.userId),
      eq(elements.elementType, target.elementType),
      identityMatch,
    ));
  if (!row) {
    return { elementDelta: 1, storageDeltaBytes: incomingBytes };
  }
  return { elementDelta: 0, storageDeltaBytes: incomingBytes - toNonNegativeInteger(row.existingBytes) };
}
