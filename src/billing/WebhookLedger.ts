import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import { withSystemContext } from '../database/admin.js';
import type { DrizzleTx } from '../database/db-utils.js';

/** #3380 verifies raw-body signatures and re-fetches Stripe objects outside the DB
 * transaction, then calls this with an idempotent DB-only apply callback. A failure
 * rolls back both the claim and writes so delivery can be retried. Never pass raw
 * webhook bodies or exception messages to the metadata ledger.
 */
export async function applyBillingEvent(db: DatabaseInstance, event: { id: string; type: string }, apply: (tx: DrizzleTx) => Promise<'processed' | 'ignored'>): Promise<'duplicate' | 'processed' | 'ignored'> {
  if (!/^evt_[A-Za-z0-9]{1,200}$/.test(event.id) || !/^[a-z_.]{1,100}$/.test(event.type)) throw new Error('Invalid billing event identity');
  return withSystemContext(db, async tx => {
    const claimed = await tx.execute(sql`INSERT INTO billing_webhook_events(stripe_event_id,event_type,status) VALUES(${event.id},${event.type},'received') ON CONFLICT DO NOTHING RETURNING stripe_event_id`);
    if (!claimed.length) return 'duplicate';
    const outcome = await apply(tx);
    await tx.execute(sql`UPDATE billing_webhook_events SET status=${outcome},processed_at=NOW() WHERE stripe_event_id=${event.id}`);
    return outcome;
  });
}
