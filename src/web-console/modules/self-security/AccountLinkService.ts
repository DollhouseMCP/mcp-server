import { isLinkState, LINK_PREFIX, type AccountLinkCallback, type AccountLinkRegistry } from '../../../auth/embedded-as/accountLink.js';
import type { IAuthMethod } from '../../../auth/embedded-as/IAuthMethod.js';
import type { IAuthStorageLayer } from '../../../auth/embedded-as/storage/IAuthStorageLayer.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { UnicodeValidator } from '../../../security/validators/unicodeValidator.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import { CONSOLE_LINK_COOKIE, CONSOLE_SESSION_COOKIE, readCookie } from '../../middleware/ConsoleCookies.js';
import type { ConsoleHandlerResult, ConsoleRequest, ConsoleRouteDefinition } from '../../platform/ConsolePlatformTypes.js';
import type { IConsoleOpaqueValueService } from '../../security/ConsoleOpaqueValues.js';
import type { IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';
import type { LinkActor, LinkOperation, PostgresAccountLinkStore } from '../../stores/PostgresAccountLinkStore.js';

const MODEL = 'ConsoleAccountLink';
const TTL_SECONDS = 300;
const LIMIT = 5;
const PATH = '/api/v1/me/security/logins';

interface LinkOptions {
  registry: AccountLinkRegistry;
  storage: Pick<IAuthStorageLayer, 'genericSet' | 'genericGet' | 'genericConsume'>;
  sessions: Pick<IConsoleSessionStore, 'findActiveByIdHash'>;
  opaque: IConsoleOpaqueValueService;
  rates: IRateLimitStore;
  store: Pick<PostgresAccountLinkStore, 'list' | 'authorize' | 'refuse' | 'link' | 'unlink'>;
}

export function loginProvider(method: IAuthMethod) {
  return method.accountLink?.provider ?? method.id;
}

function problem(status: number, code: string): ConsoleHandlerResult {
  return { status, body: { type: 'about:blank', status, code, title: 'Sign-in method change refused' } };
}

function signatureInput(actor: LinkActor, method: string, state: string) {
  return JSON.stringify([MODEL, actor.userId, actor.sessionIdHash.toString('hex'), actor.authSub, method, state]);
}

type LinkOutcome = Awaited<ReturnType<PostgresAccountLinkStore['link']>>;

// Only report committed outcomes. Actor identifiers stay in the transactional
// identity audit, never in the monitor alongside browser or provider data.
function logOutcome(operation: LinkOperation, result: LinkOutcome) {
  const success = result === 'linked' || result === 'already_linked' || result === 'unlinked';
  SecurityMonitor.logSecurityEvent({
    type: success ? 'OPERATION_COMPLETED' : 'OPERATION_FAILED',
    severity: success ? 'LOW' : 'MEDIUM',
    source: 'AccountLinkService',
    details: `Account ${operation}: ${result}`,
  });
}

async function startMethod(method: IAuthMethod, state: string, verifier: string, email: unknown, ip: string) {
  if (method.accountLink?.kind === 'email') {
    if (!method.beginSignupMagicLink || typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      return null;
    }
    // A rewrite would send the proof to a different mailbox or change its account key.
    const checked = UnicodeValidator.normalize(email);
    if (!checked.isValid || checked.normalizedContent !== email) return null;
    await method.beginSignupMagicLink(state, checked.normalizedContent, ip);
    return { sent: true };
  }
  const step = await method.beginInteraction({
    interactionId: state, linkVerifier: verifier, clientId: MODEL, requestedScopes: [], requestUrl: PATH,
  });
  return step.kind === 'redirect' ? { url: step.url } : null;
}

export class AccountLinkService {
  constructor(private readonly options: LinkOptions) {
    options.registry.complete = input => this.complete(input);
  }

  routes(): ConsoleRouteDefinition[] {
    const shared = {
      audience: 'self', requiredCapability: 'console:self', ownership: 'authenticated_user',
      elevation: 'none', privacyClass: 'self_security', idempotency: 'not_applicable',
    } as const;
    return [
      { ...shared, method: 'GET', path: PATH, handler: req => this.list(req) },
      // Never cache a provider URL or replay a one-time browser binding through idempotency storage.
      { ...shared, method: 'POST', path: PATH + '/link', handler: req => this.start(req) },
      { ...shared, method: 'POST', path: PATH + '/unlink', idempotency: 'required', handler: req => this.unlink(req) },
    ];
  }

  async list(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    const logins = await this.options.store.list(actor.userId);
    return { status: 200, body: {
      logins: logins.map(login => ({ ...login, current: login.sub === actor.authSub })),
      methods: this.options.registry.methods.map(({ id, displayName, accountLink }) =>
        ({ id, label: displayName, email: accountLink?.kind === 'email' })),
    } };
  }

  private async authorizeLink(actor: LinkActor): Promise<boolean> {
    const allowed = await this.options.store.authorize(actor, 'link');
    if (!allowed) logOutcome('link', 'reauth_required');
    return allowed;
  }

  private async refuse(actor: LinkActor, op: LinkOperation, reason: 'rate_limited' | 'invalid_state' | 'verification_failed') {
    await this.options.store.refuse(actor, op, reason);
    logOutcome(op, reason);
  }

  private async limit(actor: LinkActor, op: LinkOperation): Promise<boolean> {
    const now = Date.now();
    const { result } = await this.options.rates.update<{ count: number; until: number }, boolean>(
      `console:account:${op}`, actor.userId, previous => {
        const bucket = previous && previous.until > now ? previous : { until: now + 60_000, count: 0 };
        if (bucket.count >= LIMIT) return { state: bucket, result: false };
        return { state: { ...bucket, count: bucket.count + 1 }, result: true };
      }, { expiresAt: now + 60_000 });
    if (!result) await this.refuse(actor, op, 'rate_limited');
    return result === true;
  }

  async start(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    if (!await this.limit(actor, 'link')) return problem(429, 'rate_limited');
    const { registry, storage, opaque } = this.options;
    const method = registry.methods.find(item => item.id === req.body?.method);
    if (!method?.accountLink) return problem(400, 'invalid_method');
    if (!await this.authorizeLink(actor)) return problem(401, 'recent_login_required');

    const state = LINK_PREFIX + opaque.createOpaqueValue();
    const verifier = opaque.createOpaqueValue();
    const binding = signatureInput(actor, method.id, state);
    const id = opaque.hashOpaqueValue('intent:' + binding).toString('hex');
    await storage.genericSet(MODEL, id, { verifier }, TTL_SECONDS);
    const body = await startMethod(method, state, verifier, req.body?.email, req.ip ?? 'unknown');
    if (!body) return problem(400, 'invalid_request');
    return {
      status: 200, body, headers: { 'Cache-Control': 'no-store' },
      cookies: [{ operation: 'set', name: CONSOLE_LINK_COOKIE, maxAgeSeconds: TTL_SECONDS,
        value: opaque.hashOpaqueValue(binding).toString('base64url') }],
    };
  }

  private async claim(actor: LinkActor, input: AccountLinkCallback) {
    const { storage, opaque } = this.options;
    const signature = readCookie(input.cookie, CONSOLE_LINK_COOKIE);
    const binding = signatureInput(actor, input.method, input.state);
    if (!signature || !/^[A-Za-z0-9_-]{43}$/.test(signature) || !isLinkState(input.state)) return null;
    if (!opaque.matchesHash(binding, Buffer.from(signature, 'base64url'))) return null;
    const key = opaque.hashOpaqueValue('intent:' + binding).toString('hex');
    const intent = await storage.genericGet(MODEL, key);
    if (!intent || typeof intent !== 'object' || !('verifier' in intent) || typeof intent.verifier !== 'string') return null;
    return await storage.genericConsume(MODEL, key) ? intent.verifier : null;
  }

  async complete(input: AccountLinkCallback): Promise<number> {
    const { registry, sessions, opaque, store } = this.options;
    const raw = readCookie(input.cookie, CONSOLE_SESSION_COOKIE);
    const method = registry.methods.find(item => item.id === input.method);
    if (!raw || !method?.accountLink) return 400;
    const sessionIdHash = opaque.hashOpaqueValue(raw);
    const session = await sessions.findActiveByIdHash(sessionIdHash);
    if (!session) return 401;
    const actor = { userId: session.userId, authSub: session.authSub, sessionIdHash };
    const verifier = await this.claim(actor, input);
    if (!verifier) {
      await this.refuse(actor, 'link', 'invalid_state');
      return 400;
    }
    if (!await this.authorizeLink(actor)) return 401;
    const proof = await input.verify(verifier);
    if (!proof?.externalSub) {
      await this.refuse(actor, 'link', 'verification_failed');
      return 400;
    }
    const result = await store.link(actor, loginProvider(method), proof);
    logOutcome('link', result);
    if (result === 'linked' || result === 'already_linked') return 200;
    if (result === 'reauth_required') return 401;
    return result === 'conflict' ? 409 : 403;
  }

  async unlink(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const actor = requireConsoleAuthentication(req);
    if (!await this.limit(actor, 'unlink')) return problem(429, 'rate_limited');
    // The stored provider subject is an opaque identity. Never fold it into a different login.
    const sub: unknown = req.body?.sub;
    if (typeof sub !== 'string' || !sub || sub.length > 320) return problem(400, 'invalid_request');
    const result = await this.options.store.unlink(actor, sub);
    logOutcome('unlink', result);
    if (result === 'reauth_required') return problem(401, 'recent_login_required');
    if (result !== 'unlinked') return problem(409, result);
    return { status: 200, body: { unlinked: true, signed_out: actor.authSub === sub } };
  }
}
