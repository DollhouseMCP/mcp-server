import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgPolicy, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

// Migration 0071 also forces row-level security for the table owner.
export const portfolioImportQuarantine = pgTable('portfolio_import_quarantine', {
  userId: uuid('user_id').notNull(),
  digest: text('digest').notNull(),
  definition: jsonb('definition').notNull(),
  bytes: integer('bytes').notNull(),
  ruleIds: jsonb('rule_ids').notNull(),
  trust: text('trust').notNull().default('untrusted'),
  status: text('status').notNull().default('user-acknowledged'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, table => {
  const owner = sql`${table.userId} = NULLIF(current_setting('app.current_user_id', true), '')::uuid`;
  return [
    primaryKey({ name: 'portfolio_import_quarantine_pkey', columns: [table.userId, table.digest] }),
    foreignKey({ name: 'portfolio_import_quarantine_user_id_fkey', columns: [table.userId], foreignColumns: [users.id] })
      .onDelete('cascade'),
    check('portfolio_import_quarantine_digest_check', sql`${table.digest} ~ '^[0-9a-f]{64}$'`),
    check('portfolio_import_quarantine_definition_check', sql`jsonb_typeof(${table.definition}) = 'object'`),
    check('portfolio_import_quarantine_bytes_check', sql`${table.bytes} > 0 AND ${table.bytes} <= 2097152`),
    check('portfolio_import_quarantine_rule_ids_check', sql`jsonb_typeof(${table.ruleIds}) = 'array'`),
    check('portfolio_import_quarantine_trust_check', sql`${table.trust} = 'untrusted'`),
    check('portfolio_import_quarantine_status_check', sql`${table.status} = 'user-acknowledged'`),
    pgPolicy('portfolio_import_quarantine_owner', { using: owner, withCheck: owner }),
  ];
}).enableRLS();
