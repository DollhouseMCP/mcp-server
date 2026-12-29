import { sql } from 'drizzle-orm';
import { boolean, check, index, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';
import { COMPANION_SOURCES } from '../../constants/companionSources.js';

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

export const companionAlertReplies = pgTable('companion_alert_replies', {
  replyId: uuid('reply_id').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  alertId: uuid('alert_id').notNull(),
  source: text('source', { enum: COMPANION_SOURCES }).notNull(),
  keyId: text('key_id').notNull(),
  alg: text('alg').notNull(),
  epk: text('epk'),
  nonce: text('nonce'),
  ct: text('ct'),
  status: text('status', { enum: ['queued', 'acked'] }).notNull().default('queued'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ackedAt: timestamp('acked_at', { withTimezone: true }),
}, t => [
  primaryKey({ columns: [t.userId, t.replyId] }),
  index('companion_alert_replies_poll_idx').on(t.userId, t.status, t.createdAt),
  index('companion_alert_replies_alert_idx').on(t.userId, t.alertId, t.createdAt.desc()),
  index('companion_alert_replies_expiry_idx').on(t.expiresAt),
  check('companion_alert_replies_source_check', sql`${t.source} IN ('zulip', 'agent', 'webhook', 'dollhouse', 'generic')`),
  check('companion_alert_replies_status_check', sql`${t.status} IN ('queued', 'acked')`),
  check('companion_alert_replies_expiry_check', sql`${t.expiresAt} > ${t.createdAt}`),
  check('companion_alert_replies_envelope_check', sql`
    (${t.status} = 'queued' AND ${t.epk} IS NOT NULL AND ${t.nonce} IS NOT NULL AND ${t.ct} IS NOT NULL AND ${t.ackedAt} IS NULL)
    OR (${t.status} = 'acked' AND ${t.epk} IS NULL AND ${t.nonce} IS NULL AND ${t.ct} IS NULL AND ${t.ackedAt} IS NOT NULL)
  `),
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
