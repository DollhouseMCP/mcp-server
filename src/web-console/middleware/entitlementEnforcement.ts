import { eq, sql } from 'drizzle-orm';
import type { RequestHandler } from 'express';

import {
  DEFAULT_HOSTED_PLAN_CATALOG,
  type PlanCatalog,
  type Principal,
} from '../../billing/model.js';
import { createEntitlementReader, type EntitlementStore } from '../../billing/EntitlementReader.js';
import {
  EntitlementEnforcer,
  type EntitlementDenyDecision,
  type NumericQuotaResource,
  type QuotaUsageCheck,
} from '../../billing/EntitlementEnforcer.js';
import { PostgresBilling } from '../../billing/PostgresBilling.js';
import { env } from '../../config/env.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { withUserRead } from '../../database/rls.js';
import { elements } from '../../database/schema/elements.js';
import type { DiContainerFacade } from '../../di/DiContainerFacade.js';
import type { WebConsoleActivationProfile } from '../WebConsoleProductionActivation.js';
import type {
  ConsoleQuotaDelta,
  ConsoleQuotaDeltaContext,
  ConsoleRequest,
  ConsoleRouteDefinition,
  ConsoleRouteEntitlementPolicy,
} from '../platform/ConsolePlatformTypes.js';
import type { IRuntimeSessionControlStore } from '../services/runtime/IRuntimeSessionControlStore.js';
import {
  canonicalizePortfolioElementName,
  isConsolePortfolioElementType,
  type IPortfolioElementStore,
} from '../stores/IPortfolioElementStore.js';
import { requireConsoleAuthentication } from './ConsoleAuthentication.js';

export type { ConsoleQuotaDelta, ConsoleQuotaDeltaContext, ConsoleRouteEntitlementPolicy };

export interface ConsoleUsageProvider {
  getElementCount?(userId: string): Promise<number>;
  getStorageBytes?(userId: string): Promise<number>;
  getActiveSessionCount?(userId: string): Promise<number>;
  /**
   * Compute the net storage byte delta (`replacementBytes - existingBytes`)
   * for an in-place portfolio element update (`PATCH`).
   */
  getPortfolioElementStorageDelta?(
    userId: string,
    type: string,
    name: string,
    patchBody: unknown,
  ): Promise<number>;
}

export interface ConsoleEntitlementEnforcementOptions {
  readonly enforcer: EntitlementEnforcer;
  readonly usageProvider?: ConsoleUsageProvider;
  /** Optional principal resolver; defaults to `{ userId: auth.userId }`. */
  readonly resolvePrincipal?: (req: ConsoleRequest) => Principal;
}

const PASS_THROUGH: RequestHandler = (_request, _response, next): void => next();

/**
 * Thrown when a hosted entitlement or quota check rejects a route execution
 * before any side effects occur. Allows the idempotency layer to release the
 * unused claim while returning the structured HTTP 402/403/503 upgrade payload.
 */
export class ConsoleEntitlementDeniedError extends Error {
  constructor(readonly decision: EntitlementDenyDecision) {
    super(decision.payload.error.message);
    this.name = 'ConsoleEntitlementDeniedError';
  }
}

export function isConsoleEntitlementDeniedError(error: unknown): error is ConsoleEntitlementDeniedError {
  return error instanceof ConsoleEntitlementDeniedError;
}

/**
 * Evaluate a single route entitlement policy for an authenticated console
 * request. Returns `null` when allowed, or the `EntitlementDenyDecision` when
 * rejected.
 */
