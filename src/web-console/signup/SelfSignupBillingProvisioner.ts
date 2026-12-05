import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { DEFAULT_BILLING_PLAN_CATALOG } from '../../billing/BillingConfig.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { withSystemContext } from '../../database/admin.js';
import { promoCodes, promoRedemptions } from '../../database/schema/billing.js';
import type { IRateLimitStore } from '../../auth/embedded-as/storage/IRateLimitStore.js';
import { getErrorCode } from '../../database/db-utils.js';
import {
  lockBillingPrincipal,
  PostgresBilling,
  PromoService,
} from '../../billing/PostgresBilling.js';
import { PromoRateLimiter } from '../../billing/PromoRateLimiter.js';
import type { PlanCatalog, Snapshot, Tier } from '../../billing/model.js';
import { logger } from '../../utils/logger.js';
import type { SelfSignupTrialConfiguration } from './SelfSignupConfiguration.js';
import type { SignupPromoStatus } from './SignupQueryParams.js';

const DAY_MS = 86_400_000;
const REVERSE_TRIAL_CAMPAIGN_TAG = 'self_signup_reverse_trial';
const REVERSE_TRIAL_CODE_PREFIX = 'TRIAL0';

export interface BillingProvisioningInput {
  readonly userId: string;
  readonly promoCode?: string;
}

export interface BillingProvisioningResult {
  readonly effectiveTier: Tier;
  readonly grantKind: 'promo' | 'reverse_trial' | 'free';
  readonly promoStatus?: SignupPromoStatus;
  readonly snapshot?: Snapshot;
}

export interface ISelfSignupBillingProvisioner {
  provisionInitialEntitlement(input: BillingProvisioningInput): Promise<BillingProvisioningResult>;
}

export interface PostgresSelfSignupBillingProvisionerOptions {
  readonly db: DatabaseInstance;
  readonly trial: SelfSignupTrialConfiguration;
  readonly billing: Pick<PostgresBilling, 'reconcile'>;
  readonly promoService: Pick<PromoService, 'redeem'>;
  readonly now?: () => Date;
}

export interface CreatePostgresSelfSignupBillingProvisionerOptions {
  readonly db: DatabaseInstance;
  readonly rateLimitStore: IRateLimitStore;
  readonly trial: SelfSignupTrialConfiguration;
  readonly catalog?: PlanCatalog;
  readonly now?: () => Date;
}

export function createPostgresSelfSignupBillingProvisioner(
  options: CreatePostgresSelfSignupBillingProvisionerOptions,
): PostgresSelfSignupBillingProvisioner {
  const catalog = options.catalog ?? DEFAULT_BILLING_PLAN_CATALOG;
  const billing = new PostgresBilling(options.db, catalog);
  const promoService = new PromoService(
    options.db,
    new PromoRateLimiter(options.rateLimitStore),
  );
  return new PostgresSelfSignupBillingProvisioner({
    db: options.db,
    trial: options.trial,
    billing,
    promoService,
    now: options.now,
  });
}

/**
 * Provisions initial billing entitlements for newly self-signed-up accounts
 * without requiring a credit card:
 *   1. If `?code=` was provided, attempts no-card redemption via `PromoService`.
 *   2. Else if server env configured `trial.durationDays > 0`, grants an
 *      idempotent no-card reverse trial via `promo_codes` / `promo_redemptions`
 *      (leaving `billing_customers` clean for future Stripe checkout).
 *   3. Always reconciles canonical entitlements via `PostgresBilling.reconcile`.
 */
export class PostgresSelfSignupBillingProvisioner implements ISelfSignupBillingProvisioner {
  private readonly db: DatabaseInstance;
  private readonly trial: SelfSignupTrialConfiguration;
  private readonly billing: Pick<PostgresBilling, 'reconcile'>;
  private readonly promoService: Pick<PromoService, 'redeem'>;
  private readonly now: () => Date;

  constructor(options: PostgresSelfSignupBillingProvisionerOptions) {
    this.db = options.db;
    this.trial = {
      durationDays: options.trial.durationDays,
      tier: options.trial.tier,
      modules: [...options.trial.modules],
    };
    this.billing = options.billing;
    this.promoService = options.promoService;
    this.now = options.now ?? (() => new Date());
  }

