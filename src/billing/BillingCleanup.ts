import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DatabaseInstance } from '../database/connection.js';
import { withSystemContext } from '../database/admin.js';

/** Implement in the Stripe integration, using the supplied idempotency key for
 * every cancellation/deletion. Already-absent Stripe resources count as success.
 */
export interface StripeCleanup {
  cancelAndDelete(input: { customerId: string; subscriptionIds: string[]; idempotencyKey: string }): Promise<void>;
}
export class BillingCleanup {
  constructor(private readonly db: DatabaseInstance, private readonly stripe: StripeCleanup) {}
  async runOne(now = new Date()): Promise<'empty' | 'completed' | 'retry' | 'expired'> {
    const lease = randomUUID();
    const rows = await withSystemContext(this.db, tx => tx.execute(sql`
      UPDATE billing_cleanup_jobs SET lease_id=${lease}::uuid,lease_until=${new Date(now.getTime()+300_000).toISOString()}::timestamptz,attempts=attempts+1
      WHERE id=(SELECT id FROM billing_cleanup_jobs WHERE available_at<=${now.toISOString()}::timestamptz
      AND (lease_until IS NULL OR lease_until<=${now.toISOString()}::timestamptz) ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id,stripe_customer_id,stripe_subscription_ids,attempts,expires_at`));
    const job = rows[0];
    if (!job) return 'empty';
    if (new Date(String(job.expires_at)) <= now) {
      // Do not silently discard uncompleted cancellation. An expired lease job is
      // retained for operator escalation; the service must alert on this outcome.
      await withSystemContext(this.db, tx => tx.execute(sql`UPDATE billing_cleanup_jobs SET available_at='infinity'::timestamptz,lease_until=NULL,lease_id=NULL WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid`));
      return 'expired';
    }
    try {
      // Claim transaction is committed. A crash after the remote call is safe:
      // another worker reuses this stable external idempotency key after expiry.
      await this.stripe.cancelAndDelete({ customerId: String(job.stripe_customer_id),
        subscriptionIds: job.stripe_subscription_ids as string[], idempotencyKey: `billing-delete:${job.id}` });
    } catch {
      const delay = Math.min(86_400_000, 60_000 * 2 ** Math.min(10, Number(job.attempts)));
      await withSystemContext(this.db, tx => tx.execute(sql`UPDATE billing_cleanup_jobs SET lease_id=NULL,lease_until=NULL,available_at=${new Date(now.getTime()+delay).toISOString()}::timestamptz WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid`));
      return 'retry';
    }
    const completed = await withSystemContext(this.db, tx => tx.execute(sql`DELETE FROM billing_cleanup_jobs WHERE id=${job.id}::uuid AND lease_id=${lease}::uuid RETURNING id`));
    if (!completed.length) return 'retry';
    return 'completed';
  }
}
