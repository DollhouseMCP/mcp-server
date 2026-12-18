import { randomBytes } from 'node:crypto';
import type { Request, RequestHandler, Response, Router } from 'express';
import { logger } from '../../../utils/logger.js';
import { finishAccountLink, isLinkState } from '../accountLink.js';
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
import { parseOidcForm, readContinuation, readOidcForm, redirectToContinuation, validAuthorizationCode } from './oidcFormPost.js';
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

interface CallbackInput {
  key: string;
  code: unknown;
  error?: unknown;
  iss?: unknown;
  displayName?: string;
  destroy?: () => Promise<void>;
}

export class OidcSocialMethod implements IAuthMethod {
  readonly accountLink = { kind: 'redirect' } as const;
  readonly id: OidcSocialProvider['id'];
  readonly displayName: string;
  readonly modeFingerprint?: string;
  private readonly client: OidcSocialClient;

  constructor(private readonly upstream: OidcSocialProvider, private readonly options: OidcSocialOptions) {
    this.id = upstream.id;
    if (upstream.id === 'microsoft') {
      this.modeFingerprint = `${this.id}:${upstream.tenant}:${options.clientId}`;
    } else if (upstream.id === 'apple' && options.modeIdentity) {
      this.modeFingerprint = JSON.stringify([this.id, options.modeIdentity]);
    }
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
    const path = this.client.callbackPath;
    const { storage } = this.options;
    const { upstream } = this;
    if (upstream.id === 'apple') {
      const nextPath = path + '/continue';
      router.post(path, parseOidcForm, this.limited(async (req, res) => {
        const input = readOidcForm(req, upstream.issuers[0], upstream.formPostName);
        if (!input) return this.fail(req, res);
        const key = this.stateKey(input.state);
        if (!isPendingFlow(await storage.genericGet(STATE_MODEL, key))) return this.fail(req, res);
        await redirectToContinuation(res, storage, nextPath, { key, code: input.code, displayName: input.displayName });
      }));
      router.get(nextPath, this.limited(async (req, res) => {
        const input = await readContinuation(storage, req.query.ticket);
        if (!input) return this.fail(req, res);
        await this.handleCallback(req, res, deps, input);
      }, 'continue'));
      return;
    }

    router.get(path, this.limited(async (req, res) => {
      const { state, code, error, iss } = req.query;
      if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) return this.fail(req, res);
      await this.handleCallback(req, res, deps, { key: this.stateKey(state), code, error, iss });
    }));
  }

  private limited(handler: (req: Request, res: Response) => Promise<void>, stage = ''): RequestHandler {
    return async (req, res) => {
      try {
        const retryAfter = await this.callbackRetryAfter(req.ip ?? 'unknown', stage);
        if (retryAfter > 0) {
          res.setHeader('Retry-After', String(retryAfter));
          sendAuthError(res, req, 429, 'rate_limited', 'Too many sign-in attempts. Please try again later.');
          return;
        }
        await handler(req, res);
      } catch {
        logger.error('[OidcSocialMethod] callback unavailable', { provider: this.id });
        if (res.headersSent) res.destroy();
        else this.fail(req, res, 503);
      }
    };
  }

  private fail(req: Request, res: Response, status = 400): void {
    sendAuthError(res, req, status, `${this.id}_callback_failed`, 'Sign-in could not be completed. Please start again.');
  }

  private async handleCallback(req: Request, res: Response, deps: ContributeRoutesDeps, input: CallbackInput): Promise<void> {
    const { storage } = this.options;
    const flow = await storage.genericGet(STATE_MODEL, input.key);
    if (!isPendingFlow(flow)) return this.fail(req, res);

    if (isLinkState(flow.interactionId)) {
      return finishAccountLink(deps.accountLinks, req, res, flow.interactionId, this.id, async () => {
        const exchange = await this.spendCode(input, flow);
        return exchange && exchange();
      });
    }
    const { provider, cookieKeys } = await deps.ensureInitialized();
    if (!verifyInteractionCookieMatches(req, flow.interactionId, cookieKeys).ok) {
      res.status(400).type('html').send(renderInteractionBindingError(`${this.displayName} sign-in`));
      return;
    }

    const exchange = await this.spendCode(input, flow);
    if (!exchange) return this.fail(req, res);

    req.url = `/interaction/${flow.interactionId}`;
    const details = await provider.interactionDetails(req, res).catch(() => null);
    if (details?.uid !== flow.interactionId) return this.fail(req, res);
    const profile = await exchange();
    if (!profile) return this.fail(req, res);
    const intent = isSelfSignupActive(this.options.selfSignupEnabled)
      ? await verifySignupIntentForInteraction(req.headers.cookie, details.uid, this.id, storage)
      : null;
    const result = await provisionSocialAccount(this.options, profile, intent?.intentHash);
    if (!result.allowed) {
      res.status(403).type('html').send(renderAllowlistDeniedPage());
      return;
    }
    await continueAuthenticatedInteraction(req, res, details, this, result.identity, { ...deps, provider });
  }

  // Only the bound browser can spend state. Consume before checking interaction
  // details or exchanging the code, including on cancellation and failure.
  private async spendCode(input: CallbackInput, flow: PendingFlow) {
    const { storage } = this.options;
    const { key, code, error, iss } = input;
    if (!await storage.genericConsume(STATE_MODEL, key)) return null;
    await storage.genericDestroy(STATE_MODEL, key);
    await input.destroy?.();
    if (error !== undefined || !validAuthorizationCode(code)) return null;
    if (iss !== undefined && typeof iss !== 'string') return null;
    return async () => {
      const profile = await this.client.exchange(code, flow.verifier, flow.nonce, iss);
      if (!profile) return null;
      // Only the projected UI label is text. Keep code, issuer, subject and
      // verified email exact, and preserve the spelling of multilingual names.
      const name = input.displayName ?? profile.displayName;
      if (name) profile.displayName = name.normalize('NFC').replaceAll(/[\p{Cc}\p{Cf}]/gu, '').trim() || undefined;
      return profile;
    };
  }

  private async callbackRetryAfter(ip: string, stage: string): Promise<number> {
    const now = Date.now();
    const { result } = await this.options.rateLimitStore.update<{ until: number; count: number }, number>(
      `social_oidc:${this.id}${stage ? ':' + stage : ''}`, normalizeIp(ip),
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
