import type { Router } from 'express';
import type { PlanCatalog } from '../billing/model.js';
import type { IPortfolioElementStore } from './stores/IPortfolioElementStore.js';
import type { DatabaseInstance } from '../database/connection.js';
import type { IAuthStorageLayer } from '../auth/embedded-as/storage/IAuthStorageLayer.js';
import type { IRateLimitStore } from '../auth/embedded-as/storage/IRateLimitStore.js';
import {
  CloudflareTurnstileVerifier,
  createPostgresSelfSignupBillingProvisioner,
  createSelfSignupRouter,
  PortfolioStoreStarterPortfolioProvisioner,
  PostgresTosConsentStore,
  SelfSignupAccountProvisioner,
  SignupRateLimiter,
  type ISelfSignupBillingProvisioner,
  type ISelfSignupCompletionHandler,
  type IStarterPortfolioProvisioner,
  type ITosConsentStore,
  type PortfolioStoreStarterPortfolioProvisionerOptions,
  type ITurnstileVerifier,
  type SelfSignupConfiguration,
} from './signup/index.js';

export interface WebConsoleSelfSignupBootstrapOptions {
  readonly configuration?: SelfSignupConfiguration | null;
  readonly database?: DatabaseInstance;
  readonly tosConsentStore?: ITosConsentStore;
  readonly portfolioStore?: IPortfolioElementStore;
  readonly withUserContext?: PortfolioStoreStarterPortfolioProvisionerOptions['withUserContext'];
  readonly billingEnabled?: boolean;
  readonly planCatalog?: PlanCatalog;
  readonly authStorage: IAuthStorageLayer | null;
  readonly rateLimits: IRateLimitStore | null;
  readonly apiEnabled: boolean;
  readonly turnstileVerifier?: ITurnstileVerifier;
  readonly starterPortfolio?: IStarterPortfolioProvisioner;
  readonly billingProvisioner?: ISelfSignupBillingProvisioner;
  readonly now?: () => Date;
}

export interface WebConsoleSelfSignupComposition {
  readonly router: Router;
  readonly completionHandler: ISelfSignupCompletionHandler;
}

/**
 * Composes the self-serve public signup router and post-auth account
 * provisioner when `DOLLHOUSE_SELF_SIGNUP_ENABLED=true`.
 *
 * Returns `null` when self-signup is disabled so existing invite/allowlist
 * behavior remains completely untouched.
 */
export function bootstrapWebConsoleSelfSignup(
  options: WebConsoleSelfSignupBootstrapOptions,
): WebConsoleSelfSignupComposition | null {
  if (!options.configuration) {
    return null;
  }
  const configuration = structuredClone(options.configuration);
  const { database, authStorage, rateLimits } = options;
  if (!options.apiEnabled || !authStorage || !rateLimits) {
    throw new Error(
      'Self-serve public signup requires the web console API, auth storage, and rate-limit store.',
    );
  }
  const tosConsentStore = options.tosConsentStore ?? (database && new PostgresTosConsentStore(database));
  if (!tosConsentStore) {
    throw new Error('Self-serve public signup requires a ToS consent store.');
  }

  const starterPortfolio = resolveStarterPortfolio(options);
  const turnstileVerifier = options.turnstileVerifier ?? new CloudflareTurnstileVerifier({
    secretKey: configuration.turnstile.secretKey,
    expectedHostnames: configuration.turnstile.expectedHostnames,
  });

  const rateLimiter = new SignupRateLimiter({
    store: rateLimits,
    windowMs: configuration.rateLimit.windowMs,
    maxPerIp: configuration.rateLimit.maxPerIp,
    maxPerEmail: configuration.rateLimit.maxPerEmail,
    now: options.now ? () => options.now!().getTime() : undefined,
  });

  const router = createSelfSignupRouter({
    configuration,
    authStorage,
    rateLimiter,
    turnstileVerifier,
    now: options.now,
  });

  const billingProvisioner = options.billingProvisioner ?? (
    options.billingEnabled === true && database
      ? createPostgresSelfSignupBillingProvisioner({
          db: database,
          rateLimitStore: rateLimits,
          trial: configuration.trial,
          catalog: options.planCatalog,
          now: options.now,
        })
      : undefined
  );

  const completionHandler = new SelfSignupAccountProvisioner({
    authStorage,
    tosConsentStore,
    starterPortfolio,
    billingProvisioner,
    now: options.now,
  });

  return { router, completionHandler };
}

function resolveStarterPortfolio(options: WebConsoleSelfSignupBootstrapOptions): IStarterPortfolioProvisioner {
  if (options.starterPortfolio) return options.starterPortfolio;
  if (!options.portfolioStore) {
    throw new Error('Self-serve public signup requires a portfolio store.');
  }
  return new PortfolioStoreStarterPortfolioProvisioner({
    portfolioStore: options.portfolioStore,
    withUserContext: options.withUserContext,
    now: options.now,
  });
}
