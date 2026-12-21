import { randomBytes } from 'node:crypto';
import { ENVELOPE_ICON, escapeAuthHtml as escapeHtml, renderAuthPage } from '../../auth/embedded-as/authPage.js';
import { APPLE_OIDC } from '../../auth/embedded-as/methods/appleOidc.js';
import { GOOGLE_OIDC } from '../../auth/embedded-as/methods/googleOidc.js';
import { microsoftOidc } from '../../auth/embedded-as/methods/microsoftOidc.js';
import { SIGNUP_PAGE_SCRIPT } from './signupPageScript.js';
import express, { type Request, type Response, type Router } from 'express';
import type { IAuthStorageLayer } from '../../auth/embedded-as/storage/IAuthStorageLayer.js';
import { normalizeIp } from '../../auth/embedded-as/rateLimit.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { logger } from '../../utils/logger.js';
import { CONSOLE_SIGNUP_INTENT_COOKIE, readCookie } from '../middleware/ConsoleCookies.js';
import type { SelfSignupConfiguration, SelfSignupProvider } from './SelfSignupConfiguration.js';
import {
  buildPostSignupReturnPath,
  parseSignupDeepLinkParams,
  type SignupDeepLinkParams,
} from './SignupQueryParams.js';
import {
  constantTimeEquals,
  createSignupIntent,
  SIGNUP_INTENT_TTL_SECONDS,
} from '../../auth/embedded-as/signupIntentStore.js';
import {
  SignupRateLimitDependencyError,
  type SignupRateLimiter,
  type SignupRateLimitDecision,
} from './SignupRateLimiter.js';
import {
  DEFAULT_TURNSTILE_ACTION,
  type ITurnstileVerifier,
} from './TurnstileVerifier.js';

export const SIGNUP_CSRF_COOKIE = 'dh_signup_csrf';
const SIGNUP_CSRF_MAX_AGE_SECONDS = 3600;
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
const SOCIAL_PROVIDERS = [
  { id: 'github', displayName: 'GitHub', authorizationEndpoint: 'https://github.com' },
  GOOGLE_OIDC,
  microsoftOidc(),
  APPLE_OIDC,
] as const;

function enabledSocialProviders(providers: readonly SelfSignupProvider[]) {
  return SOCIAL_PROVIDERS.filter(({ id }) => providers.includes(id));
}

const MAX_EMAIL_LENGTH = 254;
const SIGNUP_DEEP_LINK_BODY_KEYS = [
  'plan',
  'interval',
  'code',
  'client',
  'redirect',
  'redirect_uri',
  'return_to',
  'next',
  'url',
] as const;

export interface SelfSignupRouterOptions {
  readonly configuration: SelfSignupConfiguration;
  readonly authStorage: IAuthStorageLayer;
  readonly rateLimiter: SignupRateLimiter;
  readonly turnstileVerifier: ITurnstileVerifier;
  readonly now?: () => Date;
}

/**
 * Express router mounted at `/signup` only when `DOLLHOUSE_SELF_SIGNUP_ENABLED=true`.
 *
 * Owns its own bounded body parsing (`4kb`), Turnstile-scoped CSP, CSRF
 * double-submit check, mandatory ToS consent validation, per-IP and per-email
 * rate limiting, Cloudflare Turnstile verification, and durable `SelfSignupIntent`
 * creation before handing off to `/api/v1/auth/login`.
 */
