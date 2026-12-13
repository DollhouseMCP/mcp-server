#!/usr/bin/env -S npx tsx
// Inventory by default. Never print exceptions, SQL, identities, or key material.
import { sql } from 'drizzle-orm';

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--apply')) throw new Error('Invalid arguments');
  process.env.DOTENV_CONFIG_QUIET = 'true';
  process.env.DOTENV_CONFIG_DEBUG = 'false';
  const { logger } = await import('../src/utils/logger.js');
  logger.setMCPConnected(); // Disable console transport, including nested library diagnostics.
  const { env } = await import('../src/config/env.js');
  const { createDatabaseConnection } = await import('../src/database/connection.js');
  const { migrateDatabaseSecrets } = await import('../src/database/databaseSecretMigration.js');
  const { databaseSecrets } = await import('../src/security/keys/databaseSecrets.js');
  const { EnvVarMasterKeyProvider } = await import('../src/security/keys/EnvVarMasterKeyProvider.js');
  const { DOLLHOUSE_DATABASE_URL: appUrl, DOLLHOUSE_DATABASE_ADMIN_URL: adminUrl } = env;
  if (!appUrl || !adminUrl) throw new Error('Both database roles required');
  let keys;
  if (args.length) {
    const secrets = databaseSecrets();
    if (secrets.writeFormat !== 2) throw new Error('Enable v2 writers before migration');
    keys = {
      envelope: secrets.envelope,
      master: new EnvVarMasterKeyProvider(env.DOLLHOUSE_MASTER_ENCRYPTION_KEY,
        env.DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION, env.DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED),
    };
  }
  const connect = (connectionUrl: string) => createDatabaseConnection({
    connectionUrl, poolSize: 1, ssl: env.DOLLHOUSE_DATABASE_SSL,
  });
  const app = connect(appUrl);
  const system = connect(adminUrl);
  try {
    const [role] = await app.db.execute(sql`SELECT row_security_active('user_oauth_tokens') AS scoped`);
    if (!role?.scoped) throw new Error('Token owner RLS required');
    const result = await migrateDatabaseSecrets({ app: app.db, system: system.db }, keys);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (Object.values(result).some(c => c.conflicts)) process.exitCode = 1;
  } finally {
    await Promise.all([app.close(), system.close()]);
  }
}

try {
  await main();
} catch {
  process.stderr.write('{"failed":1}\n');
  process.exitCode = 1;
}
