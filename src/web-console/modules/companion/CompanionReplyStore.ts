import { and, asc, count, desc, eq, gt, lte, sql } from 'drizzle-orm';
import { withSystemContext } from '../../../database/admin.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withUserContext } from '../../../database/rls.js';
import { companionAlertReplies as replies } from '../../../database/schema/companion.js';
import type { EncryptedReplyEnvelope } from './PushEncryption.js';

const MAX_QUEUED = 200;

export interface ReplyStatus {
  reply_id: string;
  alert_id: string;
  status: 'queued' | 'acked';
  created_at: Date;
  acked_at: Date | null;
}

type Submission = (ReplyStatus & { accepted: true; deduplicated: boolean })
  | { code: 'reply_conflict' | 'reply_queue_full' };
type PendingReply = EncryptedReplyEnvelope & { alert_id: string; created_at: Date };
type Acknowledgement = { acked: true; already_acked: boolean; reply_id: string; acked_at: Date };

export interface CompanionReplyStore {
  submit(userId: string, alertId: string, input: EncryptedReplyEnvelope): Promise<Submission>;
  listForAlert(userId: string, alertId: string, limit?: number): Promise<ReplyStatus[]>;
  listPendingForProducer(userId: string, sourceScope: string, limit?: number): Promise<PendingReply[]>;
  ack(userId: string, sourceScope: string, replyId: string): Promise<Acknowledgement | null>;
}

const metadata = {
  reply_id: replies.replyId, alert_id: replies.alertId, status: replies.status,
  created_at: replies.createdAt, acked_at: replies.ackedAt,
};

function producerFilter(userId: string, sourceScope: string) {
  return and(eq(replies.userId, userId), gt(replies.expiresAt, sql`now()`),
    sourceScope === 'generic' ? undefined : sql`${replies.source} = ${sourceScope}`);
}

export class PostgresCompanionReplyStore implements CompanionReplyStore {
  constructor(private readonly db: DatabaseInstance) {}

  submit(userId: string, alertId: string, input: EncryptedReplyEnvelope): Promise<Submission> {
    return withUserContext(this.db, userId, async tx => {
      // Serialize the retry check and quota reservation across replicas, including an empty mailbox.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('companion-replies:' || ${userId}::uuid::text, 0))`);
      const owner = eq(replies.userId, userId);
      await tx.delete(replies).where(and(owner, lte(replies.expiresAt, sql`now()`)));
      const [previous] = await tx.select({ ...metadata, source: replies.source, keyId: replies.keyId })
        .from(replies).where(and(owner, eq(replies.replyId, input.reply_id)));
      if (previous) {
        const { source, keyId, ...row } = previous;
        if (row.alert_id !== alertId || source !== input.source || keyId !== input.key_id) {
          return { code: 'reply_conflict' };
        }
        return { accepted: true, deduplicated: true, ...row };
      }
      const [queue] = await tx.select({ size: count() }).from(replies).where(and(owner, eq(replies.status, 'queued')));
      if (queue.size >= MAX_QUEUED) return { code: 'reply_queue_full' };

      const { reply_id: replyId, key_id: keyId, source, alg, epk, nonce, ct } = input;
      const [row] = await tx.insert(replies).values({
        userId, alertId, replyId, keyId, source, alg, epk, nonce, ct, expiresAt: sql`now() + interval '24 hours'`,
      }).onConflictDoNothing().returning(metadata);
      // A globally unique UUID can collide with an invisible row. Never read another owner's receipt.
      return row ? { accepted: true, deduplicated: false, ...row } : { code: 'reply_conflict' };
    });
  }

  listForAlert(userId: string, alertId: string, limit = 50) {
    return withUserContext(this.db, userId, tx => tx.select(metadata).from(replies).where(and(
      eq(replies.userId, userId), eq(replies.alertId, alertId), gt(replies.expiresAt, sql`now()`),
    )).orderBy(desc(replies.createdAt), desc(replies.replyId)).limit(limit));
  }

  listPendingForProducer(userId: string, sourceScope: string, limit = 20) {
    return withUserContext(this.db, userId, tx => tx.select({
      reply_id: replies.replyId, alert_id: replies.alertId, source: replies.source, key_id: replies.keyId,
      alg: sql<EncryptedReplyEnvelope['alg']>`${replies.alg}`,
      // The envelope check guarantees all three fields on queued rows.
      epk: sql<string>`${replies.epk}`, nonce: sql<string>`${replies.nonce}`, ct: sql<string>`${replies.ct}`,
      created_at: replies.createdAt,
    }).from(replies).where(and(producerFilter(userId, sourceScope), eq(replies.status, 'queued')))
      .orderBy(asc(replies.createdAt), asc(replies.replyId)).limit(limit));
  }

  ack(userId: string, sourceScope: string, replyId: string): Promise<Acknowledgement | null> {
    return withUserContext(this.db, userId, async tx => {
      const match = and(producerFilter(userId, sourceScope), eq(replies.replyId, replyId));
      // Hold the row through the wipe so concurrent ACKs agree on the first receipt.
      const [row] = await tx.select({ status: replies.status, ackedAt: replies.ackedAt })
        .from(replies).where(match).for('update');
      if (!row) return null;
      if (row.status === 'acked' && row.ackedAt) {
        return { acked: true, already_acked: true, reply_id: replyId, acked_at: row.ackedAt };
      }
      const [updated] = await tx.update(replies).set({
        status: 'acked', ackedAt: sql`coalesce(${replies.ackedAt}, now())`, epk: null, nonce: null, ct: null,
      }).where(match).returning({ ackedAt: replies.ackedAt });
      if (!updated?.ackedAt) return null;
      return { acked: true, already_acked: false, reply_id: replyId, acked_at: updated.ackedAt };
    });
  }
}

/** Sweep inactive mailboxes as well. Only the scheduled cleanup receives the system connection. */
export async function pruneExpired(system: DatabaseInstance, before = new Date()): Promise<number> {
  const batchSize = 500;
  const cutoff = before.toISOString();
  let removed = 0;
  for (let batch = 0; batch < 10; batch++) {
    const result = await withSystemContext(system, tx => tx.execute(sql`
      WITH expired AS (
        SELECT reply_id FROM ${replies} WHERE expires_at <= least(now(), ${cutoff}::timestamptz)
        ORDER BY expires_at LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
      )
      DELETE FROM ${replies} AS target USING expired WHERE target.reply_id = expired.reply_id
    `));
    removed += result.count;
    if (result.count < batchSize) break;
  }
  return removed;
}
