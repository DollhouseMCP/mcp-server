import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import type { ConsoleHandlerResult, ConsoleRequest, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import { reserveRequest, type CompanionAuthOptions } from './CompanionAuthMiddleware.js';
import { activePushKeys, tokenRequest, type IngestOptions } from './CompanionIngestRouter.js';
import type { CompanionDeviceStore } from './CompanionDeviceStore.js';
import type { CompanionIngestTokenStore } from './CompanionIngestTokenStore.js';
import { encryptedPayloads } from './PushEncryption.js';

interface TestPushOptions {
  readonly devices: Pick<CompanionDeviceStore, 'list'>;
  readonly environment: 'sandbox' | 'production';
  readonly push: Pick<IngestOptions['push'], 'dispatchEncrypted'>;
  readonly alerts: IngestOptions['alerts'];
}

export interface ConsoleTokenOptions {
  readonly store: Pick<CompanionIngestTokenStore, 'mint' | 'listForConsole' | 'revoke'>;
  readonly windows: CompanionAuthOptions['windows'];
  readonly testPush?: TestPushOptions;
}

const base = '/api/v1/me/companion';
const path = base + '/ingest-tokens';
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

function problem(status: number, code: string, detail: string, title = 'Companion ingest tokens') {
  return { status, body: { status, code, title, detail } };
}

type Action = 'mint' | 'list' | 'revoke';
type Result = ConsoleHandlerResult & { tokenId?: string };

async function execute(store: ConsoleTokenOptions['store'], action: Action, userId: string, req: ConsoleRequest): Promise<Result> {
  if (action === 'list') {
    return { status: 200, body: { tokens: await store.listForConsole(userId) } };
  }
  if (action === 'mint') {
    const input = tokenRequest.safeParse(req.body);
    if (!input.success) {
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

const testRequest = z.strictObject({ encrypted_payloads: encryptedPayloads });
const testTitle = 'Companion encrypted test notification';

async function sendTest(options: TestPushOptions, userId: string, body: unknown): Promise<Result> {
  const input = testRequest.safeParse(body);
  if (!input.success) return problem(400, 'invalid_event', 'Provide only encrypted device envelopes.', testTitle);
  const keys = await activePushKeys(options.devices, userId, options.environment);
  // The browser seals the message. Only the server chooses its routing metadata.
  const result = options.alerts.accept(userId, {
    ...input.data, source: 'dollhouse', event_id: randomUUID(), category: 'INTEGRATION_ALERT',
  }, keys);
  if (!result?.push || !('encrypted' in result.push)) {
    return problem(409, 'push_key_unavailable', 'Refresh the enrolled device keys and try again.', testTitle);
  }
  const accepted = await options.push.dispatchEncrypted(userId, result.push);
  return { status: 200, body: { alert_id: result.alert_id, source: result.push.source, apns_accepted: accepted } };
}

type ConsoleAction = Action | 'push-keys' | 'test-notification';
type Operation = (userId: string, req: ConsoleRequest) => Promise<Result>;

function reserveAction(windows: ConsoleTokenOptions['windows'], action: ConsoleAction, userId: string) {
  if (action === 'test-notification') return reserveRequest(windows, userId, 'companion:test-notification', 3, 10);
  return reserveRequest(windows, userId, action === 'push-keys' ? 'companion:push-keys' : 'companion:tokens');
}

function audited(options: ConsoleTokenOptions, action: ConsoleAction, run: Operation) {
  const testing = action === 'test-notification' || action === 'push-keys';
  const title = testing ? testTitle : undefined;
  return async (req: ConsoleRequest) => {
    const { userId } = requireConsoleAuthentication(req);
    let result: Result;
    try {
      result = await reserveAction(options.windows, action, userId)
        ? await run(userId, req)
        : problem(429, 'companion_rate_limited', 'Too many requests. Try again later.', title);
    } catch {
      // Database errors can include query parameters. Keep them out of diagnostics.
      const detail = testing ? 'Test notifications are temporarily unavailable.' : 'Token management is temporarily unavailable.';
      result = problem(503, 'companion_unavailable', detail, title);
    }
    const { status, body, tokenId } = result;
    SecurityMonitor.logSecurityEvent({
      type: 'INTEGRATION_SECURITY_DECISION', severity: status < 400 ? 'LOW' : 'MEDIUM',
      source: 'ConsoleTokenRoutes', details: `${title ?? 'Companion ingest token'} ${action} (${status})`,
      metadata: { user_id: userId, action, status, token_id: tokenId },
    });
    return { status, body };
  };
}

export function companionTokenRoutes(options?: ConsoleTokenOptions): ConsoleRouteDefinition[] {
  if (!options) return [];
  const manage = (action: Action) => audited(options, action, (userId, req) => execute(options.store, action, userId, req));
  const routes: ConsoleRouteDefinition[] = [
    {
      ...policy, method: 'GET', path, idempotency: 'not_applicable',
      privacyProjector: value => listed.parse(value), handler: manage('list'),
    },
    {
      // An idempotency record would persist and replay the plaintext credential.
      ...policy, method: 'POST', path, idempotency: 'not_applicable',
      privacyProjector: value => minted.parse(value), handler: manage('mint'),
    },
    {
      ...policy, method: 'DELETE', path: path + '/:token_id', idempotency: 'required',
      handler: manage('revoke'),
    },
  ];
  const test = options.testPush;
  if (test) {
    routes.push({
      ...policy, method: 'GET', path: base + '/push-keys', idempotency: 'not_applicable',
      handler: audited(options, 'push-keys', async userId => ({
        status: 200, body: { push_keys: await activePushKeys(test.devices, userId, test.environment) },
      })),
    }, {
      ...policy, method: 'POST', path: base + '/test-notification', idempotency: 'required',
      // Bound normalization work before validation. Each of the 20 envelopes has six fields.
      jsonBodyMaxNodes: 256,
      handler: audited(options, 'test-notification', (userId, req) => sendTest(test, userId, req.body)),
    });
  }
  return routes;
}
