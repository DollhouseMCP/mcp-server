import { afterEach, beforeEach } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { env } from '../../../src/config/env.js';
import { DENY_KEY_ID, encodeAuditHmacDbKey } from '../../../src/security/auditHmacKey.js';
import { databaseSecrets } from '../../../src/security/keys/databaseSecrets.js';

export function useAllowlistDenyKey() {
  let previous: Pick<typeof env, 'DOLLHOUSE_DB_SECRET_KEK' | 'DOLLHOUSE_DB_SECRET_KEK_ID' | 'DOLLHOUSE_DB_SECRET_WRITE_FORMAT'>;
  beforeEach(() => {
    previous = {
      DOLLHOUSE_DB_SECRET_KEK: env.DOLLHOUSE_DB_SECRET_KEK,
      DOLLHOUSE_DB_SECRET_KEK_ID: env.DOLLHOUSE_DB_SECRET_KEK_ID,
      DOLLHOUSE_DB_SECRET_WRITE_FORMAT: env.DOLLHOUSE_DB_SECRET_WRITE_FORMAT,
    };
    env.DOLLHOUSE_DB_SECRET_KEK = Buffer.alloc(32, 0x42).toString('base64');
    env.DOLLHOUSE_DB_SECRET_KEK_ID = 'test-allowlist';
    env.DOLLHOUSE_DB_SECRET_WRITE_FORMAT = 'v2';
  });
  afterEach(() => {
    Object.assign(env, previous);
  });
}

/** Match the projection in allowlistTombstoneKeyWithTx. */
export function denyKeyRow(key: Buffer = randomBytes(32)) {
  const { secret, formatVersion } = encodeAuditHmacDbKey(DENY_KEY_ID, key, databaseSecrets());
  return { secret, format: formatVersion };
}
