/**
 * GithubSocialMethod
 *
 * Stage B auth method: OAuth 2.0 authorization-code flow against GitHub.
 * Configured via DOLLHOUSE_AUTH_GITHUB_CLIENT_ID + _CLIENT_SECRET — a
 * dedicated GitHub OAuth app registered as a web-flow application with
 * a callback URL pointing at /auth/social/github/callback. Distinct
 * from the legacy DOLLHOUSE_GITHUB_CLIENT_ID used by the portfolio-sync
 * device flow (cycle-17 split). AuthProviderFactory falls back to the
 * legacy var pair with a deprecation warning if the new pair is unset.
 *
 * Identity contract (per docs/PRODUCTION-AUTH-ARCHITECTURE.md §8.1):
 *   - Account key is `github_<numeric_id>` (must-fix #18) — never the
 *     email string. Survives username/email changes.
 *   - Auto-link refuses unverified primary emails (must-fix #19): we
 *     hit /user/emails and require an entry with verified=true && primary=true.
 *   - emailVerified is re-validated on every login (must-fix #20).
 *   - Email mapping changes between consecutive logins emit
 *     `auth.social.identity_changed` (must-fix #21).
 *
 * Flow:
 *   1. beginInteraction returns a redirect to GitHub's /authorize URL with
 *      state=<interactionId>.
 *   2. User authorizes on github.com.
 *   3. GitHub redirects to our /auth/social/github/callback?code=..&state=..
 *      handler, which calls processCallback() to do the OAuth exchange and
 *      identity fetch, then renders hosted OAuth-client consent before
 *      provider.interactionFinished can issue an authorization code.
 *
 * @module auth/embedded-as/methods/GithubSocialMethod
 */

import { createHash } from 'node:crypto';
import { finishAccountLink, isLinkState } from '../accountLink.js';
import { DEFAULT_INTERACTION_TTL_SECONDS } from '../EmbeddedASTokens.js';
import type { Request, Response, Router } from 'express';
import { sendAuthError } from '../browserErrorPage.js';
import { logger } from '../../../utils/logger.js';
import type {
  AuthenticatedIdentity,
  ContributeRoutesDeps,
  IAuthMethod,
  InteractionContext,
  InteractionInput,
  InteractionResult,
  InteractionStep,
} from '../IAuthMethod.js';
import { renderInteractionBindingError, verifyInteractionCookieMatches } from '../interactionCookieBinding.js';
import { continueAuthenticatedInteraction } from '../InteractionRouter.js';
import { renderAllowlistDeniedPage } from '../allowlistGate.js';
import { isSelfSignupActive, verifySignupIntentForInteraction } from '../signupIntentStore.js';
import { findSocialAccount, provisionSocialAccount, type SocialAccountOptions, type VerifiedSocialProfile } from './socialAccount.js';
import {
  GITHUB_API_EMAILS_URL,
  GITHUB_AUTHORIZE_URL,
  MIN_AUTHCODE_SCOPES,
} from './githubScopes.js';
import {
  GitHubAuthenticatedUserClient,
  type GitHubAuthenticatedUser,
} from '../../github/GitHubAuthenticatedUserClient.js';

import { GitHubOAuthTokenClient } from '../../github/GitHubOAuthTokenClient.js';

const GITHUB_PROVIDER = 'github';
const CALLBACK_MODEL = 'GithubCallback';

function callbackKey(uid: string): string {
  return createHash('sha256').update(`github:${uid}`).digest('hex');
}

