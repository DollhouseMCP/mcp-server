import { finishAccountLink, isLinkState } from '../accountLink.js';
import { randomBytes } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { logger } from '../../../utils/logger.js';
import { renderAllowlistDeniedPage } from '../allowlistGate.js';
import { sendAuthError } from '../browserErrorPage.js';
import type {
  AuthenticatedIdentity, ContributeRoutesDeps, IAuthMethod,
  InteractionContext, InteractionInput, InteractionResult, InteractionStep,
} from '../IAuthMethod.js';
import { renderInteractionBindingError, verifyInteractionCookieMatches } from '../interactionCookieBinding.js';
import { continueAuthenticatedInteraction } from '../InteractionRouter.js';
import { normalizeIp } from '../rateLimit.js';
import { isSelfSignupActive, verifySignupIntentForInteraction } from '../signupIntentStore.js';
import type { IRateLimitStore } from '../storage/IRateLimitStore.js';
import {
  OIDC_FLOW_SECONDS, OidcSocialClient, sha256, type OidcSocialCredentials, type OidcSocialProvider,
} from './oidcSocialClient.js';
import { findSocialAccount, provisionSocialAccount, type SocialAccountOptions } from './socialAccount.js';

interface OidcSocialOptions extends SocialAccountOptions, OidcSocialCredentials {
  rateLimitStore: IRateLimitStore;
}

const STATE_MODEL = 'SocialOidcState';
const CALLBACKS_PER_MINUTE = 30;
const randomValue = () => randomBytes(32).toString('base64url');

interface PendingFlow {
  interactionId: string;
  nonce: string;
  verifier: string;
}

function isPendingFlow(value: unknown): value is PendingFlow {
  if (!value || typeof value !== 'object' || 'consumed' in value) return false;
  return 'interactionId' in value && typeof value.interactionId === 'string'
    && 'nonce' in value && typeof value.nonce === 'string' && value.nonce.length === 43
    && 'verifier' in value && typeof value.verifier === 'string' && value.verifier.length === 43;
}

function validAuthorizationCode(code: unknown): code is string {
  return typeof code === 'string' && code.length > 0 && code.length <= 2048 && !/[\s\p{Cc}\p{Cf}]/u.test(code);
}

export class OidcSocialMethod implements IAuthMethod {
  readonly accountLink = { kind: 'redirect' } as const;
  readonly id: OidcSocialProvider['id'];
  readonly displayName: string;
  private readonly client: OidcSocialClient;

  constructor(private readonly upstream: OidcSocialProvider, private readonly options: OidcSocialOptions) {
    this.id = upstream.id;
    this.displayName = upstream.displayName;
    this.client = new OidcSocialClient(upstream, options);
  }

  async beginInteraction(ctx: InteractionContext): Promise<InteractionStep> {
    const state = randomValue();
    const flow: PendingFlow = { interactionId: ctx.interactionId, nonce: randomValue(), verifier: randomValue() };
    try {
      await this.options.storage.genericSet(STATE_MODEL, this.stateKey(state), flow, OIDC_FLOW_SECONDS);
    } catch {
      // The interaction router logs thrown messages. Never pass through a storage error.
      throw new Error('Unable to start OIDC sign-in');
    }
    return { kind: 'redirect', url: this.client.authorizationUrl(state, flow.nonce, flow.verifier) };
  }

  private stateKey(state: string): string {
    return sha256(`${this.id}:${state}`);
  }

  completeInteraction(_ctx: InteractionContext, _input: InteractionInput): Promise<InteractionResult> {
    return Promise.resolve({ kind: 'denied', reason: 'Complete sign-in via the provider callback.' });
  }

  findAccount(sub: string): Promise<AuthenticatedIdentity | null> {
    return findSocialAccount(this.options, this.id, sub);
  }

