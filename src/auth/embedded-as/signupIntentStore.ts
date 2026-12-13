import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Tier } from '../../billing/model.js';
import { readCookie } from '../../utils/httpCookies.js';
import type { IAuthStorageLayer } from './storage/IAuthStorageLayer.js';

export const SIGNUP_INTENT_COOKIE_NAME = 'dh_signup_intent';

const VALID_SIGNUP_PROVIDERS = ['github', 'google', 'microsoft', 'apple', 'magic-link'] as const;
const VALID_SIGNUP_PROVIDER_SET: ReadonlySet<unknown> = new Set(VALID_SIGNUP_PROVIDERS);
export type SignupIntentProvider = typeof VALID_SIGNUP_PROVIDERS[number];

export function isSignupProvider(value: unknown): value is SignupIntentProvider {
  return VALID_SIGNUP_PROVIDER_SET.has(value);
}

export interface SignupIntentParams {
  readonly plan?: Tier;
  readonly interval?: 'month' | 'year';
  readonly code?: string;
  readonly client?: string;
}

export type SignupActivation = boolean | (() => boolean);

export function isSelfSignupActive(enabled: SignupActivation | undefined): boolean {
  return typeof enabled === 'function' ? enabled() : enabled === true;
}

export const SIGNUP_INTENT_MODEL = 'SelfSignupIntent';
export const SIGNUP_INTENT_CONSUMED_MODEL = 'SelfSignupIntentConsumed';
export const SIGNUP_INTERACTION_BINDING_MODEL = 'SelfSignupInteractionBinding';
export const SIGNUP_INTENT_CLAIMED_INTERACTION_MODEL = 'SelfSignupIntentClaimedInteraction';
export const SIGNUP_INTENT_CLAIMED_SUBJECT_MODEL = 'SelfSignupIntentClaimedSubject';
export const SIGNUP_INTENT_TTL_SECONDS = 15 * 60; // 15 minutes (matches magic-link TTL)
export const SIGNUP_INTERACTION_BINDING_TTL_SECONDS = 15 * 60;

