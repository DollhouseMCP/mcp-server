import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { HookPlatform } from '../../utils/hookPlatforms.js';
import { users } from './users.js';

export const hookDeviceAuthorizations = pgTable('hook_device_authorizations', {
  deviceHash: text('device_hash').primaryKey(),
  userCode: text('user_code').notNull(),
  platforms: jsonb('platforms').$type<HookPlatform[]>().notNull(),
  deviceLabel: text('device_label'),
  highRiskOnly: boolean('high_risk_only').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  nextPollAt: timestamp('next_poll_at', { withTimezone: true }),
  status: text('status').$type<'pending' | 'approved' | 'denied'>().notNull().default('pending'),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  sealedHandoff: text('sealed_handoff'),
}, t => [
  uniqueIndex('hook_device_authorizations_code_idx').on(t.userCode),
  index('hook_device_authorizations_expiry_idx').on(t.expiresAt),
]);
