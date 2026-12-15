import { env } from '../config/env.js';
import type { DrizzleTx } from '../database/db-utils.js';
import {
  DETERMINISTIC_GATEKEEPER,
  unavailableAccess,
  type Limits,
  type Module,
  type ModuleSnapshot,
  type Principal,
  type RuntimeAccess,
} from './model.js';

export type EntitlementOperation =
  | 'read'
  | 'export'
  | 'write'
  | 'delete'
  | 'deterministic_gatekeeper';

export type QuotaResource =
  | 'elements'
  | 'storage_bytes'
  | 'sessions'
  | 'module_access'
  | 'deterministic_gatekeeper';

export type NumericQuotaResource = 'elements' | 'storage_bytes' | 'sessions';

export type EntitlementErrorCode =
  | 'ENTITLEMENT_LIMIT_EXCEEDED'
  | 'MODULE_IN_GRACE_READ_ONLY'
  | 'MODULE_NOT_ENTITLED'
  | 'ENTITLEMENT_UNAVAILABLE';

export interface EntitlementErrorDetail {
  readonly code: EntitlementErrorCode;
  readonly module: Module;
  readonly resource: QuotaResource;
  readonly limit: number | null;
  readonly current: number | null;
  readonly portalUrl: string;
  readonly message: string;
  readonly graceUntil?: string | null;
}

export interface EntitlementErrorPayload {
  readonly error: EntitlementErrorDetail;
}

export interface QuotaUsageCheck {
  readonly resource: NumericQuotaResource;
  readonly current: number;
  readonly delta?: number;
}

export interface EntitlementCheckInput {
  readonly principal: Principal;
  readonly module: Module;
  readonly operation: EntitlementOperation;
  readonly resource?: QuotaResource;
  readonly quotas?: readonly QuotaUsageCheck[];
  /**
   * Optional lazy quota resolver invoked only for hosted mutating writes that
   * require quota evaluation. Never called in local mode, deterministic
   * Gatekeeper paths, reads/exports, or when billing enforcement is disabled.
   */
  readonly resolveQuotas?: () => Promise<readonly QuotaUsageCheck[]>;
  readonly requirePaidModule?: boolean;
}

export interface EntitlementAllowDecision {
  readonly allowed: true;
  readonly reason:
    | 'deterministic_gatekeeper_unlimited'
    | 'billing_disabled'
    | 'local_mode'
    | 'read_export_always_allowed'
    | 'delete_always_allowed'
    | 'entitled';
  readonly gatekeeper: typeof DETERMINISTIC_GATEKEEPER;
  readonly access?: RuntimeAccess;
}

export interface EntitlementDenyDecision {
  readonly allowed: false;
  readonly status: 402 | 403 | 503;
  readonly payload: EntitlementErrorPayload;
  readonly gatekeeper: typeof DETERMINISTIC_GATEKEEPER;
  readonly access?: RuntimeAccess;
}

export type EntitlementDecision = EntitlementAllowDecision | EntitlementDenyDecision;

export interface EntitlementReaderLike {
  read(principal: Principal): RuntimeAccess | Promise<RuntimeAccess>;
  readWithTx?(tx: DrizzleTx, principal: Principal): RuntimeAccess | Promise<RuntimeAccess>;
}

export interface EntitlementEnforcerOptions {
  readonly reader: EntitlementReaderLike;
  readonly billingEnabled?: boolean;
  readonly portalUrl?: string;
}

interface ResolvedModuleState {
  readonly status: ModuleSnapshot['status'];
  readonly grantedTier: ModuleSnapshot['grantedTier'];
  readonly graceUntil: Date | null;
}

function resolveModuleState(access: RuntimeAccess, module: Module): ResolvedModuleState {
  const fromSnapshot = access.modules?.find(entry => entry.module === module);
  if (fromSnapshot) {
    return {
      status: fromSnapshot.status,
      grantedTier: fromSnapshot.grantedTier,
      graceUntil: fromSnapshot.graceUntil,
    };
  }
  if (access.paidModules.includes(module)) {
    return {
      status: 'active',
      grantedTier: access.effectiveTier && access.effectiveTier !== 'free' ? access.effectiveTier : 'pro',
      graceUntil: null,
    };
  }
  if (access.readExportModules.includes(module)) {
    // Without explicit per-module snapshots, distinguish FreeHosted dollhouse
    // from paid-only modules sitting in 30-day read/export grace.
    if (module === 'dollhouse' && access.effectiveTier === 'free') {
      return { status: 'active', grantedTier: 'free', graceUntil: null };
    }
    return { status: 'grace', grantedTier: 'free', graceUntil: null };
  }
  return { status: 'inactive', grantedTier: 'free', graceUntil: null };
}

