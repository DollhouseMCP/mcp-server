import { ConnectError } from './errors.js';
import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { CONNECT_OAUTH_CLIENT_ID, CONNECT_HOOK_SCOPE } from '../../auth/embedded-as/ConnectOAuthConstants.js';
import { connectJson, sameOriginUrl } from './network.js';

export interface ConnectLoginOptions {
  readonly origin: string;
  readonly withHooks: boolean;
  readonly openBrowser: (url: string) => Promise<void>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** A new verifier/state pair per invocation; no refresh token or credential cache. */
export async function connectLogin(options: ConnectLoginOptions): Promise<{ accessToken: string; tokenEndpoint: string }> {
  const fetchFn = options.fetch ?? fetch;
  const metadata = await connectJson(options.origin + '/.well-known/oauth-authorization-server', {}, fetchFn);
  if (metadata.issuer !== options.origin && metadata.issuer !== options.origin + '/') throw new ConnectError('OAuth issuer does not match the selected server.');
  const authorize = sameOriginUrl(metadata.authorization_endpoint, options.origin);
  const tokenEndpoint = sameOriginUrl(metadata.token_endpoint, options.origin);
  if (!Array.isArray(metadata.code_challenge_methods_supported) || !metadata.code_challenge_methods_supported.includes('S256')) throw new ConnectError('The server must support OAuth PKCE S256.');
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let settle!: (code: string) => void, refuse!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => { settle = resolve; refuse = reject; });
  // Attach immediately: an early browser failure cannot leave an unhandled rejection.
  void code.catch(() => {});
  let finished = false;
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const bound = server.address();
    if (!bound || typeof bound === 'string' || req.headers.host !== `127.0.0.1:${bound.port}`) { res.writeHead(400).end('Invalid callback host'); return; }
    if (req.method !== 'GET' || parsed.pathname !== '/callback') { res.writeHead(404).end('Not found'); return; }
    const received = parsed.searchParams.getAll('state');
    if (finished || received.length !== 1 || !/^[A-Za-z0-9_-]{43}$/u.test(received[0]) ||
        !timingSafeEqual(Buffer.from(received[0]), Buffer.from(state))) {
      res.writeHead(400).end('OAuth state validation failed');
      if (!finished) { finished = true; refuse(new ConnectError('OAuth state validation failed. No local settings changed.')); }
      return;
    }
    finished = true;
    const values = parsed.searchParams.getAll('code');
    if (parsed.searchParams.has('error') || values.length !== 1 || !values[0] || values[0].length > 4096) {
      res.writeHead(400).end('Authorization was refused'); refuse(new ConnectError('OAuth authorization was refused. No local settings changed.')); return;
    }
    res.writeHead(200).end('Authorization received. Return to the terminal.'); settle(values[0]);
  });
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  const timer = setTimeout(() => refuse(new ConnectError('OAuth login timed out. No local settings changed.')), options.timeoutMs ?? 180_000);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new ConnectError('Could not bind the local OAuth callback.');
    const redirect = `http://127.0.0.1:${address.port}/callback`;
    const url = new URL(authorize);
    for (const [key, value] of Object.entries({ client_id: CONNECT_OAUTH_CLIENT_ID, response_type: 'code', redirect_uri: redirect,
      scope: options.withHooks ? 'mcp ' + CONNECT_HOOK_SCOPE : 'mcp', resource: options.origin + '/mcp',
      state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'consent' })) url.searchParams.set(key, value);
    await Promise.race([options.openBrowser(url.href), code.then(() => undefined)]);
    const approvedCode = await code;
    const tokens = await connectJson(tokenEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: CONNECT_OAUTH_CLIENT_ID, code: approvedCode,
        redirect_uri: redirect, code_verifier: verifier, resource: options.origin + '/mcp' }) }, fetchFn);
    if (tokens.token_type !== 'Bearer' || typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.access_token.length > 8192 ||
        typeof tokens.scope !== 'string' || !tokens.scope.split(/\s+/u).includes('mcp') || (options.withHooks && !tokens.scope.split(/\s+/u).includes(CONNECT_HOOK_SCOPE))) throw new ConnectError('OAuth did not grant the requested setup access.');
    return { accessToken: tokens.access_token, tokenEndpoint };
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
}
