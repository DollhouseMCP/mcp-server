import {
  DETERMINISTIC_GATEKEEPER,
  LIVE_SUBSCRIPTION_STATUSES,
  MODULES,
  type Module,
  type ModuleSnapshot,
  type Snapshot,
  type Tier,
} from './model.js';
import {
  BILLING_INTERVALS,
  CHECKOUT_PLANS,
  type BillingInterval,
  type CheckoutPlan,
} from './BillingConfig.js';

export const MAX_MONTHLY_SPEND_CAP_CENTS = 10_000_000;
const MAX_REDIRECT_URL_LENGTH = 2048;
const MAX_PROMO_CODE_LENGTH = 128;

export const WAITLIST_PLANS = ['team', 'business', 'enterprise'] as const;
export type WaitlistPlan = (typeof WAITLIST_PLANS)[number];

export function isWaitlistPlan(value: unknown): value is WaitlistPlan {
  return typeof value === 'string' && WAITLIST_PLANS.includes(value as WaitlistPlan);
}

export function normalizeWaitlistPlans(raw: unknown): WaitlistPlan[] {
  if (!Array.isArray(raw)) return [];
  const joined = new Set(raw.filter(isWaitlistPlan));
  return WAITLIST_PLANS.filter(plan => joined.has(plan));
}

export type BillingSubscriptionStatus = typeof LIVE_SUBSCRIPTION_STATUSES[number];

export function toBillingSubscriptionStatus(value: unknown): BillingSubscriptionStatus | null {
  return LIVE_SUBSCRIPTION_STATUSES.find(status => status === value) ?? null;
}

export interface BillingModuleDto {
  readonly module: Module;
  readonly status: ModuleSnapshot['status'];
  readonly sourceType: ModuleSnapshot['sourceType'];
  readonly grantedTier: Tier;
  readonly activeUntil: string | null;
  readonly graceUntil: string | null;
}

export interface BillingPlanDto {
  readonly billingEnabled: true;
  readonly effectiveTier: Tier;
  readonly currency: string;
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
  readonly portalAvailable: boolean;
  readonly checkoutAvailable: boolean;
  readonly trial: {
    readonly active: boolean;
    readonly endsAt: string | null;
  };
  /**
   * Status of the user's live Stripe subscription, or null when there is none.
   * `past_due` means a renewal payment failed and Stripe is retrying: paid
   * access continues, and the portal asks the user to update their card.
   */
  readonly subscriptionStatus: BillingSubscriptionStatus | null;
  readonly limits: {
    readonly maxElements: number | null;
    readonly maxStorageBytes: number;
    readonly maxSessions: number;
    readonly retentionDays: number;
    readonly supervisionCreditsMonthly: number;
  };
  readonly modules: readonly BillingModuleDto[];
  readonly waitlistPlans: readonly WaitlistPlan[];
  readonly deterministicGatekeeper: {
    readonly required: true;
    readonly unlimited: true;
    readonly credits: 0;
  };
}

export interface BillingUsageDto {
  readonly elements: number;
  readonly storageBytes: number;
  readonly sessions: number;
  readonly supervisionCreditsUsed: number;
  readonly supervisionCreditsPeriodStart: string;
  readonly supervisionCreditsPeriodEnd: string;
}

export interface BillingSnapshotDto extends BillingPlanDto {
  readonly usage: BillingUsageDto;
}

export interface BillingUsageSnapshot {
  readonly elements: number;
  readonly storageBytes: number;
  readonly sessions: number;
  readonly supervisionCreditsUsed: number;
  readonly supervisionCreditsPeriodStart: Date;
  readonly supervisionCreditsPeriodEnd: Date;
}

export interface BillingCheckoutRequestDto {
  readonly plan: CheckoutPlan;
  readonly interval: BillingInterval;
  readonly modules: readonly Module[];
  readonly successUrl: string;
  readonly cancelUrl: string;
}

export interface BillingCheckoutResponseDto {
  readonly url: string;
  readonly sessionId: string;
}

export interface BillingPortalRequestDto {
  readonly returnUrl: string;
}

export interface BillingPortalResponseDto {
  readonly url: string;
}

export interface BillingRedeemRequestDto {
  readonly code: string;
}

export interface BillingRedeemResponseDto {
  readonly redeemed: true;
  readonly tier: Tier;
  readonly modules: readonly Module[];
  readonly expiresAt: string | null;
  readonly billing: BillingSnapshotDto;
}

export interface BillingPolicyRequestDto {
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
}

export interface BillingPolicyResponseDto {
  readonly overLimitPolicy: Snapshot['overLimitPolicy'];
  readonly monthlySpendCapCents: number;
}

export interface BillingWaitlistRequestDto {
  readonly plan: WaitlistPlan;
}

