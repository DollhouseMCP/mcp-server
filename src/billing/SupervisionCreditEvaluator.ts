import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import {
  DETERMINISTIC_GATEKEEPER,
  unavailableAccess,
  type Principal,
  type RuntimeAccess,
  type Snapshot,
} from './model.js';
import type { EntitlementReaderLike } from './EntitlementEnforcer.js';

export type SupervisionUtilizationThreshold = 80 | 100;

export interface SupervisionCreditLedger {
  spend(
    principal: Principal,
    input: { idempotencyKey: string; credits: number; kind: string },
    now?: Date,
  ): Promise<{ status: 'spent'; creditsUsed: number } | { status: 'human_confirmation_required' }>;
}

export interface SupervisionCreditAlert {
  readonly principal: Principal;
  readonly thresholdPercent: SupervisionUtilizationThreshold;
  readonly utilizationPercent: number;
  readonly creditsUsed: number;
  readonly includedCreditsMonthly: number;
  readonly totalCapCredits: number;
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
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
  readonly creditsRemaining: 0;
  readonly includedCreditsMonthly?: number;
  readonly totalCapCredits?: number;
  readonly overLimitPolicy?: Snapshot['overLimitPolicy'];
  readonly inOverage: false;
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

export type SupervisionCreditDecision =
  | SupervisionCreditAllowDecision
  | SupervisionCreditEscalateDecision;

const MAX_CREDITS_CAP = 2_147_483_647;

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
  private readonly creditPriceCents: number;
  private readonly billingEnabled: boolean;
  private readonly portalUrl: string;
  private readonly onAlert?: SupervisionCreditAlertHandler;
  private readonly clock: () => Date;

  constructor(options: SupervisionCreditEvaluatorOptions) {
    if (!Number.isSafeInteger(options.creditPriceCents) || options.creditPriceCents < 1) {
      throw new Error('Positive integer credit price required');
    }
    this.reader = options.reader;
    this.ledger = options.ledger;
    this.creditPriceCents = options.creditPriceCents;
    this.billingEnabled = options.billingEnabled ?? env.DOLLHOUSE_BILLING_ENABLED;
    this.portalUrl = options.portalUrl ?? env.DOLLHOUSE_BILLING_PORTAL_URL;
    this.onAlert = options.onAlert;
    this.clock = options.clock ?? (() => new Date());
  }

  async evaluate(request: SupervisionCreditRequest): Promise<SupervisionCreditDecision> {
    if (request.deterministic === true || request.kind === 'deterministic_gatekeeper') {
      return {
        decision: 'allow',
        deterministic: true,
        creditsCharged: 0,
        inOverage: false,
        alertsEmitted: [],
        gatekeeper: DETERMINISTIC_GATEKEEPER,
        reason: 'deterministic_gatekeeper_unlimited',
      };
    }

    if (!this.billingEnabled) {
      return {
        decision: 'allow',
        deterministic: false,
        creditsCharged: 0,
        inOverage: false,
        alertsEmitted: [],
        gatekeeper: DETERMINISTIC_GATEKEEPER,
        reason: 'billing_disabled',
      };
    }

    const credits = request.credits ?? 1;
    if (!Number.isSafeInteger(credits) || credits < 1 || credits > MAX_CREDITS_CAP) {
      throw new Error('Invalid credit amount');
    }

    let access: RuntimeAccess;
    try {
      access = await this.reader.read(request.principal);
    } catch {
      access = unavailableAccess();
    }

    if (access.status === 'local' || access.limits === 'unlimited') {
      return {
        decision: 'allow',
        deterministic: false,
        creditsCharged: 0,
        inOverage: false,
        alertsEmitted: [],
        gatekeeper: DETERMINISTIC_GATEKEEPER,
        reason: 'local_mode',
      };
    }

    if (access.status === 'unavailable') {
      return this.escalate('entitlement_unavailable', []);
    }

    const gateway = hasPaidGatewayModule(access);
    if (!gateway.entitled) {
      return this.escalate(
        gateway.inGrace ? 'module_in_grace_read_only' : 'module_not_entitled',
        [],
      );
    }

    const now = request.now ?? this.clock();
    const includedCreditsMonthly = access.limits.supervisionCreditsMonthly;
    const overLimitPolicy = access.overLimitPolicy ?? 'human_confirm_fallback';
    const monthlySpendCapCents = access.monthlySpendCapCents ?? 0;
    const overageCredits = overLimitPolicy === 'metered_cap'
      ? Math.floor(monthlySpendCapCents / this.creditPriceCents)
      : 0;
    const totalCapCredits = Math.min(MAX_CREDITS_CAP, includedCreditsMonthly + overageCredits);

    if (totalCapCredits === 0) {
      const alerts = await this.emitThresholds(request.principal, [100], {
        creditsUsed: 0,
        includedCreditsMonthly,
        totalCapCredits,
        overLimitPolicy,
        monthlySpendCapCents,
        inOverage: false,
        occurredAt: now,
      });
      return this.escalate('human_confirm_fallback', alerts, {
        includedCreditsMonthly,
        totalCapCredits,
        overLimitPolicy,
      });
    }

    let spendResult: { status: 'spent'; creditsUsed: number } | { status: 'human_confirmation_required' };
    try {
      spendResult = await this.ledger.spend(
        request.principal,
        { idempotencyKey: request.idempotencyKey, credits, kind: request.kind },
        now,
      );
    } catch {
      // Never silently downgrade security to allow on billing or ledger failure.
      return this.escalate('billing_unavailable', [], {
        includedCreditsMonthly,
        totalCapCredits,
        overLimitPolicy,
      });
    }

    if (spendResult.status === 'human_confirmation_required') {
      const alerts = await this.emitThresholds(request.principal, [100], {
        creditsUsed: totalCapCredits,
        includedCreditsMonthly,
        totalCapCredits,
        overLimitPolicy,
        monthlySpendCapCents,
        inOverage: overLimitPolicy === 'metered_cap' && overageCredits > 0,
        occurredAt: now,
      });
      return this.escalate(
        overLimitPolicy === 'metered_cap' ? 'metered_spend_cap_reached' : 'human_confirm_fallback',
        alerts,
        { includedCreditsMonthly, totalCapCredits, overLimitPolicy },
      );
    }

    const creditsUsed = spendResult.creditsUsed;
    const previousUsed = Math.max(0, creditsUsed - credits);
    const crossedThresholds: SupervisionUtilizationThreshold[] = [];
    if (includedCreditsMonthly > 0) {
      if (previousUsed * 100 < includedCreditsMonthly * 80 && creditsUsed * 100 >= includedCreditsMonthly * 80) {
        crossedThresholds.push(80);
      }
      if (previousUsed < includedCreditsMonthly && creditsUsed >= includedCreditsMonthly) {
        crossedThresholds.push(100);
      }
    }

    const inOverage = creditsUsed > includedCreditsMonthly;
    const alerts = await this.emitThresholds(request.principal, crossedThresholds, {
      creditsUsed,
      includedCreditsMonthly,
      totalCapCredits,
      overLimitPolicy,
      monthlySpendCapCents,
      inOverage,
      occurredAt: now,
    });

    return {
      decision: 'allow',
      deterministic: false,
      creditsCharged: credits,
      creditsUsed,
      creditsRemaining: Math.max(0, totalCapCredits - creditsUsed),
      includedCreditsMonthly,
      totalCapCredits,
      overLimitPolicy,
      inOverage,
      alertsEmitted: alerts,
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      reason: inOverage ? 'metered_overage_within_cap' : 'within_included_credits',
    };
  }