  contributeRoutes(router: Router, deps: ContributeRoutesDeps): void {
    router.get(this.client.callbackPath, (req, res) => {
      this.handleCallback(req, res, deps).catch(() => {
        logger.error('[OidcSocialMethod] callback unavailable', { provider: this.id });
        if (res.headersSent) res.destroy();
        else this.fail(req, res, 503);
      });
    });
  }

  private fail(req: Request, res: Response, status = 400): void {
    sendAuthError(res, req, status, `${this.id}_callback_failed`, 'Sign-in could not be completed. Please start again.');
  }

  private async handleCallback(req: Request, res: Response, deps: ContributeRoutesDeps): Promise<void> {
    const retryAfter = await this.callbackRetryAfter(req.ip ?? 'unknown');
    if (retryAfter > 0) {
      res.setHeader('Retry-After', String(retryAfter));
      sendAuthError(res, req, 429, 'rate_limited', 'Too many sign-in attempts. Please try again later.');
      return;
    }

    const { state, code, error, iss } = req.query;
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) return this.fail(req, res);
    const { storage } = this.options;
    const key = this.stateKey(state);
    const flow = await storage.genericGet(STATE_MODEL, key);
    if (!isPendingFlow(flow)) return this.fail(req, res);

    if (isLinkState(flow.interactionId)) {
      return finishAccountLink(deps.accountLinks, req, res, flow.interactionId, this.id, async () => {
        if (!await this.spendCode(key, code, error, iss)) return null;
        return this.client.exchange(String(code), flow.verifier, flow.nonce);
      });
    }
    const { provider, cookieKeys } = await deps.ensureInitialized();
    if (!verifyInteractionCookieMatches(req, flow.interactionId, cookieKeys).ok) {
      res.status(400).type('html').send(renderInteractionBindingError(`${this.displayName} sign-in`));
      return;
    }

    // Only the bound browser can spend state. Consume atomically across
    // replicas, including cancellation and failed exchanges. Never retry a code.
    if (!await this.spendCode(key, code, error, iss)) return this.fail(req, res);

    req.url = `/interaction/${flow.interactionId}`;
    const details = await provider.interactionDetails(req, res).catch(() => null);
    if (details?.uid !== flow.interactionId) return this.fail(req, res);
    const profile = await this.client.exchange(String(code), flow.verifier, flow.nonce);
    if (!profile) return this.fail(req, res);
    const intent = isSelfSignupActive(this.options.selfSignupEnabled)
      ? await verifySignupIntentForInteraction(req.headers.cookie, details.uid, this.id, storage)
      : null;
    const result = await provisionSocialAccount(this.options, { provider: this.id, ...profile }, intent?.intentHash);
    if (!result.allowed) {
      res.status(403).type('html').send(renderAllowlistDeniedPage());
      return;
    }
    await continueAuthenticatedInteraction(req, res, details, this, result.identity, { ...deps, provider });
  }

  private async spendCode(key: string, code: unknown, error: unknown, iss: unknown): Promise<boolean> {
    const { storage } = this.options;
    if (!await storage.genericConsume(STATE_MODEL, key)) return false;
    await storage.genericDestroy(STATE_MODEL, key);
    return error === undefined && validAuthorizationCode(code)
      && (iss === undefined || (typeof iss === 'string' && this.upstream.issuers.includes(iss)));
  }

  private async callbackRetryAfter(ip: string): Promise<number> {
    const now = Date.now();
    const { result } = await this.options.rateLimitStore.update<{ until: number; count: number }, number>(
      `social_oidc:${this.id}`, normalizeIp(ip),
      previous => {
        const active = previous && previous.until > now ? previous : { until: now + 60_000, count: 0 };
        if (active.count >= CALLBACKS_PER_MINUTE) {
          return { state: active, result: Math.ceil((active.until - now) / 1000) };
        }
        return { state: { ...active, count: active.count + 1 }, result: 0 };
      },
      { expiresAt: now + 60_000 },
    );
    if (result === undefined) throw new Error('OIDC callback rate limit unavailable');
    return result;
  }
}
