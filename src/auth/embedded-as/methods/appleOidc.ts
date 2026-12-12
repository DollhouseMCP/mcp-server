import type { JWTPayload } from 'jose';
import { z } from 'zod';
import { isSocialEmail, sha256, type OidcSocialProvider } from './oidcSocialClient.js';

export const APPLE_ISSUER = 'https://appleid.apple.com';

export const APPLE_OIDC: OidcSocialProvider = {
  id: 'apple',
  displayName: 'Sign in with Apple',
  authorizationEndpoint: APPLE_ISSUER + '/auth/authorize',
  tokenEndpoint: APPLE_ISSUER + '/auth/token',
  jwksUri: APPLE_ISSUER + '/auth/keys',
  issuers: [APPLE_ISSUER],
  algorithms: ['RS256'],
  scopes: ['name', 'email'],
  formPostName: appleDisplayName,
  pkce: false,
  profileFromClaims: (claims, sub) => ({
    // Apple subjects can contain dots and exceed the embedded user ID limit.
    // Always digest, so a literal short subject cannot alias a digested one.
    externalSub: sha256(sub),
    email: verifiedPublicEmail(claims),
  }),
};

function verifiedPublicEmail({ email, email_verified: verified, is_private_email: relay }: JWTPayload) {
  if (verified !== true && verified !== 'true') return undefined;
  if (relay !== undefined && relay !== false && relay !== 'false') return undefined;
  if (!isSocialEmail(email) || email.toLowerCase().endsWith('@privaterelay.appleid.com')) return undefined;
  return email;
}

const appleUser = z.object({
  name: z.object({ firstName: z.string().optional(), lastName: z.string().optional() }).strict().optional(),
  email: z.string().max(254).optional(),
}).strict();

/** Unsigned, first-authorization-only UI data. Never read email from here. */
export function appleDisplayName(user: string): string | undefined {
  if (Buffer.byteLength(user) > 2048) throw new Error('Invalid Apple user');
  const { name } = appleUser.parse(JSON.parse(user));
  const label = [name?.firstName, name?.lastName].join(' ').normalize('NFC')
    .replaceAll(/[\p{C}<>]/gu, '').replaceAll(/\s+/gu, ' ').trim();
  return Array.from(label).slice(0, 100).join('').trim() || undefined;
}
