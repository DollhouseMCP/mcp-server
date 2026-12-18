/**
 * PostgresSigningKeyStore
 *
 * Database-backed `ISigningKeyStore` using Drizzle against the
 * `auth_signing_keys` table (migration 0015). Operations run inside
 * `withSystemContext` — signing keys are AS-internal, paired with
 * `auth_kv`. Migration 0073 forces RLS on the signing table.
 *
 * Atomicity:
 *   - `rotate()` runs UPDATE-then-INSERT inside a single transaction.
 *     The partial unique index `(kind) WHERE active = TRUE` enforces
 *     the "at most one active per kind" invariant even if two writers
 *     race; the second one's INSERT fails with a constraint violation.
 *
 * @module storage/signingKeys/PostgresSigningKeyStore
 */

import { and, eq, lt, desc, sql } from 'drizzle-orm';

import { databaseSecrets, requireEnvelope, type DatabaseSecrets } from '../../security/keys/databaseSecrets.js';
import type { DrizzleTx } from '../../database/db-utils.js';
import { isUniqueViolation } from '../../database/db-utils.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { withSystemContext } from '../../database/admin.js';
import { authSigningKeys } from '../../database/schema/index.js';
import type {
  ISigningKeyStore,
  SigningKey,
  SigningKeyKind,
  SigningKeyWrite,
} from './ISigningKeyStore.js';

export interface PostgresSigningKeyStoreOptions {
  db: DatabaseInstance;
  secrets?: DatabaseSecrets;
}

interface AuthSigningKeyRow {
  kid: string;
  kind: string;
  payload: unknown;
  formatVersion: number;
  active: boolean;
  createdAt: Date;
  rotatedAt: Date | null;
  retiredAt: Date | null;
}

export class PostgresSigningKeyStore implements ISigningKeyStore {
  readonly backend = 'postgres';
  private readonly db: DatabaseInstance;
  private readonly secrets: DatabaseSecrets;

  constructor(options: PostgresSigningKeyStoreOptions) {
    this.db = options.db;
    this.secrets = options.secrets ?? databaseSecrets();
  }

  async getActive(kind: SigningKeyKind): Promise<SigningKey | null> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx
        .select()
        .from(authSigningKeys)
        .where(and(eq(authSigningKeys.kind, kind), eq(authSigningKeys.active, true)))
        .limit(1),
    );
    const row = rows.at(0);
    return row ? rowToKey(row, this.secrets) : null;
  }

  async getByKid(kid: string): Promise<SigningKey | null> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx.select().from(authSigningKeys).where(eq(authSigningKeys.kid, kid)).limit(1),
    );
    const row = rows.at(0);
    return row ? rowToKey(row, this.secrets) : null;
  }

  async listByKind(kind: SigningKeyKind): Promise<SigningKey[]> {
    const rows = await withSystemContext(this.db, (tx) =>
      tx
        .select()
        .from(authSigningKeys)
        .where(eq(authSigningKeys.kind, kind))
        .orderBy(desc(authSigningKeys.createdAt)),
    );
    return rows.map(row => rowToKey(row, this.secrets));
  }

  async rotate(write: SigningKeyWrite): Promise<SigningKey> {
    const now = new Date();
    return withSystemContext(this.db, async (tx) => {
      // Mark any existing active row of this kind as inactive.
      await tx
        .update(authSigningKeys)
        .set({ active: false, rotatedAt: now })
        .where(and(eq(authSigningKeys.kind, write.kind), eq(authSigningKeys.active, true)));

      // Insert the new active row. The partial unique index on
      // (kind) WHERE active=TRUE catches races: if another transaction
      // beat us, the INSERT fails and the caller sees a constraint
      // violation rather than two active rows.
      return this.insertActive(tx, write, now);
    });
  }

  async rotateAndRetirePrior(write: SigningKeyWrite): Promise<SigningKey> {
    const now = new Date();
    return withSystemContext(this.db, async (tx) => {
      await tx
        .update(authSigningKeys)
        .set({
          active: false,
          rotatedAt: sql`COALESCE(
            ${authSigningKeys.rotatedAt},
            ${sql.param(now, authSigningKeys.rotatedAt)}
          )`,
          retiredAt: now,
        })
        .where(eq(authSigningKeys.kind, write.kind));

      return this.insertActive(tx, write, now);
    });
  }

  private async insertActive(tx: DrizzleTx, write: SigningKeyWrite, createdAt: Date): Promise<SigningKey> {
    const encoded = encodeSigningPayload(write, this.secrets);
    const [inserted] = await tx.insert(authSigningKeys).values({
      kid: write.kid, kind: write.kind, ...encoded, active: true, createdAt,
    }).returning().catch((error: unknown) => {
      // Drizzle includes bound parameters in its exception, including v1 plaintext.
      if (isUniqueViolation(error)) throw new Error('Signing kid or active kind already exists');
      throw new Error('Signing key insert failed');
    });
    return rowToKey(inserted, this.secrets);
  }

  async pruneRotatedBefore(beforeEpochMs: number): Promise<number> {
    const result = await withSystemContext(this.db, (tx) =>
      tx
        .delete(authSigningKeys)
        .where(
          and(
            eq(authSigningKeys.active, false),
            lt(authSigningKeys.rotatedAt, new Date(beforeEpochMs)),
          ),
        )
        .returning({ kid: authSigningKeys.kid }),
    );
    return result.length;
  }

  async retire(kid: string, retiredAt: number = Date.now()): Promise<SigningKey | null> {
    const retiredDate = new Date(retiredAt);
    return withSystemContext(this.db, async tx => {
      const [row] = await tx.update(authSigningKeys)
        .set({ active: false, rotatedAt: retiredDate, retiredAt: retiredDate })
        .where(eq(authSigningKeys.kid, kid)).returning();
      return row ? rowToKey(row, this.secrets) : null;
    });
  }

  async delete(kid: string, options: { readonly force?: boolean } = {}): Promise<boolean> {
    return withSystemContext(this.db, async (tx) => {
      const rows = await tx.select().from(authSigningKeys).where(eq(authSigningKeys.kid, kid)).limit(1);
      const row = rows.at(0);
      if (!row) return false;
      if (!options.force && (row.active || !row.retiredAt)) return false;
      const deleted = await tx.delete(authSigningKeys).where(eq(authSigningKeys.kid, kid)).returning({ kid: authSigningKeys.kid });
      return deleted.length > 0;
    });
  }
}

