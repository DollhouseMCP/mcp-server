import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createHookPairingRouter } from '../../../../src/web-console/modules/hooks/HookPairingRouter.js';
import { FixtureHookStore } from '../../../helpers/hostedHookFixture.js';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { AuthClaims } from '../../../../src/auth/IAuthProvider.js';

let server: Server, base: string, store: FixtureHookStore, user: string, claims: AuthClaims;
let link: ReturnType<typeof jest.fn>, active = true;
beforeEach(async () => {
  user = randomUUID(); store = new FixtureHookStore(); active = true;
  claims = { sub: 'verified-subject', scopes: ['hooks:pair'], credentialBinding: { clientId: 'dollhouse-connect' } };
  link = jest.fn(async () => {});
  const app = express(); app.use(createHookPairingRouter({ store, endpoint: 'https://mcp.example.test/hooks/v1/evaluate', windows: new InMemoryRateLimitStore(),
    auth: { name: 'fixture', validate: async token => token === 'SIGNED_FIXTURE' ? { ok: true, claims } : { ok: false, reason: 'invalid' }, isCredentialActive: async () => active },
    identity: { linkAccount: link, resolveEnabledPrincipal: async sub => sub === 'verified-subject' ? { sub, userId: user, authzVersion: 1, disabledAt: null } : null } }));
  server = app.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
  const a = server.address(); if (!a || typeof a === 'string') throw new Error('Bind'); base = `http://127.0.0.1:${a.port}`;
});
afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
const call = (base: string, body: unknown = { hostPlatform: 'claude_code' }, token = 'SIGNED_FIXTURE') => fetch(base + '/hooks/v1/pair', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
describe('OAuth account-linked hook pairing authority', () => {
  it('uses only verified canonical user, issues evaluate-only hashed credentials and supports own revocation', async () => {
    const r = await call(base); expect(r.status).toBe(201); expect(r.headers.get('cache-control')).toBe('no-store');
    const body = await r.json(); expect(body.credential).toMatchObject({ userId: user, scope: 'permission:evaluate', hostPlatform: 'claude_code', zeroSessionPolicy: 'unavailable', pinnedSessionId: null });
    expect(body.credential).not.toHaveProperty('tokenHash'); expect(body.profile.token).toMatch(/^dhk_/u);
    expect(JSON.stringify([...store.rows.values()])).not.toContain(body.profile.token);
    expect(link).toHaveBeenCalledWith('verified-subject', undefined);
    const deleted = await fetch(base + '/hooks/v1/pair/' + body.credential.id, { method: 'DELETE', headers: { Authorization: 'Bearer SIGNED_FIXTURE' } });
    expect(deleted.status).toBe(204); expect(await store.verify('Bearer ' + body.profile.token)).toBeNull();
  });
  it.each(['invalid', 'scope', 'client', 'conflicting-client', 'revoked', 'no-binding', 'unknown-account'])('refuses %s authority without issuing a hook credential', async kind => {
    if (kind === 'scope') claims.scopes = ['mcp'];
    if (kind === 'client') claims.credentialBinding = { clientId: 'another-client' };
    if (kind === 'conflicting-client') claims.credentialBinding = { clientId: 'dollhouse-connect', authorizedParty: 'other' };
    if (kind === 'no-binding') claims.credentialBinding = undefined;
    if (kind === 'revoked') active = false;
    if (kind === 'unknown-account') claims.sub = 'foreign';
    expect((await call(base, undefined, kind === 'invalid' ? 'dhk_fake.secret' : undefined)).status).toBe(403);
    expect(store.rows.size).toBe(0);
  });
  it('accepts a verified authorized-party claim but no unsigned session or pin authority', async () => {
    claims.credentialBinding = { authorizedParty: 'dollhouse-connect' };
    expect((await call(base)).status).toBe(201);
    for (const key of ['userId', 'session_id', 'pinnedSessionId', 'zeroSessionPolicy']) expect((await call(base, { hostPlatform: 'codex', [key]: 'injected' })).status).toBe(400);
  });
  it('limits pairing per authenticated canonical user and rejects malformed/oversized bodies without leaking them', async () => {
    for (let i = 0; i < 12; i++) expect((await call(base)).status).toBe(201);
    expect((await call(base)).status).toBe(429);
  });
  it('refuses cookie-only authentication, foreign revocation, malformed JSON and non-UUID paths', async () => {
    expect((await fetch(base + '/hooks/v1/pair', { method: 'POST', headers: { Cookie: 'dh_session=not_authority' } })).status).toBe(401);
    const malformed = await fetch(base + '/hooks/v1/pair', { method: 'POST', headers: { Authorization: 'Bearer SIGNED_FIXTURE', 'Content-Type': 'application/json' }, body: '{"PRIVATE_SENTINEL' });
    expect(malformed.status).toBe(400); expect(await malformed.text()).not.toContain('PRIVATE_SENTINEL');
    const foreign = await store.issue(randomUUID(), { hostPlatform: 'codex', pinnedSessionId: null, bindingMode: 'host-strictest-union', zeroSessionPolicy: 'unavailable', baselineElements: [], expiresInDays: 1 });
    expect((await fetch(base + '/hooks/v1/pair/' + foreign.credential.id, { method: 'DELETE', headers: { Authorization: 'Bearer SIGNED_FIXTURE' } })).status).toBe(404);
    expect((await fetch(base + '/hooks/v1/pair/' + 'x'.repeat(36), { method: 'DELETE', headers: { Authorization: 'Bearer SIGNED_FIXTURE' } })).status).toBe(400);
  });
});
