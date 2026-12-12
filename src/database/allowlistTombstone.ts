import { createHmac, randomBytes } from 'node:crypto';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { decodeAuditHmacDbKey } from '../security/auditHmacKey.js';
import type { DrizzleTx } from './db-utils.js';
import { accountAllowlistEntries, auditHmacKeys, type AuthAllowlistKind } from './schema/index.js';

const KEY_ID = 'allowlist-deny-v1';
const PREFIX = 'hmac-sha256:v1:';
const DIGEST_PATTERN = `^${PREFIX}[a-f0-9]{64}$`;

/**
 * Use a dedicated, retained key in the RLS-protected audit key store. It must
 * never become the active audit signer. Audit rotation cannot re-key a deny
 * because the original identifier is gone. Use the caller's system transaction
 * so first creation commits atomically with the first deny.
 */
export async function allowlistTombstoneKeyWithTx(tx: DrizzleTx, create = false): Promise<Buffer | null> {
  const read = async () => {
    const [row] = await tx.select({ secret: auditHmacKeys.secret }).from(auditHmacKeys)
      .where(eq(auditHmacKeys.kid, KEY_ID)).limit(1);
    return row ? decodeAuditHmacDbKey(KEY_ID, row.secret).key : null;
  };
  const existing = await read();
  if (existing) return existing;

  // Never silently replace a lost key and allow banned identities back in.
  const [deny] = await tx.select({ id: accountAllowlistEntries.id }).from(accountAllowlistEntries)
    .where(and(
      isNotNull(accountAllowlistEntries.revokedAt),
      sql`${accountAllowlistEntries.normalizedValue} ~ ${DIGEST_PATTERN}`,
    )).limit(1);
  if (!deny) {
    if (!create) return null;
    await tx.insert(auditHmacKeys).values({
      kid: KEY_ID, secret: randomBytes(32).toString('base64'), active: false,
    }).onConflictDoNothing();
  }
  // A concurrent first deletion may have committed between our reads.
  const key = await read();
  if (!key) throw new Error('Allowlist deny key missing for existing tombstones');
  return key;
}

export function tombstoneDigest(key: Buffer, kind: AuthAllowlistKind, normalizedIdentifier: string): string {
  const digest = createHmac('sha256', key)
    .update(KEY_ID).update('\0').update(kind).update('\0').update(normalizedIdentifier)
    .digest('hex');
  return PREFIX + digest;
}