export interface BillingWaitlistResponseDto {
  readonly joined: true;
  readonly plan: WaitlistPlan;
  readonly waitlistPlans: readonly WaitlistPlan[];
}

function isSafeRelativeReturnPath(value: string): boolean {
  return (
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !/[\r\n]/.test(value)
  );
}

function hasControlCharOrBackslash(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && (cp <= 0x1f || cp === 0x7f || cp === 92)) {
      return true;
    }
  }
  return false;
}

function parseSafeBaseUrl(allowedBaseUrl: string): URL | null {
  try {
    return new URL(allowedBaseUrl);
  } catch {
    return null;
  }
}

function resolveRelativeBillingUrl(path: string, base: URL): string | null {
  if (!isSafeRelativeReturnPath(path)) return null;
  try {
    const resolved = new URL(path, base);
    if (resolved.origin !== base.origin || resolved.username || resolved.password) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function resolveAbsoluteBillingUrl(rawUrl: string, base: URL): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== base.origin || parsed.username || parsed.password) return null;
    if (parsed.protocol !== 'https:' && parsed.protocol !== base.protocol) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Validate and resolve a billing redirect URL (`successUrl`, `cancelUrl`, `returnUrl`)
 * against the trusted console origin. Accepts only safe relative paths or exact same-origin URLs,
 * preventing open-redirect vulnerabilities.
 */
export function resolveValidatedBillingUrl(
  rawUrl: unknown,
  allowedBaseUrl: string,
  defaultPath?: string,
): string | null {
  const base = parseSafeBaseUrl(allowedBaseUrl);
  if (!base) return null;

  const candidate = rawUrl === undefined ? defaultPath : rawUrl;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REDIRECT_URL_LENGTH) return null;
  if (hasControlCharOrBackslash(trimmed)) return null;

  return trimmed.startsWith('/')
    ? resolveRelativeBillingUrl(trimmed, base)
    : resolveAbsoluteBillingUrl(trimmed, base);
}

function parseCheckoutModules(
  rawModules: unknown,
): { ok: true; value: Module[] } | { ok: false; code: string; detail: string } {
  if (rawModules === undefined) {
    return { ok: true, value: ['dollhouse'] };
  }
  if (!Array.isArray(rawModules) || rawModules.length === 0 || rawModules.length > MODULES.length) {
    return { ok: false, code: 'invalid_modules', detail: 'modules must be a non-empty array of valid billing modules.' };
  }
  const parsedModules: Module[] = [];
  for (const item of rawModules) {
    if (typeof item !== 'string' || !MODULES.includes(item as Module)) {
      return { ok: false, code: 'invalid_modules', detail: 'modules contains an unknown billing module.' };
    }
    if (!parsedModules.includes(item as Module)) {
      parsedModules.push(item as Module);
    }
  }
  return { ok: true, value: parsedModules };
}

export function parseCheckoutRequest(
  rawBody: unknown,
  allowedBaseUrl: string,
): { ok: true; value: BillingCheckoutRequestDto } | { ok: false; code: string; detail: string } {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, code: 'invalid_request', detail: 'Request body must be a JSON object.' };
  }
  const body = rawBody as Record<string, unknown>;

  if (typeof body.plan !== 'string' || !CHECKOUT_PLANS.includes(body.plan as CheckoutPlan)) {
    return { ok: false, code: 'invalid_plan', detail: 'plan must be one of pro, team, or business.' };
  }
  if (typeof body.interval !== 'string' || !BILLING_INTERVALS.includes(body.interval as BillingInterval)) {
    return { ok: false, code: 'invalid_interval', detail: 'interval must be month or year.' };
  }

  const parsedModules = parseCheckoutModules(body.modules);
  if (!parsedModules.ok) {
    return parsedModules;
  }

  const successUrl = resolveValidatedBillingUrl(
    body.successUrl,
    allowedBaseUrl,
    '/ui?tab=billing&checkout=success',
  );
  if (!successUrl) {
    return { ok: false, code: 'invalid_redirect_url', detail: 'successUrl must be a safe relative path or same-origin URL.' };
  }

  const cancelUrl = resolveValidatedBillingUrl(
    body.cancelUrl,
    allowedBaseUrl,
    '/ui?tab=billing&checkout=cancel',
  );
  if (!cancelUrl) {
    return { ok: false, code: 'invalid_redirect_url', detail: 'cancelUrl must be a safe relative path or same-origin URL.' };
  }

  return {
    ok: true,
    value: {
      plan: body.plan as CheckoutPlan,
      interval: body.interval as BillingInterval,
      modules: parsedModules.value,
      successUrl,
      cancelUrl,
    },
  };
}

