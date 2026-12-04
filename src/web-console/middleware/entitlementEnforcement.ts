import { eq, sql } from 'drizzle-orm';
import type { RequestHandler } from 'express';

import {
  DEFAULT_HOSTED_PLAN_CATALOG,
  DETERMINISTIC_GATEKEEPER,
  principalKey,
  type Module,
  type PlanCatalog,
  type Principal,
} from '../../billing/model.js';
import { createEntitlementReader, type EntitlementStore } from '../../billing/EntitlementReader.js';
import {
  EntitlementEnforcer,
  type EntitlementDenyDecision,
  type NumericQuotaResource,
  type QuotaResource,
  type QuotaUsageCheck,
} from '../../billing/EntitlementEnforcer.js';
import { UserScopedPostgresBillingReader } from '../../billing/PostgresBilling.js';
import { env } from '../../config/env.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { withUserRead } from '../../database/rls.js';
import { elements } from '../../database/schema/elements.js';
import type { DiContainerFacade } from '../../di/DiContainerFacade.js';
import {
  requireCompleteCollection,
  type CollectionReport,
} from '../../elements/base/CollectionReport.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { WebConsoleActivationProfile } from '../WebConsoleProductionActivation.js';
import type {
  ConsoleQuotaDelta,
  ConsoleQuotaDeltaContext,
  ConsoleRequest,
  ConsoleRouteDefinition,
  ConsoleRouteEntitlementPolicy,
} from '../platform/ConsolePlatformTypes.js';
import type {
  IRuntimeSessionControlStore,
  RuntimeOperationalCursor,
  RuntimeOperationalPresencePage,
  RuntimeSessionPresence,
} from '../services/runtime/IRuntimeSessionControlStore.js';
import {
  canonicalizePortfolioElementName,
  isConsolePortfolioElementType,
  type ConsolePortfolioElementSummaryRecord,
  type ConsolePortfolioElementType,
  type IPortfolioElementStore,
} from '../stores/IPortfolioElementStore.js';
import {
  rawContentFromInput,
  type PortfolioElementRawContentInput,
} from '../stores/ManagerBackedPortfolioElementStore.js';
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

export interface ConsoleQuotaAdmissionLock {
  /**
   * Serialize quota measurement + admission + underlying mutation for a single
   * billing principal so concurrent requests with distinct Idempotency-Keys
   * cannot both observe the same remaining slot and exceed plan limits.
   */
  withPrincipalLock<T>(principal: Principal, work: () => Promise<T>): Promise<T>;
}

/**
 * In-process per-principal FIFO async mutex. Serializes concurrent quota-gated
 * mutations for the same billing principal while allowing different principals
 * to proceed in parallel without blocking one another or holding database pool
 * connections.
 */
export class InProcessPrincipalQuotaLock implements ConsoleQuotaAdmissionLock {
  private readonly tails = new Map<string, Promise<void>>();

  async withPrincipalLock<T>(principal: Principal, work: () => Promise<T>): Promise<T> {
    const key = principalKey(principal);
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    const nextTail = previous.then(() => current);
    this.tails.set(key, nextTail);

    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(key) === nextTail) {
        this.tails.delete(key);
      }
    }
  }
}

export interface PrincipalQuotaLockOptions {
  /**
   * Optional externally-managed distributed lock (e.g., backed by an isolated
   * lock coordinator or dedicated connection pool that never shares connections
   * with the application database pool used inside `work()`).
   */
  readonly distributedLock?: ConsoleQuotaAdmissionLock | null;
}

/**
 * Build a per-principal quota admission lock.
 *
 * Uses an in-process per-principal FIFO async mutex that holds zero database
 * pool connections, preventing pool starvation / self-deadlock when `work()`
 * executes entitlement reads, usage queries, and mutations against the shared
 * application database pool. When an isolated `distributedLock` is explicitly
 * provided, layers the local mutex in front of it.
 */
