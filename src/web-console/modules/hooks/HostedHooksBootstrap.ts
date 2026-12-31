import { createHmac } from 'node:crypto';
import { AeadSecretEncryptionService } from '../../security/SecretEncryption.js';
import { PostgresHookDeviceStore } from './PostgresHookDeviceStore.js';
import { createHookDeviceRouter } from './HookDeviceRouter.js';
import type { IConsoleIdentityResolver } from '../../identity/IConsoleIdentityResolver.js';
import type { IAuthProvider } from '../../../auth/IAuthProvider.js';
import { createHookPairingRouter } from './HookPairingRouter.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { DatabaseConfirmationStore } from '../../../state/DatabaseConfirmationStore.js';
import type { DiContainerFacade } from '../../../di/DiContainerFacade.js';
import type { SessionContainerRegistry } from '../../../di/SessionContainerRegistry.js';
import type { ContextTracker } from '../../../security/encryption/ContextTracker.js';
import type { SessionResolver } from '../../../context/SessionContext.js';
import type { MCPAQLHandler } from '../../../handlers/mcp-aql/MCPAQLHandler.js';
import { PostgresHookWindowStore } from './PostgresHookWindowStore.js';
import type { AuditHmacResolver } from '../../../security/toolRedaction.js';
import type { ISessionActivationStateAdapter } from '../activations/SessionActivationStateAdapter.js';
import type { SessionExecutionReader } from '../executions/ExecutionStore.js';
import type { IPortfolioElementStore } from '../../stores/IPortfolioElementStore.js';
import type { IRuntimeSessionControlStore } from '../../services/runtime/IRuntimeSessionControlStore.js';
import { PostgresHookStore } from './PostgresHookStore.js';
import { CanonicalHostedHookPolicyReader } from './HostedHookPolicy.js';
import { HostedHookApprovals } from './HostedHookApprovals.js';
import type { ApprovalNotifier } from '../../../handlers/mcp-aql/GatekeeperSession.js';
import { HookRateLimiter } from './HookRateLimiter.js';
import { HostedHookService } from './HostedHookService.js';
import { createHostedHookRouter } from './HostedHookRouter.js';
import { createHookConsoleModule } from './HookConsoleModule.js';
import { isLoopbackHost } from '../../../auth/oauth/url.js';

export function bootstrapHostedHooks(options: {
  identityResolver: IConsoleIdentityResolver;
  db: DatabaseInstance; container: DiContainerFacade; publicBaseUrl: string; opaqueValueHmacKey: Buffer;
  runtime: IRuntimeSessionControlStore; activations: ISessionActivationStateAdapter;
  executions: SessionExecutionReader; portfolio: IPortfolioElementStore;
}) {
  const endpoint = new URL('/hooks/v1/evaluate', options.publicBaseUrl);
  if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && isLoopbackHost(endpoint.hostname))) ||
      endpoint.username || endpoint.password) throw new Error('Hosted hooks require HTTPS');
  const auditHmac = options.container.resolve<AuditHmacResolver>('AuditHmacResolver');
  const store = new PostgresHookStore(options.db);
  const registry = options.container.hasRegistration('SessionContainerRegistry')
    ? options.container.resolve<SessionContainerRegistry>('SessionContainerRegistry') : undefined;
  const policy = new CanonicalHostedHookPolicyReader({ ...options,
    storageDb: options.container.hasRegistration('DatabaseInstance')
      ? options.container.resolve<DatabaseInstance>('DatabaseInstance') : options.db,
    withContext: (userId, sessionId, work) => {
      const tracker = options.container.resolve<ContextTracker>('ContextTracker');
      return tracker.runAsync(tracker.createSessionContext('llm-request', {
        userId, sessionId, tenantId: userId, transport: 'http', createdAt: Date.now(), roles: [],
      }, { source: 'hosted-hook' }), work);
    },
    livePolicy: async (userId, sessionId) => {
      const child = registry?.get(sessionId);
      if (!child) return null;
      const verified = child.resolve<SessionResolver>('SessionResolver')(undefined);
      if (verified.userId !== userId || verified.sessionId !== sessionId) throw new Error('Verified hook session mismatch');
      return child.resolve<MCPAQLHandler>('mcpAqlHandler').getActiveElementsForGatekeeperPolicy();
    },
  });
  const approvals = new HostedHookApprovals({ auditHmac,
    onApprovalCreated: options.container.hasRegistration('ApprovalNotifier')
      ? options.container.resolve<ApprovalNotifier>('ApprovalNotifier') : undefined,
    confirmationStore: (userId, sessionId) => new DatabaseConfirmationStore(options.db, userId, sessionId, auditHmac) });
  const windows = new PostgresHookWindowStore(options.db);
  const limiter = new HookRateLimiter(windows);
  const service = new HostedHookService({ store, runtime: options.runtime, policy, approvals, limiter, auditHmac });
  const key = createHmac('sha256', options.opaqueValueHmacKey).update('hook-device-handoff:v1').digest();
  const devices = new PostgresHookDeviceStore(options.db, store,
    new AeadSecretEncryptionService({ keyId: 'hook-device-v1', key }), endpoint.href);
  const router = createHostedHookRouter(store, service);
  router.use(createHookDeviceRouter(devices, windows, endpoint.origin));
  if (options.container.hasRegistration('AuthProvider')) {
    router.use(createHookPairingRouter({ store, endpoint: endpoint.href, identity: options.identityResolver,
      auth: options.container.resolve<IAuthProvider>('AuthProvider'), windows }));
  }
  return { store, service, router, module: createHookConsoleModule(store, service, endpoint.href, { store: devices, limits: windows }) };
}
