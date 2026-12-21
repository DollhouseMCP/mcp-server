import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres, { type Sql } from 'postgres';
import { createDatabaseConnection } from '../../../src/database/connection.js';
import { createPostgresProductionDatabaseReadiness } from '../../../src/web-console/WebConsoleProductionDatabaseReadiness.js';
import { TEST_DB_ADMIN_URL, TEST_DB_URL } from './test-db-helpers.js';

const describePg = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;

describePg('Production database readiness after migration 0073', () => {
  const databaseName = `console_readiness_${randomUUID().replaceAll('-', '')}`;
  let admin: Sql;
  let created = false;
  let system: ReturnType<typeof createDatabaseConnection>;
  let app: ReturnType<typeof createDatabaseConnection>;

  function appReadiness() {
    return createPostgresProductionDatabaseReadiness({
      db: app.db, expectedDatabaseName: databaseName, expectedCurrentUser: 'dollhouse_app',
    });
  }

  beforeAll(async () => {
    // Global setup re-grants DML after migration. Migrate a fresh database with
    // the usual default grants so 0073 itself must remove them from both tables.
    const url = new URL(TEST_DB_ADMIN_URL);
    url.pathname = 'postgres';
    admin = postgres(url.toString(), { max: 1 });
    await admin`CREATE DATABASE ${admin(databaseName)}`;
    created = true;
    url.pathname = databaseName;
    system = createDatabaseConnection({ connectionUrl: url.toString(), ssl: 'disable' });
    await system.client`ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dollhouse_app`;
    await migrate(system.db, { migrationsFolder: path.join(process.cwd(), 'src/database/migrations') });

    const appUrl = new URL(TEST_DB_URL);
    appUrl.pathname = databaseName;
    app = createDatabaseConnection({ connectionUrl: appUrl.toString(), ssl: 'disable' });
  });

  afterAll(async () => {
    try {
      await Promise.all([app?.close(), system?.close()]);
      if (created) await admin`DROP DATABASE ${admin(databaseName)}`;
    } finally {
      await admin?.end();
    }
  });

  it('is ready as dollhouse_app while both system tables are hidden and SELECT is denied', async () => {
    const [role] = await app.client`
      SELECT rolname, rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user
    `;
    expect(role).toMatchObject({ rolname: 'dollhouse_app', rolsuper: false, rolbypassrls: false });
    // The owner's default ACL lists every table privilege supported by this
    // PostgreSQL version, including MAINTAIN on 17 and later.
    const privileges = await app.client`
      SELECT c.relname, p.privilege_type
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(pg_catalog.acldefault('r', c.relowner)) p
      WHERE c.oid IN ('public.auth_signing_keys'::regclass, 'public.audit_hmac_keys'::regclass)
        AND pg_catalog.has_table_privilege(current_user, c.oid, p.privilege_type)
    `;
    expect(privileges).toHaveLength(0);
    const visible = await app.client`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('auth_signing_keys', 'audit_hmac_keys')
    `;
    expect(visible).toHaveLength(0);
    await expect(app.client`SELECT active FROM public.auth_signing_keys LIMIT 0`).rejects.toMatchObject({ code: '42501' });
    await expect(app.client`SELECT active FROM public.audit_hmac_keys LIMIT 0`).rejects.toMatchObject({ code: '42501' });

    await expect(appReadiness().getReadiness()).resolves.toEqual({ ready: true, failureCodes: [] });
  });

  it.each(['auth_signing_keys', 'audit_hmac_keys'])(
    'reports a missing %s and recovers when the table returns',
    async name => {
      const readiness = appReadiness();
      const table = system.client(name);
      await system.client`ALTER TABLE public.${table} RENAME TO temporarily_missing`;
      try {
        await expect(readiness.getReadiness()).resolves.toEqual({
          ready: false,
          failureCodes: ['production_database_migrations_incomplete'],
          detail: `missing required tables: ${name} (run the database migrations for this release)`,
        });
      } finally {
        await system.client`ALTER TABLE public.temporarily_missing RENAME TO ${table}`;
      }
      await expect(readiness.getReadiness()).resolves.toEqual({ ready: true, failureCodes: [] });
    },
  );

  it('accepts partitioned tables but rejects views and tables outside public', async () => {
    await system.client`CREATE TABLE public.partitioned_events (id int) PARTITION BY RANGE (id)`;
    await system.client`CREATE VIEW public.only_a_view AS SELECT 1 AS id`;
    await system.client`CREATE SCHEMA other`;
    await system.client`CREATE TABLE other.wrong_schema (id int)`;
    const readiness = createPostgresProductionDatabaseReadiness({
      db: app.db,
      expectedDatabaseName: databaseName,
      requiredTables: ['partitioned_events', 'only_a_view', 'wrong_schema'],
    });
    await expect(readiness.getReadiness()).resolves.toEqual({
      ready: false,
      failureCodes: ['production_database_migrations_incomplete'],
      detail: 'missing required tables: only_a_view, wrong_schema (run the database migrations for this release)',
    });
  });
});