export function createPrincipalQuotaLock(
  options?: PrincipalQuotaLockOptions,
): ConsoleQuotaAdmissionLock {
  const localLock = new InProcessPrincipalQuotaLock();
  const distributedLock = options?.distributedLock;
  if (!distributedLock) {
    return localLock;
  }
  return {
    withPrincipalLock<T>(principal: Principal, work: () => Promise<T>): Promise<T> {
      return localLock.withPrincipalLock(principal, () =>
        distributedLock.withPrincipalLock(principal, work),
      );
    },
  };
}

const DEFAULT_QUOTA_LOCKS = new WeakMap<EntitlementEnforcer, ConsoleQuotaAdmissionLock>();

function resolveQuotaLock(options: ConsoleEntitlementEnforcementOptions): ConsoleQuotaAdmissionLock {
  if (options.quotaLock) {
    return options.quotaLock;
  }
  let lock = DEFAULT_QUOTA_LOCKS.get(options.enforcer);
  if (!lock) {
    lock = new InProcessPrincipalQuotaLock();
    DEFAULT_QUOTA_LOCKS.set(options.enforcer, lock);
  }
  return lock;
}

export interface ConsoleEntitlementEnforcementOptions {
  readonly enforcer: EntitlementEnforcer;
  readonly usageProvider?: ConsoleUsageProvider;
  /** Optional principal resolver; defaults to `{ userId: auth.userId }`. */
  readonly resolvePrincipal?: (req: ConsoleRequest) => Principal;
  /**
   * Optional per-principal lock serializing quota measurement + mutation.
   * Defaults to an in-process per-principal mutex scoped to `enforcer`.
   */
  readonly quotaLock?: ConsoleQuotaAdmissionLock;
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

export function createEntitlementUnavailableError(
  enforcer: EntitlementEnforcer,
  module: Module,
  resource: QuotaResource,
  message: string,
): ConsoleEntitlementDeniedError {
  return new ConsoleEntitlementDeniedError({
    allowed: false,
    status: 503,
    payload: {
      error: {
        code: 'ENTITLEMENT_UNAVAILABLE',
        module,
        resource,
        limit: null,
        current: null,
        portalUrl: enforcer.getPortalUrl(),
        message,
      },
    },
    gatekeeper: DETERMINISTIC_GATEKEEPER,
  });
}

const REQUEST_ENTITLEMENT_ENFORCEMENT = new WeakMap<ConsoleRequest, ConsoleEntitlementEnforcementOptions>();

/**
 * Retrieve the active console entitlement enforcement options bound to a
 * request while executing inside the secured console router.
 */
export function getConsoleRequestEntitlementEnforcement(
  req: ConsoleRequest,
): ConsoleEntitlementEnforcementOptions | undefined {
  return REQUEST_ENTITLEMENT_ENFORCEMENT.get(req);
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
  if (!options?.enforcer.isEnabled() || !route.entitlement) {
    return;
  }
  const denial = await evaluateRouteEntitlementPolicy(route.entitlement, req, options);
  if (denial) {
    throw new ConsoleEntitlementDeniedError(denial);
  }
}

/**
 * Execute a quota-gated or entitlement-gated route atomically with respect to
 * other mutating writes for the same billing principal.
 *
 * When a route declares numeric quota deltas on a mutating write, both the
 * entitlement/quota check and the underlying mutation run under the principal's
 * quota admission lock so concurrent requests with distinct Idempotency-Keys
 * cannot race past element or storage limits.
 */
export async function executeWithConsoleRouteEntitlement<T>(
  route: ConsoleRouteDefinition,
  req: ConsoleRequest,
  options: ConsoleEntitlementEnforcementOptions | null | undefined,
  execute: () => Promise<T>,
): Promise<T> {
  if (!options?.enforcer.isEnabled() || !route.entitlement) {
    return execute();
  }
  const policy = route.entitlement;
  const operation = policy.resolveOperation ? policy.resolveOperation(req) : policy.operation;
  if (operation === 'deterministic_gatekeeper' || policy.resource === 'deterministic_gatekeeper') {
    return execute();
  }

  const runWithBoundEnforcement = async (): Promise<T> => {
    REQUEST_ENTITLEMENT_ENFORCEMENT.set(req, options);
    try {
      return await execute();
    } finally {
      REQUEST_ENTITLEMENT_ENFORCEMENT.delete(req);
    }
  };

  const requiresQuotaSerialization =
    operation === 'write'
    && policy.resolveQuotaDeltas !== undefined
    && policy.deferQuotaSerializationToHandler !== true;
  if (!requiresQuotaSerialization) {
    await assertConsoleRouteEntitled(route, req, options);
    return runWithBoundEnforcement();
  }

  const auth = requireConsoleAuthentication(req);
  const principal = options.resolvePrincipal ? options.resolvePrincipal(req) : { userId: auth.userId };
  const lock = resolveQuotaLock(options);

  let enteredWork = false;
  try {
    return await lock.withPrincipalLock(principal, async () => {
      enteredWork = true;
      await assertConsoleRouteEntitled(route, req, options);
      return runWithBoundEnforcement();
    });
  } catch (error) {
    if (!enteredWork) {
      throw createEntitlementUnavailableError(
        options.enforcer,
        policy.module,
        policy.resource ?? 'module_access',
        'Quota coordination is temporarily unavailable. Mutating writes are temporarily paused until billing state can be verified.',
      );
    }
    throw error;
  }
}

export interface PrincipalQuotaAdmissionPolicy {
  readonly module: Module;
  readonly resource?: QuotaResource;
  readonly requirePaidModule?: boolean;
  readonly deltas: readonly ConsoleQuotaDelta[];
}

/**
 * Acquire the principal quota lock, enforce hosted entitlements and numeric
 * quotas for the supplied deltas, and execute the mutation atomically inside
 * the same lock. Used by handlers whose exact quota delta is only known after
 * outbound I/O (such as catalog element installation).
 */
export async function executeWithPrincipalQuotaAdmission<T>(
  options: ConsoleEntitlementEnforcementOptions | null | undefined,
  req: ConsoleRequest,
  policy: PrincipalQuotaAdmissionPolicy,
  work: () => Promise<T>,
): Promise<T> {
  if (!options?.enforcer.isEnabled()) {
    return work();
  }
  const auth = requireConsoleAuthentication(req);
  const principal = options.resolvePrincipal ? options.resolvePrincipal(req) : { userId: auth.userId };
  const lock = resolveQuotaLock(options);

  let enteredWork = false;
  try {
    return await lock.withPrincipalLock(principal, async () => {
      enteredWork = true;
      const decision = await options.enforcer.check({
        principal,
        module: policy.module,
        operation: 'write',
        resource: policy.resource ?? policy.deltas[0]?.resource ?? 'module_access',
        requirePaidModule: policy.requirePaidModule,
        resolveQuotas: async () => {
          if (policy.deltas.length === 0) return [];
          if (!options.usageProvider) {
            throw new Error('Usage provider is unavailable for required quota check');
          }
          return await measureConsoleQuotas(auth.userId, policy.deltas, options.usageProvider);
        },
      });
      if (!decision.allowed) {
        throw new ConsoleEntitlementDeniedError(decision);
      }
      return work();
    });
  } catch (error) {
    if (!enteredWork) {
      throw createEntitlementUnavailableError(
        options.enforcer,
        policy.module,
        policy.resource ?? policy.deltas[0]?.resource ?? 'module_access',
        'Quota coordination is temporarily unavailable. Mutating writes are temporarily paused until billing state can be verified.',
      );
    }
    throw error;
  }
}

/**
 * Run a background/service quota admission + mutation step under the same
 * per-principal lock used by console HTTP routes.
 */
export async function withConsolePrincipalQuotaLock<T>(
  options: ConsoleEntitlementEnforcementOptions | null | undefined,
  principal: Principal,
  work: () => Promise<T>,
): Promise<T> {
  if (!options?.enforcer.isEnabled()) {
    return work();
  }
  const lock = resolveQuotaLock(options);
  return lock.withPrincipalLock(principal, work);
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
  if (!options?.enforcer.isEnabled() || !route.entitlement) {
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

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/**
 * Compute the exact UTF-8 byte length of the persisted `rawContent`
 * representation written to `elements.raw_content` by
 * `ManagerBackedPortfolioElementStore.rawContentFromInput()`.
 */
export function serializedPortfolioElementByteLength(
  input: PortfolioElementRawContentInput,
  type: ConsolePortfolioElementType,
): number {
  return Buffer.byteLength(rawContentFromInput(input, type), 'utf8');
}

function extractDisplayName(body: Record<string, unknown>): string | null {
  if (typeof body.display_name === 'string') return body.display_name;
  if (typeof body.displayName === 'string') return body.displayName;
  return null;
}

/**
 * Estimate UTF-8 byte size of a portfolio element mutation request payload
 * using the exact persisted `rawContent` representation (including element
 * name, tags, YAML formatting, and frontmatter delimiters).
 */
export function estimatePortfolioElementPayloadBytes(body: unknown, type?: string): number {
  if (!isPlainObject(body)) return 0;
  const resolvedType: ConsolePortfolioElementType =
    typeof type === 'string' && isConsolePortfolioElementType(type) ? type : 'personas';
  const name = typeof body.name === 'string' ? body.name : '';
  const displayName = extractDisplayName(body);
  const metadata = isPlainObject(body.metadata) ? body.metadata : {};
  const content = typeof body.content === 'string' ? body.content : '';
  const tags = isStringArray(body.tags) ? body.tags : [];
  return serializedPortfolioElementByteLength(
    { name, displayName, metadata, content, tags },
    resolvedType,
  );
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

function requireCompletePortfolioSummary(
  report: CollectionReport<ConsolePortfolioElementSummaryRecord>,
): readonly ConsolePortfolioElementSummaryRecord[] {
  const items = requireCompleteCollection(report);
  if (report.authoritative === false || report.failures.length > 0) {
    throw new Error('Portfolio summary report is not authoritative; cannot verify quota usage');
  }
  return items;
}

async function computeStoreElementStorageBytes(
  baseStore: IPortfolioElementStore,
  userId: string,
): Promise<number> {
  const store = baseStore.bindForOperation ? await baseStore.bindForOperation(userId) : baseStore;
  store.assertOperationBinding?.();
  const report = await store.summarizeByUser(userId);
  store.assertOperationBinding?.();
  const items = requireCompletePortfolioSummary(report);
  let total = 0;
  await visitSequentially(items.values(), async item => {
    const detail = await store.findByName(userId, item.type, item.canonicalName);
    store.assertOperationBinding?.();
    if (detail) {
      total += serializedPortfolioElementByteLength({
        name: detail.name,
        displayName: detail.displayName,
        metadata: detail.metadata,
        content: detail.content,
        tags: detail.tags,
      }, detail.type);
    }
  });
  return total;
}

function parseNullableString(value: unknown, fallback: string | null): string | null {
  if (value === null || typeof value === 'string') return value;
  return fallback;
}

function resolvePatchedDisplayName(
  patch: Record<string, unknown>,
  current: string | null,
): string | null {
  if (Object.hasOwn(patch, 'display_name')) {
    return parseNullableString(patch.display_name, current);
  }
  if (Object.hasOwn(patch, 'displayName')) {
    return parseNullableString(patch.displayName, current);
  }
  return current;
}

function applyPortfolioElementPatch(
  existing: PortfolioElementRawContentInput,
  patchBody: unknown,
): PortfolioElementRawContentInput {
  const patch = isPlainObject(patchBody) ? patchBody : {};
  return {
    name: existing.name,
    displayName: resolvePatchedDisplayName(patch, existing.displayName ?? null),
    metadata: isPlainObject(patch.metadata) ? patch.metadata : existing.metadata,
    content: typeof patch.content === 'string' ? patch.content : existing.content,
    tags: isStringArray(patch.tags) ? patch.tags : existing.tags,
  };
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

  const existingInput: PortfolioElementRawContentInput = {
    name: existing.name,
    displayName: existing.displayName,
    metadata: existing.metadata,
    content: existing.content,
    tags: existing.tags,
  };
  const existingBytes = serializedPortfolioElementByteLength(existingInput, type);
  const replacementBytes = serializedPortfolioElementByteLength(
    applyPortfolioElementPatch(existingInput, patchBody),
    type,
  );
  return replacementBytes - existingBytes;
}

function isActiveRuntimePresence(
  session: RuntimeSessionPresence,
  currentTime: number,
): boolean {
  return session.status === 'active'
    && session.closedAt === null
    && session.leaseUntil.getTime() > currentTime;
}

function cursorsMatch(
  nextCursor: RuntimeOperationalCursor,
  previousCursor: RuntimeOperationalCursor | undefined,
): boolean {
  return previousCursor?.sessionId === nextCursor.sessionId
    && previousCursor?.lastActiveAt.getTime() === nextCursor.lastActiveAt.getTime();
}

async function countOperationalPresencePages(
  fetchPage: (after?: RuntimeOperationalCursor) => Promise<RuntimeOperationalPresencePage>,
  currentTime: number,
  after?: RuntimeOperationalCursor,
  accumulated = 0,
): Promise<number> {
  const page = await fetchPage(after);
  const pageActiveCount = page.items.filter(session => isActiveRuntimePresence(session, currentTime)).length;
  const total = accumulated + pageActiveCount;
  if (!page.nextCursor || page.items.length === 0) {
    return total;
  }
  if (cursorsMatch(page.nextCursor, after)) {
    throw new Error('Runtime operational presence pagination stalled without cursor progress');
  }
  return countOperationalPresencePages(fetchPage, currentTime, page.nextCursor, total);
}

export async function countActiveRuntimeSessions(
  runtimeStore: IRuntimeSessionControlStore,
  userId: string,
  currentNow: Date,
): Promise<number> {
  if (typeof runtimeStore.countActivePresenceByUser === 'function') {
    return runtimeStore.countActivePresenceByUser(userId, currentNow);
  }
  const currentTime = currentNow.getTime();
  const listOperationalPresence = runtimeStore.listOperationalPresence?.bind(runtimeStore);
  if (listOperationalPresence) {
    return countOperationalPresencePages(
      after => listOperationalPresence({
        userId,
        status: 'active',
        now: currentNow,
        limit: SESSION_COUNT_QUERY_LIMIT,
        after,
      }),
      currentTime,
    );
  }
  const sessions = await runtimeStore.listPresenceByUser(userId, {
    limit: SESSION_COUNT_QUERY_LIMIT,
    now: currentNow,
  });
  return sessions.filter(session => isActiveRuntimePresence(session, currentTime)).length;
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
        return requireCompletePortfolioSummary(report).length;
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
      getActiveSessionCount: (userId: string): Promise<number> =>
        countActiveRuntimeSessions(options.runtimeStore!, userId, now()),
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

  // Prefer the least-privilege application database pool (`dollhouse_app`) over
  // any admin/system pool so entitlement and usage reads always run under RLS
  // (`withUserRead`) without consuming privileged connections or requiring
  // SUPERUSER / BYPASSRLS.
  const appDatabase = input.container.hasRegistration('DatabaseInstance')
    ? input.container.resolve<DatabaseInstance>('DatabaseInstance')
    : input.database;

  let store: EntitlementStore;
  if (input.container.hasRegistration('BillingEntitlementStore')) {
    store = input.container.resolve<EntitlementStore>('BillingEntitlementStore');
  } else if (appDatabase) {
    const catalog = input.options.billingPlanCatalog ?? (
      input.container.hasRegistration('BillingPlanCatalog')
        ? input.container.resolve<PlanCatalog>('BillingPlanCatalog')
        : DEFAULT_HOSTED_PLAN_CATALOG
    );
    store = new UserScopedPostgresBillingReader(appDatabase, catalog);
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
    database: appDatabase,
    now: input.options.now,
  });
  const distributedLock = input.container.hasRegistration('BillingQuotaLock')
    ? input.container.resolve<ConsoleQuotaAdmissionLock>('BillingQuotaLock')
    : undefined;
  const quotaLock = createPrincipalQuotaLock({ distributedLock });
  return { enforcer, usageProvider, quotaLock };
}
