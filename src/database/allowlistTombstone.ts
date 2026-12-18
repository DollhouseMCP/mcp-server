import { createHmac, randomBytes } from 'node:crypto';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { databaseSecrets, type DatabaseSecrets } from '../security/keys/databaseSecrets.js';
import { decodeAuditHmacDbKey, encodeAuditHmacDbKey, DENY_KEY_ID as KEY_ID } from '../security/auditHmacKey.js';
import type { DrizzleTx } from './db-utils.js';
import { accountAllowlistEntries, auditHmacKeys, authKv, type AuthAllowlistKind } from './schema/index.js';

// Subject-only denials are never grants or email aliases. Store them in
// durable auth state outside the OAuth models cleared on a mode change.
const MICROSOFT_DENY_MODEL = 'MicrosoftSubjectDeny';
export const APPLE_DENY_MODEL = 'AppleSubjectDeny';
const SUBJECT_DENIALS = {
  microsoft: { model: MICROSOFT_DENY_MODEL, kind: 'microsoft' },
  apple: { model: APPLE_DENY_MODEL, kind: 'apple_sub' },
} as const;
type SubjectProvider = keyof typeof SUBJECT_DENIALS;

const PREFIX = 'hmac-sha256:v1:';
const DIGEST_PATTERN = `^${PREFIX}[a-f0-9]{64}$`;

/**
 * Use a dedicated, retained key in the RLS-protected audit key store. It must
 * never become the active audit signer. Audit rotation cannot re-key a deny
 * because the original identifier is gone. Use the caller's system transaction
 * so first creation commits atomically with the first deny.
 */
export async function allowlistTombstoneKeyWithTx(tx: DrizzleTx, create = false, options?: DatabaseSecrets): Promise<Buffer | null> {
  const read = async () => {
    const [row] = await tx.select({ secret: auditHmacKeys.secret, format: auditHmacKeys.formatVersion }).from(auditHmacKeys)
      .where(eq(auditHmacKeys.kid, KEY_ID)).limit(1);
    return row ? decodeAuditHmacDbKey(KEY_ID, row.secret, row.format, options ?? databaseSecrets()).key : null;
  };
  const existing = await read();
  if (existing) return existing;

  // Never silently replace a lost key and allow banned identities back in.
  if (!await hasDenyDigests(tx)) {
    if (!create) return null;
    const secrets = options ?? databaseSecrets();
    const candidate = randomBytes(32);
    try {
      await tx.insert(auditHmacKeys).values({
        kid: KEY_ID, ...encodeAuditHmacDbKey(KEY_ID, candidate, secrets), active: false,
      }).onConflictDoNothing();
    } finally {
      candidate.fill(0);
    }
  }
  // A concurrent first deletion may have committed between our reads.
  const key = await read();
  if (!key) throw new Error('Allowlist deny key missing for existing tombstones');
  return key;
}

async function hasDenyDigests(tx: DrizzleTx): Promise<boolean> {
  const [deny] = await tx.select({ id: accountAllowlistEntries.id }).from(accountAllowlistEntries)
    .where(and(
      isNotNull(accountAllowlistEntries.revokedAt),
      sql`${accountAllowlistEntries.normalizedValue} ~ ${DIGEST_PATTERN}`,
    )).limit(1);
  if (deny) return true;
  const rows = await tx.select({ id: authKv.id }).from(authKv)
    .where(inArray(authKv.model, [MICROSOFT_DENY_MODEL, APPLE_DENY_MODEL])).limit(1);
  return rows.length > 0;
}

export function tombstoneDigest(key: Buffer, kind: AuthAllowlistKind | 'microsoft' | 'apple_sub', normalizedIdentifier: string): string {
  const digest = createHmac('sha256', key)
    .update(KEY_ID).update('\0').update(kind).update('\0').update(normalizedIdentifier)
    .digest('hex');
  return PREFIX + digest;
}

/** Both writers and readers hold the existing per-subject transaction lock. */
export async function updateSubjectDenialsWithTx(
  tx: DrizzleTx, provider: SubjectProvider, subs: readonly string[], retain: boolean,
): Promise<void> {
  const subjects = subs.filter(sub => sub.startsWith(`${provider}_`));
  if (!subjects.length) return;
  const key = await allowlistTombstoneKeyWithTx(tx, retain);
  if (!key) return;
  const { model, kind } = SUBJECT_DENIALS[provider];
  const ids = subjects.map(sub => tombstoneDigest(key, kind, sub));
  if (retain) {
    await tx.insert(authKv).values(ids.map(id => ({ model, id, payload: {} }))).onConflictDoNothing();
  } else {
    await tx.delete(authKv).where(and(eq(authKv.model, model), inArray(authKv.id, ids)));
  }
}

export async function subjectDeniedWithTx(tx: DrizzleTx, provider: SubjectProvider, sub: string): Promise<boolean> {
  const key = await allowlistTombstoneKeyWithTx(tx);
  if (!key) return false;
  const { model, kind } = SUBJECT_DENIALS[provider];
  const id = tombstoneDigest(key, kind, sub);
  const rows = await tx.select({ id: authKv.id }).from(authKv)
    .where(and(eq(authKv.model, model), eq(authKv.id, id))).limit(1);
  return rows.length > 0;
}
