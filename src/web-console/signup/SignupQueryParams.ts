import { TIERS, type Tier } from '../../billing/model.js';
import { isSafeConsoleReturnPath } from '../platform/ConsoleReturnPaths.js';

export type SignupBillingInterval = 'month' | 'year';

export type SignupPromoStatus = 'applied' | 'invalid' | 'card_required' | 'rate_limited';

export const ALLOWED_SIGNUP_PLANS: ReadonlySet<Tier> = new Set<Tier>(TIERS);

export const ALLOWED_SIGNUP_CLIENTS: ReadonlySet<string> = new Set<string>([
  'chatgpt',
  'cherry-studio',
  'claude',
  'claude-code',
  'claude-cowork',
  'claude-desktop',
  'cli',
  'cline',
  'codex',
  'continue',
  'copilot-cli',
  'copilot-studio',
  'cursor',
  'foundry-agent-service',
  'gemini-apps',
  'gemini-cli',
  'gemini-enterprise',
  'goose',
  'hermes',
  'jetbrains-ai',
  'junie',
  'kiro',
  'librechat',
  'lm-studio',
  'microsoft-365-copilot',
  'microsoft-copilot-cowork',
  'microsoft-copilot-personal',
  'open-webui',
  'openclaw',
  'opencode',
  'perplexity',
  'roo-code',
  'vscode',
  'web',
  'windsurf',
  'zed',
]);

const INTERVAL_MAP: Readonly<Record<string, SignupBillingInterval>> = Object.freeze({
  month: 'month',
  monthly: 'month',
  year: 'year',
  yearly: 'year',
  annual: 'year',
});

/** Strict promo code input syntax: ASCII alphanumeric and hyphens, 4..80 chars. */
const SIGNUP_PROMO_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{3,79}$/;

/** Query parameter names commonly abused for open-redirect payloads. */
const REDIRECT_PROBE_KEYS = ['redirect', 'redirect_uri', 'return_to', 'next', 'url'] as const;

export interface SignupDeepLinkParams {
  readonly plan?: Tier;
  readonly interval?: SignupBillingInterval;
  readonly code?: string;
  readonly client?: string;
}

export type SignupQueryValidationResult =
  | { readonly ok: true; readonly params: SignupDeepLinkParams }
  | { readonly ok: false; readonly invalidFields: readonly string[] };

/**
 * Strictly validate and normalize deep-link query/form parameters for `/signup`.
 *
 * Enforces explicit allowlists on `plan`, `interval`, and `client`, strict syntax
 * on `code`, and rejects array parameter pollution or open-redirect payloads.
 */
export function parseSignupDeepLinkParams(
  input: Record<string, unknown> | undefined | null,
): SignupQueryValidationResult {
  if (!input || typeof input !== 'object') {
    return { ok: true, params: {} };
  }

  const invalidFields: string[] = [];
  const plan = parseOptionalValidatedField(input.plan, 'plan', invalidFields, parsePlanParam);
  const interval = parseOptionalValidatedField(input.interval, 'interval', invalidFields, parseIntervalParam);
  const code = parseOptionalValidatedField(input.code, 'code', invalidFields, parsePromoCodeParam);
  const client = parseOptionalValidatedField(input.client, 'client', invalidFields, parseClientParam);

  collectInvalidRedirectProbes(input, invalidFields);

  if (invalidFields.length > 0) {
    return { ok: false, invalidFields };
  }

  const params: {
    plan?: Tier;
    interval?: SignupBillingInterval;
    code?: string;
    client?: string;
  } = {};
  if (plan !== undefined) params.plan = plan;
  if (interval !== undefined) params.interval = interval;
  if (code !== undefined) params.code = code;
  if (client !== undefined) params.client = client;

  return { ok: true, params };
}

function parseOptionalValidatedField<T>(
  value: unknown,
  fieldName: string,
  invalidFields: string[],
  parse: (raw: string) => T | undefined,
): T | undefined {
  if (value === undefined || value === '') return undefined;
  const raw = readSingleNonEmptyString(value);
  const parsed = raw ? parse(raw) : undefined;
  if (parsed === undefined) {
    invalidFields.push(fieldName);
    return undefined;
  }
  return parsed;
}

function collectInvalidRedirectProbes(
  input: Record<string, unknown>,
  invalidFields: string[],
): void {
  for (const key of REDIRECT_PROBE_KEYS) {
    const value = input[key];
    if (value === undefined || value === '') continue;
    const raw = readSingleNonEmptyString(value);
    if (!raw || !isSafeConsoleReturnPath(raw)) {
      invalidFields.push(key);
    }
  }
}

function parsePlanParam(raw: string): Tier | undefined {
  const normalized = raw.toLowerCase();
  return ALLOWED_SIGNUP_PLANS.has(normalized as Tier) ? (normalized as Tier) : undefined;
}

function parseIntervalParam(raw: string): SignupBillingInterval | undefined {
  return INTERVAL_MAP[raw.toLowerCase()];
}

function parsePromoCodeParam(raw: string): string | undefined {
  return SIGNUP_PROMO_CODE_RE.test(raw) ? raw : undefined;
}

function parseClientParam(raw: string): string | undefined {
  const normalized = raw.toLowerCase();
  return ALLOWED_SIGNUP_CLIENTS.has(normalized) ? normalized : undefined;
}

/**
 * Build an open-redirect-safe relative post-signup destination path under `/ui/`.
 *
 * Raw promo `code` is intentionally never placed into redirect URLs; it is
 * redeemed server-side and represented only by a safe `promoStatus` enum.
 */
export function buildPostSignupReturnPath(
  params: SignupDeepLinkParams,
  options?: { readonly promoStatus?: SignupPromoStatus },
): string {
  const search = new URLSearchParams();
  search.set('welcome', '1');
  if (params.plan && ALLOWED_SIGNUP_PLANS.has(params.plan)) {
    search.set('plan', params.plan);
  }
  if (params.interval === 'month' || params.interval === 'year') {
    search.set('interval', params.interval);
  }
  if (params.client && ALLOWED_SIGNUP_CLIENTS.has(params.client)) {
    search.set('client', params.client);
  }
  if (options?.promoStatus) {
    search.set('promo_status', options.promoStatus);
  }
  const path = `/ui/?${search.toString()}`;
  if (!isSafeConsoleReturnPath(path)) {
    return '/ui/?welcome=1';
  }
  return path;
}

/**
 * Append a validated `promo_status` query parameter to a relative post-signup
 * console path without permitting open redirects.
 */
export function appendPromoStatusToReturnPath(
  returnPath: string,
  promoStatus: SignupPromoStatus,
): string {
  if (!isSafeConsoleReturnPath(returnPath)) {
    return `/ui/?welcome=1&promo_status=${encodeURIComponent(promoStatus)}`;
  }
  const parsed = new URL(returnPath, 'https://console.invalid');
  parsed.searchParams.set('promo_status', promoStatus);
  const nextPath = `${parsed.pathname}${parsed.search}`;
  return isSafeConsoleReturnPath(nextPath) ? nextPath : '/ui/?welcome=1';
}

function readSingleNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return null;
  if (/[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}
