import { eq, sql } from 'drizzle-orm';
import {
  constantTimeEquals,
  consumeSignupIntentByHash,
  getClaimedSignupIntentSubject,
  readSignupIntentFromCookie,
  SIGNUP_INTENT_COOKIE_NAME,
  type ResolvedSignupIntent,
} from '../../auth/embedded-as/signupIntentStore.js';
import type { IAuthStorageLayer } from '../../auth/embedded-as/storage/IAuthStorageLayer.js';
import { withSystemContext } from '../../database/admin.js';
import type { DatabaseInstance } from '../../database/connection.js';
import { users } from '../../database/schema/users.js';
import { readCookie } from '../../utils/httpCookies.js';
import { logger } from '../../utils/logger.js';
import type { IStarterPortfolioProvisioner } from './StarterPortfolioProvisioner.js';
import type {
  BillingProvisioningResult,
  ISelfSignupBillingProvisioner,
} from './SelfSignupBillingProvisioner.js';
import type { SelfSignupProvider } from './SelfSignupConfiguration.js';
import { buildPostSignupReturnPath, type SignupDeepLinkParams } from './SignupQueryParams.js';

export const SIGNUP_PENDING_PROVISIONING_MODEL = 'SelfSignupPendingProvisioning';
const SIGNUP_PENDING_TTL_SECONDS = 7 * 24 * 60 * 60;

interface PendingSignupProvisioningState {
  readonly userId: string;
  readonly sub: string;
  readonly intentHash?: string;
  readonly provider: SelfSignupProvider;
  readonly tosAcceptedAt: string;
  readonly params: SignupDeepLinkParams;
  readonly tosDone: boolean;
  readonly billingDone: boolean;
  readonly starterDone: boolean;
  readonly starterStarted?: boolean;
  readonly billingResult?: BillingProvisioningResult;
  readonly starterElementsProvisioned?: number;
}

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
  readonly clearIntentCookie?: boolean;
  readonly pendingRetry?: boolean;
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

/** Completes or resumes provisioning after authentication and identity linking. */
export class SelfSignupAccountProvisioner implements ISelfSignupCompletionHandler {
  private readonly now: () => Date;