function limitForResource(limits: Limits, resource: NumericQuotaResource): number | null {
  switch (resource) {
    case 'elements':
      return limits.maxElements;
    case 'storage_bytes':
      return limits.maxStorageBytes;
    case 'sessions':
      return limits.maxSessions;
  }
}

function projectedUsage(quota: QuotaUsageCheck): number {
  if (!Number.isFinite(quota.current) || quota.current < 0) {
    throw new Error(`Invalid current quota usage for ${quota.resource}`);
  }
  const delta = quota.delta ?? 0;
  if (!Number.isFinite(delta)) {
    throw new TypeError(`Invalid quota delta for ${quota.resource}`);
  }
  return Math.max(0, quota.current + delta);
}

/**
 * Hosted entitlement and quota enforcement service.
 *
 * Non-negotiable invariants:
 * - Local open-source AGPL mode (`LocalEntitlements` / `status === 'local'`) is
 *   never metered, gated, or locked.
 * - Deterministic Gatekeeper permission evaluations are always unlimited (`0`
 *   credits) and never blocked by billing quotas, grace states, or outages.
 * - When `DOLLHOUSE_BILLING_ENABLED` is false, all checks pass through with zero
 *   database or billing lookups.
 * - Reads and exports remain accessible throughout PastDue, GraceReadOnly, and
 *   FreeHosted states.
 * - Dropping or lapsing one module places only that module into 30-day
 *   read/export-only grace without interrupting remaining active modules.
 */
export class EntitlementEnforcer {
  private readonly reader: EntitlementReaderLike;
  private readonly billingEnabled: boolean;
  private readonly portalUrl: string;

  constructor(options: EntitlementEnforcerOptions) {
    this.reader = options.reader;
    this.billingEnabled = options.billingEnabled ?? env.DOLLHOUSE_BILLING_ENABLED;
    this.portalUrl = options.portalUrl ?? env.DOLLHOUSE_BILLING_PORTAL_URL;
  }

  isEnabled(): boolean {
    return this.billingEnabled;
  }

  getPortalUrl(): string {
    return this.portalUrl;
  }

  /**
   * Deterministic Gatekeeper evaluations are always unlimited (0 credits) and
   * never blocked regardless of billing status, grace, or credit exhaustion.
   */
  evaluateDeterministicGatekeeper(): EntitlementAllowDecision & { readonly creditsCharged: 0 } {
    return {
      allowed: true,
      reason: 'deterministic_gatekeeper_unlimited',
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      creditsCharged: 0,
    };
  }

  /**
   * Decisions that never need a billing lookup: deterministic Gatekeeper
   * evaluations, disabled billing, and reads/exports/deletes (always allowed in
   * every billing state). Returns `null` when the operation is a metered write
   * that needs the principal's entitlements.
   */
  private evaluateWithoutAccess(input: EntitlementCheckInput): EntitlementAllowDecision | null {
    if (input.operation === 'deterministic_gatekeeper' || input.resource === 'deterministic_gatekeeper') {
      return {
        allowed: true,
        reason: 'deterministic_gatekeeper_unlimited',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      };
    }

    if (!this.billingEnabled) {
      return {
        allowed: true,
        reason: 'billing_disabled',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      };
    }

    if (input.operation === 'read' || input.operation === 'export') {
      return {
        allowed: true,
        reason: 'read_export_always_allowed',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      };
    }

    if (input.operation === 'delete') {
      return {
        allowed: true,
        reason: 'delete_always_allowed',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
      };
    }

    return null;
  }

  /** Read the principal's runtime access; any reader failure fails closed as `unavailable`. */
  async readAccess(principal: Principal): Promise<RuntimeAccess> {
    try {
      return await this.reader.read(principal);
    } catch {
      return unavailableAccess();
    }
  }

  /**
   * Revalidate runtime access using an already-open transaction (when supported
   * by the underlying reader) so post-lock quota admission never borrows a
   * second pooled connection or evaluates a stale pre-lock snapshot.
   */
  async readAccessWithTx(tx: DrizzleTx, principal: Principal): Promise<RuntimeAccess> {
    try {
      if (this.reader.readWithTx) {
        return await this.reader.readWithTx(tx, principal);
      }
      return await this.reader.read(principal);
    } catch {
      return unavailableAccess();
    }
  }

