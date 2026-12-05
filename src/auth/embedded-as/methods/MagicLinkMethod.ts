/**
 * MagicLinkMethod
 *
 * Stage C auth method: email-based magic link. User enters their email,
 * server emails a one-time link, user clicks to authenticate. Per the §8.1
 * must-fix list:
 *   - #1 GET shows a "Click to sign in" confirmation page; consumption
 *     happens only on POST. Email pre-fetchers (corporate antivirus,
 *     Outlook etc.) hit GET and don't consume the token. A successful
 *     POST renders hosted OAuth-client consent before tokens are minted.
 *   - #2 account-enumeration prevention: /auth/email/request returns
 *     identical responses (200 + same body, equivalent timing) whether
 *     the email exists or not. Implementation: always claim "if that
 *     email exists, a link was sent" — never reveal account existence.
 *   - #3 per-email + per-IP rate limiting on /auth/email/request (handled
 *     here at the request-handler level, not by LocalLoginRateLimiter
 *     since the threshold semantics differ).
 *   - #10 SMTP STARTTLS-mandatory: enforced at construction by requiring
 *     `requireTLS: true` in the EmailSender contract.
 *
 * The EmailSender interface is pluggable so tests can use an in-memory
 * collector without spinning up SMTP. The `NodemailerEmailSender` factory
 * function builds the production sender; operators configure SMTP via env
 * (DOLLHOUSE_SMTP_HOST/PORT/USER/PASSWORD/FROM).
 *
 * @module auth/embedded-as/methods/MagicLinkMethod
 */

import { createHash } from 'node:crypto';
import express, { type Router } from 'express';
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
import { renderClientConsentForIdentity } from '../InteractionRouter.js';
import type { IAuthStorageLayer } from '../storage/IAuthStorageLayer.js';
import type { IRateLimitStore } from '../storage/IRateLimitStore.js';
import type { InviteTokenStore } from '../inviteTokens.js';
import {
  provisionAccountThroughAllowlistGate,
  renderAllowlistDeniedPage,
  type SignInAllowlistAuthority,
} from '../allowlistGate.js';
import { normalizeIp } from '../rateLimit.js';
import {
  claimSignupIntentForSubject,
  isSelfSignupActive,
  type SignupActivation,
  verifySignupIntentForInteraction,
} from '../signupIntentStore.js';

const PROVIDER_NAME = 'magic-link' as const;
const REQUEST_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const REQUEST_RATE_LIMIT_PER_EMAIL = 3;
const REQUEST_RATE_LIMIT_PER_IP = 5;
/**
 * Floor for /auth/email/request response time (must-fix #2). Total
 * handle time pads up to this floor before returning, so an observer
 * cannot distinguish "email known" vs "email unknown" by response
 * latency. 250ms is well above SMTP RTT variance and comfortably above
 * the rate-limit-rejected (no-send) path's near-zero cost.
 */
const REQUEST_RESPONSE_FLOOR_MS = 250;
/** Single error reason returned to users; precise causes go to logs only. */
const GENERIC_LINK_INVALID = 'this link is no longer valid';

export interface SendMagicLinkInput {
  to: string;
  url: string;
}

/**
 * Pluggable email-sending contract. The default factory wires nodemailer
 * with STARTTLS-mandatory; tests inject an in-memory collector.
 *
 * Implementations MUST require STARTTLS (must-fix #10) — operators using
 * a non-TLS SMTP server should fail startup with a clear error rather than
 * sending magic links over plaintext.
 */
export interface EmailSender {
  /** Send a magic-link email. Throws on send failure. */
  sendMagicLink(input: SendMagicLinkInput): Promise<void>;
}

export interface MagicLinkMethodOptions {
  storage: IAuthStorageLayer;
  invites: InviteTokenStore;
  emailSender: EmailSender;
  /** Absolute URL the magic link should point at. e.g. https://app/auth/email/verify */
  verifyUrl: string;
  /**
   * Override the constant-time response floor (must-fix #2). Defaults to
   * `REQUEST_RESPONSE_FLOOR_MS` (250 ms). Tests dial it down to 0 to keep
   * the suite fast; production should never override.
   */
  requestResponseFloorMs?: number;
  /**
   * Sign-in allowlist enforcement. Mirrors `DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED`.
   * When `true`, an empty allowlist means "bootstrap admin only"; when
   * `false` (default), an empty allowlist means "no gate". Bootstrap admin
   * always passes regardless. See `allowlistGate.ts` for the full decision
   * rules.
   */
  allowlistRequired?: boolean;
  /** Optional replacement sign-in allowlist authority for hosted console cutover. */
  signInAllowlistAuthority?: SignInAllowlistAuthority;
  /**
   * Shared rate-limit state store. Required — no implicit in-memory fallback.
   * The DI registrar threads in the same store instance used by
   * LocalLoginRateLimiter so per-method limits share a single backend.
   */
  rateLimitStore: IRateLimitStore;
  /** Reports whether the public signup routes are mounted. */
  selfSignupEnabled?: SignupActivation;
}

