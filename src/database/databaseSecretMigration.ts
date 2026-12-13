import { and, eq, gt, sql } from 'drizzle-orm';
import { withSystemContext } from './admin.js';
import type { DatabaseInstance } from './connection.js';
import { withUserContext, withUserRead } from './rls.js';
import { auditHmacKeys, authSigningKeys, userOauthTokens, users } from './schema/index.js';
import { AUDIT_ENVELOPE_PREFIX, decodeAuditHmacDbKey, encodeAuditHmacDbKey } from '../security/auditHmacKey.js';
import type { DatabaseSecretEnvelope } from '../security/keys/DatabaseSecretEnvelope.js';
import type { MasterKeyProvider } from '../security/keys/MasterKeyProvider.js';
import { openToken, sealToken } from '../security/tokenStores/DatabaseTokenStore.js';
import { encodeSigningPayload, rowToKey } from '../storage/signingKeys/PostgresSigningKeyStore.js';

interface Connections {
  system: DatabaseInstance;
  app: DatabaseInstance;
}
interface Keys {
  envelope: DatabaseSecretEnvelope;
  master: MasterKeyProvider;
}
interface Snapshot {
  id: string;
  format: number;
  revision: string;
}

const PAGE_SIZE = 100;
const revision = sql<string>`xmin::text`;
const unchanged = (item: Snapshot) => sql`xmin::text = ${item.revision}`;

function counts() {
  return { v1: 0, v2: 0, updated: 0, verified: 0, conflicts: 0 };
}
type Counts = ReturnType<typeof counts>;
type Outcome = 'updated' | 'verified' | 'conflicts';

async function visit(
  counters: Counts, item: Snapshot, keys: Keys | undefined, migrate: (keys: Keys) => Promise<Outcome>,
) {
  if (item.format === 1) counters.v1++;
  else if (item.format === 2) counters.v2++;
  else throw new Error('Unknown database secret format');
  if (keys) counters[await migrate(keys)]++;
}

function compare(original: Buffer, decrypted: Buffer) {
  try {
    if (!original.equals(decrypted)) throw new Error('Database secret verification failed');
  } finally {
    decrypted.fill(0);
  }
}

async function migrateSigning(db: DatabaseInstance, item: Snapshot, keys: Keys): Promise<Outcome> {
  const secrets = { writeFormat: 2, envelope: keys.envelope } as const;
  const match = and(eq(authSigningKeys.kid, item.id), unchanged(item));
  return withSystemContext(db, async tx => {
    const [row] = await tx.select().from(authSigningKeys).where(match).for('update');
    if (!row) return 'conflicts';
    const key = rowToKey(row, secrets);
    if (row.formatVersion === 2 && keys.envelope.usesActiveKey((row.payload as { envelopeV2: string }).envelopeV2)) {
      return 'verified';
    }
    const next = encodeSigningPayload(key, secrets);
    const original = Buffer.from(JSON.stringify(key.payload));
    try {
      const verified = rowToKey({ ...row, ...next }, secrets);
      compare(original, Buffer.from(JSON.stringify(verified.payload)));
    } finally {
      original.fill(0);
    }
    const changed = await tx.update(authSigningKeys).set(next).where(match).returning({ id: authSigningKeys.kid });
    return changed.length === 1 ? 'updated' : 'conflicts';
  });
}

async function migrateAudit(db: DatabaseInstance, item: Snapshot, keys: Keys): Promise<Outcome> {
  const secrets = { writeFormat: 2, envelope: keys.envelope } as const;
  const match = and(eq(auditHmacKeys.kid, item.id), unchanged(item));
  return withSystemContext(db, async tx => {
    const [row] = await tx.select().from(auditHmacKeys).where(match).for('update');
    if (!row) return 'conflicts';
    const { key } = decodeAuditHmacDbKey(row.kid, row.secret, row.formatVersion, secrets);
    try {
      if (row.formatVersion === 2 && keys.envelope.usesActiveKey(row.secret.slice(AUDIT_ENVELOPE_PREFIX.length))) {
        return 'verified';
      }
      const next = encodeAuditHmacDbKey(row.kid, key, secrets);
      compare(key, decodeAuditHmacDbKey(row.kid, next.secret, next.formatVersion, secrets).key);
      const changed = await tx.update(auditHmacKeys).set(next).where(match).returning({ id: auditHmacKeys.kid });
      return changed.length === 1 ? 'updated' : 'conflicts';
    } finally {
      key.fill(0);
    }
  });
}

async function currentMasterVersion(provider: MasterKeyProvider): Promise<number> {
  const current = await provider.getCurrentKey();
  try {
    return current.version;
  } finally {
    current.key.fill(0);
  }
}

async function migrateToken(db: DatabaseInstance, item: Snapshot, keys: Keys): Promise<Outcome> {
  const match = and(eq(userOauthTokens.userId, item.id), unchanged(item));
  return withUserContext(db, item.id, async tx => {
    const [row] = await tx.select().from(userOauthTokens).where(match).for('update');
    if (!row) return 'conflicts';
    const bytes = await openToken(item.id, row, keys.master);
    try {
      if (row.formatVersion === 2 && row.keyVersion === await currentMasterVersion(keys.master)) return 'verified';
      const next = await sealToken(item.id, bytes, keys.master, 2);
      compare(bytes, await openToken(item.id, next, keys.master));
      const changed = await tx.update(userOauthTokens).set(next).where(match).returning({ id: userOauthTokens.userId });
      return changed.length === 1 ? 'updated' : 'conflicts';
    } finally {
      bytes.fill(0);
    }
  });
}

async function pages<T extends { id: string }>(
  read: (after?: string) => Promise<T[]>, consume: (item: T) => Promise<void>, after?: string,
): Promise<void> {
  const rows = await read(after);
  // Chain just one page. A failed row stops the scan before any later transaction starts.
  let pending = Promise.resolve();
  for (const row of rows) pending = pending.then(() => consume(row));
  await pending;

  const last = rows.at(-1);
  if (last && rows.length === PAGE_SIZE) return pages(read, consume, last.id);
}

/** Absence of keys selects inventory only. Every committed row is independently resumable. */
export async function migrateDatabaseSecrets({ system, app }: Connections, keys?: Keys) {
  const result = { signing: counts(), audit: counts(), tokens: counts() };
  const migrateSystemTable = (table: typeof authSigningKeys | typeof auditHmacKeys) => {
    const signing = table === authSigningKeys;
    const migrate = signing ? migrateSigning : migrateAudit;
    const counters = signing ? result.signing : result.audit;
    return pages<Snapshot>(after => withSystemContext(system, tx =>
      tx.select({ id: table.kid, format: table.formatVersion, revision }).from(table)
        .where(after === undefined ? undefined : gt(table.kid, after)).orderBy(table.kid).limit(PAGE_SIZE)),
    item => visit(counters, item, keys, active => migrate(system, item, active)));
  };
  await migrateSystemTable(authSigningKeys);
  await migrateSystemTable(auditHmacKeys);

  // Enumerate principals only. Even inventory of token rows runs under owner RLS.
  await pages(after => withSystemContext(system, tx =>
    tx.select({ id: users.id }).from(users).where(after ? gt(users.id, after) : undefined)
      .orderBy(users.id).limit(PAGE_SIZE)), async ({ id }) => {
    const [item] = await withUserRead(app, id, tx =>
      tx.select({ id: userOauthTokens.userId, format: userOauthTokens.formatVersion, revision })
        .from(userOauthTokens).where(eq(userOauthTokens.userId, id)));
    if (item) await visit(result.tokens, item, keys, active => migrateToken(app, item, active));
  });
  return result;
}
