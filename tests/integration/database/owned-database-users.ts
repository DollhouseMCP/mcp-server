import { randomBytes, randomUUID } from 'node:crypto';
import { env as runtimeEnv } from '../../../src/config/env.js';
import { sql } from 'drizzle-orm';
import { getTestAdminDb } from './test-db-helpers.js';

/** Own bootstrap and request identities so cascading cleanup never touches shared test users. */
export async function createOwnedDatabaseUsers(count: number) {
  const ids = Array.from({ length: count }, () => randomUUID());
  const admin = getTestAdminDb();
  const originalUser = process.env.DOLLHOUSE_USER;
  const originalAuditSecret = runtimeEnv.DOLLHOUSE_AUDIT_HMAC_SECRET;
  const username = `contextual-${ids[0]}`;
  const selected = sql.join(ids.map(id => sql`${id}::uuid`), sql`, `);
  const values = sql.join(ids.map(id => {
    const ownedUsername = `contextual-${id}`;
    return sql`(${id}::uuid, ${ownedUsername})`;
  }), sql`, `);
  await admin.execute(sql`INSERT INTO users(id, username) VALUES ${values}`);
  const dispose = async () => {
    try {
      // Presence, activation events, elements, sessions and blocks have owned-user cascades.
      await admin.execute(sql`DELETE FROM users WHERE id IN (${selected})`);
    } finally {
      runtimeEnv.DOLLHOUSE_AUDIT_HMAC_SECRET = originalAuditSecret;
      if (originalUser === undefined) delete process.env.DOLLHOUSE_USER;
      else process.env.DOLLHOUSE_USER = originalUser;
    }
  };
  try {
    process.env.DOLLHOUSE_USER = username;
    // Exercise real audit hashing without auto-provisioning a shared durable key.
    runtimeEnv.DOLLHOUSE_AUDIT_HMAC_SECRET = randomBytes(32).toString('hex');
    return { ids, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
