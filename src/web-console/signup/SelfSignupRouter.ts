import { randomBytes } from 'node:crypto';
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
const GITHUB_OAUTH_ORIGIN = 'https://github.com';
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
  const formActionSources = providers.includes('github')
    ? `'self' ${GITHUB_OAUTH_ORIGIN}`
    : "'self'";
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    `form-action ${formActionSources}`,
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
  res.status(status).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign up — DollhouseMCP</title>
<style nonce="${styleNonce}">body{margin:0;font-family:system-ui,sans-serif;background:#f7f7f4;color:#181816;padding:clamp(1rem,5vw,3rem)}main{max-width:460px;margin:8vh auto;padding:32px;background:white;border:1px solid #d8d6cc;border-radius:10px}h1{margin-top:0;font-size:1.5rem}a{color:#185c37}</style>
</head><body><main><h1>Unable to continue</h1><p>${safeMessage}</p><p><a href="/signup">Return to sign up</a></p></main></body></html>`);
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
  const hasGithub = configuration.providers.includes('github');
  const hasMagicLink = configuration.providers.includes('magic-link');

  const hiddenInputs = renderHiddenInputs(csrfToken, params);
  const summaryHtml = renderSignupSummary(params);

  const turnstileHtml = configuration.turnstile.siteKey
    ? `<div class="turnstile-wrap"><div class="cf-turnstile" data-sitekey="${escapeHtml(configuration.turnstile.siteKey)}" data-action="${DEFAULT_TURNSTILE_ACTION}"></div></div>`
    : '';
  const turnstileScript = configuration.turnstile.siteKey
    ? `<script src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>`
    : '';

  const githubButton = hasGithub
    ? `<button type="submit" name="provider" value="github" class="btn btn-primary" formnovalidate>Continue with GitHub</button>`
    : '';

  const magicLinkSection = hasMagicLink
    ? `<div class="email-group">
<label for="signup-email">Email address</label>
<input id="signup-email" type="email" name="email" autocomplete="email" placeholder="you@example.com">
<button type="submit" name="provider" value="magic-link" class="btn btn-secondary">Continue with email link</button>
</div>`
    : '';

  const divider = hasGithub && hasMagicLink ? '<div class="divider"><span>or</span></div>' : '';

  const hasTosError = inlineError === 'tos_consent_required';
  const alertHidden = hasTosError ? '' : ' hidden';
  const tosLabelClass = hasTosError ? 'consent tos-error' : 'consent';
  const tosAriaInvalid = hasTosError ? ' aria-invalid="true"' : '';
  const tosAriaDescribedBy = hasTosError ? ' aria-describedby="tos-alert"' : '';

  const scriptContent = '(function(){'
    + 'var f=document.querySelector(\'form[action="/signup"]\');'
    + 'var row=document.getElementById(\'tos-row\');'
    + 'var cb=document.getElementById(\'tos-checkbox\');'
    + 'var ae=document.getElementById(\'tos-alert\');'
    + 'var em=document.getElementById(\'signup-email\');'
    + 'if(!f||!row||!cb||!ae)return;'
    + 'f.noValidate=true;'
    + 'f.addEventListener(\'submit\',function(e){'
    + 'if(!cb.checked){e.preventDefault();ae.hidden=false;'
    + 'row.classList.add(\'tos-error\');cb.setAttribute(\'aria-invalid\',\'true\');'
    + 'cb.setAttribute(\'aria-describedby\',\'tos-alert\');'
    + 'cb.focus();row.scrollIntoView({behavior:\'smooth\',block:\'nearest\'});return;}'
    + 'var s=e.submitter;'
    + 'if(em&&s&&s.value===\'magic-link\'){'
    + 'em.required=true;var ok=em.reportValidity();em.required=false;'
    + 'if(!ok){e.preventDefault();}}});'
    + 'cb.addEventListener(\'change\',function(){'
    + 'if(cb.checked){ae.hidden=true;row.classList.remove(\'tos-error\');'
    + 'cb.removeAttribute(\'aria-invalid\');cb.removeAttribute(\'aria-describedby\');}});'
    + '})()';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Create your DollhouseMCP account</title>
${turnstileScript}
<style nonce="${styleNonce}">
:root{font-family:system-ui,-apple-system,sans-serif;color:#181816;background:#f7f7f4;line-height:1.5}
*{box-sizing:border-box}
body{margin:0;padding:clamp(1rem,4vw,2.5rem)}
main{max-width:460px;margin:4vh auto;padding:32px;background:#fff;border:1px solid #d8d6cc;border-radius:10px}
h1{margin:0 0 8px;font-size:1.6rem;line-height:1.2}
.subtitle{margin:0 0 20px;color:#52524e;font-size:.95rem}
.summary{background:#f3f6f4;border-left:3px solid #185c37;padding:10px 14px;margin-bottom:18px;font-size:.9rem}
.summary p{margin:4px 0}
#tos-alert{background:#fef2f2;border:1px solid #fca5a5;border-radius:6px;padding:10px 14px;color:#991b1b;font-size:.9rem;margin-bottom:12px}
.consent{display:flex;gap:10px;align-items:flex-start;margin:16px 0;font-size:.9rem}
.consent input{margin-top:4px;width:auto}
.tos-error{background:#fff5f5;border:2px solid #e53e3e;border-radius:6px;padding:8px}
.tos-error input[type=checkbox]{outline:2px solid #e53e3e;outline-offset:2px}
.turnstile-wrap{margin:16px 0}
.btn{display:block;width:100%;padding:12px 16px;border-radius:6px;font:inherit;font-weight:650;cursor:pointer;border:1px solid transparent}
.btn-primary{background:#185c37;color:#fff}
.btn-secondary{background:#fff;color:#181816;border-color:#b8b6ad;margin-top:10px}
.divider{display:flex;align-items:center;gap:10px;margin:18px 0;color:#6c6c66;font-size:.85rem}
.divider::before,.divider::after{content:'';flex:1;height:1px;background:#e2e0d8}
.email-group label{display:block;font-size:.9rem;font-weight:600;margin-bottom:4px}
.email-group input{display:block;width:100%;padding:10px 12px;border:1px solid #c6c4bc;border-radius:6px;font:inherit}
footer{margin-top:20px;font-size:.85rem;color:#52524e}
a{color:#185c37}
</style>
</head>
<body>
<main>
<h1>Create your DollhouseMCP account</h1>
<p class="subtitle">Start with a personal portfolio and no credit card required.</p>
${summaryHtml}
<div id="tos-alert" role="alert" aria-live="assertive"${alertHidden}>Please agree to the Terms of Service and Privacy Policy to continue.</div>
<form method="post" action="/signup">
${hiddenInputs}
<label class="${tosLabelClass}" id="tos-row">
<input type="checkbox" id="tos-checkbox" name="tos_accepted" value="1" required${tosAriaDescribedBy}${tosAriaInvalid}>
<span>I agree to the <a href="${escapeHtml(configuration.tosUrl)}" target="_blank" rel="noopener noreferrer">Terms of Service</a> and <a href="${escapeHtml(configuration.privacyUrl)}" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</span>
</label>
${turnstileHtml}
${githubButton}
${divider}
${magicLinkSection}
</form>
<footer>Already have an account? <a href="/api/v1/auth/login?return_to=%2Fui%2F">Sign in</a>.</footer>
</main>
<script nonce="${scriptNonce}">${scriptContent}</script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]!);
}
