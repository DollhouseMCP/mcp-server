import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import {
  DETERMINISTIC_GATEKEEPER,
  unavailableAccess,
  type Principal,
  type RuntimeAccess,
  type Snapshot,
} from './model.js';
import type { EntitlementReaderLike } from './EntitlementEnforcer.js';
import {
  thresholdAlertId, validateCreditPrice, validateRequestedCredits,
  type Budget, type PeriodUsage, type SpendInput, type SpendResult, type Threshold,
} from './creditSpend.js';

export type SupervisionUtilizationThreshold = Threshold;
type Spent = Extract<SpendResult, { status: 'spent' }>;

export interface SupervisionCreditLedger {
  spend(principal: Principal, input: SpendInput, now?: Date): Promise<SpendResult>;
}

export interface SupervisionCreditAlert extends PeriodUsage, Budget {
  readonly alertId: string;
  readonly principal: Principal;
  readonly thresholdPercent: Threshold;
  readonly utilizationPercent: number;
  readonly inOverage: boolean;
  readonly occurredAt: Date;
  readonly portalUrl: string;
}

export type SupervisionCreditAlertHandler = (alert: SupervisionCreditAlert) => void | Promise<void>;

export interface SupervisionCreditEvaluatorOptions {
  readonly reader: EntitlementReaderLike;
  readonly ledger: SupervisionCreditLedger;
  readonly creditPriceCents: number;
  readonly billingEnabled?: boolean;
  readonly portalUrl?: string;
  readonly onAlert?: SupervisionCreditAlertHandler;
  readonly clock?: () => Date;
}

export interface SupervisionCreditRequest {
  readonly principal: Principal;
  readonly idempotencyKey: string;
  readonly credits?: number;
  readonly kind: string;
  readonly deterministic?: boolean;
  readonly now?: Date;
}

export interface SupervisionCreditAllowDecision {
  readonly decision: 'allow';
  readonly replayed: false;
  readonly periodStart?: Date;
  readonly periodEnd?: Date;
  readonly deterministic: boolean;
  readonly creditsCharged: number;
  readonly creditsUsed?: number;
  readonly creditsRemaining?: number;
  readonly includedCreditsMonthly?: number;
  readonly totalCapCredits?: number;
  readonly overLimitPolicy?: Snapshot['overLimitPolicy'];
  readonly inOverage: boolean;
  readonly alertsEmitted: readonly SupervisionUtilizationThreshold[];
  readonly gatekeeper: typeof DETERMINISTIC_GATEKEEPER;
  readonly reason:
    | 'deterministic_gatekeeper_unlimited'
    | 'billing_disabled'
    | 'local_mode'
    | 'within_included_credits'
    | 'metered_overage_within_cap';
}

export interface SupervisionCreditEscalateDecision {
  readonly decision: 'escalate_to_human_confirm';
  readonly deterministic: false;
  readonly creditsCharged: 0;
  readonly replayed: false;
  readonly creditsRemaining?: number;
  readonly creditsUsed?: number;
  readonly periodStart?: Date;
  readonly periodEnd?: Date;
  readonly includedCreditsMonthly?: number;
  readonly totalCapCredits?: number;
  readonly overLimitPolicy?: Snapshot['overLimitPolicy'];
  readonly inOverage?: boolean;
  readonly alertsEmitted: readonly SupervisionUtilizationThreshold[];
  readonly portalUrl: string;
  readonly gatekeeper: typeof DETERMINISTIC_GATEKEEPER;
  readonly reason:
    | 'entitlement_unavailable'
    | 'module_in_grace_read_only'
    | 'module_not_entitled'
    | 'human_confirm_fallback'
    | 'metered_spend_cap_reached'
    | 'billing_unavailable';
}

interface NoChargeDecision {
  readonly deterministic: false;
  readonly creditsCharged: 0;
  readonly alertsEmitted: readonly [];
  readonly gatekeeper: typeof DETERMINISTIC_GATEKEEPER;
}

export interface SupervisionCreditReplayDecision extends NoChargeDecision, PeriodUsage {
  readonly decision: 'replay';
  readonly reason: 'already_spent';
  readonly replayed: true;
  readonly originalCredits: number;
}

export interface SupervisionCreditConflictDecision extends NoChargeDecision {
  readonly decision: 'conflict';
  readonly reason: 'idempotency_conflict';
  readonly replayed: false;
  readonly conflict: Extract<SpendResult, { status: 'conflict' }>['reason'];
}

