import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { getTableName, is } from 'drizzle-orm';

import * as billingSchema from '../../../src/database/schema/billing.js';
import type { DrizzleTx } from '../../../src/database/db-utils.js';
import {
  USER_SCOPED_CASCADE_PURGE_TABLES,
  USER_SCOPED_CASCADE_VIA_PARENT,
  getRegisteredUserScopedPurgeHooks,
  purgeUserScopedData,
} from '../../../src/database/userDataPurge.js';
import {
  BILLING_USER_DELETE_RETAINED_TABLES,
  BILLING_USER_PURGE_HOOK_NAME,
  BILLING_USER_PURGE_TABLES,
  BILLING_USER_PURGE_VIA_PARENT_TABLES,
  purgeBillingUserDataWithTx,
} from '../../../src/billing/purge.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb9';

function billingTableConfigs() {
  const configs: ReturnType<typeof getTableConfig>[] = [];
  for (const value of Object.values(billingSchema)) {
    if (is(value, PgTable)) configs.push(getTableConfig(value));
  }
  return configs;
}

function sqlCreatedTables(): string[] {
  const migrationFiles = [
    'src/database/migrations/0064_billing_foundation.sql',
    'src/database/migrations/0068_billing_plan_waitlist.sql',
  ];
  return migrationFiles.flatMap(relPath => {
    const sqlText = readFileSync(resolve(process.cwd(), relPath), 'utf8');
    return [...sqlText.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+)\s*\(/g)].map(match => match[1]);
  });
}

describe('billing account-deletion purged vs retained table pin', () => {
  it('exhaustively partitions every billing table in Drizzle schema and 0064 migration into purged vs retained', () => {
    const schemaTables = billingTableConfigs().map(cfg => cfg.name).sort((a, b) => a.localeCompare(b));
    const migrationTables = sqlCreatedTables().sort((a, b) => a.localeCompare(b));
    expect(migrationTables).toEqual(schemaTables);

    const direct = [...BILLING_USER_PURGE_TABLES];
    const viaParent = [...BILLING_USER_PURGE_VIA_PARENT_TABLES];
    const retained = [...BILLING_USER_DELETE_RETAINED_TABLES];

    // Pairwise disjoint: no table can be classified in more than one bucket.
    const allClassified = [...direct, ...viaParent, ...retained];
    expect(new Set(allClassified).size).toBe(allClassified.length);

    // Exhaustive: adding a future billing table without classifying it fails here immediately.
    expect([...allClassified].sort((a, b) => a.localeCompare(b))).toEqual(schemaTables);

    // Pin exact expected sets so changes require deliberate review.
    expect([...direct].sort((a, b) => a.localeCompare(b))).toEqual([
      'admin_comps',
      'billing_customers',
      'billing_plan_waitlist',
      'entitlements',
      'promo_redemptions',
      'supervision_usage_events',
      'supervision_usage_periods',
    ]);
    expect([...viaParent].sort((a, b) => a.localeCompare(b))).toEqual([
      'module_entitlements',
      'subscription_items',
      'subscriptions',
    ]);
    expect([...retained].sort((a, b) => a.localeCompare(b))).toEqual([
      'billing_cleanup_jobs',
      'billing_webhook_events',
      'organizations',
      'promo_codes',
    ]);
  });

  it('guarantees no retained billing table contains a user_id column or references users', () => {
    const retainedSet = new Set(BILLING_USER_DELETE_RETAINED_TABLES);
    for (const cfg of billingTableConfigs()) {
      if (!retainedSet.has(cfg.name)) continue;
      expect(cfg.columns.some(col => col.name === 'user_id')).toBe(false);
      for (const fk of cfg.foreignKeys) {
        const foreignTable = getTableName(fk.reference().foreignTable);
        expect(foreignTable).not.toBe('users');
      }
    }
  });

  it('aligns billing purge tables with userDataPurge.ts coverage and executes deletes for every direct table', async () => {
    for (const table of BILLING_USER_PURGE_TABLES) {
      expect(USER_SCOPED_CASCADE_PURGE_TABLES).toContain(table);
    }
    for (const table of BILLING_USER_PURGE_VIA_PARENT_TABLES) {
      expect(USER_SCOPED_CASCADE_VIA_PARENT).toContain(table);
    }
    for (const table of BILLING_USER_DELETE_RETAINED_TABLES) {
      expect(USER_SCOPED_CASCADE_PURGE_TABLES).not.toContain(table);
      expect(USER_SCOPED_CASCADE_VIA_PARENT).not.toContain(table);
    }

    const deletedTables: string[] = [];
    const tx = {
      execute: () => Promise.resolve([]),
      delete: (table: PgTable) => ({
        where: () => {
          deletedTables.push(getTableName(table));
          return Promise.resolve();
        },
      }),
    } as unknown as DrizzleTx;

    await purgeBillingUserDataWithTx(tx, USER_ID);
    expect([...deletedTables].sort((a, b) => a.localeCompare(b))).toEqual(
      [...BILLING_USER_PURGE_TABLES].sort((a, b) => a.localeCompare(b)),
    );
  });

  it('keeps userDataPurge.ts decoupled from src/billing and invokes billing purge through the registered hook', async () => {
    const userDataPurgeSource = readFileSync(
      resolve(process.cwd(), 'src/database/userDataPurge.ts'),
      'utf8',
    );
    expect(userDataPurgeSource).not.toMatch(/from\s+['"]\.\.\/billing\//);
    expect(getRegisteredUserScopedPurgeHooks()).toContain(BILLING_USER_PURGE_HOOK_NAME);

    const deletedTables: string[] = [];
    const tx = {
      execute: () => Promise.resolve([]),
      delete: (table: PgTable) => ({
        where: () => {
          deletedTables.push(getTableName(table));
          return Promise.resolve();
        },
      }),
    } as unknown as DrizzleTx;

    await purgeUserScopedData(tx, USER_ID);
    for (const table of BILLING_USER_PURGE_TABLES) {
      expect(deletedTables).toContain(table);
    }
  });
});
