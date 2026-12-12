/**
 * SessionContainerRegistry
 *
 * Root-scoped registry for HTTP session child containers. Long-lived root
 * services use this registry to resolve the active session container from
 * ContextTracker without capturing session-scoped services at startup.
 */

import type { SessionContext } from '../context/SessionContext.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
import { logger } from '../utils/logger.js';
import type { SessionContainer } from './SessionContainer.js';
import type { UserScope } from './UserScope.js';
import { validateUserId } from '../paths/validateUserId.js';
import { visitSequentially } from '../utils/visitSequentially.js';

type ContextTrackerProvider = () => ContextTracker | undefined;

export class SessionScopeUnavailableError extends Error {
  readonly code = 'SESSION_SCOPE_UNAVAILABLE';

  constructor(readonly serviceName: string) {
    super(`Service '${serviceName}' is unavailable in this scope`);
    this.name = 'SessionScopeUnavailableError';
  }
}

export class SessionContainerRegistry {
  private readonly containers = new Map<string, SessionContainer>();

  private readonly userScopes = new Map<string, UserScope>();

  constructor(
    private readonly getContextTracker: ContextTrackerProvider,
    private readonly createUserScope: (userId: string) => UserScope,
  ) {}

  getUserScope(userId: string): UserScope {
    validateUserId(userId);
    let scope = this.userScopes.get(userId);
    if (!scope) {
      scope = this.createUserScope(userId);
      this.userScopes.set(userId, scope);
    }
    return scope;
  }

  async shutdownUserScopes(): Promise<boolean[]> {
    const receipts: boolean[] = [];
    // Removing each owner before awaiting lets the iterator include later admissions.
    await visitSequentially(this.userScopes.entries(), async ([userId, scope]) => {
      this.userScopes.delete(userId);
      receipts.push(await scope.shutdown());
    });
    return receipts;
  }

  register(sessionId: string, container: SessionContainer): void {
    this.containers.set(sessionId, container);
  }

  get(sessionId: string): SessionContainer | undefined {
    return this.containers.get(sessionId);
  }

  unregister(sessionId: string): void {
    this.containers.delete(sessionId);
  }

  getActiveContainer(): SessionContainer | UserScope | undefined {
    const session = this.getActiveSession();
    if (session?.transport !== 'http') return undefined;
    return this.get(session.sessionId) ?? this.getUserScope(session.userId);
  }

  getRegisteredSession(): SessionContainer | undefined {
    const session = this.getActiveSession();
    return session?.transport === 'http' ? this.get(session.sessionId) : undefined;
  }

  private getActiveSession(): SessionContext | undefined {
    try {
      return this.getContextTracker()?.getSessionContext();
    } catch (error) {
      logger.debug('[SessionContainerRegistry] Failed to read active session context', {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }
}
