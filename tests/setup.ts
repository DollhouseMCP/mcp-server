import { randomBytes } from 'node:crypto';
import { isolatedServerEnv } from './helpers/isolated-server-env.cjs';
/**
 * Global setup for integration tests
 *
 * Creates filesystem test directories AND (if Postgres is reachable)
 * a dedicated test database so integration tests never touch live data.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Test directories
export const TEST_BASE_DIR = path.join(process.cwd(), '.test-tmp');
export const TEST_PERSONAS_DIR = path.join(TEST_BASE_DIR, 'personas');
export const TEST_CACHE_DIR = path.join(TEST_BASE_DIR, 'cache');

// Test database — separate from the live dollhousemcp database
const TEST_DB_NAME = 'dollhousemcp_test';
const LOCAL_TEST_ADMIN_ROLE = 'dollhouse';
const DATABASE_REQUIRED = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1';

function localTestAdminUrl(databaseName: string): string {
  return `postgres://${LOCAL_TEST_ADMIN_ROLE}:${LOCAL_TEST_ADMIN_ROLE}@localhost:5432/${databaseName}`;
}

const ADMIN_URL = localTestAdminUrl('postgres');
const TEST_DB_ADMIN_URL = localTestAdminUrl(TEST_DB_NAME);

export default async function globalSetup() {
  console.log('\n🔧 Setting up integration test environment...\n');

  // ── Filesystem setup ────────────────────────────────────────────
  try {
    await fs.rm(TEST_BASE_DIR, { recursive: true, force: true });
  } catch {
    // Directory might not exist
  }

  await fs.mkdir(TEST_BASE_DIR, { recursive: true });
  await fs.mkdir(TEST_PERSONAS_DIR, { recursive: true });
  await fs.mkdir(TEST_CACHE_DIR, { recursive: true });

  // One ephemeral ring per migrated test database, shared across isolated Jest suites.
  process.env.DOLLHOUSE_DB_SECRET_KEK_ID = 'integration';
  process.env.DOLLHOUSE_DB_SECRET_KEK = randomBytes(32).toString('base64');
  process.env.DOLLHOUSE_DB_SECRET_WRITE_FORMAT = 'v2';
  process.env.TEST_MODE = 'integration';
  process.env.TEST_BASE_DIR = TEST_BASE_DIR;
  process.env.TEST_PERSONAS_DIR = TEST_PERSONAS_DIR;
  process.env.TEST_CACHE_DIR = TEST_CACHE_DIR;

  console.log(`✅ Test directories created at: ${TEST_BASE_DIR}`);

  // ── Test database setup ─────────────────────────────────────────
  // Uses dynamic import so postgres.js stays out of the static graph
  // when the database isn't reachable (CI without Docker, local dev
  // without Postgres, etc.).
  try {
    const pg = await import('postgres');
    const adminSql = pg.default(ADMIN_URL, { max: 1 });

    // Create test database (idempotent)
    await adminSql.unsafe(`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = '${TEST_DB_NAME}' AND pid <> pg_backend_pid()
    `);
    await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    await adminSql.unsafe(`CREATE DATABASE ${TEST_DB_NAME} OWNER dollhouse`);
    await adminSql.end();

    // Run init-db.sql grants on the test database
    const testSql = pg.default(TEST_DB_ADMIN_URL, { max: 1 });

    // Create the app role if missing, otherwise normalize its password.
    // `dollhouse_app` is a CLUSTER-GLOBAL role shared with other suites — the
    // web-console-e2e harness sets it to a different password ('dollhouse_app_local').
    // These integration tests connect as dollhouse_app:dollhouse_app, so we must
    // RESET the password every run; a bare CREATE-IF-NOT-EXISTS would inherit
    // whatever a prior suite left, causing "password authentication failed".
    await testSql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dollhouse_app') THEN
          CREATE ROLE dollhouse_app WITH LOGIN PASSWORD 'dollhouse_app'
            NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        ELSE
          ALTER ROLE dollhouse_app WITH LOGIN PASSWORD 'dollhouse_app'
            NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END $$
    `);
    await testSql.unsafe(`GRANT CONNECT ON DATABASE ${TEST_DB_NAME} TO dollhouse_app`);
    await testSql.unsafe(`GRANT USAGE ON SCHEMA public TO dollhouse_app`);
    await testSql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dollhouse_app`);
    await testSql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dollhouse_app`);
    await testSql.unsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dollhouse_app`);
    await testSql.unsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO dollhouse_app`);
    await testSql.end();

    // Run Drizzle migrations on the test database
    const { execFileSync } = await import('node:child_process');
    const drizzleKitEntry = path.join(path.dirname(require.resolve('drizzle-kit')), 'bin.cjs');
    const migrationHome = await fs.mkdtemp(path.join(os.tmpdir(), 'dollhouse-test-migration-'));
    try {
      execFileSync(process.execPath, [drizzleKitEntry, 'migrate'], {
        stdio: 'pipe',
        cwd: process.cwd(),
        timeout: 30000,
        env: isolatedServerEnv(migrationHome, { ...process.env, DOLLHOUSE_DATABASE_ADMIN_URL: TEST_DB_ADMIN_URL }),
      });
    } finally { await fs.rm(migrationHome, { recursive: true, force: true }); }

    // Re-run grants after migrations (tables now exist)
    const postMigSql = pg.default(TEST_DB_ADMIN_URL, { max: 1 });
    await postMigSql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dollhouse_app`);
    await postMigSql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dollhouse_app`);
    await postMigSql.unsafe(`REVOKE INSERT, UPDATE, DELETE ON TABLE users FROM dollhouse_app`);
    await postMigSql.unsafe(`
      DO $$ BEGIN
        EXECUTE 'GRANT USAGE ON SCHEMA drizzle TO dollhouse_app';
        EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO dollhouse_app';
      EXCEPTION WHEN invalid_schema_name THEN NULL;
      END $$
    `);
    await postMigSql.end();

    console.log(`✅ Test database '${TEST_DB_NAME}' created and migrated`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (DATABASE_REQUIRED) {
      throw new Error(`Required PostgreSQL integration setup failed: ${msg}`, { cause: err });
    }
    console.warn(`⚠️  Test database setup skipped (Postgres not available: ${msg})`);
    console.warn('   DB integration tests will skip gracefully.\n');
  }

  console.log('✅ Integration test environment ready\n');
}
