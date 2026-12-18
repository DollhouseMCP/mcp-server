import { describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { DatabaseSecretEnvelope } from '../../../src/security/keys/DatabaseSecretEnvelope.js';
import { envSchema } from '../../../src/config/env.js';

const identity = { table: 'auth_signing_keys', kind: 'cookie', kid: 'one' } as const;
const active = { keyId: 'first', key: randomBytes(32) };
const current = { keyId: 'second', key: randomBytes(32) };
const codec = new DatabaseSecretEnvelope(active);
const payload = randomBytes(32);
const record = codec.seal(identity, payload);

describe('DatabaseSecretEnvelope', () => {
  it('randomizes both layers and authenticates a retained record after rotation', () => {
    const another = codec.seal(identity, payload);
    const rotated = new DatabaseSecretEnvelope(current, [active]);
    expect(another).not.toBe(record);
    expect(rotated.open(identity, record)).toEqual(payload);
    expect(rotated.usesActiveKey(record)).toBe(false);
    expect(() => codec.open(identity, rotated.seal(identity, payload))).toThrow();
    expect(() => new DatabaseSecretEnvelope(active, [active])).toThrow(/Duplicate/);
    expect(() => new DatabaseSecretEnvelope(current).open(identity, record)).toThrow();
  });

  it.each([
    { ...identity, table: 'audit_hmac_keys' },
    { ...identity, kind: 'invite' },
    { ...identity, kid: 'other' },
  ] as const)('rejects identity substitution %#', other => {
    expect(() => codec.open(other, record)).toThrow();
  });

  it.each([0, 3, 4, 26, -1, -36, -55])('rejects tampering at offset %i', offset => {
    const bytes = Buffer.from(record, 'base64');
    bytes[offset < 0 ? bytes.length + offset : offset] ^= 1;
    expect(() => codec.open(identity, bytes.toString('base64'))).toThrow();
  });

  it('rejects truncated, oversized, noncanonical and spliced records', () => {
    const bytes = Buffer.from(record, 'base64');
    const next = Buffer.from(codec.seal(identity, payload), 'base64');
    bytes.copy(next, 3, 3, 3 + bytes.readUInt16BE(1));
    expect(() => codec.open(identity, next.toString('base64'))).toThrow();
    expect(() => codec.open(identity, 'Ag==')).toThrow();
    expect(() => codec.open(identity, record + '!')).toThrow();
    expect(() => codec.open(identity, 'A'.repeat(90000))).toThrow();
    expect(() => codec.seal(identity, Buffer.alloc(65537))).toThrow();
  });

  it('authenticates the KEK ID even when the same bytes are supplied under an alias', () => {
    const bytes = Buffer.from(record, 'base64');
    bytes.write('other', 6);
    const alias = new DatabaseSecretEnvelope({ ...active, keyId: 'other' });
    expect(() => alias.open(identity, bytes.toString('base64'))).toThrow();
  });

  it('treats empty optional key settings as unset', () => {
    const config = envSchema.parse({
      DOLLHOUSE_DB_SECRET_KEK: '',
      DOLLHOUSE_DB_SECRET_KEK_ID: '',
      DOLLHOUSE_DB_SECRET_KEKS_RETIRED: '',
      DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED: '',
    });
    expect(config.DOLLHOUSE_DB_SECRET_KEK).toBeUndefined();
    expect(config.DOLLHOUSE_DB_SECRET_KEK_ID).toBeUndefined();
    expect(config.DOLLHOUSE_DB_SECRET_KEKS_RETIRED).toBeUndefined();
    expect(config.DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED).toBeUndefined();
  });

  it('requires independent, canonical active and retired key material and unique IDs', () => {
    const first = active.key.toString('base64');
    const second = current.key.toString('base64');
    const config = { DOLLHOUSE_DB_SECRET_KEK_ID: 'first', DOLLHOUSE_DB_SECRET_KEK: first };
    expect(envSchema.safeParse({ ...config, DOLLHOUSE_DB_SECRET_KEKS_RETIRED: 'other=' + second }).success).toBe(true);
    expect(envSchema.safeParse({ DOLLHOUSE_DB_SECRET_KEK: first }).success).toBe(false);
    expect(envSchema.safeParse({ ...config, DOLLHOUSE_DB_SECRET_KEKS_RETIRED: 'first=' + second }).success).toBe(false);
    expect(envSchema.safeParse({ ...config, DOLLHOUSE_MASTER_ENCRYPTION_KEY: first }).success).toBe(false);
    expect(envSchema.safeParse({ ...config, DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEY: first }).success).toBe(false);
    expect(envSchema.safeParse({ ...config, DOLLHOUSE_COOKIE_SIGNING_SECRET: active.key.toString('hex') }).success).toBe(false);
  });
});
