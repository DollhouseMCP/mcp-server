import type { Env } from '../../config/env.js';
import { MODULES, type Module, type Tier } from '../../billing/model.js';

import type { SignupIntentProvider } from '../../auth/embedded-as/signupIntentStore.js';

export type SelfSignupProvider = SignupIntentProvider;

export type SelfSignupEnv = Pick<
  Env,
  | 'NODE_ENV'
  | 'DOLLHOUSE_SELF_SIGNUP_ENABLED'
  | 'DOLLHOUSE_PUBLIC_BASE_URL'
  | 'DOLLHOUSE_AUTH_METHODS'
  | 'DOLLHOUSE_TURNSTILE_SITE_KEY'
  | 'DOLLHOUSE_TURNSTILE_SECRET_KEY'
  | 'DOLLHOUSE_TURNSTILE_HOSTNAMES'
  | 'DOLLHOUSE_SELF_SIGNUP_TRIAL_DAYS'
  | 'DOLLHOUSE_SELF_SIGNUP_TRIAL_TIER'
  | 'DOLLHOUSE_SELF_SIGNUP_TRIAL_MODULES'
  | 'DOLLHOUSE_SELF_SIGNUP_TOS_URL'
  | 'DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL'
  | 'DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_WINDOW_MS'
  | 'DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_IP'
  | 'DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_EMAIL'
>;

export interface SelfSignupTurnstileConfiguration {
  readonly siteKey: string | undefined;
  readonly secretKey: string | undefined;
  readonly expectedHostnames: readonly string[];
  readonly failClosedOnMissingSecret: boolean;
}

export interface SelfSignupTrialConfiguration {
  /** Number of days for a no-card reverse trial; 0 means default Free tier. */
  readonly durationDays: number;
  readonly tier: Exclude<Tier, 'enterprise'>;
  readonly modules: readonly Module[];
}

export interface SelfSignupRateLimitConfiguration {
  readonly windowMs: number;
  readonly maxPerIp: number;
  readonly maxPerEmail: number;
}

export interface SelfSignupConfiguration {
  readonly enabled: true;
  readonly publicBaseUrl: string;
  readonly trustedOrigin: string;
  readonly providers: readonly SelfSignupProvider[];
  readonly turnstile: SelfSignupTurnstileConfiguration;
  readonly trial: SelfSignupTrialConfiguration;
  readonly rateLimit: SelfSignupRateLimitConfiguration;
  readonly tosUrl: string;
  readonly privacyUrl: string;
}

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const VALID_SIGNUP_PROVIDERS: ReadonlySet<string> = new Set<SelfSignupProvider>(['github', 'magic-link']);

export const DEFAULT_SELF_SIGNUP_TRIAL_DAYS = 30;
export const DEFAULT_SELF_SIGNUP_TOS_URL = 'https://dollhousemcp.com/terms/';
export const DEFAULT_SELF_SIGNUP_PRIVACY_URL = 'https://dollhousemcp.com/privacy/';

/**
 * Pure validation and resolution of self-serve public signup configuration.
 *
 * Returns `null` when `DOLLHOUSE_SELF_SIGNUP_ENABLED` is `false` so existing
 * invite/allowlist-only behavior remains 100% untouched.
 */
