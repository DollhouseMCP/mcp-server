import { sql } from 'drizzle-orm';
import { boolean, check, index, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

export const companionPushDevices = pgTable('companion_push_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  deviceToken: text('device_token').notNull(),
  deviceTokenHash: text('device_token_hash').notNull(),
  apnsEnvironment: text('apns_environment', { enum: ['production', 'sandbox'] }).notNull(),
  bundleId: text('bundle_id').notNull(),
  deviceLabel: text('device_label'),
  appVersion: text('app_version'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  deviceSigningKeyId: text('device_signing_key_id'),
  deviceSigningPublicKey: jsonb('device_signing_public_key'),
  pushEncryptionKey: jsonb('push_encryption_key'),
}, t => [
  unique().on(t.userId, t.bundleId, t.deviceTokenHash),
  check('companion_push_devices_device_token_hash_check', sql`${t.deviceTokenHash} ~ '^[a-f0-9]{64}$'`),
  check('companion_push_devices_apns_environment_check', sql`${t.apnsEnvironment} IN ('production', 'sandbox')`),
]);

export const companionIngestTokens = pgTable('companion_ingest_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  sourceScope: text('source_scope').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, t => [
  index('companion_ingest_tokens_user_idx').on(t.userId),
  check('companion_ingest_tokens_token_hash_check', sql`${t.tokenHash} ~ '^[a-f0-9]{64}$'`),
  check('companion_ingest_tokens_check', sql`${t.expiresAt} > ${t.createdAt}`),
]);

export const companionAuthChallenges = pgTable('companion_auth_challenges', {
  challengeId: text('challenge_id').primaryKey(),
  kind: text('kind', { enum: ['qr_login', 'push_mfa'] }).notNull(),
  status: text('status', { enum: ['pending', 'approved', 'denied', 'expired', 'consumed'] }).notNull().default('pending'),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  origin: text('origin').notNull(),
  requesterSummary: text('requester_summary').notNull(),
  approximateLocation: text('approximate_location').notNull(),
  pollTokenHash: text('poll_token_hash'),
  expectedNumber: text('expected_number'),
  numberChoices: text('number_choices').array(),
  approvedByDeviceId: uuid('approved_by_device_id'),
  approvedByKeyId: text('approved_by_key_id'),
  confirmationMethod: text('confirmation_method'),
  reportUnrecognized: boolean('report_unrecognized').notNull().default(false),
  idempotencyKey: text('idempotency_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, t => [
  unique().on(t.userId, t.idempotencyKey),
  index('companion_auth_challenges_expiry_idx').on(t.expiresAt),
  index('companion_auth_challenges_status_idx').on(t.status),
]);
