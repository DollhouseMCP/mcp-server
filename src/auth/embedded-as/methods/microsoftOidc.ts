import type { OidcSocialProvider } from './oidcSocialClient.js';

const AUTHORITY = 'https://login.microsoftonline.com';
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isMicrosoftTenant(value: string): boolean {
  return value === 'common' || value === 'organizations' || value === 'consumers' || TENANT_ID.test(value);
}

function acceptsTenant(tenant: string, tid: string): boolean {
  if (!TENANT_ID.test(tid)) return false;
  switch (tenant) {
    case 'common': return true;
    case 'consumers': return tid === PERSONAL_TENANT;
    case 'organizations': return tid !== PERSONAL_TENANT;
    default: return tenant === tid;
  }
}

/** Pinned public-cloud v2.0 discovery metadata. Only configuration selects endpoints. */
export function microsoftOidc(tenant = 'common'): Extract<OidcSocialProvider, { id: 'microsoft' }> {
  if (!isMicrosoftTenant(tenant)) throw new Error('Invalid Microsoft sign-in tenant.');
  const base = `${AUTHORITY}/${tenant}`;
  return {
    id: 'microsoft',
    displayName: 'Microsoft',
    pkce: true,
    tenant,
    authorizationEndpoint: `${base}/oauth2/v2.0/authorize`,
    tokenEndpoint: `${base}/oauth2/v2.0/token`,
    jwksUri: `${base}/discovery/v2.0/keys`,
    algorithms: ['RS256'],
    scopes: ['openid', 'profile', 'email'],
    displayNameFromClaims: ({ name }) => typeof name === 'string' ? name : undefined,
    acceptsCallbackIssuer(issuer) {
      const tid = issuer.split('/')[3] ?? '';
      return acceptsTenant(tenant, tid) && issuer === `${AUTHORITY}/${tid}/v2.0`;
    },
    validateIssuer({ tid, iss }, keyIssuer) {
      if (typeof tid !== 'string' || !acceptsTenant(tenant, tid)) return false;
      // A tenant-specific key (in particular an MSA key) cannot sign for another tenant.
      return iss === `${AUTHORITY}/${tid}/v2.0`
        && (keyIssuer === iss || keyIssuer === `${AUTHORITY}/{tenantid}/v2.0`);
    },
  };
}
