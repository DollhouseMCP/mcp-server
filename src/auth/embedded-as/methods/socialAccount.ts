import { logger } from '../../../utils/logger.js';
import type { AuthenticatedIdentity } from '../IAuthMethod.js';
import {
  checkAllowlistGate,
  provisionAccountThroughAllowlistGate,
  type AllowlistGateIdentity,
  type AllowlistGateResult,
  type SignInAllowlistAuthority,
} from '../allowlistGate.js';
import {
  claimSignupIntentForSubject,
  isSelfSignupActive,
  type SignupActivation,
  type SignupIntentProvider,
} from '../signupIntentStore.js';
import type { IAuthStorageLayer, IdentityAuditEvent } from '../storage/IAuthStorageLayer.js';

export type SocialProvider = Exclude<SignupIntentProvider, 'magic-link'>;

export interface SocialAccountOptions {
  storage: IAuthStorageLayer;
  allowlistRequired?: boolean;
  signInAllowlistAuthority?: SignInAllowlistAuthority;
  selfSignupEnabled?: SignupActivation;
  /** Downgrade stale verification on token refresh. Zero disables the downgrade. */
  emailVerifiedCacheTtlMs?: number;
}

/** Microsoft never supplies a trusted email, including for allowlist matching. */
export type VerifiedSocialProfile = {
  externalSub: string;
  displayName?: string;
} & (
  | { provider: 'github'; email: string; githubUsername: string; rawProfile: Record<string, unknown> }
  | { provider: 'google'; email: string }
  | { provider: 'microsoft'; email?: never }
  | { provider: 'apple'; email?: string }
);

const DEFAULT_EMAIL_VERIFIED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Refreshes keep the account, but cannot assert a stale email verification (H6). */
export async function findSocialAccount(
  options: SocialAccountOptions,
  provider: SocialProvider,
  sub: string,
): Promise<AuthenticatedIdentity | null> {
  if (!sub.startsWith(`${provider}_`)) return null;
  const externalSub = sub.slice(provider.length + 1);
  const account = await options.storage.findAccountByExternalId(provider, externalSub);
  if (account?.sub !== sub) return null;

  const ttl = options.emailVerifiedCacheTtlMs ?? DEFAULT_EMAIL_VERIFIED_TTL_MS;
  const stale = ttl > 0 && (!account.lastAuthAt || Date.now() - account.lastAuthAt > ttl);
  if (stale) {
    logger.debug('[socialAccount] emailVerified downgraded due to stale cache', { provider, ttlMs: ttl });
  }
  return { sub, displayName: account.displayName, email: account.email, emailVerified: !stale && account.emailVerified };
}

type SocialAccountResult =
  | { allowed: true; identity: AuthenticatedIdentity }
  | Extract<AllowlistGateResult, { allowed: false }>;

function socialAccountAttributes(profile: VerifiedSocialProfile, existingDisplayName?: string) {
  const email = profile.provider === 'microsoft' ? undefined : profile.email;
  const github = profile.provider === 'github' ? profile : undefined;
  return {
    email,
    emailVerified: email !== undefined,
    displayName: profile.provider === 'apple' ? existingDisplayName ?? profile.displayName : profile.displayName,
    githubUsername: github?.githubUsername,
    rawProfile: github?.rawProfile,
  };
}

/** Email is an access-policy attribute only. Account ownership always comes from the provider and subject. */
export async function provisionSocialAccount(
  options: SocialAccountOptions,
  profile: VerifiedSocialProfile,
  verifiedSignupIntentHash?: string,
): Promise<SocialAccountResult> {
  const { provider, externalSub } = profile;
  const { storage } = options;
  const sub = `${provider}_${externalSub}`;
  const existing = await storage.findAccountByExternalId(provider, externalSub);
  const { email, emailVerified, displayName, githubUsername, rawProfile } = socialAccountAttributes(profile, existing?.displayName);
  const gateIdentity: AllowlistGateIdentity = {
    sub, method: provider, provider, externalSub, email,
    ...(provider === 'github' ? { githubUsername, githubId: externalSub } : {}),
  };
  const selfSignupEnabled = isSelfSignupActive(options.selfSignupEnabled);
  const selfSignupVerified = selfSignupEnabled && verifiedSignupIntentHash !== undefined
    && await claimSignupIntentForSubject(storage, verifiedSignupIntentHash, sub, { isNewAccount: !existing });
  const gateOptions = {
    storage,
    authority: options.signInAllowlistAuthority,
    required: options.allowlistRequired ?? false,
    selfSignupEnabled,
    selfSignupVerified,
    existingAccount: Boolean(existing),
  };

  let identityChangeEvent: IdentityAuditEvent | undefined;
  if (existing?.email && existing.email !== email) {
    // H14: a denied identity cannot revoke grants. Recheck atomically at
    // provisioning time, and keep the old mapping if revocation fails.
    const preliminary = await checkAllowlistGate(gateIdentity, gateOptions);
    if (!preliminary.allowed) return preliminary;
    const grants = await storage.findGrantsByAccountId(sub);
    const revoke = storage.genericRevokeByGrantId;
    if (revoke) await Promise.all(grants.map(id => revoke.call(storage, id)));
    identityChangeEvent = {
      type: 'auth.social.identity_changed',
      sub, provider, externalSub,
      details: { previousEmail: existing.email, newEmail: email, grantsRevoked: revoke ? grants.length : 0 },
      timestamp: Date.now(),
    };
  }

  const now = Date.now();
  const gate = await provisionAccountThroughAllowlistGate(gateIdentity, gateOptions, {
    sub, provider, externalSub, email, emailVerified, displayName, rawProfile,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }, identityChangeEvent);
  if (!gate.allowed) return gate;
  return {
    allowed: true,
    identity: {
      sub, displayName, email, emailVerified,
      ...(githubUsername ? { raw: { githubUsername } } : {}),
    },
  };
}