export async function evaluateRouteEntitlementPolicy(
  policy: ConsoleRouteEntitlementPolicy,
  req: ConsoleRequest,
  options: ConsoleEntitlementEnforcementOptions,
): Promise<EntitlementDenyDecision | null> {
  if (!options.enforcer.isEnabled()) {
    return null;
  }

  const operation = policy.resolveOperation ? policy.resolveOperation(req) : policy.operation;

  if (operation === 'deterministic_gatekeeper' || policy.resource === 'deterministic_gatekeeper') {
    return null;
  }

  const auth = requireConsoleAuthentication(req);
  const principal = options.resolvePrincipal ? options.resolvePrincipal(req) : { userId: auth.userId };

  const decision = await options.enforcer.check({
    principal,
    module: policy.module,
    operation,
    resource: policy.resource,
    requirePaidModule: policy.requirePaidModule,
    resolveQuotas: policy.resolveQuotaDeltas
      ? async () => {
          const deltaContext: ConsoleQuotaDeltaContext = {
            userId: auth.userId,
            ...(options.usageProvider?.getPortfolioElementStorageDelta
              ? {
                  resolvePortfolioElementUpdateDelta: (type: string, name: string, patchBody: unknown) =>
                    options.usageProvider!.getPortfolioElementStorageDelta!(auth.userId, type, name, patchBody),
                }
              : {}),
          };
          const deltas = await policy.resolveQuotaDeltas!(req, deltaContext);
          if (deltas.length === 0) return [];
          if (!options.usageProvider) {
            throw new Error('Usage provider is unavailable for required quota check');
          }
          return await measureConsoleQuotas(auth.userId, deltas, options.usageProvider);
        }
      : undefined,
  });

  return decision.allowed ? null : decision;
}

/**
 * Evaluate entitlement enforcement for a `ConsoleRouteDefinition` inside the
 * secured router execution path (after idempotency replay checks). Throws
 * `ConsoleEntitlementDeniedError` when denied.
 */
export async function assertConsoleRouteEntitled(
  route: ConsoleRouteDefinition,
  req: ConsoleRequest,
  options?: ConsoleEntitlementEnforcementOptions | null,
): Promise<void> {
  if (!options || !options.enforcer.isEnabled() || !route.entitlement) {
    return;
  }
  const denial = await evaluateRouteEntitlementPolicy(route.entitlement, req, options);
  if (denial) {
    throw new ConsoleEntitlementDeniedError(denial);
  }
}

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
 *   `GraceReadOnly`, target an unentitled module, lack required usage
 *   measurements, or encounter `unavailable` entitlement state fail closed with
 *   the structured upgrade/error payload.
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
  const checks: QuotaUsageCheck[] = [];
  for (const item of deltas) {
    const current = await readRequiredUsage(userId, item.resource, usageProvider);
    checks.push({
      resource: item.resource,
      current,
      delta: item.delta,
    });
  }
  return checks;
}