export function createSelfSignupRouter(options: SelfSignupRouterOptions): Router {
  const { configuration, authStorage, rateLimiter, turnstileVerifier } = options;
  const now = options.now ?? (() => new Date());
  const isSecureOrigin = configuration.trustedOrigin.startsWith('https://');
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    // Use same-origin (not no-referrer): per WHATWG Fetch, HTML form POSTs from a
    // no-referrer document serialize `Origin: null`, which fails validateSignupRequestBoundary.
    // `same-origin` still strips Referer on all cross-origin requests (GitHub, Turnstile, legal links).
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  const urlencoded = express.urlencoded({ extended: false, limit: '4kb' });
  const jsonParser = express.json({ limit: '4kb', strict: true });

  router.get('/form.js', (_req, res) => {
    res.type('application/javascript').send(SIGNUP_PAGE_SCRIPT);
  });

  router.get('/', (req, res) => {
    const styleNonce = randomBytes(16).toString('base64url');
    const scriptNonce = randomBytes(16).toString('base64url');
    res.setHeader('Content-Security-Policy', buildSignupCsp(styleNonce, scriptNonce, configuration.providers));

    const parsed = parseSignupDeepLinkParams(normalizeRecordStrings(req.query as Record<string, unknown>));
    if (!parsed.ok) {
      sendSignupError(req, res, 400, 'invalid_signup_params', 'The signup link contains invalid parameters.', styleNonce);
      return;
    }

    const csrfToken = randomBytes(32).toString('base64url');
    res.append('Set-Cookie', serializeSignupCookie(SIGNUP_CSRF_COOKIE, csrfToken, {
      path: '/signup',
      maxAgeSeconds: SIGNUP_CSRF_MAX_AGE_SECONDS,
      secure: isSecureOrigin,
    }));

    if (wantsJson(req)) {
      res.status(200).json({
        enabled: true,
        providers: configuration.providers,
        turnstileSiteKey: configuration.turnstile.siteKey ?? null,
        params: parsed.params,
        csrfToken,
        tosUrl: configuration.tosUrl,
        privacyUrl: configuration.privacyUrl,
      });
      return;
    }

    res.status(200).type('html').send(renderSignupPage({
      styleNonce,
      scriptNonce,
      csrfToken,
      params: parsed.params,
      configuration,
    }));
  });

  router.post('/', (req, res, next) => {
    const contentType = normalizeUserString(req.headers['content-type'] ?? '').toLowerCase();
    if (contentType.includes('application/json')) {
      jsonParser(req, res, next);
      return;
    }
    urlencoded(req, res, next);
  }, (req, res) => {
    void handleSignupPost(req, res, {
      configuration,
      authStorage,
      rateLimiter,
      turnstileVerifier,
      now,
      isSecureOrigin,
    }).catch(() => {
      logger.error('[SelfSignupRouter] Signup handler failed');
      if (!res.headersSent) {
        const styleNonce = randomBytes(16).toString('base64url');
        const scriptNonce = randomBytes(16).toString('base64url');
        res.setHeader('Content-Security-Policy', buildSignupCsp(styleNonce, scriptNonce, configuration.providers));
        sendSignupError(req, res, 503, 'signup_unavailable', 'Signup is temporarily unavailable. Please try again shortly.', styleNonce);
      }
    });
  });

  return router;
}

interface ValidatedSignupPayload {
  readonly provider: SelfSignupProvider;
  readonly params: SignupDeepLinkParams;
  readonly normalizedEmail?: string;
}