export interface GithubSocialMethodOptions extends SocialAccountOptions {
  /** GitHub OAuth app client ID. Sourced from DOLLHOUSE_AUTH_GITHUB_CLIENT_ID (legacy DOLLHOUSE_GITHUB_CLIENT_ID also accepted). */
  clientId: string;
  /**
   * GitHub OAuth app client secret. Sourced from DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET (legacy DOLLHOUSE_GITHUB_CLIENT_SECRET also accepted).
   * Read once at construction; rotating the secret requires an AS
   * restart. A hot-rotation hook would need a config-watch path that
   * isn't §8.1 scope.
   */
  clientSecret: string;
  /** Absolute callback URL registered on the GitHub OAuth app. */
  callbackUrl: string;
  /** Override fetch for tests. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
}

interface GithubProfile {
  id: number;
  login: string;
  name: string | null;
  verifiedPrimaryEmail: string;
  raw: Record<string, unknown>;
}

export type GithubCallbackResult =
  | { kind: 'ok'; interactionId: string; identity: AuthenticatedIdentity }
  | { kind: 'denied'; reason: string }
  | { kind: 'error'; reason: string };

export class GithubSocialMethod implements IAuthMethod {
  readonly accountLink = { kind: 'redirect' } as const;
  readonly id = 'github' as const;
  readonly displayName = 'GitHub';

  private readonly fetchImpl: typeof fetch;
  private readonly authenticatedUserClient: GitHubAuthenticatedUserClient;
  private readonly tokenClient: GitHubOAuthTokenClient;

  constructor(private readonly options: GithubSocialMethodOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authenticatedUserClient = new GitHubAuthenticatedUserClient({ fetchImpl: this.fetchImpl });
    this.tokenClient = new GitHubOAuthTokenClient({ ...options, fetchImpl: this.fetchImpl });
  }

  async beginInteraction(ctx: InteractionContext): Promise<InteractionStep> {
    // Keep the opaque interaction UID as wire state. Reopening the same
    // interaction must never overwrite a spent claim, even on another replica.
    try {
      await this.options.storage.genericInsertIfAbsent(
        CALLBACK_MODEL, callbackKey(ctx.interactionId), {}, DEFAULT_INTERACTION_TTL_SECONDS,
      );
    } catch {
      throw new Error('Unable to start GitHub sign-in');
    }
    const url = new URL(GITHUB_AUTHORIZE_URL);
    url.searchParams.set('client_id', this.options.clientId);
    url.searchParams.set('redirect_uri', this.options.callbackUrl);
    url.searchParams.set('scope', MIN_AUTHCODE_SCOPES.join(' '));
    url.searchParams.set('state', ctx.interactionId);
    if (ctx.linkVerifier) {
      url.searchParams.set('code_challenge', createHash('sha256').update(ctx.linkVerifier).digest('base64url'));
      url.searchParams.set('code_challenge_method', 'S256');
    }
    return { kind: 'redirect', url: url.toString() };
  }

  /**
   * Not used in the social flow — the GitHub callback route drives completion
   * directly via processCallback(). If POST /interaction/:uid is hit while a
   * GitHub interaction is in flight, it's an error condition (the user
   * shouldn't have a consent form to submit).
   */
  completeInteraction(
    _ctx: InteractionContext,
    _input: InteractionInput,
  ): Promise<InteractionResult> {
    return Promise.resolve({
      kind: 'denied',
      reason: 'GitHub social does not use the consent POST path; complete via /auth/social/github/callback.',
    });
  }

  findAccount(sub: string): Promise<AuthenticatedIdentity | null> {
    return findSocialAccount(this.options, this.id, sub);
  }

  /**
   * Mounts GET /auth/social/github/callback. The interaction-cookie binding
   * + interactionFinished orchestration moves here from the AS — the AS no
   * longer needs to know GitHub-specific routes exist.
   */
  contributeRoutes(router: Router, deps: ContributeRoutesDeps): void {
    router.get('/auth/social/github/callback', (req, res) => {
      this.handleCallbackRequest(req, res, deps).catch(() => {
        // Callback URLs and upstream exceptions can contain one-time credentials.
        logger.error('[GithubSocialMethod] callback unavailable', { category: 'callback_unavailable' });
        if (res.headersSent) res.destroy();
        else sendAuthError(res, req, 503, 'github_callback_failed', 'GitHub sign-in is temporarily unavailable. Start sign-in again.');
      });
    });
  }

