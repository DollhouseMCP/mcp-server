import type { OidcSocialProvider } from './oidcSocialClient.js';

/** Google OpenID Connect discovery metadata and the two documented issuer spellings. */
export const GOOGLE_OIDC: OidcSocialProvider = {
  id: 'google',
  displayName: 'Google',
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
  issuers: ['https://accounts.google.com', 'accounts.google.com'],
  algorithms: ['RS256'],
  scopes: ['openid', 'email', 'profile'],
  displayNameFromClaims: ({ name }) => typeof name === 'string' ? name : undefined,
};
