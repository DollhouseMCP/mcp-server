import type { RequestHandler } from 'express';

import type { Principal } from '../../billing/model.js';
import type {
  EntitlementEnforcer,
  NumericQuotaResource,
  QuotaUsageCheck,
} from '../../billing/EntitlementEnforcer.js';
import { BILLING_SERVICE_NAMES } from '../../billing/BillingServiceNames.js';
import { EntitlementDeniedError } from '../../billing/EntitlementDeniedError.js';
import type { DiContainerFacade } from '../../di/DiContainerFacade.js';
import type {
  ConsoleQuotaDelta,
  ConsoleRequest,
  ConsoleRouteDefinition,
  ConsoleRouteEntitlementPolicy,
} from '../platform/ConsolePlatformTypes.js';
import type { IRuntimeSessionControlStore } from '../services/runtime/IRuntimeSessionControlStore.js';
import { requireConsoleAuthentication } from './ConsoleAuthentication.js';

export type { ConsoleQuotaDelta, ConsoleRouteEntitlementPolicy };

/**
 * Route-level hosted entitlement policy for the web console.
 *
 * This layer only gates per-module access (paid modules, grace read-only) and
 * the session quota. Element and storage quotas are NOT enforced here: every
 * element write — console routes, MCP tools, imports, installs — reaches the
 * database through a storage layer that consults the single DI-registered
 * `ElementWriteAdmissionPort` (`src/billing`), so there is exactly one choke
 * point and no route can bypass it.
 */
export interface ConsoleUsageProvider {
  getActiveSessionCount?(userId: string): Promise<number>;
}

export interface ConsoleEntitlementEnforcementOptions {
  readonly enforcer: EntitlementEnforcer;
  readonly usageProvider?: ConsoleUsageProvider;
  /** Optional principal resolver; defaults to `{ userId: auth.userId }`. */
  readonly resolvePrincipal?: (req: ConsoleRequest) => Principal;
}

const PASS_THROUGH: RequestHandler = (_request, _response, next): void => next();

function resolveRoutePrincipal(
  req: ConsoleRequest,
  options: ConsoleEntitlementEnforcementOptions,
): Principal {
  return options.resolvePrincipal
    ? options.resolvePrincipal(req)
    : { userId: requireConsoleAuthentication(req).userId };
}

/**
 * Evaluate a single route entitlement policy for an authenticated console
 * request. Returns `null` when allowed, or the denial decision when rejected.
 * Reads, exports, and deletes never reach the billing database: the enforcer
 * short-circuits them before any entitlement lookup.
 */
export async function evaluateRouteEntitlementPolicy(
  policy: ConsoleRouteEntitlementPolicy,
  req: ConsoleRequest,
  options: ConsoleEntitlementEnforcementOptions,
): Promise<EntitlementDeniedError['decision'] | null> {
  if (!options.enforcer.isEnabled()) {
    return null;
  }

  const operation = policy.resolveOperation ? policy.resolveOperation(req) : policy.operation;
  if (operation === 'deterministic_gatekeeper' || policy.resource === 'deterministic_gatekeeper') {
    return null;
  }

  const principal = resolveRoutePrincipal(req, options);
  const decision = await options.enforcer.check({
    principal,
    module: policy.module,
    operation,
    resource: policy.resource,
    requirePaidModule: policy.requirePaidModule,
    resolveQuotas: policy.resolveQuotaDeltas
      ? async () => {
          const deltas = await policy.resolveQuotaDeltas!(req);
          if (deltas.length === 0) return [];
          if (!options.usageProvider) {
            throw new Error('Usage provider is unavailable for required quota check');
          }
          return measureConsoleQuotas(requireConsoleAuthentication(req).userId, deltas, options.usageProvider);
        }
      : undefined,
  });

  return decision.allowed ? null : decision;
}

/**
 * Evaluate entitlement enforcement for a `ConsoleRouteDefinition` inside the
 * secured router execution path (after idempotency replay checks). Throws
 * `EntitlementDeniedError` when denied.
 */
export async function assertConsoleRouteEntitled(
  route: ConsoleRouteDefinition,
  req: ConsoleRequest,
  options?: ConsoleEntitlementEnforcementOptions | null,
): Promise<void> {
  if (!options?.enforcer.isEnabled() || !route.entitlement) {
    return;
  }
  const denial = await evaluateRouteEntitlementPolicy(route.entitlement, req, options);
  if (denial) {
    throw new EntitlementDeniedError(denial);
  }
}