async function readRequiredUsage(
  userId: string,
  resource: NumericQuotaResource,
  usageProvider: ConsoleUsageProvider,
): Promise<number> {
  let measured: number | undefined;
  switch (resource) {
    case 'elements':
      measured = usageProvider.getElementCount ? await usageProvider.getElementCount(userId) : undefined;
      break;
    case 'storage_bytes':
      measured = usageProvider.getStorageBytes ? await usageProvider.getStorageBytes(userId) : undefined;
      break;
    case 'sessions':
      measured = usageProvider.getActiveSessionCount ? await usageProvider.getActiveSessionCount(userId) : undefined;
      break;
  }
  if (measured === undefined || !Number.isFinite(measured) || measured < 0) {
    throw new Error(`Required usage metric "${resource}" is unavailable`);
  }
  return measured;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Estimate UTF-8 byte size of a portfolio element mutation request payload.
 */
export function estimatePortfolioElementPayloadBytes(body: unknown): number {
  if (!isPlainObject(body)) return 0;
  let total = 0;
  if (typeof body.content === 'string') {
    total += Buffer.byteLength(body.content, 'utf8');
  }
  if (isPlainObject(body.metadata)) {
    total += Buffer.byteLength(JSON.stringify(body.metadata), 'utf8');
  }
  return total;
}

/**
 * Push-only portfolio sync exports user data out to GitHub and remains
 * accessible throughout PastDue, GraceReadOnly, and FreeHosted states.
 */
export function isPortfolioExportSyncRequest(body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  return body.direction === 'push';
}

export interface StoreBackedUsageProviderOptions {
  readonly portfolioStore?: IPortfolioElementStore | null;
  readonly runtimeStore?: IRuntimeSessionControlStore | null;
  readonly database?: DatabaseInstance | null;
  readonly storageBytesReader?: (userId: string) => Promise<number>;
  readonly now?: () => Date;
}

const SESSION_COUNT_QUERY_LIMIT = 500;

async function queryCanonicalElementStorageBytes(
  database: DatabaseInstance,
  userId: string,
): Promise<number> {
  const rows = await withUserRead(database, userId, tx =>
    tx
      .select({
        totalBytes: sql<number>`COALESCE(SUM(octet_length(${elements.rawContent})), 0)`,
      })
      .from(elements)
      .where(eq(elements.userId, userId)),
  );
  return Number(rows[0]?.totalBytes ?? 0);
}

async function computeStoreElementStorageBytes(
  baseStore: IPortfolioElementStore,
  userId: string,
): Promise<number> {
  const store = baseStore.bindForOperation ? await baseStore.bindForOperation(userId) : baseStore;
  store.assertOperationBinding?.();
  const report = await store.summarizeByUser(userId);
  store.assertOperationBinding?.();
  let total = 0;
  for (const item of report.items) {
    const detail = await store.findByName(userId, item.type, item.canonicalName);
    store.assertOperationBinding?.();
    if (detail) {
      total += estimatePortfolioElementPayloadBytes({
        content: detail.content,
        metadata: detail.metadata,
      });
    }
  }
  return total;
}

async function computePortfolioUpdateStorageDelta(
  baseStore: IPortfolioElementStore,
  userId: string,
  type: string,
  name: string,
  patchBody: unknown,
): Promise<number> {
  if (!isConsolePortfolioElementType(type) || name.trim() === '') {
    return 0;
  }
  const canonicalName = canonicalizePortfolioElementName(name);
  if (canonicalName === '') return 0;

  const store = baseStore.bindForOperation ? await baseStore.bindForOperation(userId) : baseStore;
  store.assertOperationBinding?.();
  const existing = await store.findByName(userId, type, canonicalName);
  store.assertOperationBinding?.();
  if (!existing) {
    // Non-existent target will be rejected with 404 by PortfolioService.
    return 0;
  }

  const existingBytes = estimatePortfolioElementPayloadBytes({
    content: existing.content,
    metadata: existing.metadata,
  });
  const patch = isPlainObject(patchBody) ? patchBody : {};
  const nextContent = typeof patch.content === 'string' ? patch.content : existing.content;
  const nextMetadata = isPlainObject(patch.metadata) ? patch.metadata : existing.metadata;
  const replacementBytes = estimatePortfolioElementPayloadBytes({
    content: nextContent,
    metadata: nextMetadata,
  });
  return replacementBytes - existingBytes;
}

/**
 * Build a `ConsoleUsageProvider` backed by the console's portfolio store,
 * canonical PostgreSQL `elements` table (when available), and runtime session
 * store for hosted quota checks.
 */
export function createStoreBackedUsageProvider(
  options: StoreBackedUsageProviderOptions,
): ConsoleUsageProvider {
  const now = options.now ?? (() => new Date());

  let getStorageBytes: ((userId: string) => Promise<number>) | undefined;
  if (options.storageBytesReader) {
    getStorageBytes = options.storageBytesReader;
  } else if (options.database) {
    const db = options.database;
    getStorageBytes = (userId: string) => queryCanonicalElementStorageBytes(db, userId);
  } else if (options.portfolioStore) {
    const store = options.portfolioStore;
    getStorageBytes = (userId: string) => computeStoreElementStorageBytes(store, userId);
  }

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
      getPortfolioElementStorageDelta: (
        userId: string,
        type: string,
        name: string,
        patchBody: unknown,
      ): Promise<number> =>
        computePortfolioUpdateStorageDelta(options.portfolioStore!, userId, type, name, patchBody),
    } : {}),
    ...(getStorageBytes ? { getStorageBytes } : {}),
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