export interface StoredSignupIntent {
  readonly provider: SignupIntentProvider;
  readonly email?: string;
  readonly tosAcceptedAt: string;
  readonly params: SignupIntentParams;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface SignupIntentHandle {
  readonly cookieValue: string;
  readonly intentHash: string;
  readonly intent: StoredSignupIntent;
}

export interface ResolvedSignupIntent {
  readonly intentHash: string;
  readonly intent: StoredSignupIntent;
}

export function hashSignupIntentCookie(cookieValue: string): string {
  return createHash('sha256').update(cookieValue, 'utf8').digest('hex');
}

/**
 * Create and persist a durable single-use signup intent in `IAuthStorageLayer`
 * (`auth_kv` in PostgreSQL deployments). Only the SHA-256 hash of the cookie value
 * is stored as the lookup key.
 */
export async function createSignupIntent(
  storage: IAuthStorageLayer,
  input: {
    readonly provider: SignupIntentProvider;
    readonly email?: string;
    readonly tosAcceptedAt: Date;
    readonly params: SignupIntentParams;
    readonly now?: Date;
  },
): Promise<SignupIntentHandle> {
  const nowMs = (input.now ?? new Date()).getTime();
  const cookieValue = randomBytes(32).toString('base64url');
  const intentHash = hashSignupIntentCookie(cookieValue);
  const intent: StoredSignupIntent = {
    provider: input.provider,
    ...(input.email ? { email: input.email.trim().toLowerCase() } : {}),
    tosAcceptedAt: input.tosAcceptedAt.toISOString(),
    params: { ...input.params },
    createdAt: nowMs,
    expiresAt: nowMs + SIGNUP_INTENT_TTL_SECONDS * 1000,
  };
  await storage.genericSet(
    SIGNUP_INTENT_MODEL,
    intentHash,
    intent as unknown as Record<string, unknown>,
    SIGNUP_INTENT_TTL_SECONDS,
  );
  return { cookieValue, intentHash, intent };
}

/** Read and validate an active (unexpired) signup intent from the request's Cookie header. */
export async function readSignupIntentFromCookie(
  cookieHeader: string | undefined,
  storage: IAuthStorageLayer,
  nowMs = Date.now(),
): Promise<ResolvedSignupIntent | null> {
  const raw = readCookie(cookieHeader, SIGNUP_INTENT_COOKIE_NAME);
  if (!raw || raw.length < 16 || raw.length > 256) return null;
  const intentHash = hashSignupIntentCookie(raw);
  const record = await storage.genericGet(SIGNUP_INTENT_MODEL, intentHash);
  const intent = parseStoredSignupIntent(record);
  if (!intent || intent.expiresAt <= nowMs) return null;
  if (await storage.genericGet(SIGNUP_INTENT_CONSUMED_MODEL, intentHash)) return null;
  return { intentHash, intent };
}

/**
 * Atomically claim a signup intent for at most ONE OIDC interaction.
 *
 * Returns `true` when this interaction wins the claim or retries its own
 * existing claim; returns `false` if the intent was already claimed by a
 * different interaction so one Turnstile token can never authorize multiple
 * authentication interactions.
 */
export async function bindSignupIntentToInteraction(
  storage: IAuthStorageLayer,
  interactionId: string,
  intentHash: string,
): Promise<boolean> {
  const claimed = await storage.genericInsertIfAbsent(
    SIGNUP_INTENT_CLAIMED_INTERACTION_MODEL,
    intentHash,
    { interactionId },
    SIGNUP_INTENT_TTL_SECONDS,
  );
  if (!claimed) {
    const existing = await storage.genericGet(
      SIGNUP_INTENT_CLAIMED_INTERACTION_MODEL,
      intentHash,
    ) as { interactionId?: unknown } | null;
    if (
      typeof existing?.interactionId !== 'string'
      || !constantTimeEquals(existing.interactionId, interactionId)
    ) {
      return false;
    }
  }
  await storage.genericSet(
    SIGNUP_INTERACTION_BINDING_MODEL,
    interactionId,
    { intentHash },
    SIGNUP_INTERACTION_BINDING_TTL_SECONDS,
  );
  return true;
}

/**
 * Atomically claim a signup intent for at most ONE authenticated subject (`sub`)
 * before account provisioning. Permits idempotent retries for the exact same
 * subject while blocking a second identity from reusing the same intent even
 * within the same interaction or when the BFF callback is withheld.
 */
export async function claimSignupIntentForSubject(
  storage: IAuthStorageLayer,
  intentHash: string,
  sub: string,
  options?: { readonly isNewAccount?: boolean },
): Promise<boolean> {
  const claimed = await storage.genericInsertIfAbsent(
    SIGNUP_INTENT_CLAIMED_SUBJECT_MODEL,
    intentHash,
    { sub, isNewAccount: options?.isNewAccount ?? true },
    SIGNUP_INTENT_TTL_SECONDS,
  );
  if (claimed) return true;

  const existing = await getClaimedSignupIntentSubject(storage, intentHash);
  return existing !== null && constantTimeEquals(existing.sub, sub);
}

export async function getClaimedSignupIntentSubject(
  storage: IAuthStorageLayer,
  intentHash: string,
): Promise<{ readonly sub: string; readonly isNewAccount: boolean } | null> {
  const existing = await storage.genericGet(
    SIGNUP_INTENT_CLAIMED_SUBJECT_MODEL,
    intentHash,
  ) as { sub?: unknown; isNewAccount?: unknown } | null;
  if (typeof existing?.sub !== 'string') return null;
  return { sub: existing.sub, isNewAccount: existing.isNewAccount === true };
}

/**
 * Verify that an auth callback (social callback or magic-link POST) belongs to a
 * live, browser-bound signup intent exclusively claimed by this interaction
 * for the expected provider (and email when applicable).
 */
export async function verifySignupIntentForInteraction(
  cookieHeader: string | undefined,
  interactionId: string | undefined,
  expectedProvider: SignupIntentProvider,
  storage: IAuthStorageLayer,
  options?: { readonly expectedEmail?: string; readonly nowMs?: number },
): Promise<ResolvedSignupIntent | null> {
  if (!interactionId) return null;
  const resolved = await readSignupIntentFromCookie(cookieHeader, storage, options?.nowMs);
  if (!resolved) return null;
  if (resolved.intent.provider !== expectedProvider) return null;

  const binding = await storage.genericGet(SIGNUP_INTERACTION_BINDING_MODEL, interactionId) as
    | { intentHash?: unknown }
    | null;
  if (typeof binding?.intentHash !== 'string' || !constantTimeEquals(binding.intentHash, resolved.intentHash)) {
    return null;
  }

  const claimedInteraction = await storage.genericGet(
    SIGNUP_INTENT_CLAIMED_INTERACTION_MODEL,
    resolved.intentHash,
  ) as { interactionId?: unknown } | null;
  if (
    typeof claimedInteraction?.interactionId !== 'string'
    || !constantTimeEquals(claimedInteraction.interactionId, interactionId)
  ) {
    return null;
  }

  if (options?.expectedEmail) {
    const normalizedExpected = options.expectedEmail.trim().toLowerCase();
    if (!resolved.intent.email || resolved.intent.email !== normalizedExpected) {
      return null;
    }
  }

  return resolved;
}

/**
 * Atomically consume a signup intent once during final console login callback.
 * Uses `genericInsertIfAbsent` so concurrent replays cannot provision twice.
 */
export async function consumeSignupIntentFromCookie(
  cookieHeader: string | undefined,
  storage: IAuthStorageLayer,
  nowMs = Date.now(),
): Promise<ResolvedSignupIntent | null> {
  const resolved = await readSignupIntentFromCookie(cookieHeader, storage, nowMs);
  if (!resolved) return null;

  return (await consumeSignupIntentByHash(storage, resolved.intentHash, nowMs)) ? resolved : null;
}

export async function consumeSignupIntentByHash(
  storage: IAuthStorageLayer,
  intentHash: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const firstConsume = await storage.genericInsertIfAbsent(
    SIGNUP_INTENT_CONSUMED_MODEL,
    intentHash,
    { consumedAt: nowMs },
    SIGNUP_INTENT_TTL_SECONDS,
  );
  await storage.genericDestroy(SIGNUP_INTENT_MODEL, intentHash);
  return firstConsume;
}

function parseStoredSignupIntent(value: unknown): StoredSignupIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isSignupProvider(record.provider)) return null;
  if (typeof record.tosAcceptedAt !== 'string' || Number.isNaN(Date.parse(record.tosAcceptedAt))) return null;
  if (typeof record.createdAt !== 'number' || typeof record.expiresAt !== 'number') return null;
  if (record.email !== undefined && typeof record.email !== 'string') return null;
  const params = record.params && typeof record.params === 'object' && !Array.isArray(record.params)
    ? record.params as SignupIntentParams
    : {};
  return {
    provider: record.provider,
    ...(record.email !== undefined ? { email: record.email } : {}),
    tosAcceptedAt: record.tosAcceptedAt,
    params,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