async function handleSignupPost(
  req: Request,
  res: Response,
  deps: {
    readonly configuration: SelfSignupConfiguration;
    readonly authStorage: IAuthStorageLayer;
    readonly rateLimiter: SignupRateLimiter;
    readonly turnstileVerifier: ITurnstileVerifier;
    readonly now: () => Date;
    readonly isSecureOrigin: boolean;
  },
): Promise<void> {
  const { configuration, authStorage, rateLimiter, turnstileVerifier, now, isSecureOrigin } = deps;
  const styleNonce = randomBytes(16).toString('base64url');
  const scriptNonce = randomBytes(16).toString('base64url');
  res.setHeader('Content-Security-Policy', buildSignupCsp(styleNonce, scriptNonce, configuration.providers));

  // 1. Origin & CSRF boundary check.
  const body = validateSignupRequestBoundary(req, res, configuration.trustedOrigin, styleNonce);
  if (!body) return;

  // 2a. For HTML form submissions: if the ToS checkbox is unchecked, re-render /signup
  //     inline with the highlighted error instead of navigating to a dead-end page.
  if (!isTosAccepted(body.tos_accepted ?? body.tosAccepted) && !wantsJson(req)) {
    const newCsrfToken = randomBytes(32).toString('base64url');
    res.append('Set-Cookie', serializeSignupCookie(SIGNUP_CSRF_COOKIE, newCsrfToken, {
      path: '/signup',
      maxAgeSeconds: SIGNUP_CSRF_MAX_AGE_SECONDS,
      secure: isSecureOrigin,
    }));
    const mergedInputs = mergeDeepLinkParamInputs(req.query as Record<string, unknown>, body);
    const parsedParams = parseSignupDeepLinkParams(mergedInputs);
    const paramsToRender: SignupDeepLinkParams = parsedParams.ok ? parsedParams.params : {};
    res.status(400).type('html').send(renderSignupPage({
      styleNonce,
      scriptNonce,
      csrfToken: newCsrfToken,
      params: paramsToRender,
      configuration,
      inlineError: 'tos_consent_required',
    }));
    return;
  }

  // 2b. Full payload validation (provider, ToS, params, email).
  const payload = validateSignupPayload(req, res, body, configuration, styleNonce);
  if (!payload) return;

  // 3. Charge the IP bucket before calling Turnstile.
  const clientIp = normalizeIp(normalizeUserString(req.ip ?? 'unknown'));
  if (!await enforceSignupRateLimit(req, res, () => rateLimiter.consumeIp(clientIp), styleNonce)) return;

  // 4. Cloudflare Turnstile verification (fail closed).
  const turnstileOk = await verifySignupTurnstile(req, res, {
    turnstileVerifier,
    body,
    clientIp,
    provider: payload.provider,
    styleNonce,
  });
  if (!turnstileOk) return;

  // 5. Charge the email bucket only after successful bot verification.
  const { normalizedEmail } = payload;
  if (normalizedEmail && !await enforceSignupRateLimit(req, res, () => rateLimiter.consumeEmail(normalizedEmail), styleNonce)) return;

  // 6. Persist the intent and hand off to the console login route.
  const currentTime = now();
  const handle = await createSignupIntent(authStorage, {
    provider: payload.provider,
    email: payload.normalizedEmail,
    tosAcceptedAt: currentTime,
    params: payload.params,
    now: currentTime,
  });

  const postSignupReturnTo = buildPostSignupReturnPath(payload.params);
  const loginRedirectUrl = `/api/v1/auth/login?return_to=${encodeURIComponent(postSignupReturnTo)}`;

  res.append('Set-Cookie', serializeSignupCookie(CONSOLE_SIGNUP_INTENT_COOKIE, handle.cookieValue, {
    path: '/',
    maxAgeSeconds: SIGNUP_INTENT_TTL_SECONDS,
    secure: isSecureOrigin,
  }));
  res.append('Set-Cookie', serializeSignupCookie(SIGNUP_CSRF_COOKIE, '', {
    path: '/signup',
    maxAgeSeconds: 0,
    secure: isSecureOrigin,
  }));

  if (wantsJson(req)) {
    res.status(200).json({
      redirectTo: loginRedirectUrl,
      provider: payload.provider,
      returnTo: postSignupReturnTo,
    });
    return;
  }

  res.redirect(303, loginRedirectUrl);
}

function validateSignupRequestBoundary(
  req: Request,
  res: Response,
  trustedOrigin: string,
  styleNonce: string,
): Record<string, unknown> | null {
  const originHeader = req.headers.origin;
  if (originHeader !== undefined && !isTrustedOrigin(originHeader, trustedOrigin)) {
    sendSignupError(req, res, 403, 'invalid_origin', 'Cross-origin signup requests are not allowed.', styleNonce);
    return null;
  }

  const body = isPlainRecord(req.body) ? req.body : {};
  const rawCsrfCookie = readCookie(req.headers.cookie, SIGNUP_CSRF_COOKIE);
  const csrfCookie = rawCsrfCookie && normalizeUserString(rawCsrfCookie);
  const csrfSubmitted = readBodyString(body._csrf) ?? readHeaderString(req.headers['x-signup-csrf']);
  if (!csrfCookie || csrfCookie !== rawCsrfCookie || !csrfSubmitted || !constantTimeEquals(csrfCookie, csrfSubmitted)) {
    sendSignupError(req, res, 403, 'invalid_csrf', 'Your signup session expired. Reload the page and try again.', styleNonce);
    return null;
  }

  return body;
}

function validateSignupPayload(
  req: Request,
  res: Response,
  body: Record<string, unknown>,
  configuration: SelfSignupConfiguration,
  styleNonce: string,
): ValidatedSignupPayload | null {
  const rawProvider = readBodyString(body.provider);
  if (!rawProvider || !configuration.providers.includes(rawProvider as SelfSignupProvider)) {
    sendSignupError(req, res, 400, 'invalid_provider', 'Select an enabled sign-up method.', styleNonce);
    return null;
  }
  const provider = rawProvider as SelfSignupProvider;

  if (!isTosAccepted(body.tos_accepted ?? body.tosAccepted)) {
    sendSignupError(
      req,
      res,
      400,
      'tos_consent_required',
      'You must agree to the Terms of Service and Privacy Policy to create an account.',
      styleNonce,
    );
    return null;
  }

  // Merge query + body deep-link params (body wins for form hidden inputs),
  // validating strictly against allowlists and rejecting open-redirect probes.
  const mergedParams = mergeDeepLinkParamInputs(req.query as Record<string, unknown>, body);
  const parsedParams = parseSignupDeepLinkParams(mergedParams);
  if (!parsedParams.ok) {
    sendSignupError(req, res, 400, 'invalid_signup_params', 'The signup request contains invalid parameters.', styleNonce);
    return null;
  }

  if (provider !== 'magic-link') {
    return { provider, params: parsedParams.params };
  }

  const rawEmail = readBodyString(body.email);
  if (!rawEmail || !isValidEmailAddress(rawEmail)) {
    sendSignupError(req, res, 400, 'invalid_email', 'Enter a valid email address to continue.', styleNonce);
    return null;
  }

  return {
    provider,
    params: parsedParams.params,
    normalizedEmail: rawEmail.toLowerCase(),
  };
}

