import { randomBytes } from 'node:crypto';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { GatewayLinks } from '../../../src/web-console/modules/supervision/SupervisionGatewayClient.js';

export const status = {
  ready: true, mode: 'enforce', active_sessions: 3, active_exchanges: 5, pending_approvals: 1,
  policy_sha256: 'a'.repeat(64), entitlement: { module_gateway: 'grace_read_only', retention: '30d' },
  metering: {
    period: '2026-12', allowance: 100, used: 85, remaining: 15, deterministic_checks: 9,
    overage_credits: 0, overage_spend_cents: 0, spend_cap_cents: 500, over_limit_policy: 'pause', alerts: ['80%'],
  },
};
export const effect = { effect_id: 'effect', session_id: 's', correlation_id: 'corr', status: 'held',
  created_at: '2026-12-01T12:10:00Z', decision: 'ask', tool_name: 'Inspect', mode: 'enforce' };

export async function gatewayFixture(userId: string) {
  const app = express();
  app.disable('x-powered-by');
  const token = 'hki_' + randomBytes(16).toString('hex');
  const hmacSecret = randomBytes(32).toString('hex');
  const tenant = 'example-account';
  const calls: express.Request[] = [];
  const confirmation = { ...effect, confirmation_id: 'hold', action_summary: 'Review this action',
    expires_at: new Date(Date.now() + 60000).toISOString(), remaining_seconds: 60 };
  const options = { conflict: false, unavailable: false, handoff: '/console#handoff=single-use&tenant=' + tenant };
  app.use(express.text({ type: 'application/json' }));
  app.use((req, res, next) => {
    calls.push(req);
    if (req.headers.authorization !== 'Bearer ' + token || req.headers['x-tenant-id'] !== tenant) {
      res.sendStatus(401);
    } else if (options.unavailable) res.status(503).send(token);
    else next();
  });
  const path = '/api/v1/console';
  app.get(path + '/status', (_req, res) => res.json({ ...status, token, other: 'private' }));
  app.get(path + '/approvals', (_req, res) => res.json({ items: [confirmation] }));
  app.post(path + '/approvals/hold/decision', (_req, res) => {
    if (options.conflict) res.status(409).json({ code: 'confirmation_not_pending', debug: token });
    else res.json({ confirmation_id: 'hold', state: 'approved' });
  });
  app.get(path + '/ledger', (_req, res) => res.json({ items: [effect], page: 2, total_pages: 3, total: 21, page_size: 10 }));
  app.get(path + '/ledger/effect', (_req, res) => res.json({ ...effect, request_sha256: 'b'.repeat(64),
    trace: [{ step: 'checked', authorization: token }], evidence: { verified: true }, chain_verified: true, response_status: 200 }));
  app.get(path + '/ledger/large', (_req, res) => res.send('x'.repeat(524289)));
  app.get(path + '/ledger/redirect', (_req, res) => res.redirect(path + '/status'));
  app.get(path + '/ledger/leak', (_req, res) => res.json({ effect_id: 'leak', trace: [hmacSecret] }));
  app.post(path + '/handoff', (_req, res) => res.json({ url: options.handoff }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const links = new GatewayLinks(JSON.stringify({ [userId]: { origin, tenant, token, hmacSecret } }));
  return { links, calls, origin, tenant, token, hmacSecret, options, close: () => server.close() };
}
