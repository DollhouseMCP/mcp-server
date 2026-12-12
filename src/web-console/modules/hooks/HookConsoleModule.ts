import type { ConsoleHandlerResult, ConsoleModuleDescriptor, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import { parseHookCredentialInput, parseHookCredentialPolicy, type HookCredentialInput,
  type HookCredentialPolicyInput, type HookStore } from './HookTypes.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { hookDeviceBody, normalizeHookUserCode, takeHookDeviceQuota, type HookDeviceStore } from './HookDeviceProtocol.js';
import type { HostedHookService } from './HostedHookService.js';
import { assertUuid } from '../../stores/ConsoleStoreValidation.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { getErrorCode } from '../../../database/db-utils.js';
import { logger } from '../../../utils/logger.js';

const gatekeeperEntitlement = {
  module: 'dollhouse', operation: 'deterministic_gatekeeper', resource: 'deterministic_gatekeeper',
} as const;
const knownErrorNames = new Set(['Error', 'TypeError', 'RangeError', 'DrizzleQueryError', 'PostgresError']);
const connectionErrorCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND']);

function safeHookErrorCode(error: unknown): string | undefined {
  const code = getErrorCode(error);
  if (code?.length === 5 && /^[A-Z0-9]{5}$/u.test(code)) return code;
  return code && connectionErrorCodes.has(code) ? code : undefined;
}

function logHookManagementFailure(action: string, error: unknown): void {
  // Database errors can embed query parameters and submitted values in their messages and stacks.
  const name = error instanceof Error ? error.name : typeof error;
  logger.error('Local Hooks management failed', {
    action,
    errorName: knownErrorNames.has(name) ? name : 'UnknownError',
    errorCode: safeHookErrorCode(error),
  });
}

const common = { audience: 'self', requiredCapability: 'console:self', ownership: 'authenticated_user',
  elevation: 'none', privacyClass: 'self_private' } as const;
const noStore = { 'Cache-Control': 'no-store' } as const;
const deleteRoute = { ...common, method: 'DELETE', idempotency: 'required',
  entitlement: { module: 'dollhouse', operation: 'delete' } } as const;

function normalizeBaseline<T extends HookCredentialPolicyInput>(input: T): T {
  return { ...input, baselineElements: input.baselineElements.map(element => ({ ...element,
    name: UnicodeValidator.normalize(element.name).normalizedContent })) };
}

interface DeviceSetup {
  store: HookDeviceStore;
  limits: Pick<IRateLimitStore, 'update'>;
}

function hookDeviceRoutes({ store, limits }: DeviceSetup): ConsoleModuleDescriptor['routes'] {
  const route = { ...common, entitlement: gatekeeperEntitlement, idempotency: 'not_applicable' } as const;
  return [
    { ...route, method: 'GET', path: '/api/v1/me/hooks/device/:userCode', handler: req =>
      handleDeviceRequest(req, limits, 'device_preview', userId => {
        const code = normalizeHookUserCode(req.params.userCode);
        return code ? store.preview(code, userId) : Promise.resolve(null);
      }) },
    { ...route, method: 'POST', path: '/api/v1/me/hooks/device/approve', handler: req =>
      handleDeviceRequest(req, limits, 'device_decide', userId => decideHookDevice(req.body, store, userId)) },
  ];
}

async function handleDeviceRequest(req: ConsoleRequest, limits: DeviceSetup['limits'], action: string,
  work: (userId: string) => Promise<unknown>): Promise<ConsoleHandlerResult> {
  const userId = requireConsoleAuthentication(req).userId;
  try {
    const quota = await takeHookDeviceQuota(limits, 'console', userId);
    if (!quota.result) return { status: 429, headers: noStore, body: { message: 'Too many setup code requests. Try again in a minute.' } };
    const result = await work(userId);
    return result ? { status: 200, headers: noStore, body: result }
      : { status: 404, headers: noStore, body: { message: 'This setup code was not found or has expired.' } };
  } catch (error_) {
    if (error_ instanceof InvalidDeviceDecision) {
      return { status: 400, headers: noStore, body: { code: 'invalid_hook_configuration' } };
    }
    logHookManagementFailure(action, error_);
    return { status: 503, headers: noStore, body: { code: 'hook_management_unavailable' } };
  }
}

class InvalidDeviceDecision extends Error {}

function decideHookDevice(body: unknown, store: HookDeviceStore, userId: string) {
  let code: string | null;
  let input: HookCredentialPolicyInput | null;
  try {
    const { userCode, action = 'approve', bindingMode, zeroSessionPolicy, baselineElements } = hookDeviceBody(body);
    if (action !== 'approve' && action !== 'deny') throw new InvalidDeviceDecision();
    code = normalizeHookUserCode(userCode);
    input = action === 'deny' ? null : normalizeBaseline(parseHookCredentialPolicy({
      bindingMode, zeroSessionPolicy, baselineElements,
    }));
  } catch { throw new InvalidDeviceDecision(); }
  return code ? store.decide(code, userId, input) : Promise.resolve(null);
}

async function clearInactive(req: ConsoleRequest, store: HookStore): Promise<ConsoleHandlerResult> {
  const { userId } = requireConsoleAuthentication(req);
  try {
    return { status: 200, body: { deletedCount: await store.clearInactive(userId) } };
  } catch (error_) {
    logHookManagementFailure('clear_inactive', error_);
    return { status: 503, body: { code: 'hook_management_unavailable' } };
  }
}

async function purgeInactive(req: ConsoleRequest, store: HookStore): Promise<ConsoleHandlerResult> {
  const { userId } = requireConsoleAuthentication(req);
  const id = typeof req.params.id === 'string' ? req.params.id : '';
  try { assertUuid(id, 'credentialId'); }
  catch { return { status: 400, body: { code: 'invalid_hook_configuration' } }; }
  try {
    const result = await store.purgeInactive(userId, id);
    if (result === 'deleted') return { status: 204 };
    if (result === 'active') return { status: 409, body: {
      code: 'hook_still_active', message: 'Revoke this installation before removing it.',
    } };
    return { status: 404 };
  } catch (error_) {
    logHookManagementFailure('purge_inactive', error_);
    return { status: 503, body: { code: 'hook_management_unavailable' } };
  }
}

export function createHookConsoleModule(store: HookStore, service: HostedHookService, endpoint: string,
  deviceSetup?: DeviceSetup): ConsoleModuleDescriptor {
  async function pinIsValid(userId: string, input: HookCredentialInput): Promise<boolean> {
    if (!input.pinnedSessionId) return true;
    return (await service.presence({ userId, hostPlatform: input.hostPlatform })).some(p => p.sessionId === input.pinnedSessionId);
  }
  async function mutate(req: ConsoleRequest, action: 'mint' | 'update' | 'rotate' | 'revoke'): Promise<ConsoleHandlerResult> {
    const userId = requireConsoleAuthentication(req).userId;
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    let input: HookCredentialInput | undefined;
    try {
      if (action !== 'mint') assertUuid(id, 'credentialId');
      if (action !== 'revoke') input = normalizeBaseline(parseHookCredentialInput(req.body));
    } catch { return { status: 400, body: { code: 'invalid_hook_configuration' } }; }
    try {
      if (action === 'revoke') {
        return await store.revoke(userId, id) ? { status: 204 } : { status: 404 };
      }
      if (!input) throw new Error('Hook configuration unavailable');
      if (action !== 'rotate' && !await pinIsValid(userId, input)) return { status: 400, body: { code: 'invalid_pin' } };
      const issued = action === 'mint' ? await store.issue(userId, input)
        : await store.update(userId, id, input, action === 'rotate');
      if (!issued) return { status: 404 };
      return { status: action === 'mint' ? 201 : 200, headers: { 'Cache-Control': 'no-store' }, body: {
        ...issued,
        ...(issued.token ? { profile: { version: 1, mode: 'remote', endpoint, token: issued.token, installationId: issued.credential.installationId } } : {}),
      } };
    } catch (error_) {
      logHookManagementFailure(action, error_);
      return { status: 503, body: { code: 'hook_management_unavailable' } };
    }
  }
  return { id: 'hooks', apiVersion: 'v1', capabilities: ['console:self'], routes: [
    { ...common, method: 'GET', path: '/api/v1/me/hooks', idempotency: 'not_applicable',
      entitlement: { module: 'dollhouse', operation: 'read' }, handler: async req => ({
      status: 200, body: { installations: await store.list(requireConsoleAuthentication(req).userId), endpoint },
    }) },
    { ...common, method: 'GET', path: '/api/v1/me/hooks/decisions', idempotency: 'not_applicable',
      entitlement: { module: 'dollhouse', operation: 'export' }, handler: async req => ({
      status: 200, body: { decisions: await store.decisions(requireConsoleAuthentication(req).userId) },
    }) },
    // Mint/rotate responses contain a one-time secret. They are deliberately
    // non-idempotent: the kernel must never persist these response bodies.
    { ...common, method: 'POST', path: '/api/v1/me/hooks', idempotency: 'not_applicable',
      entitlement: gatekeeperEntitlement, handler: req => mutate(req, 'mint') },
    { ...common, method: 'POST', path: '/api/v1/me/hooks/:id/rotate', idempotency: 'not_applicable',
      entitlement: gatekeeperEntitlement, handler: req => mutate(req, 'rotate') },
    { ...common, method: 'PATCH', path: '/api/v1/me/hooks/:id', idempotency: 'required',
      entitlement: gatekeeperEntitlement, handler: req => mutate(req, 'update') },
    { ...deleteRoute, path: '/api/v1/me/hooks/inactive', handler: req => clearInactive(req, store) },
    { ...deleteRoute, path: '/api/v1/me/hooks/:id/purge', handler: req => purgeInactive(req, store) },
    { ...deleteRoute, path: '/api/v1/me/hooks/:id', handler: req => mutate(req, 'revoke') },
    ...(deviceSetup ? hookDeviceRoutes(deviceSetup) : []),
  ] };
}
