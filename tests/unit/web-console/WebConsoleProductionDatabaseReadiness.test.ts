import { describe, expect, it, jest } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { DatabaseInstance } from '../../../src/database/connection.js';
import {
  WEB_CONSOLE_PRODUCTION_REQUIRED_TABLES,
  createPostgresProductionDatabaseReadiness,
  resolveWebConsoleProductionDatabaseVerificationFromEnv,
} from '../../../src/web-console/index.js';

const CUSTOM_REQUIRED_TABLE = 'custom_console_table';

function dbWithRows(...rows: readonly unknown[][]): DatabaseInstance {
  return {
    execute: jest.fn<(query: SQL) => Promise<unknown[]>>()
      .mockResolvedValueOnce(rows[0])
      .mockResolvedValueOnce(rows[1]),
  } as unknown as DatabaseInstance;
}

function identityRow(overrides: Partial<{ databaseName: string; currentUser: string }> = {}) {
  return {
    databaseName: 'dollhouse_prod',
    currentUser: 'dollhouse_app',
    ...overrides,
  };
}

function tableRows(missing: readonly string[] = [], tableNames: readonly string[] = WEB_CONSOLE_PRODUCTION_REQUIRED_TABLES) {
  const missingSet = new Set(missing);
  return tableNames.filter(tableName => !missingSet.has(tableName)).map(tableName => ({
    tableName,
  }));
}

describe('PostgresProductionDatabaseReadiness', () => {
  it('checks public ordinary and partitioned tables independently of app data privileges', async () => {
    const db = dbWithRows([identityRow()], tableRows());
    const readiness = createPostgresProductionDatabaseReadiness({
      db,
      expectedDatabaseName: 'dollhouse_prod',
      expectedCurrentUser: 'dollhouse_app',
    });

    await expect(readiness.getReadiness()).resolves.toEqual({
      ready: true,
      failureCodes: [],
    });

    const statement = jest.mocked(db.execute).mock.calls[1][0] as SQL;
    const query = new PgDialect().sqlToQuery(statement).sql.replace(/\s+/gu, ' ');
    expect(query).toContain('SELECT c.relname AS "tableName" FROM pg_catalog.pg_class c');
    expect(query).toContain('JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace');
    expect(query).toContain("n.nspname = 'public'");
    expect(query).toContain("c.relkind IN ('r', 'p')");
    expect(query).not.toContain('information_schema');
  });

  it.each([
    'auth_signing_keys', 'audit_hmac_keys', 'companion_push_devices', 'companion_ingest_tokens', 'companion_alert_replies',
  ])('still requires %s in the catalog', async missing => {
    const readiness = createPostgresProductionDatabaseReadiness({
      db: dbWithRows([identityRow()], tableRows([missing])),
      expectedDatabaseName: 'dollhouse_prod',
      expectedCurrentUser: 'dollhouse_app',
    });

    await expect(readiness.getReadiness()).resolves.toEqual({
      ready: false,
      failureCodes: ['production_database_migrations_incomplete'],
      detail: `missing required tables: ${missing} (run the database migrations for this release)`,
    });
  });

  it('reports identity and migration failures without exposing connection details', async () => {
    const db = dbWithRows(
      [identityRow({ databaseName: 'dollhouse_dev', currentUser: 'dev_user' })],
      tableRows(['console_sessions', 'security_invalidation_events']),
    );
    const readiness = createPostgresProductionDatabaseReadiness({
      db,
      expectedDatabaseName: 'dollhouse_prod',
      expectedCurrentUser: 'dollhouse_app',
    });

    await expect(readiness.getReadiness()).resolves.toEqual({
      ready: false,
      failureCodes: [
        'production_database_identity_mismatch',
        'production_database_user_mismatch',
        'production_database_migrations_incomplete',
      ],
      detail: 'database identity did not match the configured production expectation ' +
        '(compare DOLLHOUSE_DATABASE_URL with DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_NAME and ' +
        'DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_USER); ' +
        'missing required tables: console_sessions, security_invalidation_events ' +
        '(run the database migrations for this release)',
    });
  });

  it.each(['identity', 'catalog'])('fails closed when the %s query fails', async query => {
    const execute = jest.fn<(statement: SQL) => Promise<unknown[]>>();
    if (query === 'catalog') execute.mockResolvedValueOnce([identityRow()]);
    execute.mockRejectedValue(new Error('database unavailable'));
    const readiness = createPostgresProductionDatabaseReadiness({
      db: { execute } as unknown as DatabaseInstance,
      expectedDatabaseName: 'dollhouse_prod',
    });

    await expect(readiness.getReadiness()).resolves.toEqual({
      ready: false,
      failureCodes: ['production_database_check_failed'],
      detail: 'Production database readiness check failed.',
    });
  });

  it('honors a custom required table set from discovered public tables', async () => {
    const db = dbWithRows([identityRow()], tableRows([], [CUSTOM_REQUIRED_TABLE]));
    const readiness = createPostgresProductionDatabaseReadiness({
      db,
      expectedDatabaseName: 'dollhouse_prod',
      requiredTables: [CUSTOM_REQUIRED_TABLE],
    });

    await expect(readiness.getReadiness()).resolves.toEqual({
      ready: true,
      failureCodes: [],
    });
  });
});

describe('resolveWebConsoleProductionDatabaseVerificationFromEnv', () => {
  it('returns no verification config until the expected database name is configured', () => {
    expect(resolveWebConsoleProductionDatabaseVerificationFromEnv({})).toBeUndefined();
    expect(resolveWebConsoleProductionDatabaseVerificationFromEnv({
      DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_USER: 'dollhouse_admin',
    })).toBeUndefined();
  });

  it('derives database identity verification from typed deployment env', () => {
    expect(resolveWebConsoleProductionDatabaseVerificationFromEnv({
      DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_NAME: 'dollhouse_prod',
      DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_USER: 'dollhouse_admin',
    })).toEqual({
      expectedDatabaseName: 'dollhouse_prod',
      expectedCurrentUser: 'dollhouse_admin',
    });
  });
});