  async check(input: EntitlementCheckInput): Promise<EntitlementDecision> {
    const withoutAccess = this.evaluateWithoutAccess(input);
    if (withoutAccess) return withoutAccess;
    return this.evaluateWithAccess(input, await this.readAccess(input.principal));
  }

  /**
   * Evaluate a check against an already-read `RuntimeAccess`. Lets a caller
   * resolve entitlements before it holds a database connection and still run
   * the quota decision later, inside its transaction.
   */
  async evaluateWithAccess(input: EntitlementCheckInput, access: RuntimeAccess): Promise<EntitlementDecision> {
    const withoutAccess = this.evaluateWithoutAccess(input);
    if (withoutAccess) return withoutAccess;

    if (access.status === 'local' || access.limits === 'unlimited') {
      return {
        allowed: true,
        reason: 'local_mode',
        gatekeeper: DETERMINISTIC_GATEKEEPER,
        access,
      };
    }

    const limits = access.limits;

    const defaultResource: QuotaResource = input.resource ?? input.quotas?.[0]?.resource ?? 'module_access';

    if (access.status === 'unavailable') {
      return this.deny(503, {
        code: 'ENTITLEMENT_UNAVAILABLE',
        module: input.module,
        resource: defaultResource,
        limit: null,
        current: null,
        portalUrl: this.portalUrl,
        message: 'Entitlement status is currently unavailable. Mutating writes are temporarily paused until billing state can be verified.',
      }, access);
    }

    const moduleState = resolveModuleState(access, input.module);

    if (moduleState.status === 'grace') {
      return this.evaluateGraceWrite(input, access, limits, moduleState, defaultResource);
    }

    if (moduleState.status === 'inactive' || moduleState.status === 'expired') {
      return this.deny(403, {
        code: 'MODULE_NOT_ENTITLED',
        module: input.module,
        resource: defaultResource,
        limit: 0,
        current: input.quotas?.[0]?.current ?? null,
        portalUrl: this.portalUrl,
        message: `The ${input.module} module is not enabled on your current plan. Upgrade in the billing portal to enable writes.`,
      }, access);
    }

    if (input.requirePaidModule && moduleState.grantedTier === 'free') {
      return this.deny(403, {
        code: 'MODULE_NOT_ENTITLED',
        module: input.module,
        resource: defaultResource,
        limit: 0,
        current: input.quotas?.[0]?.current ?? null,
        portalUrl: this.portalUrl,
        message: `The ${input.module} module requires a paid plan. Upgrade in the billing portal to continue.`,
      }, access);
    }

    const resolvedQuotas = await this.resolveQuotas(input, defaultResource, access);
    if (!resolvedQuotas.ok) return resolvedQuotas.denial;

    const quotaViolation = this.findQuotaViolation(limits, resolvedQuotas.quotas);
    if (quotaViolation) {
      return this.deny(402, {
        code: 'ENTITLEMENT_LIMIT_EXCEEDED',
        module: input.module,
        resource: quotaViolation.resource,
        limit: quotaViolation.limit,
        current: quotaViolation.current,
        portalUrl: this.portalUrl,
        message: `Plan limit exceeded for ${quotaViolation.resource} (limit: ${quotaViolation.limit}, current: ${quotaViolation.current}). Upgrade your plan in the billing portal.`,
      }, access);
    }

    return {
      allowed: true,
      reason: 'entitled',
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      access,
    };
  }

  async checkModuleToggle(
    principal: Principal,
    module: Module,
    enable: boolean,
  ): Promise<EntitlementDecision> {
    return this.check({
      principal,
      module,
      operation: enable ? 'write' : 'delete',
      resource: 'module_access',
      requirePaidModule: enable && module !== 'dollhouse',
    });
  }

  async checkQuota(
    principal: Principal,
    module: Module,
    quotas: readonly QuotaUsageCheck[],
  ): Promise<EntitlementDecision> {
    return this.check({
      principal,
      module,
      operation: 'write',
      resource: quotas[0]?.resource ?? 'module_access',
      quotas,
    });
  }

