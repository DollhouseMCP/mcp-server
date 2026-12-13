import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';

import { keyVersion } from '../../config/databaseSecretKeys.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { withUserContext, withUserRead } from '../../database/rls.js';
import { userOauthTokens } from '../../database/schema/index.js';
import type { MasterKeyProvider } from '../keys/MasterKeyProvider.js';
import type { ITokenStore } from './ITokenStore.js';

const ALGORITHM = 'aes-256-gcm';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TokenRow = Omit<typeof userOauthTokens.$inferSelect, 'createdAt' | 'updatedAt'>;
type Identity = Pick<TokenRow, 'userId' | 'formatVersion' | 'keyVersion'>;
type Layer = { ciphertext: Buffer; iv: Buffer; tag: Buffer };

function owner(id: string): string {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('DatabaseTokenStore: userId must be a UUID');
  return id.toLowerCase();
}

function aad(row: Identity, purpose: 'token' | 'wrap'): Buffer | undefined {
  if (row.formatVersion === 1) return undefined;
  if (row.formatVersion !== 2) throw new Error('Unknown token format');
  return Buffer.from(JSON.stringify(['user_oauth_tokens', 2, owner(row.userId), purpose, keyVersion(row.keyVersion)]));
}

function encrypt(plaintext: Buffer, key: Buffer, context?: Buffer): Layer {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  if (context) cipher.setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag() };
}

function decrypt(layer: Layer, key: Buffer, context?: Buffer): Buffer {
  if (layer.iv.length !== 12 || layer.tag.length !== 16) throw new Error('Invalid token record');
  const decipher = createDecipheriv(ALGORITHM, key, layer.iv, { authTagLength: 16 });
  if (context) decipher.setAAD(context);
  decipher.setAuthTag(layer.tag);
  const bytes = decipher.update(layer.ciphertext);
  try {
    decipher.final();
    return bytes;
  } catch {
    bytes.fill(0);
    throw new Error('Token authentication failed');
  }
}

/** Also used by the offline migrator inside a locked owner transaction. */
export async function sealToken(userId: string, bytes: Buffer, provider: MasterKeyProvider, formatVersion: 1 | 2): Promise<TokenRow> {
  const master = await provider.getCurrentKey();
  const identity = { userId: owner(userId), formatVersion, keyVersion: keyVersion(master.version) };
  const dek = randomBytes(32);
  try {
    const token = encrypt(bytes, dek, aad(identity, 'token'));
    const wrap = encrypt(dek, master.key, aad(identity, 'wrap'));
    return {
      ...identity, tokenCiphertext: token.ciphertext, tokenIv: token.iv, tokenTag: token.tag,
      wrappedDek: wrap.ciphertext, dekIv: wrap.iv, dekTag: wrap.tag,
    };
  } finally {
    dek.fill(0);
  }
}

export async function openToken(userId: string, row: TokenRow, provider: MasterKeyProvider): Promise<Buffer> {
  const identity = { userId: owner(userId), formatVersion: row.formatVersion, keyVersion: keyVersion(row.keyVersion) };
  if (owner(row.userId) !== identity.userId || row.wrappedDek.length !== 32) throw new Error('Invalid token record');
  const master = await provider.getKey(identity.keyVersion);
  if (master.version !== identity.keyVersion) throw new Error('Incorrect master key version');
  const dek = decrypt({ ciphertext: row.wrappedDek, iv: row.dekIv, tag: row.dekTag }, master.key, aad(identity, 'wrap'));
  try {
    return decrypt({ ciphertext: row.tokenCiphertext, iv: row.tokenIv, tag: row.tokenTag }, dek, aad(identity, 'token'));
  } finally {
    dek.fill(0);
  }
}

export class DatabaseTokenStore implements ITokenStore {
  constructor(
    private readonly db: DatabaseInstance,
    private readonly masterKeyProvider: MasterKeyProvider,
    private readonly writeFormat: 1 | 2 = 2,
  ) {}

  async storeToken(userId: string, token: string): Promise<void> {
    const id = owner(userId);
    const bytes = Buffer.from(token);
    try {
      const row = await sealToken(id, bytes, this.masterKeyProvider, this.writeFormat);
      const values = { ...row, updatedAt: new Date() };
      await withUserContext(this.db, id, async (tx) => {
        await tx.insert(userOauthTokens).values(values)
          .onConflictDoUpdate({ target: userOauthTokens.userId, set: values });
      });
    } finally {
      bytes.fill(0);
    }
  }

  async retrieveToken(userId: string): Promise<string | null> {
    const id = owner(userId);
    const [row] = await withUserRead(this.db, id, (tx) =>
      tx.select().from(userOauthTokens).where(eq(userOauthTokens.userId, id)).limit(1),
    );
    if (!row) return null;
    const bytes = await openToken(id, row, this.masterKeyProvider);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }

  async deleteToken(userId: string): Promise<void> {
    const id = owner(userId);
    await withUserContext(this.db, id, async (tx) => {
      await tx.delete(userOauthTokens).where(eq(userOauthTokens.userId, id));
    });
  }
}
