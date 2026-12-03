import type { RequestHandler } from 'express';

import type { Principal } from '../../billing/model.js';
import type {
  EntitlementEnforcer,
  NumericQuotaResource,
  QuotaUsageCheck,
} from '../../billing/EntitlementEnforcer.js';
import type {
  ConsoleQuotaDelta,
  ConsoleRequest,
  ConsoleRouteDefinition,
  ConsoleRouteEntitlementPolicy,
} from '../platform/ConsolePlatformTypes.js';
import type { IRuntimeSessionControlStore } from '../services/runtime/IRuntimeSessionControlStore.js';
import type { IPortfolioElementStore } from '../stores/IPortfolioElementStore.js';
import { requireConsoleAuthentication } from './ConsoleAuthentication.js';

export type { ConsoleQuotaDelta, ConsoleRouteEntitlementPolicy };

export interface ConsoleUsageProvider {
  getElementCount?(userId: string): Promise<number>;
  getStorageBytes?(userId: string): Promise<number>;
  getActiveSessionCount?(userId: string): Promise<number>;
}

export interface ConsoleEntitlementEnforcementOptions {
  readonly enforcer: EntitlementEnforcer;
  readonly usageProvider?: ConsoleUsageProvider;
  /** Optional principal resolver; defaults to `{ userId: auth.userId }`. */
  readonly resolvePrincipal?: (req: ConsoleRequest) => Principal;
}

const PASS_THROUGH: RequestHandler = (_request, _response, next): void => next();

/**
 * Create entitlement & quota enforcement middleware for a console route.
 *
 * - Returns a zero-overhead pass-through when options are omitted, when
 *   `DOLLHOUSE_BILLING_ENABLED=false`, or when a route does not declare an
 *   entitlement policy (admin, auth, health, profile, security, etc.).
 * - Local open-source AGPL mode (`LocalEntitlements`) and deterministic
 *   Gatekeeper routes always pass through without metering or gating.
 * - Reads, exports, and deletes remain accessible throughout PastDue,
 *   GraceReadOnly, and FreeHosted states.
 * - Hosted mutating writes that exceed tier limits, hit 30-day per-module
 *   `GraceReadOnly`, target an unentitled module, or encounter `unavailable`
 *   entitlement state fail closed with the structured upgrade/error payload.
 */
export function createConsoleEntitlementMiddleware(
  route: ConsoleRouteDefinition,
  options?: ConsoleEntitlementEnforcementOptions | null,
): RequestHandler {
  if (!options || !options.enforcer.isEnabled() || !route.entitlement) {
    return PASS_THROUGH;
  }
  return createRouteEntitlementMiddleware(route.entitlement, options);
}

/**
 * Standalone Express middleware enforcing a single route entitlement policy.
 */
export function createRouteEntitlementMiddleware(
  policy: ConsoleRouteEntitlementPolicy,
  options: ConsoleEntitlementEnforcementOptions,
): RequestHandler {
  if (!options.enforcer.isEnabled()) {
    return PASS_THROUGH;
  }

  return (request, response, next): void => {
    const req = request as ConsoleRequest;
    void (async (): Promise<void> => {
      const operation = policy.resolveOperation ? policy.resolveOperation(req) : policy.operation;

      if (operation === 'deterministic_gatekeeper' || policy.resource === 'deterministic_gatekeeper') {
        next();
        return;
      }

      const auth = requireConsoleAuthentication(req);
      const principal = options.resolvePrincipal ? options.resolvePrincipal(req) : { userId: auth.userId };

      const decision = await options.enforcer.check({
        principal,
        module: policy.module,
        operation,
        resource: policy.resource,
        requirePaidModule: policy.requirePaidModule,
        resolveQuotas: policy.resolveQuotaDeltas && options.usageProvider
          ? () => measureQuotas(auth.userId, policy.resolveQuotaDeltas!(req), options.usageProvider!)
          : undefined,
      });

      if (decision.allowed) {
        next();
        return;
      }

      response.status(decision.status).json(decision.payload);
    })().catch(next);
  };
}

async function measureQuotas(
  userId: string,
  deltas: readonly ConsoleQuotaDelta[],
  usageProvider: ConsoleUsageProvider,
): Promise<readonly QuotaUsageCheck[]> {
  const checks: QuotaUsageCheck[] = [];
  for (const item of deltas) {
    const current = await readCurrentUsage(userId, item.resource, usageProvider);
    if (current !== null) {
      checks.push({
        resource: item.resource,
        current,
        delta: item.delta,
      });
    }
  }
  return checks;
}

async function readCurrentUsage(
  userId: string,
  resource: NumericQuotaResource,
  usageProvider: ConsoleUsageProvider,
): Promise<number | null> {
  switch (resource) {
    case 'elements':
      return usageProvider.getElementCount ? await usageProvider.getElementCount(userId) : null;
    case 'storage_bytes':
      return usageProvider.getStorageBytes ? await usageProvider.getStorageBytes(userId) : null;
    case 'sessions':
      return usageProvider.getActiveSessionCount ? await usageProvider.getActiveSessionCount(userId) : null;
  }
}

/**
 * Estimate UTF-8 byte size of a portfolio element mutation request payload.
 */
export function estimatePortfolioElementPayloadBytes(body: unknown): number {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 0;
  const record = body as Record<string, unknown>;
  let total = 0;
  if (typeof record.content === 'string') {
    total += Buffer.byteLength(record.content, 'utf8');
  }
  if (record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)) {
    total += Buffer.byteLength(JSON.stringify(record.metadata), 'utf8');
  }
  return total;
}

/**
 * Push-only portfolio sync exports user data out to GitHub and remains
 * accessible throughout PastDue, GraceReadOnly, and FreeHosted states.
 */
export function isPortfolioExportSyncRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return (body as Record<string, unknown>).direction === 'push';
}

export interface StoreBackedUsageProviderOptions {
  readonly portfolioStore?: IPortfolioElementStore | null;
  readonly runtimeStore?: IRuntimeSessionControlStore | null;
  readonly storageBytesReader?: (userId: string) => Promise<number>;
  readonly now?: () => Date;
}

const SESSION_COUNT_QUERY_LIMIT = 500;

/**
 * Build a `ConsoleUsageProvider` backed by the console's portfolio and runtime
 * session stores for hosted quota checks.
 */
export function createStoreBackedUsageProvider(
  options: StoreBackedUsageProviderOptions,
): ConsoleUsageProvider {
  const now = options.now ?? (() => new Date());
  return {
    ...(options.portfolioStore ? {
      getElementCount: async (userId: string): Promise<number> => {
        const base = options.portfolioStore!;
        const store = base.bindForOperation ? await base.bindForOperation(userId) : base;
        store.assertOperationBinding?.();
        const report = await store.summarizeByUser(userId);
        store.assertOperationBinding?.();
        return report.items.length;
      },
    } : {}),
    ...(options.storageBytesReader ? {
      getStorageBytes: options.storageBytesReader,
    } : {}),
    ...(options.runtimeStore ? {
      getActiveSessionCount: async (userId: string): Promise<number> => {
        const currentTime = now().getTime();
        const sessions = await options.runtimeStore!.listPresenceByUser(userId, { limit: SESSION_COUNT_QUERY_LIMIT });
        return sessions.filter(
          session => session.status === 'active'
            && session.closedAt === null
            && session.leaseUntil.getTime() > currentTime,
        ).length;
      },
    } : {}),
  };
}
