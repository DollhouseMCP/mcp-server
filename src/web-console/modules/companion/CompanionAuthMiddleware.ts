import type { RequestHandler } from 'express';
import type { AuthClaims, IAuthProvider } from '../../../auth/IAuthProvider.js';
import { COMPANION_MOBILE_SCOPE, COMPANION_OAUTH_CLIENT_ID } from '../../../auth/embedded-as/CompanionOAuthConstants.js';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { isLoopbackHost } from '../../../auth/oauth/url.js';
import type { IConsoleIdentityResolver } from '../../identity/IConsoleIdentityResolver.js';

export interface CompanionAuthOptions {
  readonly auth: IAuthProvider;
  readonly identity: IConsoleIdentityResolver;
  readonly windows: Pick<IRateLimitStore, 'update'>;
}

function hasMobileConsent({ scopes, credentialBinding }: AuthClaims): boolean {
  return scopes?.includes(COMPANION_MOBILE_SCOPE) === true &&
    credentialBinding?.clientId === COMPANION_OAUTH_CLIENT_ID &&
    (credentialBinding.authorizedParty === undefined || credentialBinding.authorizedParty === COMPANION_OAUTH_CLIENT_ID);
}

const WINDOW_MS = 60_000;
const REQUESTS_PER_MINUTE = 60;

async function reserveRequest(windows: CompanionAuthOptions['windows'], userId: string): Promise<boolean> {
  const now = Date.now();
  const quota = await windows.update<number[], boolean>('companion:user', userId, previous => {
    const recent = (previous ?? []).filter(time => time > now - WINDOW_MS);
    if (recent.length >= REQUESTS_PER_MINUTE) return { state: recent, result: false };
    return { state: [...recent, now], result: true };
  }, { expiresAt: now + 2 * WINDOW_MS });
  return quota.result === true;
}

export function createCompanionAuthMiddleware({ auth, identity, windows }: CompanionAuthOptions): RequestHandler {
  return async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const loopback = isLoopbackHost(req.hostname) && isLoopbackHost(normalizeIp(req.ip ?? req.socket.remoteAddress ?? ''));
    if (!req.secure && !loopback) {
      res.status(400).json({ code: 'https_required' });
      return;
    }
    const bearer = /^Bearer ([A-Za-z0-9._~-]{1,8192})$/u.exec(req.headers.authorization ?? '');
    try {
      const verified = bearer && await auth.validate(bearer[1], COMPANION_MOBILE_SCOPE);
      if (!verified?.ok) {
        res.set('WWW-Authenticate', 'Bearer').status(401).json({ code: 'authentication_required' });
        return;
      }
      const { claims } = verified;
      if (!hasMobileConsent(claims)) {
        res.status(403).json({ code: 'companion_consent_required' });
        return;
      }
      if (!await auth.isCredentialActive?.(claims)) {
        res.status(403).json({ code: 'account_unavailable' });
        return;
      }
      await identity.linkAccount(claims.sub, claims.displayName);
      const principal = await identity.resolveEnabledPrincipal(claims.sub);
      if (!principal || principal.disabledAt !== null) {
        res.status(403).json({ code: 'account_unavailable' });
        return;
      }
      if (!await reserveRequest(windows, principal.userId)) {
        res.status(429).json({ code: 'companion_rate_limited' });
        return;
      }
      res.locals.companionUserId = principal.userId;
    } catch {
      res.status(503).json({ code: 'companion_unavailable' });
      return;
    }
    next();
  };
}