function mergeDeepLinkParamInputs(
  query: Record<string, unknown>,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...query };
  for (const key of SIGNUP_DEEP_LINK_BODY_KEYS) {
    if (body[key] !== undefined) {
      merged[key] = body[key];
    }
  }
  return normalizeRecordStrings(merged);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_LENGTH) return false;
  if (/\s/.test(value)) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const domain = value.slice(atIndex + 1);
  const dotIndex = domain.indexOf('.');
  return dotIndex > 0 && dotIndex < domain.length - 1 && !domain.endsWith('.');
}

async function enforceSignupRateLimit(
  req: Request,
  res: Response,
  consume: () => Promise<SignupRateLimitDecision>,
  styleNonce: string,
): Promise<boolean> {
  try {
    const limit = await consume();
    if (!limit.allowed) {
      if (limit.retryAfterSeconds !== null) {
        res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      }
      sendSignupError(
        req,
        res,
        429,
        'rate_limited',
        'Too many signup attempts. Please wait a moment and try again.',
        styleNonce,
      );
      return false;
    }
    return true;
  } catch (error) {
    if (error instanceof SignupRateLimitDependencyError) {
      sendSignupError(req, res, 503, 'signup_unavailable', 'Signup is temporarily unavailable. Please try again shortly.', styleNonce);
      return false;
    }
    throw error;
  }
}

async function verifySignupTurnstile(
  req: Request,
  res: Response,
  options: {
    readonly turnstileVerifier: ITurnstileVerifier;
    readonly body: Record<string, unknown>;
    readonly clientIp: string;
    readonly provider: SelfSignupProvider;
    readonly styleNonce: string;
  },
): Promise<boolean> {
  const { turnstileVerifier, body, clientIp, provider, styleNonce } = options;
  const turnstileToken = readBodyString(body['cf-turnstile-response']) ?? readBodyString(body.turnstileToken);
  const turnstileResult = await turnstileVerifier.verify({
    token: turnstileToken,
    remoteIp: clientIp,
    expectedAction: DEFAULT_TURNSTILE_ACTION,
  });
  if (!turnstileResult.ok) {
    logger.info('[SelfSignupRouter] Turnstile verification rejected signup', {
      reason: turnstileResult.reason,
      provider,
    });
    if (['siteverify_unavailable', 'secret_missing', 'hostname_not_configured'].includes(turnstileResult.reason)) {
      sendSignupError(req, res, 503, 'signup_unavailable', 'Signup is temporarily unavailable. Please try again shortly.', styleNonce);
      return false;
    }
    sendSignupError(
      req,
      res,
      403,
      'turnstile_verification_failed',
      'Bot verification failed. Please complete the verification check and try again.',
      styleNonce,
    );
    return false;
  }
  return true;
}

function buildSignupCsp(styleNonce: string, scriptNonce: string, providers: readonly SelfSignupProvider[]): string {
  const formActionSources = ["'self'"];
  for (const provider of enabledSocialProviders(providers)) {
    formActionSources.push(new URL(provider.authorizationEndpoint).origin);
  }
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    `form-action ${formActionSources.join(' ')}`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    `script-src 'nonce-${scriptNonce}' ${TURNSTILE_ORIGIN}`,
    `frame-src ${TURNSTILE_ORIGIN}`,
    `style-src 'self' 'nonce-${styleNonce}'`,
  ].join('; ');
}

