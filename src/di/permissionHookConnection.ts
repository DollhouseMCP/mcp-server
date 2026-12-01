import type { SessionContext } from '../context/SessionContext.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
import type { MCPAQLHandler } from '../handlers/mcp-aql/MCPAQLHandler.js';
import { evaluateConnectionHookPolicy } from '../utils/permissionHookEvaluation.js';
import { publishLocalHookSession, verifiedHookHost } from '../utils/localPermissionHookSessions.js';
import { logger } from '../utils/logger.js';

/** Captures only this authenticated stdio connection; leadership and request claims play no role. */
export function attachPermissionHookConnection(options: {
  server: { oninitialized?: () => void; onclose?: () => void; getClientVersion?: () => { name: string } | undefined };
  handler: MCPAQLHandler;
  session: Readonly<SessionContext>;
  tracker: ContextTracker;
  runDir: string;
  policySessionId: () => string;
  whenReady: (start: () => void) => void;
}): () => Promise<void> {
  let closed = false;
  let pending: ReturnType<typeof publishLocalHookSession> | undefined;
  const close = async () => { closed = true; const handle = await pending; await handle?.close(); };
  const initialized = options.server.oninitialized;
  const previousClose = options.server.onclose;
  options.server.oninitialized = () => {
    initialized?.();
    options.whenReady(() => {
      if (closed || pending) return;
      const hostPlatform = verifiedHookHost(options.server.getClientVersion?.()?.name, process.env.DOLLHOUSE_HOOK_HOST);
      if (!hostPlatform) { logger.debug('[PermissionHooks] Initialized client has no verified hook platform'); return; }
      pending = publishLocalHookSession({ runDir: options.runDir, hostPlatform, evaluate: input => {
        if (closed) return Promise.resolve({ status: 'outage', code: 'session_unavailable' });
        const context = options.tracker.createSessionContext('llm-request', options.session, { source: 'permission-hook' });
        return options.tracker.runAsync(context, () => evaluateConnectionHookPolicy(options.handler, input, options.policySessionId()));
      } });
      void pending.then(async handle => { if (closed) await handle.close(); }).catch(() => {
        logger.warn('[PermissionHooks] Verified connection registration unavailable');
      });
    });
  };
  options.server.onclose = () => {
    try { previousClose?.(); }
    finally { void close().catch(() => logger.warn('[PermissionHooks] Connection cleanup unavailable')); }
  };
  return close;
}
