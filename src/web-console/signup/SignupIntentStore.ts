import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IAuthStorageLayer } from '../../auth/embedded-as/storage/IAuthStorageLayer.js';
import { CONSOLE_SIGNUP_INTENT_COOKIE, readCookie } from '../middleware/ConsoleCookies.js';
import type { SelfSignupProvider } from './SelfSignupConfiguration.js';
import type { SignupDeepLinkParams } from './SignupQueryParams.js';

export const SIGNUP_INTENT_MODEL = 'SelfSignupIntent';
export const SIGNUP_INTENT_CONSUMED_MODEL = 'SelfSignupIntentConsumed';
export const SIGNUP_INTERACTION_BINDING_MODEL = 'SelfSignupInteractionBinding';
export const SIGNUP_INTENT_TTL_SECONDS = 15 * 60; // 15 minutes (matches magic-link TTL)
export const SIGNUP_INTERACTION_BINDING_TTL_SECONDS = 15 * 60;

export interface StoredSignupIntent {
  readonly provider: SelfSignupProvider;
  readonly email?: string;
  readonly tosAcceptedAt: string;
  readonly params: SignupDeepLinkParams;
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
    readonly provider: SelfSignupProvider;
    readonly email?: string;
    readonly tosAcceptedAt: Date;
    readonly params: SignupDeepLinkParams;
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
  const raw = readCookie(cookieHeader, CONSOLE_SIGNUP_INTENT_COOKIE);
  if (!raw || raw.length < 16 || raw.length > 256) return null;
  const intentHash = hashSignupIntentCookie(raw);
  const record = await storage.genericGet(SIGNUP_INTENT_MODEL, intentHash);
  const intent = parseStoredSignupIntent(record);
  if (!intent || intent.expiresAt <= nowMs) return null;
  return { intentHash, intent };
}

/** Bind an active OIDC interaction uid to the verified signup intent hash. */
export async function bindSignupIntentToInteraction(
  storage: IAuthStorageLayer,
  interactionId: string,
  intentHash: string,
): Promise<void> {
  await storage.genericSet(
    SIGNUP_INTERACTION_BINDING_MODEL,
    interactionId,
    { intentHash },
    SIGNUP_INTERACTION_BINDING_TTL_SECONDS,
  );
}

/**
 * Verify that an auth callback (GitHub OAuth or Magic-Link POST) belongs to a
 * live, browser-bound signup intent for the expected provider (and email when
 * applicable).
 */
export async function verifySignupIntentForInteraction(
  cookieHeader: string | undefined,
  interactionId: string | undefined,
  expectedProvider: SelfSignupProvider,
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

  const firstConsume = await storage.genericInsertIfAbsent(
    SIGNUP_INTENT_CONSUMED_MODEL,
    resolved.intentHash,
    { consumedAt: nowMs },
    SIGNUP_INTENT_TTL_SECONDS,
  );
  if (!firstConsume) return null;

  await storage.genericDestroy(SIGNUP_INTENT_MODEL, resolved.intentHash);
  return resolved;
}

function parseStoredSignupIntent(value: unknown): StoredSignupIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.provider !== 'github' && record.provider !== 'magic-link') return null;
  if (typeof record.tosAcceptedAt !== 'string' || Number.isNaN(Date.parse(record.tosAcceptedAt))) return null;
  if (typeof record.createdAt !== 'number' || typeof record.expiresAt !== 'number') return null;
  if (record.email !== undefined && typeof record.email !== 'string') return null;
  const params = record.params && typeof record.params === 'object' && !Array.isArray(record.params)
    ? record.params as SignupDeepLinkParams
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

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
