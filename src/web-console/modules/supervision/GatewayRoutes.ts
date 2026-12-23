import { z } from 'zod';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandler, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import { projectSessionApproval, projectSessionApprovalList } from '../approvals/ApprovalPrivacyProjectors.js';
import type { SessionApprovalDto } from '../approvals/ApprovalDtos.js';
import { gatewayId, handoffTarget, ledgerQuery } from './GatewayContract.js';
import { decideGatewayApproval, GATEWAY_PREFIX, mergedApprovals } from './GatewayApprovals.js';
import type { GatewayLinks } from './SupervisionGatewayClient.js';

const decision = z.strictObject({
  session_id: gatewayId, decision: z.enum(['approve', 'deny']), reason: z.string().trim().normalize('NFC').optional(),
});
const invalid = { status: 400, body: { code: 'invalid_request' } };
const unlinked = { status: 200, body: { linked: false } };
const ok = (body: unknown) => ({ status: 200, body });

function route(method: 'GET' | 'POST', path: string, handler: ConsoleHandler): ConsoleRouteDefinition {
  return {
    path: '/api/v1/me/supervision-gateway' + path, method, audience: 'self',
    requiredCapability: 'console:self', ownership: 'authenticated_user', elevation: 'none',
    privacyClass: 'self_private', idempotency: method === 'POST' ? 'required' : 'not_applicable',
    async handler(req) {
      try {
        const result = await handler(req);
        return { ...result, headers: { 'Cache-Control': 'no-store' } };
      } catch {
        return { status: 502, body: { code: 'gateway_unavailable' }, headers: { 'Cache-Control': 'no-store' } };
      }
    },
  };
}

export function gatewayRoutes(links: GatewayLinks, localPending: (userId: string) => Promise<SessionApprovalDto[]>): ConsoleRouteDefinition[] {
  return [
    route('GET', '/link', req => ok({ linked: !!links.get(requireConsoleAuthentication(req).userId) })),
    route('GET', '/status', async req => {
      const client = links.get(requireConsoleAuthentication(req).userId);
      return client ? ok({ linked: true, ...await client.status() }) : unlinked;
    }),
    {
      ...route('GET', '/approvals', async req => {
        const { userId } = requireConsoleAuthentication(req);
        return ok(await mergedApprovals(await localPending(userId), links.get(userId)));
      }),
      privacyProjector: projectSessionApprovalList,
    },
    {
      ...route('POST', '/approvals/:confirmation_id/decision', req => {
        const { userId } = requireConsoleAuthentication(req);
        const id = gatewayId.safeParse(req.params.confirmation_id);
        const body = decision.safeParse(req.body);
        if (!id.success || !body.success) return invalid;
        return decideGatewayApproval(links.get(userId), {
          userId, sessionId: body.data.session_id, approvalId: GATEWAY_PREFIX + id.data,
          action: body.data.decision, reason: body.data.reason || undefined, source: 'dollhouse_console',
        });
      }),
      privacyProjector: projectSessionApproval,
    },
    {
      ...route('GET', '/ledger', async req => {
        const client = links.get(requireConsoleAuthentication(req).userId);
        if (!client) return unlinked;
        const query = ledgerQuery.safeParse(req.query);
        return query.success ? ok(await client.ledger(query.data)) : invalid;
      }),
      queryParamValueNormalization: { q: 'nfc' },
    },
    route('GET', '/ledger/:effect_id', async req => {
      const client = links.get(requireConsoleAuthentication(req).userId);
      if (!client) return unlinked;
      const id = gatewayId.safeParse(req.params.effect_id);
      return id.success ? ok(await client.detail(id.data)) : invalid;
    }),
    {
      ...route('POST', '/handoff', async req => {
        const client = links.get(requireConsoleAuthentication(req).userId);
        if (!client) return { status: 404, body: { code: 'gateway_unlinked' } };
        const target = handoffTarget.safeParse(req.body);
        return target.success ? ok(await client.handoff(target.data)) : invalid;
      }),
      // Validate the request key, but never persist or replay a bearer ticket.
      shouldClaimIdempotency: () => false,
    },
  ];
}