export function parsePortalRequest(
  rawBody: unknown,
  allowedBaseUrl: string,
): { ok: true; value: BillingPortalRequestDto } | { ok: false; code: string; detail: string } {
  if (rawBody !== undefined && (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody))) {
    return { ok: false, code: 'invalid_request', detail: 'Request body must be a JSON object.' };
  }
  const body = (rawBody ?? {}) as Record<string, unknown>;
  const returnUrl = resolveValidatedBillingUrl(body.returnUrl, allowedBaseUrl, '/ui?tab=billing');
  if (!returnUrl) {
    return { ok: false, code: 'invalid_redirect_url', detail: 'returnUrl must be a safe relative path or same-origin URL.' };
  }
  return { ok: true, value: { returnUrl } };
}

export function parseRedeemRequest(
  rawBody: unknown,
): { ok: true; value: BillingRedeemRequestDto } | { ok: false; code: string; detail: string } {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, code: 'invalid_request', detail: 'Request body must be a JSON object.' };
  }
  const body = rawBody as Record<string, unknown>;
  if (typeof body.code !== 'string') {
    return { ok: false, code: 'invalid_promo_code', detail: 'code must be a non-empty string.' };
  }
  const trimmed = body.code.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PROMO_CODE_LENGTH) {
    return { ok: false, code: 'invalid_promo_code', detail: 'code is invalid.' };
  }
  return { ok: true, value: { code: trimmed } };
}

export function parsePolicyRequest(
  rawBody: unknown,
): { ok: true; value: BillingPolicyRequestDto } | { ok: false; code: string; detail: string } {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, code: 'invalid_request', detail: 'Request body must be a JSON object.' };
  }
  const body = rawBody as Record<string, unknown>;
  if (body.overLimitPolicy !== 'human_confirm_fallback' && body.overLimitPolicy !== 'metered_cap') {
    return {
      ok: false,
      code: 'invalid_policy',
      detail: 'overLimitPolicy must be human_confirm_fallback or metered_cap.',
    };
  }
  const rawCap = body.monthlySpendCapCents;
  if (
    typeof rawCap !== 'number' ||
    !Number.isSafeInteger(rawCap) ||
    rawCap < 0 ||
    rawCap > MAX_MONTHLY_SPEND_CAP_CENTS
  ) {
    return {
      ok: false,
      code: 'invalid_spend_cap',
      detail: `monthlySpendCapCents must be an integer between 0 and ${MAX_MONTHLY_SPEND_CAP_CENTS}.`,
    };
  }
  return {
    ok: true,
    value: {
      overLimitPolicy: body.overLimitPolicy,
      monthlySpendCapCents: rawCap,
    },
  };
}

export function parseWaitlistRequest(
  rawBody: unknown,
): { ok: true; value: BillingWaitlistRequestDto } | { ok: false; code: string; detail: string } {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, code: 'invalid_request', detail: 'Request body must be a JSON object.' };
  }
  const body = rawBody as Record<string, unknown>;
  if (!isWaitlistPlan(body.plan)) {
    return {
      ok: false,
      code: 'invalid_waitlist_plan',
      detail: 'plan must be one of team, business, or enterprise.',
    };
  }
  return { ok: true, value: { plan: body.plan } };
}

export interface BillingPlanInput {
  readonly snapshot: Snapshot;
  readonly portalAvailable: boolean;
  readonly checkoutAvailable: boolean;
  readonly subscriptionStatus?: string | null;
  readonly waitlistPlans?: readonly WaitlistPlan[];
}

export function buildBillingPlanDto(input: BillingPlanInput): BillingPlanDto {
  const trialModules = input.snapshot.modules.filter(m => m.status === 'trialing');
  const trialEndTimes = trialModules
    .map(m => m.activeUntil)
    .filter((d): d is Date => d instanceof Date)
    .sort((a, b) => b.getTime() - a.getTime());

  return {
    billingEnabled: true,
    effectiveTier: input.snapshot.effectiveTier,
    currency: input.snapshot.currency,
    overLimitPolicy: input.snapshot.overLimitPolicy,
    monthlySpendCapCents: input.snapshot.monthlySpendCapCents,
    portalAvailable: input.portalAvailable,
    checkoutAvailable: input.checkoutAvailable,
    trial: {
      active: trialModules.length > 0,
      endsAt: trialEndTimes[0] ? trialEndTimes[0].toISOString() : null,
    },
    subscriptionStatus: toBillingSubscriptionStatus(input.subscriptionStatus),
    limits: {
      maxElements: input.snapshot.maxElements,
      maxStorageBytes: input.snapshot.maxStorageBytes,
      maxSessions: input.snapshot.maxSessions,
      retentionDays: input.snapshot.retentionDays,
      supervisionCreditsMonthly: input.snapshot.supervisionCreditsMonthly,
    },
    modules: input.snapshot.modules.map(m => ({
      module: m.module,
      status: m.status,
      sourceType: m.sourceType,
      grantedTier: m.grantedTier,
      activeUntil: m.activeUntil ? m.activeUntil.toISOString() : null,
      graceUntil: m.graceUntil ? m.graceUntil.toISOString() : null,
    })),
    waitlistPlans: normalizeWaitlistPlans(input.waitlistPlans),
    deterministicGatekeeper: {
      required: DETERMINISTIC_GATEKEEPER.required,
      unlimited: DETERMINISTIC_GATEKEEPER.unlimited,
      credits: DETERMINISTIC_GATEKEEPER.credits,
    },
  };
}