interface RequestRateBucket {
  count: number;
  windowStart: number;
  /** True after the audit event for this window has been emitted; reset on window-roll. */
  alarmFired: boolean;
}

export class MagicLinkMethod implements IAuthMethod {
  readonly id = PROVIDER_NAME;
  readonly displayName = 'Email magic link';

  private readonly rateLimitStore: IRateLimitStore;

  constructor(private readonly options: MagicLinkMethodOptions) {
    this.rateLimitStore = options.rateLimitStore;
    // Cycle-16 fix: enforce that requestResponseFloorMs is either 0
    // (test override only) or above a sensible production floor.
    // Without this, an operator (or misconfigured factory) could set
    // a tiny positive value and silently defeat the timing-equalisation
    // requirement (must-fix #2).
    const floor = options.requestResponseFloorMs;
    if (floor !== undefined && floor !== 0 && floor < 100) {
      throw new Error(
        `MagicLinkMethod.requestResponseFloorMs must be 0 (test override) ` +
        `or at least 100ms; got ${floor}. Defeating the timing floor lets an ` +
        `observer distinguish unknown emails from known emails.`,
      );
    }
  }

  beginInteraction(_ctx: InteractionContext): Promise<InteractionStep> {
    return Promise.resolve({ kind: 'render-html', html: renderRequestPage(), csrfToken: '' });
  }

  /**
   * Dispatches a magic link directly for a pre-validated email captured on `/signup`
   * so self-signup users do not have to enter their email a second time.
   */
  async beginSignupMagicLink(
    interactionId: string,
    email: string,
    ip: string,
  ): Promise<InteractionStep> {
    const result = await this.handleRequestLink({ email }, ip, interactionId);
    if (result.kind === 'next-step') {
      return result.step;
    }
    return { kind: 'render-html', html: renderCheckEmailPage(), csrfToken: '' };
  }

  async completeInteraction(
    ctx: InteractionContext,
    input: InteractionInput,
  ): Promise<InteractionResult> {
    const form: Partial<Record<string, string>> = input.formBody ?? {};
    const action = String(form.action ?? '');

    if (action === 'request-link') {
      // POST /interaction/:uid with action=request-link → send the magic link.
      // Returns the same "check your email" page regardless of whether the
      // email exists (must-fix #2).
      return this.handleRequestLink(form, input.ip ?? 'unknown', ctx.interactionId);
    }

    // The 'consume-link' action used to be handled here, but that path
    // never knew the OAuth interactionId. Consumption is now driven by
    // the /auth/email/verify POST route in EmbeddedAuthorizationServer,
    // which calls consumeMagicLink() directly.
    return { kind: 'denied', reason: 'unknown form action' };
  }

  async findAccount(sub: string): Promise<AuthenticatedIdentity | null> {
    if (!sub.startsWith(`${PROVIDER_NAME}_`)) return null;
    const account = await this.options.storage.getAccount(sub);
    if (!account) return null;
    return {
      sub: account.sub,
      displayName: account.displayName,
      email: account.email,
      emailVerified: account.emailVerified,
    };
  }

  /** GET handler for the email-link landing page (anti-pre-fetch confirmation). */
  renderConfirmationPage(token: string): string {
    return renderConfirmationPage(token);
  }

