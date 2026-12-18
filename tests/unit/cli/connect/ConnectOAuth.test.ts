import { afterEach, describe, expect, it } from '@jest/globals';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { connectLogin } from '../../../../src/cli/connect/oauth.js';

let server: Server | undefined;
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined; } });
async function issuer() {
  let challenge = '', codeUsed = false, posted: URLSearchParams | undefined;
  server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/.well-known/oauth-authorization-server') { res.end(JSON.stringify({ issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token', code_challenge_methods_supported: ['S256'] })); return; }
    if (req.url !== '/token') { res.writeHead(404).end('{}'); return; }
    let data = ''; for await (const part of req) data += part;
    posted = new URLSearchParams(data);
    const actual = createHash('sha256').update(posted.get('code_verifier') ?? '').digest('base64url');
    if (codeUsed || posted.get('code') !== 'one-use-code' || actual !== challenge) { res.writeHead(400).end('{"error":"invalid_grant"}'); return; }
    codeUsed = true; res.end(JSON.stringify({ token_type: 'Bearer', access_token: 'PRIVATE_OAUTH_BEARER', scope: 'mcp hooks:pair' }));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Fixture bind');
  const origin = `http://127.0.0.1:${address.port}`;
  return { origin, posted: () => posted, browser: async (raw: string, mutation?: (url: URL) => void) => {
    const url = new URL(raw); challenge = url.searchParams.get('code_challenge')!;
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.has('code_verifier')).toBe(false);
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    expect(callback.hostname).toBe('127.0.0.1');
    callback.searchParams.set('code', 'one-use-code'); callback.searchParams.set('state', url.searchParams.get('state')!);
    mutation?.(callback); return fetch(callback);
  } };
}
describe('connect OAuth loopback PKCE', () => {
  it('exchanges with a fresh S256 verifier and does not put the bearer in the browser URL', async () => {
    const f = await issuer();
    const result = await connectLogin({ origin: f.origin, withHooks: true, openBrowser: async url => { expect(url).not.toContain('PRIVATE_OAUTH_BEARER'); expect((await f.browser(url)).status).toBe(200); } });
    expect(result.accessToken).toBe('PRIVATE_OAUTH_BEARER');
    expect(f.posted()?.get('client_id')).toBe('dollhouse-connect');
    expect(f.posted()?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });
  it.each(['wrong', 'duplicate', 'unicode', 'missing', 'denied'])('refuses %s state/authorization and never exchanges the code', async kind => {
    const f = await issuer();
    await expect(connectLogin({ origin: f.origin, withHooks: true, openBrowser: async raw => {
      await f.browser(raw, callback => {
        if (kind === 'duplicate') callback.searchParams.append('state', callback.searchParams.get('state')!);
        if (kind === 'missing') callback.searchParams.delete('state');
        if (kind === 'wrong') callback.searchParams.set('state', 'x'.repeat(43));
        if (kind === 'unicode') callback.searchParams.set('state', 'é'.repeat(43));
        if (kind === 'denied') callback.searchParams.set('error', 'access_denied');
      });
    } })).rejects.toThrow(/state|refused/u);
    expect(f.posted()).toBeUndefined();
  });
  it('times out and releases the ephemeral listener even when a browser never returns', async () => {
    const f = await issuer();
    await expect(connectLogin({ origin: f.origin, withHooks: false, timeoutMs: 30, openBrowser: () => new Promise(() => {}) })).rejects.toThrow('timed out');
  });
  it('refuses cross-origin metadata without opening a browser', async () => {
    const f = await issuer(); let opened = false;
    await expect(connectLogin({ origin: f.origin, withHooks: true, openBrowser: async () => { opened = true; }, fetch: async () => new Response(JSON.stringify({ issuer: f.origin, authorization_endpoint: 'https://other.test/auth', token_endpoint: f.origin + '/token', code_challenge_methods_supported: ['S256'] })) })).rejects.toThrow('origin');
    expect(opened).toBe(false);
  });
});
