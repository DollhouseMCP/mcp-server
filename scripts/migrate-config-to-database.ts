#!/usr/bin/env node
/**
 * migrate-config-to-database
 *
 * Operator CLI for the legacy `~/.dollhouse/config.yml` + JWKS keyfile
 * + cookie-secret keyfile → DB-backed stores migration. Mirrors the
 * shape of `scripts/migrate-to-per-user-layout.ts`.
 *
 * Usage:
 *   npx tsx scripts/migrate-config-to-database.ts status
 *   npx tsx scripts/migrate-config-to-database.ts preview
 *   npx tsx scripts/migrate-config-to-database.ts execute
 *
 * Status: prints whether the marker file is present (and when it was written).
 * Preview: parses the legacy state, prints what would be migrated, no writes.
 * Execute: actually does the migration. Idempotent — safe to re-run.
 *
 * Required env when DB-backed stores are wanted:
 *   DOLLHOUSE_STORAGE_BACKEND=database
 *   DOLLHOUSE_DATABASE_URL=postgres://...
 *   DOLLHOUSE_DATABASE_ADMIN_URL=postgres://...
 *
 * Signing keys independently use DOLLHOUSE_AUTH_STORAGE_BACKEND=postgres.
 * The default filesystem stores write to the application state directory.
 *
 * Exit codes:
 *   0 — success (incl. already-migrated and no-legacy-state)
 *   1 — migration failed (legacy state present but unreadable / write error)
 *   2 — usage error
 */

import { env } from '../src/config/env.js';
import { createDatabaseConnection } from '../src/database/connection.js';
import { FileLockManager } from '../src/security/fileLockManager.js';
import { FileOperationsService } from '../src/services/FileOperationsService.js';
import { createOperatorConfigStore } from '../src/storage/operatorConfig/createOperatorConfigStore.js';
import { createUserConfigStore } from '../src/storage/userConfig/createUserConfigStore.js';
import { createSigningKeyStore } from '../src/storage/signingKeys/createSigningKeyStore.js';
import { runConfigToDatabaseMigration, readMarker } from '../src/storage/migration/configToDatabase.js';
import { bootstrapDatabase } from '../src/database/bootstrap.js';

type Subcommand = 'status' | 'preview' | 'execute';

function parseArgs(): { sub: Subcommand } {
  const sub = process.argv[2] as Subcommand | undefined;
  if (sub !== 'status' && sub !== 'preview' && sub !== 'execute') {
    process.stderr.write(
      'Usage: npx tsx scripts/migrate-config-to-database.ts <status | preview | execute>\n',
    );
    process.exit(2);
  }
  return { sub };
}

async function migrationContext() {
  const options = { ssl: env.DOLLHOUSE_DATABASE_SSL, poolSize: env.DOLLHOUSE_DATABASE_POOL_SIZE };
  const connectionUrl = env.DOLLHOUSE_DATABASE_URL;
  const systemUrl = env.DOLLHOUSE_DATABASE_ADMIN_URL ?? connectionUrl;
  if (env.DOLLHOUSE_STORAGE_BACKEND === 'database') {
    if (!connectionUrl) throw new Error('Database config stores require DOLLHOUSE_DATABASE_URL.');
    process.stdout.write('Bootstrapping database to resolve OS-user UUID...\n');
    const { userId, connection } = await bootstrapDatabase({
      ...options, connectionUrl, adminConnectionUrl: env.DOLLHOUSE_DATABASE_ADMIN_URL,
    });
    return {
      userId, connection,
      system: systemUrl && systemUrl !== connectionUrl
        ? createDatabaseConnection({ ...options, connectionUrl: systemUrl }) : connection,
    };
  }

  const { DEFAULT_SYSTEM_USER_ID } = await import('../src/config/ConfigManager.js');
  const postgresKeys = env.DOLLHOUSE_AUTH_STORAGE_BACKEND === 'postgres';
  if (postgresKeys && !systemUrl) throw new Error('PostgreSQL signing keys require a database URL.');
  process.stdout.write(`Filesystem mode — using sentinel userId for per-user file layout: ${DEFAULT_SYSTEM_USER_ID}\n`);
  return {
    userId: DEFAULT_SYSTEM_USER_ID, connection: undefined,
    system: postgresKeys && systemUrl ? createDatabaseConnection({ ...options, connectionUrl: systemUrl }) : undefined,
  };
}

async function main(): Promise<void> {
  const { sub } = parseArgs();

  if (sub === 'status') {
    const marker = await readMarker();
    if (marker) {
      const date = new Date(marker.migratedAt).toISOString();
      process.stdout.write(`Migrated: ${date} (marker version ${marker.version})\n`);
    } else {
      process.stdout.write('Not migrated. Run `execute` to migrate.\n');
    }
    return;
  }

  const { userId, connection, system } = await migrationContext();
  try {
    // Operator settings and keys use withSystemContext. User settings stay RLS-scoped.
    const fileOperations = connection ? undefined : new FileOperationsService(new FileLockManager());
    const [operatorStore, userStore, signingKeyStore] = await Promise.all([
      createOperatorConfigStore({ database: system?.db }),
      createUserConfigStore({ database: connection?.db, fileOperations }),
      createSigningKeyStore({ database: system?.db }),
    ]);

    process.stdout.write(`Running migration in ${sub === 'preview' ? 'PREVIEW (no writes)' : 'EXECUTE'} mode...\n`);
    const result = await runConfigToDatabaseMigration({
      operatorStore, userStore, signingKeyStore, userId,
      dryRun: sub === 'preview',
    });
    printResult(result);
  } finally {
    await Promise.all([connection?.close(), system === connection ? undefined : system?.close()]);
  }
}

function printResult(r: Awaited<ReturnType<typeof runConfigToDatabaseMigration>>): void {
  process.stdout.write(`\nStatus: ${r.status}\n`);
  process.stdout.write(`  config.yml exists:        ${r.plan.configYamlExists}\n`);
  process.stdout.write(`  JWKS keyfile exists:      ${r.plan.jwksKeyExists}\n`);
  process.stdout.write(`  cookie secret exists:     ${r.plan.cookieSecretExists}\n`);
  if (r.plan.operatorSectionsToWrite.length > 0) {
    process.stdout.write(`  operator sections:        ${r.plan.operatorSectionsToWrite.join(', ')}\n`);
  }
  if (r.plan.userSectionsToWrite.length > 0) {
    process.stdout.write(`  user sections:            ${r.plan.userSectionsToWrite.join(', ')}\n`);
  }
  process.stdout.write(`  userId for per-user data: ${r.plan.userId}\n`);
  if (r.status === 'migrated') {
    process.stdout.write(`  marker written at:        ${r.markerPath}\n`);
  } else if (r.status === 'preview') {
    process.stdout.write(`  marker WOULD be written:  ${r.markerPath}\n`);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`Migration failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
