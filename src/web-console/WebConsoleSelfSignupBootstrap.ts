import type { Router } from 'express';
import type { DatabaseInstance } from '../database/connection.js';
import type { IAuthStorageLayer } from '../auth/embedded-as/storage/IAuthStorageLayer.js';
import type { IRateLimitStore } from '../auth/embedded-as/storage/IRateLimitStore.js';
import {
  CloudflareTurnstileVerifier,
  createPostgresSelfSignupBillingProvisioner,
  createSelfSignupRouter,
  PostgresStarterPortfolioProvisioner,
  PostgresTosConsentStore,
  SelfSignupAccountProvisioner,
  SignupRateLimiter,
  type ISelfSignupBillingProvisioner,
  type ISelfSignupCompletionHandler,
  type IStarterPortfolioProvisioner,
  type ITurnstileVerifier,
  type SelfSignupConfiguration,
} from './signup/index.js';

export interface WebConsoleSelfSignupBootstrapOptions {
  readonly configuration?: SelfSignupConfiguration | null;
  readonly database?: DatabaseInstance;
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
  if (!database && (!options.starterPortfolio || !options.billingProvisioner)) {
    throw new Error(
      'Self-serve public signup requires a PostgreSQL database instance for ToS persistence, starter portfolio provisioning, and billing entitlements.',
    );
  }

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

  const tosConsentStore = database
    ? new PostgresTosConsentStore(database)
    : { recordTosAcceptance: () => Promise.resolve() };
  const starterPortfolio = options.starterPortfolio ?? (
    database ? new PostgresStarterPortfolioProvisioner({ db: database }) : undefined
  );
  const billingProvisioner = options.billingProvisioner ?? (
    database
      ? createPostgresSelfSignupBillingProvisioner({
          db: database,
          rateLimitStore: rateLimits,
          trial: configuration.trial,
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