  /**
   * Mounts the magic-link callback flow:
   *   GET  /auth/email/verify?token=<token>   — anti-pre-fetch confirmation page (must-fix #1)
   *   POST /auth/email/verify                 — consume token + render OAuth client consent
   *
   * The POST handler restores the original interaction URL and renders
   * hosted OAuth-client consent after verifying the calling browser holds
   * the same `_interaction` cookie that started the flow. The consent
   * approval POST eventually drives provider.interactionFinished.
   */
  contributeRoutes(router: Router, deps: ContributeRoutesDeps): void {
    const bodyParser = express.urlencoded({ extended: false, limit: '4kb' });

    router.get('/auth/email/verify', (req, res, next) => {
      try {
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        const verified = this.verifyMagicLink(token);
        if (!verified.ok) {
          res.status(400).type('html').send(renderMagicLinkError(verified.reason));
          return;
        }
        res.type('html').send(this.renderConfirmationPage(token));
      } catch (err) {
        next(err);
      }
    });

    router.post('/auth/email/verify', bodyParser, (req, res, next) => {
      void (async () => {
        try {
          const body = req.body as Record<string, string> | undefined;
          const token = typeof body?.token === 'string' ? body.token : '';

          // Verify-without-consume FIRST so a captured-without-cookie
          // attacker can't burn the legitimate user's single-use token by
          // posting it without the matching interaction cookie. The
          // earlier order (consume → cookie-check) was a DoS on the
          // legitimate user: cookie failure left the token marked
          // already-consumed, so the real user's subsequent POST got
          // rejected with no path forward. Verify now, do cookie check
          // against the verified interactionId, and only THEN consume.
          const verified = this.verifyMagicLink(token);
          if (!verified.ok) {
            res.status(400).type('html').send(renderMagicLinkError(verified.reason));
            return;
          }

          const { provider, cookieKeys } = await deps.ensureInitialized();
          if (verified.interactionId) {
            const binding = verifyInteractionCookieMatches(req, verified.interactionId, cookieKeys);
            if (!binding.ok) {
              // Token NOT consumed — the legitimate user can re-click
              // their email link from the original browser context.
              res.status(400).type('html').send(renderInteractionBindingError('magic link'));
              return;
            }
          }

          const verifiedIntent = isSelfSignupActive(this.options.selfSignupEnabled)
            ? await verifySignupIntentForInteraction(
              req.headers.cookie,
              verified.interactionId,
              PROVIDER_NAME,
              this.options.storage,
              { expectedEmail: verified.email },
            )
            : null;

          // Cookie matched (or token has no interactionId — CLI-issued
          // case below). Now mark consumed; subsequent replays fail.
          const consume = await this.consumeMagicLink(token, {
            selfSignupVerified: Boolean(verifiedIntent),
            signupIntentHash: verifiedIntent?.intentHash,
          });
          if (consume.kind === 'error') {
            res.status(400).type('html').send(renderMagicLinkError(consume.reason));
            return;
          }
          if (consume.kind === 'denied') {
            // Sign-in allowlist denied this identity. Audit event already
            // emitted inside the gate. Render the dedicated denied page
            // (rather than renderMagicLinkError, which reads as "your
            // link broke" — wrong message).
            res.status(403).type('html').send(renderAllowlistDeniedPage());
            return;
          }
          if (!consume.interactionId) {
            // Token was issued without an interactionId (CLI-issued, or an
            // older client that didn't stamp it). The user is authenticated
            // but we have no OAuth flow to complete; show a friendly page.
            res.type('html').send(renderMagicLinkSuccessNoInteraction(consume.identity.email ?? ''));
            return;
          }
          // Restore the request URL to the interaction so oidc-provider's
          // interactionDetails reads the correct interaction record.
          req.url = `/interaction/${consume.interactionId}`;
          const details = await provider.interactionDetails(req, res);
          await renderClientConsentForIdentity(
            res,
            provider,
            details,
            consume.identity.sub,
            deps.storage,
            deps.defaultResource,
            {
              sub: consume.identity.sub,
              displayName: consume.identity.displayName,
              email: consume.identity.email,
              provider: PROVIDER_NAME,
            },
          );
        } catch (err) {
          next(err);
        }
      })();
    });
  }

  /**
   * Verify (no-consume) used by the GET /auth/email/verify handler so the
   * confirmation page only renders when the token is valid + not yet
   * consumed. POST then consumes via consumeMagicLink().
   *
   * On failure, returns a single generic reason regardless of cause
   * (invalid signature, expired, wrong purpose). Distinguishing those
   * cases would let an attacker probing a captured token confirm whether
   * the token signature was once valid — useful for credential-validation
   * oracles. Operators see the precise reason via logs (not exposed here).
   */
  verifyMagicLink(token: string): { ok: true; interactionId?: string; email?: string } | { ok: false; reason: string } {
    const verified = this.options.invites.verify(token);
    if (!verified.ok) return { ok: false, reason: GENERIC_LINK_INVALID };
    if (verified.payload.purpose !== PROVIDER_NAME) {
      return { ok: false, reason: GENERIC_LINK_INVALID };
    }
    return { ok: true, interactionId: verified.payload.interactionId, email: verified.payload.email };
  }

