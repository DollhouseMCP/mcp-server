import { env } from '../../config/env.js';
import { keyBytes, retiredKeys } from '../../config/databaseSecretKeys.js';
import { DatabaseSecretEnvelope } from './DatabaseSecretEnvelope.js';

export type DatabaseSecrets = { writeFormat: 1; envelope?: DatabaseSecretEnvelope }
  | { writeFormat: 2; envelope: DatabaseSecretEnvelope };

export function requireEnvelope(secrets: DatabaseSecrets): DatabaseSecretEnvelope {
  if (!secrets.envelope) throw new Error('Database secrets require DOLLHOUSE_DB_SECRET_KEK and its ID');
  return secrets.envelope;
}

export function databaseSecrets(): DatabaseSecrets {
  const keyId = env.DOLLHOUSE_DB_SECRET_KEK_ID;
  const encoded = env.DOLLHOUSE_DB_SECRET_KEK;
  const compatibility = env.DOLLHOUSE_DB_SECRET_WRITE_FORMAT === 'v1';
  if (!keyId || !encoded) {
    if (compatibility) return { writeFormat: 1 };
    throw new Error('Database secrets require DOLLHOUSE_DB_SECRET_KEK and its ID');
  }
  const active = { keyId, key: keyBytes(encoded) };
  const retired = retiredKeys(env.DOLLHOUSE_DB_SECRET_KEKS_RETIRED);
  try {
    const envelope = new DatabaseSecretEnvelope(active, retired);
    return { writeFormat: compatibility ? 1 : 2, envelope };
  } finally {
    active.key.fill(0);
    for (const item of retired) item.key.fill(0);
  }
}