  private async evaluateGraceWrite(
    input: EntitlementCheckInput,
    access: RuntimeAccess,
    limits: Limits,
    moduleState: ResolvedModuleState,
    defaultResource: QuotaResource,
  ): Promise<EntitlementDecision> {
    const graceUntil = moduleState.graceUntil ? moduleState.graceUntil.toISOString() : null;

    // Paid-only modules (gateway, adapters) have no Free write tier: any
    // mutating write during 30-day grace is rejected while reads/exports remain open.
    if (input.module !== 'dollhouse') {
      return this.deny(402, {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: input.module,
        resource: defaultResource,
        limit: 0,
        current: input.quotas?.[0]?.current ?? null,
        portalUrl: this.portalUrl,
        graceUntil,
        message: `The ${input.module} module is in read/export-only grace period. Renew your plan in the billing portal to resume writes.`,
      }, access);
    }

    // Core Dollhouse retains FreeHosted limits during 30-day grace:
    // - Mutating writes above Free limits are blocked with MODULE_IN_GRACE_READ_ONLY.
    // - Paid-only module toggles or unmeasured grace writes are blocked as read-only.
    if (input.requirePaidModule || input.resource === 'module_access') {
      return this.deny(402, {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: input.module,
        resource: defaultResource,
        limit: null,
        current: null,
        portalUrl: this.portalUrl,
        graceUntil,
        message: 'Your Dollhouse module is in read/export-only grace period. Renew your plan in the billing portal to restore full access.',
      }, access);
    }

    const resolvedQuotas = await this.resolveQuotas(input, defaultResource, access);
    if (!resolvedQuotas.ok) return resolvedQuotas.denial;

    if (resolvedQuotas.quotas.length === 0) {
      return this.deny(402, {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: input.module,
        resource: defaultResource,
        limit: null,
        current: null,
        portalUrl: this.portalUrl,
        graceUntil,
        message: 'Your Dollhouse module is in read/export-only grace period. Renew your plan in the billing portal to restore full access.',
      }, access);
    }

    const quotaViolation = this.findQuotaViolation(limits, resolvedQuotas.quotas);
    if (quotaViolation) {
      return this.deny(402, {
        code: 'MODULE_IN_GRACE_READ_ONLY',
        module: input.module,
        resource: quotaViolation.resource,
        limit: quotaViolation.limit,
        current: quotaViolation.current,
        portalUrl: this.portalUrl,
        graceUntil,
        message: `Your Dollhouse module is in read/export-only grace period and exceeds Free tier ${quotaViolation.resource} limits (limit: ${quotaViolation.limit}, current: ${quotaViolation.current}). Renew in the billing portal or reduce usage below Free limits.`,
      }, access);
    }

    return {
      allowed: true,
      reason: 'entitled',
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      access,
    };
  }

  private async resolveQuotas(
    input: EntitlementCheckInput,
    defaultResource: QuotaResource,
    access: RuntimeAccess,
  ): Promise<
    | { readonly ok: true; readonly quotas: readonly QuotaUsageCheck[] }
    | { readonly ok: false; readonly denial: EntitlementDenyDecision }
  > {
    if (input.quotas !== undefined) {
      return { ok: true, quotas: input.quotas };
    }
    if (!input.resolveQuotas) {
      return { ok: true, quotas: [] };
    }
    try {
      const quotas = await input.resolveQuotas();
      return { ok: true, quotas };
    } catch {
      return {
        ok: false,
        denial: this.deny(503, {
          code: 'ENTITLEMENT_UNAVAILABLE',
          module: input.module,
          resource: defaultResource,
          limit: null,
          current: null,
          portalUrl: this.portalUrl,
          message: 'Usage metrics could not be verified. Mutating writes are temporarily paused.',
        }, access),
      };
    }
  }

  private findQuotaViolation(
    limits: Limits,
    quotas: readonly QuotaUsageCheck[] | undefined,
  ): { readonly resource: NumericQuotaResource; readonly limit: number; readonly current: number } | null {
    if (!quotas || quotas.length === 0) return null;
    for (const quota of quotas) {
      const limit = limitForResource(limits, quota.resource);
      const projected = projectedUsage(quota);
      // Only a write that grows usage can be refused. Flat and usage-reducing
      // writes stay allowed so a downgraded, expired-trial, or otherwise
      // over-limit account can always edit its way back under the limit.
      if (limit !== null && quota.delta !== undefined && quota.delta > 0 && projected > limit) {
        return { resource: quota.resource, limit, current: quota.current };
      }
    }
    return null;
  }

  private deny(
    status: 402 | 403 | 503,
    detail: EntitlementErrorDetail,
    access?: RuntimeAccess,
  ): EntitlementDenyDecision {
    return {
      allowed: false,
      status,
      payload: { error: detail },
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      access,
    };
  }
}