/** Check a route's entitlement policy, then run the route. */
export async function executeWithConsoleRouteEntitlement<T>(
  route: ConsoleRouteDefinition,
  req: ConsoleRequest,
  options: ConsoleEntitlementEnforcementOptions | null | undefined,
  execute: () => Promise<T>,
): Promise<T> {
  await assertConsoleRouteEntitled(route, req, options);
  return execute();
}

/**
 * Create entitlement middleware for a console route.
 *
 * - Returns a zero-overhead pass-through when options are omitted, when
 *   `DOLLHOUSE_BILLING_ENABLED=false`, or when a route does not declare an
 *   entitlement policy (admin, auth, health, profile, security, etc.).
 * - Reads, exports, and deletes remain accessible throughout PastDue,
 *   GraceReadOnly, and FreeHosted states.
 */
export function createConsoleEntitlementMiddleware(
  route: ConsoleRouteDefinition,
  options?: ConsoleEntitlementEnforcementOptions | null,
): RequestHandler {
  if (!options?.enforcer.isEnabled() || !route.entitlement) {
    return PASS_THROUGH;
  }
  return createRouteEntitlementMiddleware(route.entitlement, options);
}

/** Standalone Express middleware enforcing a single route entitlement policy. */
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
      const denial = await evaluateRouteEntitlementPolicy(policy, req, options);
      if (!denial) {
        next();
        return;
      }
      response.status(denial.status).json(denial.payload);
    })().catch(next);
  };
}

export async function measureConsoleQuotas(
  userId: string,
  deltas: readonly ConsoleQuotaDelta[],
  usageProvider: ConsoleUsageProvider,
): Promise<readonly QuotaUsageCheck[]> {
  return Promise.all(
    deltas.map(async item => ({
      resource: item.resource,
      current: await readRequiredUsage(userId, item.resource, usageProvider),
      delta: item.delta,
    })),
  );
}

async function readRequiredUsage(
  userId: string,
  resource: NumericQuotaResource,
  usageProvider: ConsoleUsageProvider,
): Promise<number> {
  const measured = resource === 'sessions' && usageProvider.getActiveSessionCount
    ? await usageProvider.getActiveSessionCount(userId)
    : undefined;
  if (measured === undefined || !Number.isFinite(measured) || measured < 0) {
    throw new Error(`Required usage metric "${resource}" is unavailable`);
  }
  return measured;
}

/**
 * Build a `ConsoleUsageProvider` backed by the runtime session store. Element
 * and storage usage are measured by the storage-layer reporter inside element
 * write admission, never here.
 */
export function createStoreBackedUsageProvider(options: {
  readonly runtimeStore?: IRuntimeSessionControlStore | null;
  readonly now?: () => Date;
}): ConsoleUsageProvider {
  const now = options.now ?? (() => new Date());
  const runtimeStore = options.runtimeStore;
  return runtimeStore
    ? { getActiveSessionCount: (userId: string) => runtimeStore.countActivePresenceByUser(userId, now()) }
    : {};
}

export interface ResolveWebConsoleEntitlementEnforcementInput {
  readonly container: DiContainerFacade;
  readonly runtimeStore: IRuntimeSessionControlStore;
  readonly now?: () => Date;
}

/**
 * Resolve hosted entitlement enforcement for the web console from the single
 * enforcer `BillingServiceRegistrar` registers in DI. Returns `null` (clean
 * pass-through) when billing is disabled or the deployment is local/file mode,
 * where no enforcer is registered.
 */
export function resolveWebConsoleEntitlementEnforcement(
  input: ResolveWebConsoleEntitlementEnforcementInput,
): ConsoleEntitlementEnforcementOptions | null {
  if (!input.container.hasRegistration(BILLING_SERVICE_NAMES.entitlementEnforcer)) {
    return null;
  }
  const enforcer = input.container.resolve<EntitlementEnforcer>(BILLING_SERVICE_NAMES.entitlementEnforcer);
  if (!enforcer.isEnabled()) {
    return null;
  }
  return {
    enforcer,
    usageProvider: createStoreBackedUsageProvider({ runtimeStore: input.runtimeStore, now: input.now }),
  };
}