  /**
   * Consume a magic-link token AND upsert the account. Returns the
   * interactionId from the token payload (so the caller can complete the
   * matching oidc-provider interaction) plus the authenticated identity.
   * Used by the /auth/email/verify POST handler.
   */
  async consumeMagicLink(
    token: string,
    options?: { readonly selfSignupVerified?: boolean; readonly signupIntentHash?: string },
  ): Promise<
    | { kind: 'ok'; interactionId: string | undefined; identity: AuthenticatedIdentity }
    | { kind: 'denied'; reason: string }
    | { kind: 'error'; reason: string }
  > {
    const consume = await this.options.invites.consume(token);
    // Generic error reason regardless of cause — see verifyMagicLink rationale.
    if (!consume.ok) {
      if (consume.reason === 'rate-exceeded') {
        logger.warn('[MagicLinkMethod] magic-link consume refused: rate-exceeded');
        return { kind: 'error', reason: 'server is busy, please try again shortly' };
      }
      return { kind: 'error', reason: GENERIC_LINK_INVALID };
    }
    if (consume.payload.purpose !== PROVIDER_NAME) {
      return { kind: 'error', reason: GENERIC_LINK_INVALID };
    }

    const sub = consume.payload.sub;
    const email = consume.payload.email;
    const now = Date.now();

    // Sign-in allowlist gate. Runs BEFORE the account upsert so a denied
    // sign-in leaves no persistent account state. Bootstrap admin always
    // passes via checkAllowlistGate's rule 1. The token has already been
    // consumed at this point (consume.ok above), so a denied user can't
    // replay the link.
    const gateIdentity = {
      sub,
      method: PROVIDER_NAME,
      email,
      provider: PROVIDER_NAME,
      externalSub: hashEmail(email),
    };
    const existing = await this.options.storage.getAccount(sub);
    const selfSignupEnabled = isSelfSignupActive(this.options.selfSignupEnabled);
    const selfSignupVerified = selfSignupEnabled
      && options?.selfSignupVerified === true
      && options.signupIntentHash !== undefined
      && await claimSignupIntentForSubject(this.options.storage, options.signupIntentHash, sub, { isNewAccount: !existing });
    const gate = await provisionAccountThroughAllowlistGate(
      gateIdentity,
      {
        storage: this.options.storage,
        authority: this.options.signInAllowlistAuthority,
        required: this.options.allowlistRequired ?? false,
        selfSignupEnabled,
        selfSignupVerified,
        existingAccount: Boolean(existing),
      },
      {
        sub,
        provider: PROVIDER_NAME,
        externalSub: hashEmail(email),
        email,
        emailVerified: true,
        displayName: existing?.displayName ?? email,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      },
    );
    if (!gate.allowed) {
      return { kind: 'denied', reason: gate.reason };
    }

    // Admin is provisioned per-user in `user_admin_roles` by the bootstrap CLI
    // (linked on first login), not stamped onto the auth account.
    return {
      kind: 'ok',
      interactionId: consume.payload.interactionId,
      identity: { sub, email, emailVerified: true, displayName: existing?.displayName ?? email },
    };
  }