export function buildBillingUsageDto(usage: BillingUsageSnapshot): BillingUsageDto {
  return {
    elements: usage.elements,
    storageBytes: usage.storageBytes,
    sessions: usage.sessions,
    supervisionCreditsUsed: usage.supervisionCreditsUsed,
    supervisionCreditsPeriodStart: usage.supervisionCreditsPeriodStart.toISOString(),
    supervisionCreditsPeriodEnd: usage.supervisionCreditsPeriodEnd.toISOString(),
  };
}

export function buildBillingSnapshotDto(input: BillingPlanInput & { readonly usage: BillingUsageSnapshot }): BillingSnapshotDto {
  return { ...buildBillingPlanDto(input), usage: buildBillingUsageDto(input.usage) };
}

/** Explicit allowlists shared by the full snapshot and the two independent reads. */
export function projectBillingPlan(value: unknown): BillingPlanDto {
  const dto = value as BillingPlanDto;
  return {
    billingEnabled: true,
    effectiveTier: dto.effectiveTier,
    currency: dto.currency,
    overLimitPolicy: dto.overLimitPolicy,
    monthlySpendCapCents: dto.monthlySpendCapCents,
    portalAvailable: Boolean(dto.portalAvailable),
    checkoutAvailable: Boolean(dto.checkoutAvailable),
    trial: {
      active: Boolean(dto.trial?.active),
      endsAt: dto.trial?.endsAt ?? null,
    },
    subscriptionStatus: toBillingSubscriptionStatus(dto.subscriptionStatus),
    limits: {
      maxElements: dto.limits.maxElements,
      maxStorageBytes: dto.limits.maxStorageBytes,
      maxSessions: dto.limits.maxSessions,
      retentionDays: dto.limits.retentionDays,
      supervisionCreditsMonthly: dto.limits.supervisionCreditsMonthly,
    },
    modules: (Array.isArray(dto.modules) ? dto.modules : []).map(m => ({
      module: m.module,
      status: m.status,
      sourceType: m.sourceType,
      grantedTier: m.grantedTier,
      activeUntil: m.activeUntil ?? null,
      graceUntil: m.graceUntil ?? null,
    })),
    waitlistPlans: normalizeWaitlistPlans(dto.waitlistPlans),
    deterministicGatekeeper: {
      required: true,
      unlimited: true,
      credits: 0,
    },
  };
}

export function projectBillingUsage(value: unknown): BillingUsageDto {
  const dto = value as BillingUsageDto;
  return {
    elements: dto.elements,
    storageBytes: dto.storageBytes,
    sessions: dto.sessions,
    supervisionCreditsUsed: dto.supervisionCreditsUsed,
    supervisionCreditsPeriodStart: dto.supervisionCreditsPeriodStart,
    supervisionCreditsPeriodEnd: dto.supervisionCreditsPeriodEnd,
  };
}

export function projectBillingSnapshot(value: unknown): BillingSnapshotDto {
  const dto = value as BillingSnapshotDto;
  return { ...projectBillingPlan(dto), usage: projectBillingUsage(dto.usage) };
}

export function projectBillingCheckout(value: unknown): BillingCheckoutResponseDto {
  const dto = value as BillingCheckoutResponseDto;
  return { url: dto.url, sessionId: dto.sessionId };
}

export function projectBillingPortal(value: unknown): BillingPortalResponseDto {
  const dto = value as BillingPortalResponseDto;
  return { url: dto.url };
}

export function projectBillingRedeem(value: unknown): BillingRedeemResponseDto {
  const dto = value as BillingRedeemResponseDto;
  return {
    redeemed: true,
    tier: dto.tier,
    modules: [...dto.modules],
    expiresAt: dto.expiresAt ?? null,
    billing: projectBillingSnapshot(dto.billing),
  };
}

export function projectBillingPolicy(value: unknown): BillingPolicyResponseDto {
  const dto = value as BillingPolicyResponseDto;
  return {
    overLimitPolicy: dto.overLimitPolicy,
    monthlySpendCapCents: dto.monthlySpendCapCents,
  };
}

export function projectBillingWaitlist(value: unknown): BillingWaitlistResponseDto {
  const dto = value as BillingWaitlistResponseDto;
  return {
    joined: true,
    plan: dto.plan,
    waitlistPlans: normalizeWaitlistPlans(dto.waitlistPlans),
  };
}