  /**
   * Drives the GitHub OAuth callback: validates the query params, verifies
   * the interaction-cookie binding, exchanges the code, and routes the
   * resulting identity through step-up or normal consent. Extracted from
   * the route handler so the request-level try/catch stays thin.
   */
  private async handleCallbackRequest(
    req: Request,
    res: Response,
    deps: ContributeRoutesDeps,
  ): Promise<void> {
    const cancelled = req.query.error !== undefined;
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (isLinkState(state)) {
      return finishAccountLink(deps.accountLinks, req, res, state, this.id, async verifier => {
        if (!code || cancelled) return null;
        const result = await this.verifiedProfile(code, verifier);
        return 'error' in result ? null : result;
      });
    }
    if (!state) {
      sendAuthError(res, req, 400, 'github_callback_failed', 'missing state');
      return;
    }

    const { provider, cookieKeys } = await deps.ensureInitialized();
    if (!verifyInteractionCookieMatches(req, state, cookieKeys).ok) {
      res.status(400).type('html').send(renderInteractionBindingError('GitHub sign-in'));
      return;
    }

    req.url = `/interaction/${state}`;
    const details = await provider.interactionDetails(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        throw error;
      }
      return null;
    });
    // Only a bound, live interaction may spend state. Consume even on
    // cancellation or exchange failure. Retain the spent claim until expiry.
    if (details?.uid !== state || !await this.options.storage.genericConsume(CALLBACK_MODEL, callbackKey(state))
      || !code || cancelled) {
      sendAuthError(res, req, 400, 'github_callback_failed', 'Sign-in could not be completed. Please start again.');
      return;
    }

    const verifiedIntent = isSelfSignupActive(this.options.selfSignupEnabled)
      ? await verifySignupIntentForInteraction(
        req.headers.cookie,
        state,
        'github',
        this.options.storage,
      )
      : null;

    const result = await this.processCallback({
      code,
      state,
      selfSignupVerified: Boolean(verifiedIntent),
      signupIntentHash: verifiedIntent?.intentHash,
    });
    if (result.kind === 'error') {
      sendAuthError(res, req, 400, 'github_callback_failed', result.reason);
      return;
    }
    if (result.kind === 'denied') {
      // Sign-in allowlist denied this identity. The audit event was
      // already emitted inside the gate. Render a friendly HTML
      // page (matching the rest of the AS's UX) instead of a raw
      // 403 JSON blob.
      res.status(403).type('html').send(renderAllowlistDeniedPage());
      return;
    }
    await continueAuthenticatedInteraction(req, res, details, this, result.identity, { ...deps, provider });
  }

  /**
   * Called by the github callback handler (registered via contributeRoutes).
   * Exchanges the GitHub code for a token, fetches the verified primary
   * email, persists the account, and returns the identity for the caller
   * to drive provider.interactionFinished with.
   */
  async processCallback(input: {
    code: string;
    state: string;
    selfSignupVerified?: boolean;
    signupIntentHash?: string;
  }): Promise<GithubCallbackResult> {
    if (!input.code || !input.state) {
      return { kind: 'error', reason: 'missing code or state' };
    }

    const profile = await this.verifiedProfile(input.code);
    if ('error' in profile) return { kind: 'error', reason: profile.error };
    const result = await provisionSocialAccount(this.options, { provider: GITHUB_PROVIDER, ...profile },
      input.selfSignupVerified === true ? input.signupIntentHash : undefined);
    if (!result.allowed) return { kind: 'denied', reason: result.reason };
    return { kind: 'ok', interactionId: input.state, identity: result.identity };
  }

  private async verifiedProfile(code: string, codeVerifier?: string): Promise<
    Omit<Extract<VerifiedSocialProfile, { provider: 'github' }>, 'provider'> | { error: string }
  > {
    const accessToken = await this.exchangeCodeForToken(code, codeVerifier);
    if (!accessToken) return { error: 'github token exchange failed' };
    const profile = await this.fetchProfile(accessToken);
    if ('error' in profile) return profile;
    return {
      externalSub: String(profile.id),
      email: profile.verifiedPrimaryEmail,
      displayName: profile.name ?? profile.login,
      githubUsername: profile.login,
      rawProfile: profile.raw,
    };
  }

  /** A bounded client sanitizes every upstream failure before this boundary. */
  private async exchangeCodeForToken(code: string, codeVerifier?: string): Promise<string | null> {
    try { return await this.tokenClient.exchangeCode({ code, codeVerifier }); }
    catch { return null; }
  }

  /**
   * Same wrap pattern as exchangeCodeForToken. Two GitHub API calls
   * (`/user`, `/user/emails`); either can fail with a network error or
   * return malformed JSON. Each is caught into a structured `{ error }`
   * return.
   */
  private async fetchProfile(
    accessToken: string,
  ): Promise<GithubProfile | { error: string }> {
    let user: GitHubAuthenticatedUser;
    try {
      user = await this.authenticatedUserClient.fetchAuthenticatedUser(accessToken);
    } catch {
      return { error: 'github user fetch failed' };
    }

    let emailsResp: globalThis.Response;
    try {
      emailsResp = await this.fetchImpl(GITHUB_API_EMAILS_URL, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      logger.warn('[GithubSocialMethod] email lookup unavailable', { category: 'github_emails_unavailable' });
      return { error: 'github emails fetch failed' };
    }
    if (!emailsResp.ok) return { error: 'github emails fetch failed' };
    let emails: Array<{ email: string; verified: boolean; primary: boolean }>;
    try {
      emails = (await emailsResp.json()) as Array<{
        email: string;
        verified: boolean;
        primary: boolean;
      }>;
    } catch {
      return { error: 'github emails fetch failed' };
    }
    const verifiedPrimary = emails.find(e => e.verified && e.primary);
    if (!verifiedPrimary) {
      return { error: 'github account has no verified primary email' };
    }

    return {
      id: user.id,
      login: user.login,
      name: user.displayName,
      verifiedPrimaryEmail: verifiedPrimary.email,
      // Cycle 19 / security-#3: explicit projection of /user payload
      // into rawProfile. The TypeScript cast at line ~433 narrows the
      // STATIC type but does NOT remove fields from the parsed JSON
      // at runtime. GitHub's /user response carries email, bio,
      // company, location, created_at, twitter_username, blog,
      // gravatar_id, etc. — PII that contradicts IAuthStorageLayer's
      // "safe to include in audit-event payloads and operator dumps"
      // contract. Same drift class as the Phase 7 /user/emails PII
      // trim — fix shape is identical: project explicitly rather than
      // trust the cast.
      raw: {
        user: { id: user.id, login: user.login, name: user.displayName },
        verifiedPrimaryEmail: verifiedPrimary.email,
      },
    };
  }
}
