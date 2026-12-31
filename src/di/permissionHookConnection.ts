import type { SessionContext } from '../context/SessionContext.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
import type { MCPAQLHandler } from '../handlers/mcp-aql/MCPAQLHandler.js';
import { evaluateConnectionHookPolicy } from '../utils/permissionHookEvaluation.js';
import { setHookConnectionWarning } from '../utils/permissionHookReadiness.js';
import { markHookInitializing, publishLocalHookSession, verifiedHookHost } from '../utils/localPermissionHookSessions.js';
import { logger } from '../utils/logger.js';

/** Captures only this authenticated stdio connection; leadership and request claims play no role. */
export function attachPermissionHookConnection(options: {
  server: { oninitialized?: () => void; onclose?: () => void; getClientVersion?: () => { name: string } | undefined };
  handler: MCPAQLHandler;
  session: Readonly<SessionContext>;
  tracker: ContextTracker;
  runDir: string;
  whenReady: (start: () => void) => void;
}): () => Promise<void> {
  const connection = Symbol('stdio hook connection');
  let closed = false;
  let started = false;
  let pending: ReturnType<typeof publishLocalHookSession> | undefined;
  let startup: ReturnType<typeof markHookInitializing> | undefined;

  const warn = (message: string) => {
    if (closed) return;
    setHookConnectionWarning(connection, message);
    logger.warn(`[PermissionHooks] ${message}`);
  };
  let clearing: Promise<void> | undefined;
  const clearStartup = () => {
    clearing ??= startup?.then(remove => remove());
    return clearing;
  };
  const close = async () => {
    closed = true;
    setHookConnectionWarning(connection);
    try { await (await pending)?.close(); }
    finally { await clearStartup(); }
  };
  const publish = (hostPlatform: string) => {
    if (closed || pending) return;
    const inSession = async <T>(read: () => Promise<T>) => {
      if (closed) throw new Error('Hook connection closed');
      const context = options.tracker.createSessionContext('llm-request', options.session, { source: 'permission-hook' });
      return options.tracker.runAsync(context, read);
    };
    pending = publishLocalHookSession({
      runDir: options.runDir, hostPlatform,
      evaluate: input => inSession(() => evaluateConnectionHookPolicy(options.handler, input)),
      recover: () => inSession(() => options.handler.recoverAfterCompaction()),
    });
    // Keep the unready marker until an authenticated policy peer is discoverable.
    void pending.then(async () => {
      await clearStartup();
      setHookConnectionWarning(connection);
    }).catch(() => warn('Verified hook connection registration unavailable.'));
  };
  const initialized = options.server.oninitialized;
  const previousClose = options.server.onclose;
  options.server.oninitialized = () => {
    initialized?.();
    if (closed || started) return;
    started = true;
    const host = verifiedHookHost(options.server.getClientVersion?.()?.name, process.env.DOLLHOUSE_HOOK_HOST);
    if (!host) {
      warn('Initialized MCP client has no verified hook platform. Set DOLLHOUSE_HOOK_HOST=<platform> in its server configuration.');
      return;
    }
    setHookConnectionWarning(connection, 'session_initializing: waiting for verified hook policy presence.');
    options.whenReady(() => publish(host));
    if (!pending && !closed) {
      startup = markHookInitializing(options.runDir, host);
      void startup.catch(() => warn('Unable to record initializing hook connection.'));
    }
  };
  options.server.onclose = () => {
    try { previousClose?.(); }
    finally { void close().catch(() => logger.warn('[PermissionHooks] Connection cleanup unavailable')); }
  };
  return close;
}
