import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { GatewayLinks } from '../../../src/web-console/modules/supervision/SupervisionGatewayClient.js';

export const status = {
  status: 'ok', ready: true, front: 'console', io: { ready: true }, mode: 'enforce',
  active_sessions: 3, active_exchanges: 5, pending_confirmations: 1,
  policy: { sha256: 'a'.repeat(64), failure_policy: 'fail_closed', confirm_timeout_seconds: 60, allow_sources: ['console'] },
  entitlement: {
    module_gateway: 'active', retention: '90d', seats: 5, issued_at: 1797900000, expires_at: 1800500000,
    grace_started_at: null, grace_expires_at: null, credits_per_seat: 20, over_limit_policy: 'human_confirm_fallback',
    spend_cap_cents: 500, rate_cents: 1,
  },
  metering: {
    available: true, period: '2026-12', bundled_allowance: 100, credits_used: 85, remaining: 15, deterministic_checks: 9,
    overage_credits: 0, overage_spend_cents: 0, spend_cap_cents: 500, rate_cents: 1,
    over_limit_policy: 'human_confirm_fallback', alerts: [80],
  },
};
export const observeStatus = { ...status, mode: 'observe', io: { ready: null } };
export const graceStatus = {
  ...status, entitlement: { ...status.entitlement, module_gateway: 'grace_read_only',
    grace_started_at: 1800500000, grace_expires_at: 1803092000 },
};
export const unconfiguredStatus = {
  ...status, active_sessions: null, active_exchanges: null, pending_confirmations: null,
  policy: { sha256: null }, entitlement: { module_gateway: 'not_configured' }, metering: { available: false },
};
export const effect = { effect_id: 'effect', session_id: 's', correlation_id: 'corr', status: 'held',
  created_at: '2026-12-01T12:10:00Z', decision: 'ask', tool_name: 'Inspect', mode: 'enforce' };

export function pendingConfirmation() {
  return {
    confirmation_id: 'hold', effect_id: effect.effect_id, session_id: effect.session_id, correlation_id: effect.correlation_id,
    candidate_sha256: 'c'.repeat(64), actions: [
      { ordinal: 0, tool: 'Inspect', input_sha256: 'd'.repeat(64) },
      { ordinal: 1, tool: 'Publish', input_sha256: 'e'.repeat(64) },
    ],
    created_at: effect.created_at, expires_at: new Date(Date.now() + 60000).toISOString(), remaining_seconds: 60,
  };
}

const decisionBody = z.strictObject({
  actor: z.string().trim().min(1), decision: z.enum(['approve', 'deny']),
  source: z.enum(['dollhouse_console', 'companion']), reason: z.string().max(512).trim().min(1),
});
const sortFields = new Set(['created_at', 'effect_id', 'session_id', 'correlation_id', 'status', 'decision', 'mode']);

function validSignature(req: express.Request, tenant: string, secret: string, id?: string) {
  const timestamp = req.get('X-Console-Timestamp') ?? '';
  const nonce = req.get('X-Console-Nonce') ?? '';
  const signature = req.get('X-Console-Signature') ?? '';
  if (!/^\d{10}$/u.test(timestamp) || !/^[A-Za-z0-9_-]{22,128}$/u.test(nonce) ||
      !/^[a-f0-9]{64}$/u.test(signature) || typeof req.body !== 'string') return false;
  const message = id ? `${tenant}\n${id}\n${req.body}` : `${tenant}\nhandoff\n${timestamp}\n${nonce}\n${req.body}`;
  const expected = createHmac('sha256', secret).update(message).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

export async function gatewayFixture(userId: string, signing = true) {
  const app = express();
  app.disable('x-powered-by');
  const token = 'hki_' + randomBytes(16).toString('hex');
  const hmacSecret = randomBytes(32).toString('hex');
  const tenant = 'example-account';
  const calls: express.Request[] = [];
  const confirmation = pendingConfirmation();
  const options = { conflict: false, unavailable: false, handoff: '/console#handoff=single-use&tenant=' + tenant,
    status: status as typeof status | typeof observeStatus | typeof graceStatus | typeof unconfiguredStatus };
  app.use(express.text({ type: 'application/json' }));
  app.use((req, res, next) => {
    calls.push(req);
    if (req.headers.authorization !== 'Bearer ' + token || req.headers['x-tenant-id'] !== tenant) {
      res.sendStatus(401);
    } else if (options.unavailable) res.status(503).send(token);
    else next();
  });
  const path = '/api/v1/console';
  app.get(path + '/status', (_req, res) => res.json({ ...options.status, token, other: 'private' }));
  app.get(path + '/approvals', (_req, res) => res.json({ items: [confirmation] }));
  app.post<{ id: string }>(path + '/approvals/:id/decision', (req, res) => {
    if (signing && !validSignature(req, tenant, hmacSecret, req.params.id)) {
      return res.status(403).json({ error: 'invalid_signature' });
    }
    let body: unknown;
    try {
      body = JSON.parse(req.body);
    } catch {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const parsed = decisionBody.safeParse(body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    if (options.conflict || req.params.id !== confirmation.confirmation_id) {
      return res.status(409).json({ code: 'confirmation_not_pending', debug: token });
    }
    return res.json({ confirmation_id: req.params.id, state: parsed.data.decision === 'approve' ? 'approved' : 'denied' });
  });
  app.get(path + '/ledger', (req, res) => {
    const sort = req.query.sort_by;
    if (sort !== undefined && (typeof sort !== 'string' || !sortFields.has(sort))) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    return res.json({ items: [effect], page: 2, total_pages: 3, total: 21, page_size: 10 });
  });
  app.get(path + '/ledger/effect', (_req, res) => res.json({ ...effect, request_sha256: 'b'.repeat(64),
    trace: [{ step: 'checked', authorization: token }], evidence: { verified: true }, chain_verified: true, response_status: 200 }));
  app.get(path + '/ledger/large', (_req, res) => res.send('x'.repeat(524289)));
  app.get(path + '/ledger/redirect', (_req, res) => res.redirect(path + '/status'));
  app.get(path + '/ledger/leak', (_req, res) => res.json({ effect_id: 'leak', trace: [hmacSecret] }));
  app.post(path + '/handoff', (req, res) => {
    if (signing && !validSignature(req, tenant, hmacSecret)) return res.status(403).json({ error: 'invalid_signature' });
    return res.json({ url: options.handoff });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const links = new GatewayLinks(JSON.stringify({ [userId]: { origin, tenant, token, hmacSecret: signing ? hmacSecret : undefined } }));
  return { links, calls, origin, tenant, token, hmacSecret, options, close: () => server.close() };
}