export type SupervisionCreditDecision =
  | SupervisionCreditAllowDecision
  | SupervisionCreditReplayDecision
  | SupervisionCreditConflictDecision
  | SupervisionCreditEscalateDecision;

function utilization(result: PeriodUsage & Budget) {
  const { periodStart, periodEnd, creditsUsed, includedCreditsMonthly, totalCapCredits, overLimitPolicy } = result;
  return {
    periodStart, periodEnd, creditsUsed, includedCreditsMonthly, totalCapCredits, overLimitPolicy,
    creditsRemaining: Math.max(0, totalCapCredits - creditsUsed),
    inOverage: creditsUsed > includedCreditsMonthly,
  };
}

function hasPaidGatewayModule(access: RuntimeAccess): { readonly entitled: boolean; readonly inGrace: boolean } {
  const gateway = access.modules?.find(entry => entry.module === 'gateway');
  if (gateway) {
    if (gateway.grantedTier !== 'free' && (gateway.status === 'active' || gateway.status === 'trialing')) {
      return { entitled: true, inGrace: false };
    }
    return { entitled: false, inGrace: gateway.status === 'grace' };
  }
  if (access.paidModules.includes('gateway')) {
    return { entitled: true, inGrace: false };
  }
  return { entitled: false, inGrace: access.readExportModules.includes('gateway') };
}

/**
 * Gateway supervision credit evaluator backed by `UsageLedger`.
 *
 * Guarantees:
 * - Deterministic Gatekeeper evaluations (`deterministic: true` or
 *   `kind === 'deterministic_gatekeeper'`) always return `allow` with `0`
 *   credits charged and never touch the ledger or block on quota exhaustion.
 * - Local open-source AGPL mode and `DOLLHOUSE_BILLING_ENABLED=false` bypass
 *   metering with `0` credits charged.
 * - Emits alert hooks when monthly credit utilization crosses `80%` and `100%`.
 * - Enforces `over_limit_policy`:
 *   - `metered_cap`: allows metered overage up to `monthlySpendCapCents`, then
 *     escalates to `escalate_to_human_confirm`.
 *   - `human_confirm_fallback`: at 0 remaining included credits, returns
 *     `escalate_to_human_confirm` — never silently downgrades security to allow.
 */
export class SupervisionCreditEvaluator {
  private readonly reader: EntitlementReaderLike;
  private readonly ledger: SupervisionCreditLedger;
  private readonly billingEnabled: boolean;
  private readonly portalUrl: string;
  private readonly onAlert?: SupervisionCreditAlertHandler;
  private readonly clock: () => Date;

  constructor(options: SupervisionCreditEvaluatorOptions) {
    validateCreditPrice(options.creditPriceCents);
    this.reader = options.reader;
    this.ledger = options.ledger;
    this.billingEnabled = options.billingEnabled ?? env.DOLLHOUSE_BILLING_ENABLED;
    this.portalUrl = options.portalUrl ?? env.DOLLHOUSE_BILLING_PORTAL_URL;
    this.onAlert = options.onAlert;
    this.clock = options.clock ?? (() => new Date());
  }

  async evaluate(request: SupervisionCreditRequest): Promise<SupervisionCreditDecision> {
    const bypass = this.resolveBypassDecision(request);
    if (bypass) {
      return bypass;
    }
    const { idempotencyKey, kind, credits = 1 } = request;
    const principal = { ...request.principal };
    const now = new Date(request.now ?? this.clock());
    const input = { idempotencyKey, kind, credits: validateRequestedCredits(credits) };
    const access = this.resolveHostedAccess(await this.readAccess(principal));
    if (!access.eligible) {
      return access.decision;
    }
    const result = await this.spendFromLedger(principal, input, now);
    if (!result) {
      return this.escalate('billing_unavailable');
    }
    return this.decide(principal, result, now);
  }

  private resolveBypassDecision(request: SupervisionCreditRequest): SupervisionCreditAllowDecision | null {
    if (request.deterministic === true || request.kind === 'deterministic_gatekeeper') {
      return this.allowBypass(true, 'deterministic_gatekeeper_unlimited');
    }
    if (!this.billingEnabled) {
      return this.allowBypass(false, 'billing_disabled');
    }
    return null;
  }

  private allowBypass(
    deterministic: boolean,
    reason: 'deterministic_gatekeeper_unlimited' | 'billing_disabled' | 'local_mode',
  ): SupervisionCreditAllowDecision {
    return {
      decision: 'allow',
      replayed: false,
      deterministic,
      creditsCharged: 0,
      inOverage: false,
      alertsEmitted: [],
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      reason,
    };
  }

