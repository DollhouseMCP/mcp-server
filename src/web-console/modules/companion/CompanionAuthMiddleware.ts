import type { Request, RequestHandler, Response } from 'express';
import type { AuthClaims, IAuthProvider } from '../../../auth/IAuthProvider.js';
import { COMPANION_MOBILE_SCOPE, COMPANION_OAUTH_CLIENT_ID } from '../../../auth/embedded-as/CompanionOAuthConstants.js';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { isLoopbackHost } from '../../../auth/oauth/url.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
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

export async function reserveRequest(windows: CompanionAuthOptions['windows'], userId: string,
  scope = 'companion:user', limit = REQUESTS_PER_MINUTE, hourlyLimit?: number): Promise<boolean> {
  const now = Date.now();
  // Keep both windows in one atomic store update. A burst rejection must
  // never use up an hourly slot (or vice versa).
  const retention = hourlyLimit === undefined ? WINDOW_MS : 60 * WINDOW_MS;
  const quota = await windows.update<number[], boolean>(scope, userId, previous => {
    const recent = (previous ?? []).filter(time => time > now - retention);
    const burst = hourlyLimit === undefined ? recent : recent.filter(time => time > now - WINDOW_MS);
    if (burst.length >= limit || (hourlyLimit !== undefined && recent.length >= hourlyLimit)) {
      return { state: recent, result: false };
    }
    return { state: [...recent, now], result: true };
  }, { expiresAt: now + 2 * retention });
  return quota.result === true;
}

export function rejectRequest(res: Response, status: number, code: string): void {
  SecurityMonitor.logSecurityEvent({
    type: status === 429 ? 'RATE_LIMIT_EXCEEDED' : 'OPERATION_FAILED',
    severity: status === 503 ? 'MEDIUM' : 'LOW',
    source: res.locals.ingest ? 'CompanionIngest' : 'CompanionAuthMiddleware',
    details: code,
  });
  if (status === 429) res.set('Retry-After', String(WINDOW_MS / 1000));
  res.status(status).json({ code });
}

export function secureTransport(req: Request): boolean {
  return req.secure || (isLoopbackHost(req.hostname ?? '') &&
    isLoopbackHost(normalizeIp(req.ip ?? req.socket.remoteAddress ?? '')));
}

export function createCompanionAuthMiddleware({ auth, identity, windows }: CompanionAuthOptions): RequestHandler {
  return async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!secureTransport(req)) {
      rejectRequest(res, 400, 'https_required');
      return;
    }
    const bearer = /^Bearer ([A-Za-z0-9._~-]{1,8192})$/u.exec(req.headers.authorization ?? '');
    try {
      const verified = bearer && await auth.validate(bearer[1], COMPANION_MOBILE_SCOPE);
      if (!verified?.ok) {
        res.set('WWW-Authenticate', 'Bearer');
        rejectRequest(res, 401, 'authentication_required');
        return;
      }
      const { claims } = verified;
      if (!hasMobileConsent(claims)) {
        rejectRequest(res, 403, 'companion_consent_required');
        return;
      }
      if (!await auth.isCredentialActive?.(claims)) {
        rejectRequest(res, 403, 'account_unavailable');
        return;
      }
      await identity.linkAccount(claims.sub, claims.displayName);
      const principal = await identity.resolveEnabledPrincipal(claims.sub);
      if (principal?.disabledAt !== null) {
        rejectRequest(res, 403, 'account_unavailable');
        return;
      }
      if (!await reserveRequest(windows, principal.userId)) {
        rejectRequest(res, 429, 'companion_rate_limited');
        return;
      }
      res.locals.companionUserId = principal.userId;
      res.locals.companionSub = claims.sub;
    } catch {
      rejectRequest(res, 503, 'companion_unavailable');
      return;
    }
    next();
  };
}
