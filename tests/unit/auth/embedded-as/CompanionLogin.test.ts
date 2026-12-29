import { describe, expect, it } from '@jest/globals';
import { isQrLoginEligible } from '../../../../src/auth/embedded-as/CompanionLogin.js';
import { EMBEDDED_AS_CONSOLE_CLIENT_ID } from '../../../../src/auth/embedded-as/ConsoleOAuthClientConstants.js';

describe('CompanionLogin QR eligibility', () => {
  const origin = 'https://login.example.test:8443';
  const params = {
    client_id: EMBEDDED_AS_CONSOLE_CLIENT_ID, redirect_uri: origin + '/api/v1/auth/callback',
    state: 'state', code_challenge: 'challenge', code_challenge_method: 'S256',
  };
  const details = { uid: 'interaction', params, prompt: { name: 'login', details: {} } };

  it('offers QR only at login for the bound console client', () => {
    expect(isQrLoginEligible(details, origin)).toBe(true);
    expect(isQrLoginEligible({ ...details, prompt: { name: 'consent', details: {} } }, origin)).toBe(false);
  });

  it.each([
    { client_id: 'another-client' }, { redirect_uri: 'https://other.example.test/api/v1/auth/callback' },
    { acr_values: 'urn:dollhouse:acr:admin-stepup' }, { acr_values: 'urn:example:weak' }, { acr_values: '1' },
    { state: '' }, { code_challenge: '' }, { code_challenge_method: 'plain' },
  ])('withholds QR for %j', override => {
    expect(isQrLoginEligible({ ...details, params: { ...params, ...override } }, origin)).toBe(false);
  });
});
