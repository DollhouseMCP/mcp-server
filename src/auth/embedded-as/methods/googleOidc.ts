import { isSocialEmail, type OidcSocialProvider } from './oidcSocialClient.js';

/** Google OpenID Connect discovery metadata and the two documented issuer spellings. */
export const GOOGLE_OIDC: Extract<OidcSocialProvider, { id: 'google' }> = {
  id: 'google',
  pkce: true,
  displayName: 'Google',
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
  algorithms: ['RS256'],
  scopes: ['openid', 'email', 'profile'],
  profileFromClaims: ({ email, email_verified: verified, name }, sub) => {
    if (verified !== true || !isSocialEmail(email) || !/^[A-Za-z0-9_-]{1,57}$/.test(sub)) return null;
    return { provider: 'google', externalSub: sub, email, displayName: typeof name === 'string' ? name : undefined };
  },
};
