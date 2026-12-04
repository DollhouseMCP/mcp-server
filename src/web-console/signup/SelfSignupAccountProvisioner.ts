import { eq, sql } from 'drizzle-orm';
import type { IAuthStorageLayer } from '../../auth/embedded-as/storage/IAuthStorageLayer.js';
import { withSystemContext } from '../../database/admin.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { users } from '../../database/schema/users.js';
import { logger } from '../../utils/logger.js';
import type { IStarterPortfolioProvisioner } from './StarterPortfolioProvisioner.js';
import type {
  BillingProvisioningResult,
  ISelfSignupBillingProvisioner,
} from './SelfSignupBillingProvisioner.js';
import { consumeSignupIntentFromCookie } from './SignupIntentStore.js';
import {
  appendPromoStatusToReturnPath,
  buildPostSignupReturnPath,
} from './SignupQueryParams.js';

export interface ITosConsentStore {
  recordTosAcceptance(userId: string, acceptedAt: Date): Promise<void>;
}

export class PostgresTosConsentStore implements ITosConsentStore {
  constructor(private readonly db: DatabaseInstance) {}

  async recordTosAcceptance(userId: string, acceptedAt: Date): Promise<void> {
    await withSystemContext(this.db, async (tx) => {
      await tx
        .update(users)
        .set({
          tosAcceptedAt: sql`COALESCE(${users.tosAcceptedAt}, ${acceptedAt.toISOString()}::timestamptz)`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId));
    });
  }
}

export interface SelfSignupCompletionInput {
  readonly cookieHeader: string | undefined;
  readonly userId: string;
  readonly sub: string;
  readonly returnTo: string;
}

export interface SelfSignupCompletionOutcome {
  readonly handled: boolean;
  readonly returnTo: string;
  readonly tosAcceptedAt?: Date;
  readonly starterElementsProvisioned?: number;
  readonly billing?: BillingProvisioningResult;
}

export interface ISelfSignupCompletionHandler {
  completeIfPresent(input: SelfSignupCompletionInput): Promise<SelfSignupCompletionOutcome>;
}

export interface SelfSignupAccountProvisionerOptions {
  readonly authStorage: IAuthStorageLayer;
  readonly tosConsentStore: ITosConsentStore;
  readonly starterPortfolio?: IStarterPortfolioProvisioner;
  readonly billingProvisioner?: ISelfSignupBillingProvisioner;
  readonly now?: () => Date;
}

/**
 * Completes a self-serve signup after OAuth / Magic-Link authentication
 * finishes in `ConsoleBffAuthModule.completeLogin`:
 *   1. Atomically consumes the single-use `SelfSignupIntent` bound to cookie.
 *   2. Persists `users.tos_accepted_at`.
 *   3. Auto-provisions RLS-isolated starter portfolio elements.
 *   4. Provisions initial billing entitlement (Free, reverse trial, or promo).
 *   5. Returns an open-redirect-safe destination path preserving validated params.
 */
export class SelfSignupAccountProvisioner implements ISelfSignupCompletionHandler {
  private readonly authStorage: IAuthStorageLayer;
  private readonly tosConsentStore: ITosConsentStore;
  private readonly starterPortfolio?: IStarterPortfolioProvisioner;
  private readonly billingProvisioner?: ISelfSignupBillingProvisioner;
  private readonly now: () => Date;

  constructor(options: SelfSignupAccountProvisionerOptions) {
    this.authStorage = options.authStorage;
    this.tosConsentStore = options.tosConsentStore;
    this.starterPortfolio = options.starterPortfolio;
    this.billingProvisioner = options.billingProvisioner;
    this.now = options.now ?? (() => new Date());
  }

  async completeIfPresent(input: SelfSignupCompletionInput): Promise<SelfSignupCompletionOutcome> {
    const consumed = await consumeSignupIntentFromCookie(
      input.cookieHeader,
      this.authStorage,
      this.now().getTime(),
    );
    if (!consumed) {
      return { handled: false, returnTo: input.returnTo };
    }

    const tosAcceptedAt = new Date(consumed.intent.tosAcceptedAt);
    await this.tosConsentStore.recordTosAcceptance(input.userId, tosAcceptedAt);

    const starterElementsProvisioned = await this.provisionStarterPortfolio(input.userId);
    const billing = await this.provisionInitialBilling(input.userId, consumed.intent.params.code);

    let nextReturnTo = buildPostSignupReturnPath(consumed.intent.params, {
      ...(billing?.promoStatus ? { promoStatus: billing.promoStatus } : {}),
    });
    if (billing?.promoStatus && input.returnTo.startsWith('/ui/')) {
      nextReturnTo = appendPromoStatusToReturnPath(
        buildPostSignupReturnPath(consumed.intent.params),
        billing.promoStatus,
      );
    }

    logger.info('[SelfSignupAccountProvisioner] Self-serve signup provisioned', {
      userId: input.userId,
      provider: consumed.intent.provider,
      starterElementsProvisioned,
      effectiveTier: billing?.effectiveTier ?? null,
      grantKind: billing?.grantKind ?? null,
    });

    return {
      handled: true,
      returnTo: nextReturnTo,
      tosAcceptedAt,
      starterElementsProvisioned,
      billing,
    };
  }

  private async provisionStarterPortfolio(userId: string): Promise<number> {
    if (!this.starterPortfolio) return 0;
    try {
      const seeded = await this.starterPortfolio.provisionForUser(userId);
      return seeded.provisionedCount;
    } catch (error) {
      logger.warn('[SelfSignupAccountProvisioner] Starter portfolio provisioning failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  private async provisionInitialBilling(
    userId: string,
    promoCode: string | undefined,
  ): Promise<BillingProvisioningResult | undefined> {
    if (!this.billingProvisioner) return undefined;
    try {
      return await this.billingProvisioner.provisionInitialEntitlement({
        userId,
        promoCode,
      });
    } catch (error) {
      logger.warn('[SelfSignupAccountProvisioner] Initial billing provisioning failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }
}
