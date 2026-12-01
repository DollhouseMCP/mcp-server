import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { Router, json, type ErrorRequestHandler } from 'express';
import type { IAuthProvider } from '../../../auth/IAuthProvider.js';
import { CONNECT_HOOK_SCOPE, CONNECT_OAUTH_CLIENT_ID } from '../../../auth/embedded-as/ConnectOAuthConstants.js';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import { isLoopbackHost } from '../../../auth/oauth/url.js';
import type { IConsoleIdentityResolver } from '../../identity/IConsoleIdentityResolver.js';
import type { HookStore } from './HookTypes.js';
import { parseHookCredentialInput } from './HookTypes.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';

export interface HookPairingOptions {
  readonly auth: IAuthProvider;
  readonly identity: IConsoleIdentityResolver;
  readonly windows: Pick<IRateLimitStore, 'update'>;
  readonly store: HookStore;
  readonly endpoint: string;
}

/** OAuth only: cookie sessions and evaluation-only dhk tokens grant no pairing authority. */
export function createHookPairingRouter(options: HookPairingOptions): Router {
  const router = Router();
  router.use('/hooks/v1/pair', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const loopback = isLoopbackHost(req.hostname) && isLoopbackHost(normalizeIp(req.ip ?? req.socket.remoteAddress ?? ''));
    if (!req.secure && !loopback) { res.status(400).json({ code: 'https_required' }); return; }
    next();
  });
  router.use('/hooks/v1/pair', async (req, res, next) => {
    try {
      const match = /^Bearer ([A-Za-z0-9._~-]{1,8192})$/u.exec(req.headers.authorization ?? '');
      if (!match || match[0] !== req.headers.authorization) { res.status(401).json({ code: 'authentication_required' }); return; }
      const auth = await options.auth.validate(match[1]);
      if (!auth.ok || !auth.claims.scopes?.includes(CONNECT_HOOK_SCOPE) ||
          !verifiedSetupClient(auth.claims.credentialBinding)) {
        res.status(403).json({ code: 'pairing_consent_required' }); return;
      }
      if (options.auth.isCredentialActive && !await options.auth.isCredentialActive(auth.claims)) { res.status(403).json({ code: 'account_unavailable' }); return; }
      await options.identity.linkAccount(auth.claims.sub, auth.claims.displayName);
      const principal = await options.identity.resolveEnabledPrincipal(auth.claims.sub);
      if (!principal) { res.status(403).json({ code: 'account_unavailable' }); return; }
      const at = Date.now();
      const quota = req.method !== 'POST' ? { result: true } : await options.windows.update<number[], boolean>('hook:pair:user', principal.userId, previous => {
        const recent = (previous ?? []).filter(t => Number.isFinite(t) && t > at - 60_000);
        return recent.length >= 12 ? { state: recent, result: false } : { state: [...recent, at], result: true };
      }, { expiresAt: at + 120_000 });
      if (req.method === 'POST' && !quota.result) { res.status(429).json({ code: 'pairing_rate_limited' }); return; }
      res.locals.pairingUserId = principal.userId;
      next();
    } catch { res.status(503).json({ code: 'pairing_unavailable' }); }
  });
  router.post('/hooks/v1/pair', json({ limit: '4kb' }), async (req, res) => {
    try {
      if (!req.body || Object.keys(req.body).some(key => key !== 'hostPlatform')) throw new Error('Invalid pairing');
      const input = parseHookCredentialInput({ hostPlatform: typeof req.body.hostPlatform === 'string' ? UnicodeValidator.normalize(req.body.hostPlatform).normalizedContent : null });
      const issued = await options.store.issue(res.locals.pairingUserId, input);
      SecurityMonitor.logSecurityEvent({ type: 'CONFIG_UPDATED', severity: 'LOW', source: 'HookPairingRouter',
        details: 'Evaluation-only hook credential paired through consented setup',
        metadata: { credentialId: issued.credential.id, installationId: issued.credential.installationId, hostPlatform: input.hostPlatform } });
      res.status(201).json({ credential: issued.credential, profile: { version: 1, mode: 'remote', endpoint: options.endpoint,
        installationId: issued.credential.installationId, token: issued.token } });
    } catch { res.status(400).json({ code: 'pairing_refused' }); }
  });
  router.delete('/hooks/v1/pair/:id', async (req, res) => {
    try {
      const id = UnicodeValidator.normalize(req.params.id).normalizedContent;
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)) { res.status(400).json({ code: 'invalid_installation' }); return; }
      const revoked = await options.store.revoke(res.locals.pairingUserId, id);
      if (revoked) SecurityMonitor.logSecurityEvent({ type: 'CONFIG_UPDATED', severity: 'LOW', source: 'HookPairingRouter',
        details: 'Setup hook credential revoked', metadata: { credentialId: id } });
      res.sendStatus(revoked ? 204 : 404);
    } catch { res.status(503).json({ code: 'pairing_unavailable' }); }
  });
  const errors: ErrorRequestHandler = (_error, _req, res, _next) => { res.status(400).json({ code: 'invalid_pairing_request' }); };
  router.use('/hooks/v1/pair', errors);
  return router;
}

function verifiedSetupClient(binding: import('../../../auth/IAuthProvider.js').CredentialBinding | undefined): boolean {
  const clients = [binding?.clientId, binding?.authorizedParty].filter((value): value is string => value !== undefined);
  return clients.length > 0 && clients.every(value => value === CONNECT_OAUTH_CLIENT_ID);
}