export function rowToKey(row: AuthSigningKeyRow, secrets: DatabaseSecrets): SigningKey {
  const kind = signingKind(row.kind);
  return {
    kid: row.kid,
    kind,
    payload: decodeSigningPayload(row, kind, secrets),
    active: row.active,
    createdAt: row.createdAt.getTime(),
    rotatedAt: row.rotatedAt ? row.rotatedAt.getTime() : undefined,
    retiredAt: row.retiredAt ? row.retiredAt.getTime() : undefined,
  };
}

function signingKind(kind: string): SigningKeyKind {
  if (kind === 'jwks' || kind === 'cookie' || kind === 'invite') return kind;
  throw new Error('Invalid signing key kind');
}

function objectPayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid signing payload');
  return value as Record<string, unknown>;
}

function validateHmac(kind: 'cookie' | 'invite', secret: unknown) {
  if (typeof secret !== 'string' || secret.length > 65536) throw new Error('Invalid signing key material');
  const bytes = Buffer.from(secret, 'base64');
  try {
    const minimum = kind === 'cookie' ? 32 : 16;
    if (bytes.length < minimum || bytes.toString('base64') !== secret) throw new Error('Invalid signing key material');
  } finally {
    bytes.fill(0);
  }
}

function validatePayload(kind: SigningKeyKind, value: unknown) {
  const payload = objectPayload(value);
  if ('envelopeV2' in payload) throw new Error('Invalid signing payload');
  if (kind === 'jwks') {
    const jwk = objectPayload(payload.privateKey ?? payload);
    if (typeof jwk.d !== 'string' || !jwk.d || !jwk.x || !jwk.y) throw new Error('Invalid signing key material');
    if (payload.privateKey && (!payload.kid || !payload.publicKey)) throw new Error('Incomplete signing key pair');
  } else {
    validateHmac(kind, payload.secret);
  }
  return payload;
}

export function encodeSigningPayload(write: SigningKeyWrite, secrets: DatabaseSecrets) {
  const kind = signingKind(write.kind);
  const payload = validatePayload(kind, write.payload);
  if (secrets.writeFormat === 1) return { formatVersion: 1, payload };
  const bytes = Buffer.from(JSON.stringify(payload));
  try {
    const envelopeV2 = secrets.envelope.seal({ table: 'auth_signing_keys', kind, kid: write.kid }, bytes);
    return { formatVersion: 2, payload: { envelopeV2 } };
  } finally {
    bytes.fill(0);
  }
}

function decodeSigningPayload(row: AuthSigningKeyRow, kind: SigningKeyKind, secrets: DatabaseSecrets) {
  const payload = objectPayload(row.payload);
  if (row.formatVersion === 1) return validatePayload(kind, payload);
  if (row.formatVersion !== 2 || Object.keys(payload).length !== 1 || typeof payload.envelopeV2 !== 'string') {
    throw new Error('Invalid signing key envelope');
  }
  const bytes = requireEnvelope(secrets).open({ table: 'auth_signing_keys', kind, kid: row.kid }, payload.envelopeV2);
  try {
    return validatePayload(kind, JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new Error('Invalid encrypted signing payload');
  } finally {
    bytes.fill(0);
  }
}