export function resolveSelfSignupConfiguration(
  source: Partial<SelfSignupEnv>,
): SelfSignupConfiguration | null {
  if (!source.DOLLHOUSE_SELF_SIGNUP_ENABLED) {
    return null;
  }

  const rawPublicBaseUrl = source.DOLLHOUSE_PUBLIC_BASE_URL?.trim();
  if (!rawPublicBaseUrl) {
    throw new Error('DOLLHOUSE_SELF_SIGNUP_ENABLED=true requires DOLLHOUSE_PUBLIC_BASE_URL.');
  }

  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(rawPublicBaseUrl);
  } catch {
    throw new Error('DOLLHOUSE_SELF_SIGNUP_ENABLED=true requires a valid DOLLHOUSE_PUBLIC_BASE_URL.');
  }
  if (parsedBaseUrl.protocol !== 'https:' && parsedBaseUrl.protocol !== 'http:') {
    throw new Error('DOLLHOUSE_PUBLIC_BASE_URL must use http or https for self-serve signup.');
  }
  const isProduction = source.NODE_ENV === 'production';
  if (isProduction && parsedBaseUrl.protocol !== 'https:') {
    throw new Error('DOLLHOUSE_SELF_SIGNUP_ENABLED=true requires an https DOLLHOUSE_PUBLIC_BASE_URL in production.');
  }

  const configuredMethods = source.DOLLHOUSE_AUTH_METHODS ?? [];
  const providers = configuredMethods.filter(
    (method): method is SelfSignupProvider => VALID_SIGNUP_PROVIDERS.has(method),
  );
  if (providers.length === 0) {
    throw new Error(
      'DOLLHOUSE_SELF_SIGNUP_ENABLED=true requires at least one of "github" or "magic-link" in DOLLHOUSE_AUTH_METHODS.',
    );
  }

  const secretKey = normalizeOptionalNonEmpty(source.DOLLHOUSE_TURNSTILE_SECRET_KEY);
  const siteKey = normalizeOptionalNonEmpty(source.DOLLHOUSE_TURNSTILE_SITE_KEY);
  if (isProduction && !secretKey) {
    throw new Error(
      'DOLLHOUSE_SELF_SIGNUP_ENABLED=true requires DOLLHOUSE_TURNSTILE_SECRET_KEY in production (fail-closed anti-abuse policy).',
    );
  }
  if (isProduction && !siteKey) {
    throw new Error(
      'DOLLHOUSE_SELF_SIGNUP_ENABLED=true requires DOLLHOUSE_TURNSTILE_SITE_KEY in production.',
    );
  }

  const expectedHostnames = resolveTurnstileHostnames(
    source.DOLLHOUSE_TURNSTILE_HOSTNAMES,
    parsedBaseUrl.hostname.toLowerCase(),
    isProduction,
  );

  const trialDays = source.DOLLHOUSE_SELF_SIGNUP_TRIAL_DAYS ?? DEFAULT_SELF_SIGNUP_TRIAL_DAYS;
  if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > 365) {
    throw new Error('DOLLHOUSE_SELF_SIGNUP_TRIAL_DAYS must be an integer between 0 and 365.');
  }
  const trialTier = source.DOLLHOUSE_SELF_SIGNUP_TRIAL_TIER ?? 'pro';
  const trialModules = resolveTrialModules(source.DOLLHOUSE_SELF_SIGNUP_TRIAL_MODULES);

  const tosUrl = validateSafeLegalUrl(
    source.DOLLHOUSE_SELF_SIGNUP_TOS_URL ?? DEFAULT_SELF_SIGNUP_TOS_URL,
    'DOLLHOUSE_SELF_SIGNUP_TOS_URL',
  );
  const privacyUrl = validateSafeLegalUrl(
    source.DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL ?? DEFAULT_SELF_SIGNUP_PRIVACY_URL,
    'DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL',
  );

  const windowMs = source.DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_WINDOW_MS ?? 900_000;
  const maxPerIp = source.DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_IP ?? 10;
  const maxPerEmail = source.DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_EMAIL ?? 3;

  return {
    enabled: true,
    publicBaseUrl: parsedBaseUrl.toString().replace(/\/$/, ''),
    trustedOrigin: parsedBaseUrl.origin,
    providers: [...new Set(providers)],
    turnstile: {
      siteKey,
      secretKey,
      expectedHostnames,
      failClosedOnMissingSecret: isProduction,
    },
    trial: {
      durationDays: trialDays,
      tier: trialTier,
      modules: trialModules,
    },
    rateLimit: {
      windowMs,
      maxPerIp,
      maxPerEmail,
    },
    tosUrl,
    privacyUrl,
  };
}

function normalizeOptionalNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function resolveTurnstileHostnames(
  configured: readonly string[] | undefined,
  defaultHostname: string,
  isProduction: boolean,
): readonly string[] {
  const raw = configured && configured.length > 0 ? configured : [defaultHostname];
  const normalized = [...new Set(raw.map(host => host.trim().toLowerCase()).filter(Boolean))];
  if (normalized.length === 0) {
    throw new Error('At least one expected Turnstile hostname is required when self-serve signup is enabled.');
  }
  if (isProduction && normalized.some(host => LOCALHOST_HOSTNAMES.has(host))) {
    throw new Error('DOLLHOUSE_TURNSTILE_HOSTNAMES must not include localhost or loopback addresses in production.');
  }
  return normalized;
}

function resolveTrialModules(configured: readonly string[] | undefined): readonly Module[] {
  if (!configured || configured.length === 0) {
    return ['dollhouse'];
  }
  const validModules = new Set<string>(MODULES);
  const modules: Module[] = [];
  for (const item of configured) {
    const normalized = item.trim().toLowerCase();
    if (!validModules.has(normalized)) {
      throw new Error(`Invalid module "${normalized}" in DOLLHOUSE_SELF_SIGNUP_TRIAL_MODULES.`);
    }
    if (!modules.includes(normalized as Module)) {
      modules.push(normalized as Module);
    }
  }
  return modules.length > 0 ? modules : ['dollhouse'];
}

function validateSafeLegalUrl(value: string, envName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) {
    throw new Error(`${envName} must be a safe relative path or https URL.`);
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  } catch {
    // Fall through to error below.
  }
  throw new Error(`${envName} must be a safe relative path or https URL.`);
}
