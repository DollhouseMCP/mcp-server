import type { ClientMetadata } from 'oidc-provider';
import { env } from '../../config/env.js';

export const COMPANION_OAUTH_CLIENT_ID = 'dollhouse-companion';
export const COMPANION_MOBILE_SCOPE = 'companion:mobile';
export const COMPANION_DEFAULT_REDIRECT_URI = 'com.dollhousemcp.companion:/oauth/callback';

export function companionScopes(): string[] {
  return env.DOLLHOUSE_COMPANION_API_ENABLED ? [COMPANION_MOBILE_SCOPE] : [];
}

export function companionClients(): ClientMetadata[] {
  if (!env.DOLLHOUSE_COMPANION_API_ENABLED) return [];
  return [{
    client_id: COMPANION_OAUTH_CLIENT_ID,
    client_name: 'Dollhouse Companion',
    application_type: 'native',
    scope: `openid offline_access ${COMPANION_MOBILE_SCOPE}`,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    redirect_uris: [env.DOLLHOUSE_COMPANION_REDIRECT_URI ?? COMPANION_DEFAULT_REDIRECT_URI],
    id_token_signed_response_alg: 'ES256',
  }];
}
