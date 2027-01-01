import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { visitSequentially } from '../utils/visitSequentially.js';
import type { DrizzleTx } from './db-utils.js';

/** Acquire the entire set before row locks. Inserts have no existing row to lock. */
export async function lockHookPolicyScopes(
  tx: DrizzleTx, userId: string, sessionIds: readonly string[], hostPlatform?: string,
): Promise<void> {
  const key = (kind: 'session' | 'host', value: string) => createHash('sha256')
    .update(JSON.stringify(['dollhouse:hook-policy', userId.toLowerCase(), kind, value]))
    .digest().readBigInt64BE();
  const keys = new Set(sessionIds.map(id => key('session', id)));
  if (hostPlatform) keys.add(key('host', hostPlatform));
  // PostgreSQL takes signed bigint keys. Sort the hashes, including the host,
  // so overlapping unions and agent transfers always wait in the same order.
  const ordered = [...keys].sort((a, b) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
  await visitSequentially(ordered.values(), async id => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${id.toString()}::bigint)`);
  });
}