export interface ResolveWebConsoleEntitlementEnforcementInput {
  readonly options: {
    readonly entitlementEnforcement?: ConsoleEntitlementEnforcementOptions | null;
    readonly billingEnabled?: boolean;
    readonly billingPortalUrl?: string;
    readonly billingPlanCatalog?: PlanCatalog;
    readonly now?: () => Date;
  };
  readonly container: DiContainerFacade;
  readonly activationProfile: WebConsoleActivationProfile;
  readonly storageBackend: 'memory' | 'postgres';
  readonly database: DatabaseInstance | undefined;
  readonly portfolioStore: IPortfolioElementStore;
  readonly runtimeStore: IRuntimeSessionControlStore;
}

/**
 * Resolve hosted entitlement enforcement options during WebConsole bootstrap.
 *
 * - Honors an explicit `options.entitlementEnforcement` override when supplied.
 * - Returns `null` (clean pass-through) when `DOLLHOUSE_BILLING_ENABLED=false`.
 * - Uses `LocalEntitlements` with zero DB dependency outside hosted Postgres mode.
 * - In hosted Postgres mode with billing enabled, wires `EntitlementReader` +
 *   `EntitlementEnforcer` + `createStoreBackedUsageProvider`, failing closed if
 *   no billing store / database handle is available.
 */
export function resolveWebConsoleEntitlementEnforcement(
  input: ResolveWebConsoleEntitlementEnforcementInput,
): ConsoleEntitlementEnforcementOptions | null {
  if (input.options.entitlementEnforcement !== undefined) {
    return input.options.entitlementEnforcement;
  }
  const billingEnabled = input.options.billingEnabled ?? env.DOLLHOUSE_BILLING_ENABLED;
  if (!billingEnabled) {
    return null;
  }
  const portalUrl = input.options.billingPortalUrl ?? env.DOLLHOUSE_BILLING_PORTAL_URL;

  if (input.activationProfile !== 'shared-hosted' || input.storageBackend !== 'postgres') {
    const localReader = createEntitlementReader('file', () => {
      throw new Error('Billing store must never be constructed in local mode');
    });
    return {
      enforcer: new EntitlementEnforcer({
        reader: localReader,
        billingEnabled: true,
        portalUrl,
      }),
    };
  }

  let store: EntitlementStore;
  if (input.container.hasRegistration('BillingEntitlementStore')) {
    store = input.container.resolve<EntitlementStore>('BillingEntitlementStore');
  } else if (input.database) {
    const catalog = input.options.billingPlanCatalog ?? (
      input.container.hasRegistration('BillingPlanCatalog')
        ? input.container.resolve<PlanCatalog>('BillingPlanCatalog')
        : DEFAULT_HOSTED_PLAN_CATALOG
    );
    store = new PostgresBilling(input.database, catalog);
  } else {
    // Hosted postgres mode with billing enabled and no database handle must fail
    // closed on mutating writes rather than silently passing through.
    store = {
      policyDigest: '',
      version: async () => null,
      snapshot: async () => null,
    };
  }

  const reader = createEntitlementReader('postgres', () => store, input.options.now);
  const enforcer = new EntitlementEnforcer({
    reader,
    billingEnabled: true,
    portalUrl,
  });
  const usageProvider = createStoreBackedUsageProvider({
    portfolioStore: input.portfolioStore,
    runtimeStore: input.runtimeStore,
    database: input.database,
    now: input.options.now,
  });
  return { enforcer, usageProvider };
}
