import { pgTable, uuid, text, integer, timestamp, jsonb, index, unique, foreignKey, primaryKey } from 'drizzle-orm/pg-core';
import { users } from './users.js';
import type { ModelIntegrity } from '../../utils/modelIntegrity.js';

export const hookCredentials = pgTable('hook_credentials', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  installationId: uuid('installation_id').notNull(),
  hostPlatform: text('host_platform').notNull(),
  tokenHash: text('token_hash').notNull(),
  scope: text('scope').notNull().default('permission:evaluate'),
  authzVersion: integer('authz_version').notNull(),
  version: integer('version').notNull().default(1),
  pinnedSessionId: text('pinned_session_id'),
  bindingMode: text('binding_mode').notNull().default('host-strictest-union'),
  zeroSessionPolicy: text('zero_session_policy').notNull().default('unavailable'),
  baselineElements: jsonb('baseline_elements').notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
}, t => [index('hook_credentials_user_idx').on(t.userId), unique().on(t.id, t.userId)]);

// Deliberately no raw input, free-form reason, token, or response column.
export const hookDecisions = pgTable('hook_decisions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  credentialId: uuid('credential_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  toolName: text('tool_name').notNull(),
  inputHash: text('input_hash').notNull(),
  decision: text('decision').notNull(),
  reasonCode: text('reason_code').notNull(),
  sessionIds: jsonb('session_ids').notNull().default([]),
  model_integrity: jsonb('model_integrity').$type<ModelIntegrity>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('hook_decisions_user_created_idx').on(t.userId, t.createdAt),
  index('hook_decisions_created_idx').on(t.createdAt),
  foreignKey({ columns: [t.credentialId, t.userId], foreignColumns: [hookCredentials.id, hookCredentials.userId] }).onDelete('cascade')]);

// A unique receipt prevents a single approval from being replayed, including
// across replicas or a stale Console approval writer.
export const hookApprovalConsumptions = pgTable('hook_approval_consumptions', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  approvalId: text('approval_id').notNull(),
  credentialId: uuid('credential_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.userId, t.approvalId] }),
  foreignKey({ columns: [t.credentialId, t.userId], foreignColumns: [hookCredentials.id, hookCredentials.userId] }).onDelete('cascade')]);