function serializeSignupCookie(
  name: string,
  value: string,
  options: { readonly path: string; readonly maxAgeSeconds: number; readonly secure: boolean },
): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path}`,
    `Max-Age=${options.maxAgeSeconds}`,
    options.secure ? 'Secure' : null,
    'SameSite=Lax',
    'HttpOnly',
  ].filter((part): part is string => part !== null).join('; ');
}

function isTosAccepted(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const normalized = normalizeUserString(value).trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes';
}

function normalizeUserString(value: string): string {
  return UnicodeValidator.normalize(value).normalizedContent;
}

function normalizeRecordStrings(record: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    normalized[key] = typeof value === 'string' ? normalizeUserString(value) : value;
  }
  return normalized;
}

function readBodyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = normalizeUserString(value).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readHeaderString(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first !== 'string') return undefined;
  const trimmed = normalizeUserString(first).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTrustedOrigin(origin: string, trustedOrigin: string): boolean {
  const normalized = normalizeUserString(origin);
  return normalized === origin && normalized === trustedOrigin;
}

function wantsJson(req: Request): boolean {
  const accept = normalizeUserString(req.headers.accept ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

function sendSignupError(
  req: Request,
  res: Response,
  status: number,
  code: string,
  message: string,
  styleNonce: string,
): void {
  if (wantsJson(req)) {
    res.status(status).json({ error: code, message });
    return;
  }
  const safeMessage = escapeHtml(message);
  const body = `<h1>Unable to continue</h1>
<p>${safeMessage}</p>
<div class="auth-actions"><a class="btn btn-secondary" href="/signup">Return to sign up</a></div>`;
  res.status(status).type('html').send(renderAuthPage('Sign up — DollhouseMCP', body, { styleNonce }));
}

function renderHiddenInputs(csrfToken: string, params: SignupDeepLinkParams): string {
  const fields: Array<readonly [string, string | undefined]> = [
    ['_csrf', csrfToken],
    ['plan', params.plan],
    ['interval', params.interval],
    ['code', params.code],
    ['client', params.client],
  ];
  return fields
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join('\n');
}

function renderSignupSummary(params: SignupDeepLinkParams): string {
  const summaryItems: string[] = [];
  if (params.plan) {
    const intervalSuffix = params.interval ? ` (${escapeHtml(params.interval)})` : '';
    summaryItems.push(`Plan: <strong>${escapeHtml(params.plan)}</strong>${intervalSuffix}`);
  }
  if (params.client) {
    summaryItems.push(`Client setup: <strong>${escapeHtml(params.client)}</strong>`);
  }
  if (params.code) {
    summaryItems.push('Promo code will be applied after sign-in.');
  }
  if (summaryItems.length === 0) return '';
  const paragraphs = summaryItems.map(item => `<p>${item}</p>`).join('');
  return `<div class="summary">${paragraphs}</div>`;
}

function renderSignupPage(input: {
  readonly styleNonce: string;
  readonly scriptNonce: string;
  readonly csrfToken: string;
  readonly params: SignupDeepLinkParams;
  readonly configuration: SelfSignupConfiguration;
  readonly inlineError?: string;
}): string {
  const { styleNonce, scriptNonce, csrfToken, params, configuration, inlineError } = input;
  const social = enabledSocialProviders(configuration.providers);
  const hasSocial = social.length > 0;
  const hasMagicLink = configuration.providers.includes('magic-link');

  const hiddenInputs = renderHiddenInputs(csrfToken, params);
  const summaryHtml = renderSignupSummary(params);

  const turnstileHtml = configuration.turnstile.siteKey
    ? `<div class="turnstile-wrap"><div class="cf-turnstile" data-sitekey="${escapeHtml(configuration.turnstile.siteKey)}" data-action="${DEFAULT_TURNSTILE_ACTION}"></div></div>`
    : '';
  const turnstileScript = configuration.turnstile.siteKey
    ? `<script src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>`
    : '';

  const socialButtons = social.map(({ id, displayName }, index) => {
    const buttonClass = index === 0 ? 'btn-primary' : 'btn-secondary';
    const label = id === 'apple' ? displayName : `Continue with ${displayName}`;
    return `<button type="submit" name="provider" value="${escapeHtml(id)}" class="btn ${buttonClass}" formnovalidate>${escapeHtml(label)}</button>`;
  }).join('\n');

  const emailButtonClass = hasSocial ? 'btn btn-secondary' : 'btn btn-primary';
  const magicLinkSection = hasMagicLink
    ? `<div class="email-group">
