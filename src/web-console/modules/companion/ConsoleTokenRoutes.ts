import { z } from 'zod';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandlerResult, ConsoleRequest, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import { reserveRequest, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import { tokenRequest } from './CompanionIngestRouter.js';
import type { CompanionIngestTokenStore } from './CompanionIngestTokenStore.js';

export interface ConsoleTokenOptions {
  readonly store: Pick<CompanionIngestTokenStore, 'mint' | 'listForConsole' | 'revoke'>;
  readonly windows: CompanionAuthOptions['windows'];
}

const path = '/api/v1/me/companion/ingest-tokens';
const policy = {
  audience: 'self', requiredCapability: 'console:self', ownership: 'authenticated_user',
  elevation: 'none', privacyClass: 'self_private',
} as const;

// Explicit allowlists keep the secret exclusive to the initial mint response.
const metadata = z.object({
  token_id: z.uuid(), source_scope: tokenRequest.shape.source_scope,
  // Older records may predate NFC validation or contain a pasted credential.
  label: z.string().transform(label => label.normalize('NFC').replaceAll(/dhc_ing_[A-Za-z0-9_-]{43}/gu, '[redacted]')),
  created_at: z.date(), expires_at: z.date(),
});
const minted = metadata.extend({ token: z.string().regex(/^dhc_ing_[A-Za-z0-9_-]{43}$/u) });
const listed = z.object({ tokens: z.array(metadata.extend({
  last_used_at: z.date().nullable(), status: z.enum(['active', 'expired', 'revoked']),
})) });

function problem(status: number, code: string, detail: string) {
  return { status, body: { status, code, title: 'Companion ingest tokens', detail } };
}

type Action = 'mint' | 'list' | 'revoke';
type Result = ConsoleHandlerResult & { tokenId?: string };

async function execute(store: ConsoleTokenOptions['store'], action: Action, userId: string, req: ConsoleRequest): Promise<Result> {
  if (action === 'list') {
    return { status: 200, body: { tokens: await store.listForConsole(userId) } };
  }
  if (action === 'mint') {
    const input = tokenRequest.safeParse(req.body);
    if (!input.success || /dhc_ing_[A-Za-z0-9_-]{43}/u.test(input.data.label)) {
      return problem(400, 'invalid_token_request', 'Check the label, source scope and expiration.');
    }
    const body = await store.mint(userId, input.data);
    return { status: 201, body, tokenId: body.token_id };
  }
  const id = z.uuid().safeParse(req.params.token_id);
  if (!id.success) return problem(400, 'invalid_token_id', 'Provide a valid token ID.');
  if (!await store.revoke(userId, id.data)) return problem(404, 'token_not_found', 'Token not found.');
  return { status: 200, body: { revoked: true, token_id: id.data }, tokenId: id.data };
}

function audited(options: ConsoleTokenOptions, action: Action) {
  return async (req: ConsoleRequest) => {
    const { userId } = requireConsoleAuthentication(req);
    let result: Result;
    try {
      result = await reserveRequest(options.windows, userId, 'companion:tokens')
        ? await execute(options.store, action, userId, req)
        : problem(429, 'companion_rate_limited', 'Too many requests. Try again later.');
    } catch {
      // Database errors can include query parameters. Keep them out of diagnostics.
      result = problem(503, 'companion_unavailable', 'Token management is temporarily unavailable.');
    }
    const { status, body, tokenId } = result;
    SecurityMonitor.logSecurityEvent({
      type: 'INTEGRATION_SECURITY_DECISION', severity: status < 400 ? 'LOW' : 'MEDIUM',
      source: 'ConsoleTokenRoutes', details: `Companion ingest token ${action} (${status})`,
      metadata: { user_id: userId, action, status, token_id: tokenId },
    });
    return { status, body };
  };
}

export function companionTokenRoutes(options?: ConsoleTokenOptions): ConsoleRouteDefinition[] {
  if (!options) return [];
  return [
    {
      ...policy, method: 'GET', path, idempotency: 'not_applicable',
      privacyProjector: value => listed.parse(value), handler: audited(options, 'list'),
    },
    {
      // An idempotency record would persist and replay the plaintext credential.
      ...policy, method: 'POST', path, idempotency: 'not_applicable',
      privacyProjector: value => minted.parse(value), handler: audited(options, 'mint'),
    },
    {
      ...policy, method: 'DELETE', path: path + '/:token_id', idempotency: 'required',
      handler: audited(options, 'revoke'),
    },
  ];
}
