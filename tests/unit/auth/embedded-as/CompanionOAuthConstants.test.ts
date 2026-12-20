import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../../src/config/env.js';
import { companionClients, companionScopes } from '../../../../src/auth/embedded-as/CompanionOAuthConstants.js';

describe('Companion native registration', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('exposes neither the static client nor its scope by default', () => {
    jest.replaceProperty(env, 'DOLLHOUSE_COMPANION_API_ENABLED', false);
    expect(companionClients()).toEqual([]);
    expect(companionScopes()).toEqual([]);
  });

  it('registers a public authorization code client with a single callback', () => {
    jest.replaceProperty(env, 'DOLLHOUSE_COMPANION_API_ENABLED', true);
    const original = env.DOLLHOUSE_COMPANION_REDIRECT_URI;
    env.DOLLHOUSE_COMPANION_REDIRECT_URI = undefined;
    const clients = companionClients();
    env.DOLLHOUSE_COMPANION_REDIRECT_URI = original;
    expect(companionScopes()).toEqual(['companion:mobile']);
    expect(clients).toEqual([{
      client_id: 'dollhouse-companion', client_name: 'Dollhouse Companion',
      application_type: 'native', token_endpoint_auth_method: 'none',
      scope: 'openid offline_access companion:mobile',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      redirect_uris: ['com.dollhousemcp.companion:/oauth/callback'], id_token_signed_response_alg: 'ES256',
    }]);
  });
});