  private async readAccess(principal: Principal): Promise<RuntimeAccess> {
    try {
      return await this.reader.read(principal);
    } catch {
      return unavailableAccess();
    }
  }

  private resolveHostedAccess(access: RuntimeAccess):
    | { eligible: true }
    | { eligible: false; decision: SupervisionCreditDecision } {
    if (access.status === 'local' || access.limits === 'unlimited') {
      return { eligible: false, decision: this.allowBypass(false, 'local_mode') };
    }
    if (access.status === 'unavailable') {
      return { eligible: false, decision: this.escalate('entitlement_unavailable') };
    }
    const gateway = hasPaidGatewayModule(access);
    if (!gateway.entitled) {
      const reason = gateway.inGrace ? 'module_in_grace_read_only' : 'module_not_entitled';
      return { eligible: false, decision: this.escalate(reason) };
    }
    return { eligible: true };
  }

  private async spendFromLedger(principal: Principal, input: SpendInput, now: Date): Promise<SpendResult | null> {
    try {
      return await this.ledger.spend(principal, input, now);
    } catch {
      // A lost commit acknowledgement can only be resolved with the original key.
      return null;
    }
  }

  private async decide(principal: Principal, result: SpendResult, now: Date): Promise<SupervisionCreditDecision> {
    const noCharge: NoChargeDecision = {
      deterministic: false, creditsCharged: 0, alertsEmitted: [], gatekeeper: DETERMINISTIC_GATEKEEPER,
    };
    switch (result.status) {
      case 'receipt':
        return {
          ...noCharge, decision: 'replay', reason: 'already_spent', replayed: true,
          originalCredits: result.originalCredits, creditsUsed: result.creditsUsed,
          periodStart: result.periodStart, periodEnd: result.periodEnd,
        };
      case 'conflict':
        return {
          ...noCharge, decision: 'conflict', reason: 'idempotency_conflict', replayed: false, conflict: result.reason,
        };
      case 'human_confirmation_required': {
        const reason = result.overLimitPolicy === 'metered_cap' ? 'metered_spend_cap_reached' : 'human_confirm_fallback';
        return { ...this.escalate(reason), ...utilization(result) };
      }
      case 'spent': {
        const measured = utilization(result);
        // Claims are durable at this point. Hook delivery is best effort, in threshold order.
        await visitSequentially(result.thresholds.values(), t => this.dispatchAlert(principal, t, result, now));
        return {
          ...measured, decision: 'allow', deterministic: false, replayed: false,
          creditsCharged: result.creditsCharged, alertsEmitted: result.thresholds,
          gatekeeper: DETERMINISTIC_GATEKEEPER,
          reason: measured.inOverage ? 'metered_overage_within_cap' : 'within_included_credits',
        };
      }
    }
  }

  private async dispatchAlert(principal: Principal, thresholdPercent: Threshold, result: Spent, now: Date): Promise<void> {
    if (!this.onAlert) {
      return;
    }
    try {
      await this.onAlert({
        alertId: thresholdAlertId(principal, result.periodStart, thresholdPercent),
        principal: { ...principal },
        periodStart: new Date(result.periodStart),
        periodEnd: new Date(result.periodEnd),
        thresholdPercent,
        utilizationPercent: Math.floor(result.creditsUsed * 100 / result.includedCreditsMonthly),
        creditsUsed: result.creditsUsed,
        includedCreditsMonthly: result.includedCreditsMonthly,
        totalCapCredits: result.totalCapCredits,
        overLimitPolicy: result.overLimitPolicy,
        monthlySpendCapCents: result.monthlySpendCapCents,
        inOverage: result.creditsUsed > result.includedCreditsMonthly,
        occurredAt: new Date(now),
        portalUrl: this.portalUrl,
      });
    } catch {
      logger.warn('[SupervisionCreditEvaluator] Alert hook failed', { thresholdPercent });
    }
  }

  private escalate(reason: SupervisionCreditEscalateDecision['reason']): SupervisionCreditEscalateDecision {
    return {
      decision: 'escalate_to_human_confirm', deterministic: false, replayed: false,
      creditsCharged: 0, alertsEmitted: [], portalUrl: this.portalUrl,
      gatekeeper: DETERMINISTIC_GATEKEEPER, reason,
    };
  }
}
