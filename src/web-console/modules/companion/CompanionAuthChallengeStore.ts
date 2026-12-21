import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { withSystemContext } from '../../../database/admin.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import type { DrizzleTx } from '../../../database/db-utils.js';
import { withUserContext } from '../../../database/rls.js';
import { companionAuthChallenges as challenges, companionPushDevices as devices } from '../../../database/schema/companion.js';
import { users } from '../../../database/schema/users.js';

export type Challenge = typeof challenges.$inferSelect;
export type Resolution = Pick<Challenge, 'approvedByDeviceId' | 'approvedByKeyId' | 'confirmationMethod'
  | 'idempotencyKey' | 'reportUnrecognized'> & { status: 'approved' | 'denied' };

export interface MobileTransaction {
  challenge: Challenge | undefined;
  signingKey(deviceId: string, keyId: string): Promise<unknown>;
  resolve(fields: Resolution): Promise<boolean>;
}

async function mobileRow(tx: DrizzleTx, userId: string, id: string, lock: boolean) {
  await tx.execute(sql`SELECT set_config('app.companion_qr_id', ${id}, true)`);
  const query = tx.select().from(challenges).where(and(eq(challenges.challengeId, id),
    or(eq(challenges.userId, userId), and(isNull(challenges.userId), eq(challenges.kind, 'qr_login')))));
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

export class CompanionAuthChallengeStore {
  constructor(private readonly db: DatabaseInstance, private readonly system: DatabaseInstance) {}

  // Only creation and exchange of anonymous QR challenges need the system role.
  async insert(row: Challenge): Promise<void> {
    const write = (tx: DrizzleTx) => tx.insert(challenges).values(row);
    if (row.kind === 'qr_login') await withSystemContext(this.system, write);
    else if (row.userId) await withUserContext(this.db, row.userId, write);
    else throw new Error('Push MFA requires an owner');
  }

  inspect(userId: string, id: string): Promise<Challenge | undefined> {
    return withUserContext(this.db, userId, tx => mobileRow(tx, userId, id, false));
  }

  async decide<T>(userId: string, id: string, fn: (tx: MobileTransaction) => Promise<T>): Promise<T> {
    return withUserContext(this.db, userId, async tx => {
      const challenge = await mobileRow(tx, userId, id, true);
      return fn({
        challenge,
        // Hold the key through commit so rotation and revocation serialize with decisions.
        async signingKey(deviceId, keyId) {
          const [row] = await tx.select({ key: devices.deviceSigningPublicKey }).from(devices).where(and(
            eq(devices.userId, userId), eq(devices.id, deviceId), eq(devices.deviceSigningKeyId, keyId),
            isNull(devices.revokedAt))).for('share');
          return row?.key;
        },
        async resolve(fields) {
          const rows = await tx.update(challenges).set({ ...fields, userId, resolvedAt: sql`clock_timestamp()` })
            .where(and(eq(challenges.challengeId, id), eq(challenges.status, 'pending'),
              gt(challenges.expiresAt, sql`clock_timestamp()`))).returning({ id: challenges.challengeId });
          return rows.length === 1;
        },
      });
    });
  }

  async consumePush(userId: string, id: string, origin: string): Promise<boolean> {
    const rows = await withUserContext(this.db, userId, tx => tx.update(challenges).set({ status: 'consumed' })
      .where(and(eq(challenges.userId, userId), eq(challenges.challengeId, id), eq(challenges.origin, origin),
        eq(challenges.kind, 'push_mfa'), eq(challenges.status, 'approved'),
        gt(challenges.expiresAt, sql`clock_timestamp()`))).returning({ id: challenges.challengeId }));
    return rows.length === 1;
  }

  async findQr(id: string): Promise<Challenge | undefined> {
    return withSystemContext(this.system, async tx => {
      const [row] = await tx.select().from(challenges).where(and(
        eq(challenges.challengeId, id), eq(challenges.kind, 'qr_login')));
      return row;
    });
  }

  async consumeQr(id: string, hash: string): Promise<string | undefined> {
    return withSystemContext(this.system, async tx => {
      const [row] = await tx.update(challenges).set({ status: 'consumed' }).from(users).where(and(
        eq(challenges.challengeId, id), eq(challenges.kind, 'qr_login'), eq(challenges.pollTokenHash, hash),
        eq(challenges.status, 'approved'), gt(challenges.expiresAt, sql`clock_timestamp()`),
        eq(challenges.userId, users.id), eq(users.activationState, 'active'), isNull(users.disabledAt),
        isNull(users.deletedAt))).returning({ userId: challenges.userId });
      return row?.userId ?? undefined;
    });
  }
}

export type ChallengeStore = Pick<CompanionAuthChallengeStore,
  'insert' | 'inspect' | 'decide' | 'findQr' | 'consumeQr' | 'consumePush'>;

const GRACE_MS = 60 * 60 * 1000;
const BATCH_SIZE = 500;
const MAX_BATCHES = 10;

/** Expiry is time-based even when a challenge never left the pending state. */
export class CompanionChallengeRetentionStore {
  constructor(private readonly system: DatabaseInstance) {}

  async sweepExpired(before = new Date()): Promise<number> {
    const cutoff = new Date(before.getTime() - GRACE_MS).toISOString();
    let removed = 0;
    // Include anonymous QR rows and all owners. Commit each batch separately
    // and skip rows locked by another replica or an account deletion.
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const result = await withSystemContext(this.system, tx => tx.execute(sql`
        WITH expired AS (
          SELECT challenge_id FROM ${challenges}
          WHERE expires_at < ${cutoff}::timestamptz
          ORDER BY expires_at
          LIMIT ${BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM ${challenges} AS target
        USING expired WHERE target.challenge_id = expired.challenge_id
      `));
      removed += result.count;
      if (result.count < BATCH_SIZE) break;
    }
    return removed;
  }
}