  async provisionInitialEntitlement(input: BillingProvisioningInput): Promise<BillingProvisioningResult> {
    const now = this.now();
    let promoStatus: SignupPromoStatus | undefined;
    let grantKind: 'promo' | 'reverse_trial' | 'free' = 'free';

    if (input.promoCode) {
      const outcome = await this.tryRedeemNoCardPromo(input.userId, input.promoCode);
      promoStatus = outcome;
      if (outcome === 'applied') {
        grantKind = 'promo';
      }
    }

    if (grantKind !== 'promo' && this.trial.durationDays > 0 && this.trial.tier !== 'free'
      && await this.grantReverseTrial(input.userId, now)) {
      grantKind = 'reverse_trial';
    }

    const snapshot = await this.billing.reconcile({ userId: input.userId }, now);
    return {
      effectiveTier: snapshot.effectiveTier,
      grantKind,
      ...(promoStatus !== undefined ? { promoStatus } : {}),
      snapshot,
    };
  }

  private async tryRedeemNoCardPromo(userId: string, promoCode: string): Promise<SignupPromoStatus> {
    try {
      // Self-signup never collects a credit card; verifiedCard is strictly false.
      await this.promoService.redeem({ userId }, promoCode, false);
      return 'applied';
    } catch (error) {
      const pgCode = getErrorCode(error);
      const message = error instanceof Error ? error.message : '';
      // PostgreSQL reports an existing redemption if the grant committed
      // before a previous attempt failed to reconcile the entitlement.
      if (pgCode === 'PB002') return 'applied';
      if (pgCode === 'PB006') {
        logger.info('[SelfSignupBilling] Promo code requires verified card; skipping at no-card signup', { userId });
        return 'card_required';
      }
      if (message === 'Promo redemption rate limited') {
        logger.warn('[SelfSignupBilling] Promo redemption rate limited during signup', { userId });
        return 'rate_limited';
      }
      if (
        message === 'Invalid promo code'
        || pgCode === 'PB001'
        || pgCode === 'PB003'
        || pgCode === 'PB004'
        || pgCode === 'PB005'
      ) {
        return 'invalid';
      }
      throw error;
    }
  }

  private grantReverseTrial(userId: string, now: Date): Promise<boolean> {
    const sortedModules = [...this.trial.modules].sort((a, b) => a.localeCompare(b));
    const codeHash = createHash('sha256')
      .update(`${REVERSE_TRIAL_CAMPAIGN_TAG}:${this.trial.tier}:${sortedModules.join(',')}:${this.trial.durationDays}`)
      .digest('hex');
    const grantExpiresAt = new Date(now.getTime() + this.trial.durationDays * DAY_MS);

    return withSystemContext(this.db, async (tx) => {
      await lockBillingPrincipal(tx, { userId });

      const priorGrant = await tx
        .select({
          id: promoRedemptions.id,
          grantExpiresAt: promoRedemptions.grantExpiresAt,
          revokedAt: promoRedemptions.revokedAt,
        })
        .from(promoRedemptions)
        .innerJoin(promoCodes, eq(promoRedemptions.promoCodeId, promoCodes.id))
        .where(and(eq(promoRedemptions.userId, userId), eq(promoCodes.campaignTag, REVERSE_TRIAL_CAMPAIGN_TAG)))
        .limit(1);
      if (priorGrant.length > 0) {
        const existing = priorGrant[0];
        return existing.revokedAt == null && (existing.grantExpiresAt == null || existing.grantExpiresAt > now);
      }

      const insertedCode = await tx
        .insert(promoCodes)
        .values({
          codeHash,
          codePrefix: REVERSE_TRIAL_CODE_PREFIX,
          tier: this.trial.tier,
          modules: sortedModules,
          durationDays: this.trial.durationDays,
          requiresCard: false,
          maxRedemptions: null,
          redemptionsCount: 0,
          campaignTag: REVERSE_TRIAL_CAMPAIGN_TAG,
          expiresAt: null,
          active: true,
        })
        .onConflictDoNothing()
        .returning({ id: promoCodes.id });

      let promoCodeId = insertedCode[0]?.id;
      if (!promoCodeId) {
        const existing = await tx
          .select({ id: promoCodes.id })
          .from(promoCodes)
          .where(eq(promoCodes.codeHash, codeHash))
          .limit(1);
        promoCodeId = existing[0]?.id;
      }
      if (!promoCodeId) {
        throw new Error('Unable to resolve reverse-trial grant template');
      }

      const inserted = await tx
        .insert(promoRedemptions)
        .values({
          userId,
          promoCodeId,
          redeemedAt: now,
          grantExpiresAt,
          grantedTier: this.trial.tier,
          grantedModules: sortedModules,
        })
        .onConflictDoNothing()
        .returning({ id: promoRedemptions.id });
      return inserted.length > 0;
    });
  }
}