<label for="signup-email">Email address</label>
<input id="signup-email" type="email" name="email" autocomplete="email" maxlength="${MAX_EMAIL_LENGTH}" placeholder="you@example.com">
<button type="submit" name="provider" value="magic-link" class="${emailButtonClass}">Continue with email link</button>
</div>`
    : '';

  const divider = '<div class="divider">or</div>';
  const providerDivider = hasSocial && hasMagicLink ? divider : '';

  const hasTosError = inlineError === 'tos_consent_required';
  const alertHidden = hasTosError ? '' : ' hidden';
  const tosLabelClass = hasTosError ? 'consent tos-error' : 'consent';
  const tosAriaInvalid = hasTosError ? ' aria-invalid="true"' : '';
  const tosAriaDescribedBy = hasTosError ? ' aria-describedby="tos-alert"' : '';

  const body = `
<section id="signup-form-panel">
<h1>Create your account</h1>
<p class="subtitle">Start with a personal portfolio. No credit card required.</p>
${summaryHtml}
<div id="tos-alert" class="auth-alert" role="alert" aria-live="assertive"${alertHidden}>Please agree to the Terms of Service and Privacy Policy to continue.</div>
<div id="signup-error" class="auth-alert" role="alert" tabindex="-1" hidden></div>
<form method="post" action="/signup">
${hiddenInputs}
<label class="${tosLabelClass}" id="tos-row">
<input type="checkbox" id="tos-checkbox" name="tos_accepted" value="1" required${tosAriaDescribedBy}${tosAriaInvalid}>
<span>I agree to the <a href="${escapeHtml(configuration.tosUrl)}" target="_blank" rel="noopener noreferrer">Terms of Service</a> and <a href="${escapeHtml(configuration.privacyUrl)}" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</span>
</label>
${turnstileHtml}
${socialButtons}
${providerDivider}
${magicLinkSection}
</form>
${divider}
<footer class="signup-sign-in">
<p class="muted">Already have an account?</p>
<a href="/api/v1/auth/login?return_to=%2Fui%2F" class="btn btn-secondary">Sign in</a>
</footer>
</section>
<section id="signup-inbox-panel" hidden>
${ENVELOPE_ICON}
<h1 id="signup-inbox-title" tabindex="-1">Check your inbox</h1>
<p>Look for your sign-in link at <strong id="signup-inbox-email"></strong>.</p>
<div class="auth-note">The link expires in <strong>15 minutes</strong>. Open it promptly in this browser. If it doesn’t arrive within a minute, check Spam or Promotions.</div>
<div class="auth-actions"><button type="button" class="btn btn-secondary" id="signup-change-email">Use a different email</button></div>
</section>`;
  const script = `<script nonce="${scriptNonce}" src="/signup/form.js" defer></script>`;
  return renderAuthPage('Create your DollhouseMCP account', body, {
    styleNonce,
    styles: SIGNUP_STYLES,
    head: turnstileScript,
    script,
  });
}

const SIGNUP_STYLES = `
  .summary {
    margin: 1rem 0 0;
    padding: .6rem .8rem;
    border-inline-start: 3px solid var(--signal);
    border-radius: .35rem;
    background: var(--surface-1);
    font-size: var(--step--1);
  }
  .summary p { margin: .1rem 0; }
  .auth-panel .consent {
    display: flex;
    align-items: flex-start;
    gap: .65rem;
    padding: .75rem .8rem;
    margin-bottom: 1.1rem;
    border: 1px solid var(--line);
    border-radius: .6rem;
    background: var(--surface-2);
    font-weight: 600;
  }
  .consent input { flex: none; width: 1rem; height: 1rem; margin: .15rem 0 0; }
  .auth-panel .tos-error { border-color: var(--alert-text); background: var(--alert-bg); color: var(--alert-text); }
  .tos-error input { outline: 2px solid var(--alert-text); outline-offset: 2px; }
  .tos-error input:focus-visible { outline: 3px solid var(--signal-2); outline-offset: 3px; }
  .auth-panel button + button { margin-top: .75rem; }
  .turnstile-wrap { margin-bottom: 1rem; }
  .divider { display: flex; align-items: center; gap: .75rem; margin: .8rem 0; color: var(--ink-500); font-size: .8rem; }
  .divider::before, .divider::after { content: ''; flex: 1; height: 1px; background: var(--line); }
  .signup-sign-in p { margin: 0 0 .5rem; text-align: center; }
  #signup-inbox-title:focus { outline: none; }
  @media (prefers-reduced-motion: no-preference) {
    #signup-inbox-panel:not([hidden]) { animation: inbox-enter 180ms ease-out; }
    @keyframes inbox-enter { from { opacity: 0; transform: translateY(.25rem); } }
  }
`;