  /**
   * Handle POST /auth/email/request.
   *
   * Account-enumeration safety (must-fix #2): the response shape is
   * identical (`renderCheckEmailPage`) regardless of whether the email is
   * known, malformed, or rate-limited. Total handle time is padded to a
   * fixed floor (`REQUEST_RESPONSE_FLOOR_MS`) so an observer cannot
   * distinguish the underlying state by latency. Floor is well above the
   * SMTP RTT variance and above the rate-limit-rejected (no-send) path.
   *
   * Rate limit (must-fix #3): per-email and per-IP buckets — see
   * `noteRequestRate`. State is backed by the shared IRateLimitStore so
   * Postgres deployments enforce limits across replicas.
   */
  private async handleRequestLink(
    form: Partial<Record<string, string>>,
    ip: string,
    interactionId: string,
  ): Promise<InteractionResult> {
    const startTime = Date.now();
    const generic = (): InteractionResult => ({
      kind: 'next-step',
      step: { kind: 'render-html', html: renderCheckEmailPage(), csrfToken: '' },
    });

    try {
      const email = String(form.email ?? '').trim().toLowerCase();
      if (!email.includes('@')) {
        return generic();
      }

      // Per-email + per-IP rate limit. `noteRequestRate` is async to leave
      // room for the storage-backed migration in Phase 5; today it's a
      // sync Map operation under an async signature.
      //
      // Cycle-10 fix: normalize the IP so `::ffff:1.2.3.4` and `1.2.3.4`
      // share a bucket. Without this, an attacker on dual-stack Node
      // got 2× the per-IP rate-limit budget by alternating address
      // families. `LocalLoginRateLimiter` already does this; the gap
      // was that MagicLink used the raw IP. Now both share the helper
      // exported from rateLimit.ts.
      const emailOk = await this.noteRequestRate(email, REQUEST_RATE_LIMIT_PER_EMAIL, 'email');
      if (!emailOk) return generic();
      const normalizedIp = normalizeIp(ip);
      const ipOk = await this.noteRequestRate(normalizedIp, REQUEST_RATE_LIMIT_PER_IP, 'ip');
      if (!ipOk) return generic();

      // Issue token + send. Always issue and always attempt send so the
      // SMTP code path is taken regardless of whether the email is on
      // file. The user-facing response stays generic on send failure.
      const sub = `${PROVIDER_NAME}_${hashEmail(email)}`;
      const token = this.options.invites.issue({
        sub,
        email,
        purpose: PROVIDER_NAME,
        interactionId,
      });
      const url = new URL(this.options.verifyUrl);
      url.searchParams.set('token', token);

      try {
        await this.options.emailSender.sendMagicLink({ to: email, url: url.toString() });
      } catch (err) {
        // The user-facing response stays generic (must-fix #2 enumeration
        // prevention) — but the operator needs to see relay outages, so log
        // server-side. Email is omitted to avoid joining log + audit trails
        // by email; sub is the safer audit handle.
        logger.warn('[MagicLinkMethod] sendMagicLink failed', {
          sub,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      return generic();
    } finally {
      // must-fix #2: pad total handle time to a fixed floor so a timing
      // observer can't distinguish "email known + SMTP succeeded" from
      // "email rejected at validation" or "rate-limited (no SMTP)".
      const floor = this.options.requestResponseFloorMs ?? REQUEST_RESPONSE_FLOOR_MS;
      const elapsed = Date.now() - startTime;
      if (floor > 0 && elapsed < floor) {
        await new Promise((resolve) => setTimeout(resolve, floor - elapsed));
      }
    }
  }

  /**
   * Bounded fixed-window rate limiter (must-fix #3).
   *
   * Returns true when the request is allowed, false when the bucket has
   * crossed the limit for its current window. Bucket counter is capped
   * at `limit + 1` so under sustained flood the value stays bounded
   * (no overflow concern, no integer growth).
   *
   * The first request to cross the threshold within a window emits an
   * `auth.magic_link.flood_suspected` audit event so operators can see
   * abuse without being spammed every request. The flag resets on
   * window-roll.
   *
   * Map size is capped at `MAX_TRACKED_REQUEST_BUCKETS`; eviction prefers
   * non-rate-limited entries (count <= limit) before touching active
   * limiters. Mirrors the `LocalLoginRateLimiter` lock-aware bound.
   */
  private async noteRequestRate(
    key: string,
    limit: number,
    dimension: 'email' | 'ip',
  ): Promise<boolean> {
    const now = Date.now();
    const scope = dimension === 'email' ? 'magic_link_email' : 'magic_link_ip';
    let update: { state: RequestRateBucket | null; result?: { event: 'limit_crossed' } };
    try {
      update = await this.rateLimitStore.update<RequestRateBucket, { event: 'limit_crossed' }>(
        scope,
        key,
        (prev) => stepMagicLinkRequestState(prev, { now, limit }),
        { expiresAt: now + REQUEST_RATE_LIMIT_WINDOW_MS * 2 },
      );
    } catch (err) {
      logger.warn('[MagicLinkMethod] rate-limit store failed; suppressing send', {
        scope,
        keyHash: createHash('sha256').update(key).digest('base64url'),
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }

    const bucket = update.state;
    if (bucket && update.result?.event === 'limit_crossed') {
      // Include the offending key in the audit event so an operator
      // chasing an abuse report can identify which email or IP tripped
      // the limit. The email dimension records its sha256 hash rather
      // than the raw address (less PII to leak from audit dumps); IP is
      // recorded as-is, matching LocalLoginRateLimiter's convention.
      const keyForAudit = dimension === 'email'
        ? createHash('sha256').update(key).digest('base64url')
        : key;
      await this.options.storage.recordIdentityEvent({
        type: 'auth.magic_link.flood_suspected',
        details: {
          dimension,
          key: keyForAudit,
          limit,
          windowMs: REQUEST_RATE_LIMIT_WINDOW_MS,
        },
        timestamp: now,
      });
    }

    return (bucket?.count ?? 0) <= limit;
  }
}

function stepMagicLinkRequestState(
  prev: RequestRateBucket | null,
  ctx: { now: number; limit: number },
): { state: RequestRateBucket; result?: { event: 'limit_crossed' } } {
  const state = prev
    ? { ...prev }
    : { count: 0, windowStart: ctx.now, alarmFired: false };
  if (ctx.now - state.windowStart > REQUEST_RATE_LIMIT_WINDOW_MS) {
    state.count = 0;
    state.windowStart = ctx.now;
    state.alarmFired = false;
  }
  if (state.count <= ctx.limit) state.count += 1;
  if (state.count > ctx.limit && !state.alarmFired) {
    state.alarmFired = true;
    return { state, result: { event: 'limit_crossed' } };
  }
  return { state };
}

/**
 * Derive an opaque, irreversible externalSub from the user's email
 * (must-fix #18 — account key is `(provider, external_sub)`, not email).
 *
 * Lowercased + trimmed before hashing so `Alice@Example.com` and
 * `alice@example.com` collide on the same account. SHA-256 then base64url
 * gives 43 chars of entropy — well within the auth_accounts.external_sub
 * VARCHAR(255) limit and far beyond the prior reversible-base64
 * implementation that fit the email itself into 32 chars.
 *
 * Earlier code used `Buffer.from(email).toString('base64url').slice(0, 32)`
 * which was reversible (`Buffer.from(externalSub, 'base64url').toString('utf8')`
 * recovered the email prefix) and collision-prone (any two emails sharing
 * a 24-byte UTF-8 prefix mapped to the same sub).
 */
export function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('base64url');
}

function renderRequestPage(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in — DollhouseMCP</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f7f7f4;color:#181816}main{max-width:420px;margin:12vh auto;padding:32px;background:white;border:1px solid #d8d6cc;border-radius:8px}label{display:block;margin-top:12px;font-size:14px}input{display:block;width:100%;box-sizing:border-box;padding:8px;border:1px solid #ccc;border-radius:4px;margin-top:4px}button{background:#185c37;color:white;border:0;border-radius:6px;padding:12px 16px;font-weight:700;cursor:pointer;margin-top:16px}</style>
</head><body><main><h1>Sign in</h1><p>Enter your email; we'll send you a one-time link.</p>
<form method="post"><label>Email<input type="email" name="email" required autocomplete="email"></label>
<button type="submit" name="action" value="request-link">Send link</button></form></main></body></html>`;
}

function renderCheckEmailPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Check your email</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f7f7f4;color:#181816}main{max-width:420px;margin:12vh auto;padding:32px;background:white;border:1px solid #d8d6cc;border-radius:8px}</style>
</head><body><main><h1>Check your email</h1><p>If that email is on file, a sign-in link is on its way. Click the link to continue.</p></main></body></html>`;
}

function renderConfirmationPage(token: string): string {
  const safeToken = token.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Confirm sign-in</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f7f7f4;color:#181816}main{max-width:420px;margin:12vh auto;padding:32px;background:white;border:1px solid #d8d6cc;border-radius:8px}button{background:#185c37;color:white;border:0;border-radius:6px;padding:12px 16px;font-weight:700;cursor:pointer;margin-top:16px}</style>
</head><body><main><h1>Confirm sign-in</h1><p>Click below to complete sign-in.</p>
<form method="post"><input type="hidden" name="token" value="${safeToken}">
<button type="submit">Sign in</button></form></main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function renderMagicLinkError(reason: string): string {
  const safe = escapeHtml(reason);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign-in failed</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f7f7f4;color:#181816}main{max-width:420px;margin:12vh auto;padding:32px;background:white;border:1px solid #d8d6cc;border-radius:8px}</style>
</head><body><main><h1>Sign-in failed</h1><p>${safe}</p><p>Request a new link from the application.</p></main></body></html>`;
}

function renderMagicLinkSuccessNoInteraction(email: string): string {
  const safe = escapeHtml(email);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Signed in</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f7f7f4;color:#181816}main{max-width:420px;margin:12vh auto;padding:32px;background:white;border:1px solid #d8d6cc;border-radius:8px}</style>
</head><body><main><h1>Signed in as ${safe}</h1><p>This link wasn't bound to an active sign-in flow. Return to the application to continue.</p></main></body></html>`;
}