  constructor(private readonly options: SelfSignupAccountProvisionerOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async completeIfPresent(input: SelfSignupCompletionInput): Promise<SelfSignupCompletionOutcome> {
    const { authStorage } = this.options;
    const intent = await this.readClaimedCookieIntent(input);
    if (!intent && !await this.readPending(input.userId)) {
      return declinedOutcome(input);
    }

    // Serialize callbacks for this user across replicas. Re-read after locking
    // because an earlier callback may already have finished and consumed the intent.
    return authStorage.withGenericLock(SIGNUP_PENDING_PROVISIONING_MODEL, input.userId, () =>
      this.completeUnderLock(input));
  }

  private async completeUnderLock(input: SelfSignupCompletionInput): Promise<SelfSignupCompletionOutcome> {
    const resolved = await this.readClaimedCookieIntent(input);
    let pending = await this.readPending(input.userId);
    if (pending && !constantTimeEquals(pending.sub, input.sub)) pending = null;
    if (!pending && resolved) pending = await this.startPending(input, resolved);
    if (!pending) return declinedOutcome(input);

    const { authStorage } = this.options;
    const state = await this.provision(pending);
    const pendingRetry = !state.tosDone || !state.billingDone || !state.starterDone;
    if (!pendingRetry) {
      if (state.intentHash) await consumeSignupIntentByHash(authStorage, state.intentHash, this.now().getTime());
      await authStorage.genericDestroy(SIGNUP_PENDING_PROVISIONING_MODEL, state.userId);
    }
    return {
      handled: true,
      clearIntentCookie: !pendingRetry && resolved !== null && resolved.intentHash === state.intentHash,
      pendingRetry,
      returnTo: buildPostSignupReturnPath(state.params, { promoStatus: state.billingResult?.promoStatus }),
      tosAcceptedAt: new Date(state.tosAcceptedAt),
      starterElementsProvisioned: state.starterElementsProvisioned ?? 0,
      billing: state.billingResult,
    };
  }

  private async readClaimedCookieIntent(input: SelfSignupCompletionInput): Promise<ResolvedSignupIntent | null> {
    const { authStorage } = this.options;
    const resolved = await readSignupIntentFromCookie(input.cookieHeader, authStorage, this.now().getTime());
    if (!resolved) return null;

    const claimed = await getClaimedSignupIntentSubject(authStorage, resolved.intentHash);
    return claimed?.isNewAccount === true && constantTimeEquals(claimed.sub, input.sub) ? resolved : null;
  }

  private async readPending(userId: string): Promise<PendingSignupProvisioningState | null> {
    const record = await this.options.authStorage.genericGet(SIGNUP_PENDING_PROVISIONING_MODEL, userId);
    const pending = record as PendingSignupProvisioningState | null;
    return pending?.userId === userId && typeof pending.sub === 'string' ? pending : null;
  }

  private async startPending(
    input: SelfSignupCompletionInput,
    { intentHash, intent }: ResolvedSignupIntent,
  ): Promise<PendingSignupProvisioningState> {
    const pending: PendingSignupProvisioningState = {
      userId: input.userId,
      sub: input.sub,
      intentHash,
      provider: intent.provider,
      tosAcceptedAt: intent.tosAcceptedAt,
      params: intent.params,
      tosDone: false,
      billingDone: false,
      starterDone: false,
    };
    await this.savePending(pending);
    return pending;
  }

  private savePending(state: PendingSignupProvisioningState): Promise<void> {
    const result = state.billingResult;
    const billingResult = result && {
      effectiveTier: result.effectiveTier,
      grantKind: result.grantKind,
      ...(result.promoStatus && { promoStatus: result.promoStatus }),
    };
    const sanitizedParams = state.billingDone ? scrubPromoCode(state.params) : state.params;
    const payload: PendingSignupProvisioningState = {
      ...state,
      params: sanitizedParams,
      ...(billingResult ? { billingResult } : {}),
    };
    return this.options.authStorage.genericSet(
      SIGNUP_PENDING_PROVISIONING_MODEL, state.userId, payload, SIGNUP_PENDING_TTL_SECONDS,
    );
  }

  private async provision(initial: PendingSignupProvisioningState): Promise<PendingSignupProvisioningState> {
    const { tosConsentStore, billingProvisioner, starterPortfolio } = this.options;
    let state = initial;
    if (!state.tosDone) {
      state = await this.runStep(state, 'ToS consent', async () => {
        await tosConsentStore.recordTosAcceptance(state.userId, new Date(state.tosAcceptedAt));
        return { tosDone: true };
      });
    }
    if (!state.billingDone) {
      state = await this.runStep(state, 'Billing', async () => {
        const billingResult = await billingProvisioner?.provisionInitialEntitlement({
          userId: state.userId, promoCode: state.params.code,
        });
        return {
          billingDone: true,
          params: scrubPromoCode(state.params),
          ...(billingResult && { billingResult }),
        };
      });
    }
    if (!state.starterDone) {
      state = await this.runStep(state, 'Starter portfolio', async () => {
        const seeded = await starterPortfolio?.provisionForUser(state.userId, {
          resume: state.starterStarted === true,
          recordStarted: () => this.savePending({ ...state, starterStarted: true }),
        });
        return { starterDone: true, starterElementsProvisioned: seeded?.provisionedCount ?? 0 };
      });
    }
    return state;
  }

  private async runStep(
    state: PendingSignupProvisioningState,
    step: string,
    work: () => Promise<Partial<PendingSignupProvisioningState>>,
  ): Promise<PendingSignupProvisioningState> {
    let updates: Partial<PendingSignupProvisioningState>;
    try {
      updates = await work();
    } catch {
      logger.warn('[SelfSignupAccountProvisioner] Signup provisioning step failed', { step });
      return state;
    }
    const next = { ...state, ...updates };
    await this.savePending(next);
    return next;
  }
}

function declinedOutcome(input: SelfSignupCompletionInput): SelfSignupCompletionOutcome {
  const hasIntentCookie = Boolean(readCookie(input.cookieHeader, SIGNUP_INTENT_COOKIE_NAME));
  return {
    handled: false,
    ...(hasIntentCookie ? { clearIntentCookie: true } : {}),
    returnTo: input.returnTo,
  };
}

function scrubPromoCode(params: SignupDeepLinkParams): SignupDeepLinkParams {
  if (params.code === undefined) return params;
  const scrubbed: { -readonly [K in keyof SignupDeepLinkParams]: SignupDeepLinkParams[K] } = { ...params };
  delete scrubbed.code;
  return scrubbed;
}
