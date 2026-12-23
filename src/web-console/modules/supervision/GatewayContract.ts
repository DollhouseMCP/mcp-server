import { z } from 'zod';

export const gatewayId = z.string().regex(/^[\w-][\w.:~-]{0,199}$/u);
export const gatewayLink = z.strictObject({
  origin: z.string().max(2048),
  tenant: gatewayId,
  token: z.string().max(4096).regex(/^hki_[\w.~=-]+$/u),
  hmacSecret: z.string().min(1).max(4096).optional(),
});
export type GatewayLink = z.infer<typeof gatewayLink>;

const mode = z.enum(['off', 'observe', 'enforce']);
const count = z.int().nonnegative();
const label = z.string().max(256);
const summary = z.string().max(2048);
const time = z.iso.datetime({ offset: true });
const actionFields = {
  tool_name: label.nullish(), tool: label.nullish(), action: summary.nullish(),
  summary: summary.nullish(), action_summary: summary.nullish(), tool_summary: summary.nullish(),
};

export const statusSchema = z.object({
  ready: z.boolean(), mode, active_sessions: count, active_exchanges: count, pending_approvals: count,
  policy_sha256: label.nullish(),
  entitlement: z.object({
    module_gateway: z.enum(['active', 'grace_read_only', 'revoked', 'disabled']),
    retention: z.enum(['30d', '90d']), grace_started_at: time.nullish(), expires_at: time.nullish(),
  }),
  metering: z.object({
    period: label, allowance: count, used: count, remaining: count, deterministic_checks: count,
    overage_credits: count, overage_spend_cents: count, spend_cap_cents: count.nullable(),
    over_limit_policy: label, alerts: z.array(z.union([label, count, z.object({ threshold: count, message: label.optional() })])),
  }),
});
export type GatewayStatus = z.infer<typeof statusSchema>;

const confirmations = z.array(z.object({
  confirmation_id: gatewayId, effect_id: gatewayId, session_id: gatewayId, correlation_id: gatewayId.nullish(),
  ...actionFields, created_at: time, expires_at: time, remaining_seconds: z.number().nonnegative(),
})).max(1000);
export const pendingSchema = z.union([
  confirmations, z.object({ items: confirmations }).transform(value => value.items),
  z.object({ approvals: confirmations }).transform(value => value.approvals),
]);
export type GatewayConfirmation = z.infer<typeof confirmations>[number];

export const ledgerQuery = z.strictObject({
  sort_by: z.enum(['created_at', 'timestamp', 'effect_id', 'session_id', 'correlation_id', 'mode', 'status', 'decision', 'tool_name']).optional(),
  sort_dir: z.enum(['asc', 'desc']).optional(),
  q: z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional(),
  status: label.optional(), decision: label.optional(), mode: mode.optional(),
  session_id: gatewayId.optional(), correlation_id: gatewayId.optional(),
  since: time.optional(), until: time.optional(),
  page: z.string().regex(/^[1-9]\d{0,6}$/u).optional(),
  page_size: z.string().regex(/^(?:[1-9]\d?|100)$/u).optional(),
}).refine(({ since, until }) => !since || !until || Date.parse(since) <= Date.parse(until));

const ledgerRow = z.object({
  effect_id: gatewayId, session_id: gatewayId.nullish(), correlation_id: gatewayId.nullish(),
  created_at: time.nullish(), timestamp: time.nullish(), status: label.nullish(),
  decision: label.nullish(), mode: mode.nullish(), ...actionFields,
});
export const ledgerSchema = z.object({
  items: z.array(ledgerRow).max(100), total: count, page: count.positive(),
  page_size: count.positive().max(100), total_pages: count,
});
export const detailSchema = ledgerRow.extend({
  request_sha256: label.nullish(), response_status: z.union([count, label]).nullish(),
  trace: z.unknown(), evidence: z.unknown(), chain_verified: z.boolean().nullish(),
});

export const handoffTarget = z.union([
  z.strictObject({ effect_id: gatewayId }), z.strictObject({ session_id: gatewayId }),
]);
export const handoffSchema = z.union([
  z.object({ url: z.string() }).transform(value => value.url),
  z.object({ handoff_url: z.string() }).transform(value => value.handoff_url),
]);

export const decisionSchema = z.object({
  confirmation_id: gatewayId, status: label.optional(), state: label.optional(),
  decision: z.enum(['approve', 'deny', 'approved', 'denied']).optional(), decided_at: time.nullish(),
});
