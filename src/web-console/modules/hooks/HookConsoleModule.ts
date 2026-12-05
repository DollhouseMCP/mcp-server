import type { ConsoleHandlerResult, ConsoleModuleDescriptor, ConsoleRequest } from '../../platform/ConsolePlatformTypes.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import { parseHookCredentialInput, type HookCredentialInput, type HookStore } from './HookTypes.js';
import type { HostedHookService } from './HostedHookService.js';
import { assertUuid } from '../../stores/ConsoleStoreValidation.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';

export function createHookConsoleModule(store: HookStore, service: HostedHookService, endpoint: string): ConsoleModuleDescriptor {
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
      if (action !== 'revoke') {
        const parsed = parseHookCredentialInput(req.body);
        input = { ...parsed, baselineElements: parsed.baselineElements.map(element => ({ ...element,
          name: UnicodeValidator.normalize(element.name).normalizedContent })) };
      }
    } catch { return { status: 400, body: { code: 'invalid_hook_configuration' } }; }
    try {
      if (action === 'revoke') {
        assertUuid(id, 'credentialId');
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
    } catch { return { status: 503, body: { code: 'hook_management_unavailable' } }; }
  }
  const common = { audience: 'self', requiredCapability: 'console:self', ownership: 'authenticated_user',
    elevation: 'none', privacyClass: 'self_private' } as const;
  return { id: 'hooks', apiVersion: 'v1', capabilities: ['console:self'], routes: [
    { ...common, method: 'GET', path: '/api/v1/me/hooks', idempotency: 'not_applicable',
      entitlement: { module: 'gateway', operation: 'read' }, handler: async req => ({
      status: 200, body: { installations: await store.list(requireConsoleAuthentication(req).userId), endpoint },
    }) },
    { ...common, method: 'GET', path: '/api/v1/me/hooks/decisions', idempotency: 'not_applicable',
      entitlement: { module: 'gateway', operation: 'export' }, handler: async req => ({
      status: 200, body: { decisions: await store.decisions(requireConsoleAuthentication(req).userId) },
    }) },
    // Mint/rotate responses contain a one-time secret. They are deliberately
    // non-idempotent: the kernel must never persist these response bodies.
    { ...common, method: 'POST', path: '/api/v1/me/hooks', idempotency: 'not_applicable',
      entitlement: { module: 'gateway', operation: 'write', resource: 'module_access', requirePaidModule: true }, handler: req => mutate(req, 'mint') },
    { ...common, method: 'POST', path: '/api/v1/me/hooks/:id/rotate', idempotency: 'not_applicable',
      entitlement: { module: 'gateway', operation: 'write', resource: 'module_access', requirePaidModule: true }, handler: req => mutate(req, 'rotate') },
    { ...common, method: 'PATCH', path: '/api/v1/me/hooks/:id', idempotency: 'required',
      entitlement: { module: 'gateway', operation: 'write', resource: 'module_access', requirePaidModule: true }, handler: req => mutate(req, 'update') },
    { ...common, method: 'DELETE', path: '/api/v1/me/hooks/:id', idempotency: 'required',
      entitlement: { module: 'gateway', operation: 'delete' }, handler: req => mutate(req, 'revoke') },
  ] };
}
