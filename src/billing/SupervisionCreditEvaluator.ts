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

export type SupervisionUtilizationThreshold = 80 | 100;

export interface SupervisionCreditLedger {
  spend(
    principal: Principal,
    input: { idempotencyKey: string; credits: number; kind: string },
    now?: Date,
  ): Promise<{ status: 'spent'; creditsUsed: number; replayed?: boolean } | { status: 'human_confirmation_required' }>;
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

interface SupervisionCreditBudget {
  readonly includedCreditsMonthly: number;
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
  readonly overageCredits: number;
  readonly totalCapCredits: number;
}

interface ThresholdAlertContext {
  readonly creditsUsed: number;
  readonly includedCreditsMonthly: number;
  readonly totalCapCredits: number;
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
  readonly inOverage: boolean;
  readonly occurredAt: Date;
}

function validateRequestedCredits(credits = 1): number {
  if (!Number.isSafeInteger(credits) || credits < 1 || credits > MAX_CREDITS_CAP) {
    throw new Error('Invalid credit amount');
  }
  return credits;
}

function computeCrossedThresholds(
  previousUsed: number,
  creditsUsed: number,
  includedCreditsMonthly: number,
): readonly SupervisionUtilizationThreshold[] {
  if (includedCreditsMonthly <= 0) return [];
  const crossed: SupervisionUtilizationThreshold[] = [];
  if (previousUsed * 100 < includedCreditsMonthly * 80 && creditsUsed * 100 >= includedCreditsMonthly * 80) {
    crossed.push(80);
  }
  if (previousUsed < includedCreditsMonthly && creditsUsed >= includedCreditsMonthly) {
    crossed.push(100);
  }
  return crossed;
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
    const bypass = this.resolveBypassDecision(request);
    if (bypass) return bypass;

    const credits = validateRequestedCredits(request.credits);
    const access = await this.readAccess(request.principal);
    const accessResult = this.resolveHostedBudget(access);
    if (accessResult.kind === 'decision') {
      return accessResult.decision;
    }

    const now = request.now ?? this.clock();
    return this.evaluateHostedSpend(request, credits, accessResult.budget, now);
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

  private resolveHostedBudget(
    access: RuntimeAccess,
  ):
    | { readonly kind: 'decision'; readonly decision: SupervisionCreditDecision }
    | { readonly kind: 'budget'; readonly budget: SupervisionCreditBudget } {
    if (access.status === 'local' || access.limits === 'unlimited') {
      return { kind: 'decision', decision: this.allowBypass(false, 'local_mode') };
    }
    if (access.status === 'unavailable') {
      return { kind: 'decision', decision: this.escalate('entitlement_unavailable', []) };
    }

    const gateway = hasPaidGatewayModule(access);
    if (!gateway.entitled) {
      return {
        kind: 'decision',
        decision: this.escalate(
          gateway.inGrace ? 'module_in_grace_read_only' : 'module_not_entitled',
          [],
        ),
      };
    }

    const includedCreditsMonthly = access.limits.supervisionCreditsMonthly;
    const overLimitPolicy = access.overLimitPolicy ?? 'human_confirm_fallback';
    const monthlySpendCapCents = access.monthlySpendCapCents ?? 0;
    const overageCredits = overLimitPolicy === 'metered_cap'
      ? Math.floor(monthlySpendCapCents / this.creditPriceCents)
      : 0;
    return {
      kind: 'budget',
      budget: {
        includedCreditsMonthly,
        overLimitPolicy,
        monthlySpendCapCents,
        overageCredits,
        totalCapCredits: Math.min(MAX_CREDITS_CAP, includedCreditsMonthly + overageCredits),
      },
    };
  }

  private async spendFromLedger(
    request: SupervisionCreditRequest,
    credits: number,
    now: Date,
  ): Promise<{ status: 'spent'; creditsUsed: number; replayed?: boolean } | { status: 'human_confirmation_required' } | null> {
    try {
      return await this.ledger.spend(
        request.principal,
        { idempotencyKey: request.idempotencyKey, credits, kind: request.kind },
        now,
      );
    } catch {
      return null;
    }
  }

  private async evaluateHostedSpend(
    request: SupervisionCreditRequest,
    credits: number,
    budget: SupervisionCreditBudget,
    now: Date,
  ): Promise<SupervisionCreditDecision> {
    if (budget.totalCapCredits === 0) {
      const alerts = await this.emitThresholds(request.principal, [100], {
        creditsUsed: 0,
        includedCreditsMonthly: budget.includedCreditsMonthly,
        totalCapCredits: budget.totalCapCredits,
        overLimitPolicy: budget.overLimitPolicy,
        monthlySpendCapCents: budget.monthlySpendCapCents,
        inOverage: false,
        occurredAt: now,
      });
      return this.escalate('human_confirm_fallback', alerts, budget);
    }

    const spendResult = await this.spendFromLedger(request, credits, now);
    if (!spendResult) {
      // Never silently downgrade security to allow on billing or ledger failure.
      return this.escalate('billing_unavailable', [], budget);
    }

    if (spendResult.status === 'human_confirmation_required') {
      const alerts = await this.emitThresholds(request.principal, [100], {
        creditsUsed: budget.totalCapCredits,
        includedCreditsMonthly: budget.includedCreditsMonthly,
        totalCapCredits: budget.totalCapCredits,
        overLimitPolicy: budget.overLimitPolicy,
        monthlySpendCapCents: budget.monthlySpendCapCents,
        inOverage: budget.overLimitPolicy === 'metered_cap' && budget.overageCredits > 0,
        occurredAt: now,
      });
      const reason = budget.overLimitPolicy === 'metered_cap'
        ? 'metered_spend_cap_reached'
        : 'human_confirm_fallback';
      return this.escalate(reason, alerts, budget);
    }

    const creditsUsed = spendResult.creditsUsed;
    const isReplay = spendResult.replayed === true;
    const previousUsed = isReplay ? creditsUsed : Math.max(0, creditsUsed - credits);
    const crossedThresholds = isReplay
      ? []
      : computeCrossedThresholds(
        previousUsed,
        creditsUsed,
        budget.includedCreditsMonthly,
      );
    const inOverage = creditsUsed > budget.includedCreditsMonthly;
    const alerts = crossedThresholds.length > 0
      ? await this.emitThresholds(request.principal, crossedThresholds, {
        creditsUsed,
        includedCreditsMonthly: budget.includedCreditsMonthly,
        totalCapCredits: budget.totalCapCredits,
        overLimitPolicy: budget.overLimitPolicy,
        monthlySpendCapCents: budget.monthlySpendCapCents,
        inOverage,
        occurredAt: now,
      })
      : [];

    return {
      decision: 'allow',
      deterministic: false,
      creditsCharged: credits,
      creditsUsed,
      creditsRemaining: Math.max(0, budget.totalCapCredits - creditsUsed),
      includedCreditsMonthly: budget.includedCreditsMonthly,
      totalCapCredits: budget.totalCapCredits,
      overLimitPolicy: budget.overLimitPolicy,
      inOverage,
      alertsEmitted: alerts,
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      reason: inOverage ? 'metered_overage_within_cap' : 'within_included_credits',
    };
  }

  private async emitThresholds(
    principal: Principal,
    thresholds: readonly SupervisionUtilizationThreshold[],
    context: ThresholdAlertContext,
  ): Promise<readonly SupervisionUtilizationThreshold[]> {
    if (thresholds.length === 0) return [];
    const utilizationPercent = context.includedCreditsMonthly > 0
      ? Math.floor((context.creditsUsed / context.includedCreditsMonthly) * 100)
      : 100;
    const emitted: SupervisionUtilizationThreshold[] = [];
    await visitSequentially(thresholds.values(), async thresholdPercent => {
      emitted.push(thresholdPercent);
      await this.dispatchAlert(principal, thresholdPercent, utilizationPercent, context);
    });
    return emitted;
  }

  private async dispatchAlert(
    principal: Principal,
    thresholdPercent: SupervisionUtilizationThreshold,
    utilizationPercent: number,
    context: ThresholdAlertContext,
  ): Promise<void> {
    if (!this.onAlert) return;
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