  private async emitThresholds(
    principal: Principal,
    thresholds: readonly SupervisionUtilizationThreshold[],
    context: {
      readonly creditsUsed: number;
      readonly includedCreditsMonthly: number;
      readonly totalCapCredits: number;
      readonly overLimitPolicy: Snapshot['overLimitPolicy'];
      readonly monthlySpendCapCents: number;
      readonly inOverage: boolean;
      readonly occurredAt: Date;
    },
  ): Promise<readonly SupervisionUtilizationThreshold[]> {
    if (thresholds.length === 0) return [];
    const utilizationPercent = context.includedCreditsMonthly > 0
      ? Math.floor((context.creditsUsed / context.includedCreditsMonthly) * 100)
      : 100;
    const emitted: SupervisionUtilizationThreshold[] = [];
    for (const thresholdPercent of thresholds) {
      emitted.push(thresholdPercent);
      if (this.onAlert) {
        try {
          await this.onAlert({
            principal,
            thresholdPercent,
            utilizationPercent,
            creditsUsed: context.creditsUsed,
            includedCreditsMonthly: context.includedCreditsMonthly,
            totalCapCredits: context.totalCapCredits,
            overLimitPolicy: context.overLimitPolicy,
            monthlySpendCapCents: context.monthlySpendCapCents,
            inOverage: context.inOverage,
            occurredAt: context.occurredAt,
            portalUrl: this.portalUrl,
          });
        } catch (error) {
          logger.warn('[SupervisionCreditEvaluator] Alert hook failed:', {
            thresholdPercent,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return emitted;
  }

  private escalate(
    reason: SupervisionCreditEscalateDecision['reason'],
    alertsEmitted: readonly SupervisionUtilizationThreshold[],
    budget?: {
      readonly includedCreditsMonthly: number;
      readonly totalCapCredits: number;
      readonly overLimitPolicy: Snapshot['overLimitPolicy'];
    },
  ): SupervisionCreditEscalateDecision {
    return {
      decision: 'escalate_to_human_confirm',
      deterministic: false,
      creditsCharged: 0,
      creditsRemaining: 0,
      ...(budget ? {
        includedCreditsMonthly: budget.includedCreditsMonthly,
        totalCapCredits: budget.totalCapCredits,
        overLimitPolicy: budget.overLimitPolicy,
      } : {}),
      inOverage: false,
      alertsEmitted,
      portalUrl: this.portalUrl,
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      reason,
    };
  }
}
