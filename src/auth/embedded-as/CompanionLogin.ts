import type { Request } from 'express';
import QRCode from 'qrcode';
import type { IConsoleIdentityResolver } from '../../web-console/identity/IConsoleIdentityResolver.js';
import type { AuthChallenges } from '../../web-console/modules/companion/AuthChallenges.js';
import { challengeRequester, reserveQrRequest } from '../../web-console/modules/companion/AuthChallengeRouter.js';
import { secureTransport } from '../../web-console/modules/companion/CompanionAuthMiddleware.js';
import { escapeAuthHtml, renderAuthPage } from './authPage.js';
import { EMBEDDED_AS_CONSOLE_CLIENT_ID } from './ConsoleOAuthClientConstants.js';
import type { AdminStepUpInteractionDeps, OidcInteractionDetails } from './InteractionRouter.js';
import type { IRateLimitStore } from './storage/IRateLimitStore.js';
import { reserveAdminTotpAttempt } from './totp/AdminTotpRateLimit.js';

export interface CompanionLogin {
  readonly challenges: AuthChallenges;
  readonly identity: IConsoleIdentityResolver;
  readonly windows: IRateLimitStore;
  readonly requiresPush?: (userId: string) => Promise<boolean>;
}

// Stored with the one-use AS form token. No decision, account or challenge
// identifier is read from the browser's submission.
type PushStep = {
  kind: 'push';
  accountId: string;
  userId: string;
  challenge: { id: string; number: string } | null;
  fallback: boolean;
};
export type CompanionStep = { kind: 'start' } | { kind: 'qr'; id: string; url: string } | PushStep;
type Approved = { accountId: string; userId: string };
type Outcome = { next: CompanionStep } | Approved | null;

export async function sameCompanionOwner(login: CompanionLogin | undefined, accountId: string, userId: string) {
  const principal = await login?.identity.resolveEnabledPrincipal(accountId);
  return principal?.userId === userId && principal.disabledAt === null;
}

/** Only the optional QR sign-in method depends on the console authorization parameters. */
export function isQrLoginEligible(details: OidcInteractionDetails, origin: string): boolean {
  const { params, prompt } = details;
  return prompt.name === 'login' && params.client_id === EMBEDDED_AS_CONSOLE_CLIENT_ID
    && params.redirect_uri === origin + '/api/v1/auth/callback'
    && params.code_challenge_method === 'S256' && Boolean(params.code_challenge) && Boolean(params.state)
    && !params.acr_values;
}

// A signed QR approval already has an owner verified by the interaction router.
export type PushSubject = { accountId: string; userId?: string };

export async function startPush(req: Request, login: CompanionLogin, subject: PushSubject,
  factors?: AdminStepUpInteractionDeps): Promise<PushStep | undefined> {
  if (!login.requiresPush) return;
  const { accountId } = subject;
  const userId = subject.userId ?? (await login.identity.resolveEnabledPrincipal(accountId))?.userId;
  // New accounts are linked by the BFF callback and have no enrolled devices.
  if (!userId || !await login.requiresPush(userId)) return;
  const fallback = await factors?.totpService.hasActiveFactor(userId) ?? false;
  const { summary, location } = challengeRequester(req);
  // Delivery errors and exhausted rate-store retries must not complete login.
  const sent = secureTransport(req)
    ? await login.challenges.createPushMfaChallenge(userId, summary, location).catch(() => null) : null;
  return { kind: 'push', accountId, userId, fallback,
    challenge: sent ? { id: sent.challenge_id, number: sent.expected_number } : null };
}

async function checkPush(step: PushStep, login: CompanionLogin, code: string | undefined,
  factors?: AdminStepUpInteractionDeps): Promise<Outcome> {
  const { userId, accountId, challenge } = step;
  if (challenge) {
    const { body } = await login.challenges.inspect(userId, challenge.id);
    if (body.status === 'approved') {
      return await login.challenges.consumePushMfaChallenge(userId, challenge.id) ? { userId, accountId } : null;
    }
    if (body.status !== 'pending') return null;
  }
  if (!code) return { next: step };
  if (!step.fallback || !factors || !await sameCompanionOwner(login, accountId, userId)) return null;
  if (!await reserveAdminTotpAttempt(login.windows, 'companion:login-otp', userId)) return null;
  const proof = await factors.totpService.prove(userId, code);
  return proof.ok ? { userId, accountId } : { next: step };
}

export async function advanceCompanionLogin(req: Request, details: OidcInteractionDetails, step: CompanionStep, login: CompanionLogin,
  code: string | undefined, factors?: AdminStepUpInteractionDeps): Promise<Outcome> {
  const { challenges, windows } = login;
  const origin = req.get('Origin');
  if (!secureTransport(req) || (origin && origin !== challenges.origin)) return null;
  if (step.kind === 'push') return checkPush(step, login, code, factors);
  if (!isQrLoginEligible(details, challenges.origin)) return null;
  const { uid } = details;
  if (!await reserveQrRequest(req, windows, step.kind === 'start')) return null;
  if (step.kind === 'start') {
    const { summary, location } = challengeRequester(req);
    const qr = await challenges.createQr(summary, location, uid);
    return { next: { kind: 'qr', id: qr.challenge_id, url: qr.qr_url } };
  }
  const { body, accountId } = await challenges.poll(step.id, { uid });
  if (body.status === 'pending') return { next: step };
  return body.status === 'consumed' && accountId && typeof body.user_id === 'string' ? { accountId, userId: body.user_id } : null;
}

export function companionForm(uid: string, content: string): string {
  return `<form method="post" action="/interaction/${encodeURIComponent(uid)}">
<input type="hidden" name="action" value="companion">
${content}</form>`;
}

export async function renderCompanionStep(uid: string, step: CompanionStep): Promise<string> {
  let content = '';
  if (step.kind === 'qr') {
    const svg = await QRCode.toString(step.url, { type: 'svg' });
    content = `<p>Scan this code in Companion and approve this sign-in within 90 seconds.</p><div class="qr">${svg}</div>`;
  }
  if (step.kind === 'push') {
    content = step.challenge
      ? `<p>Choose this number in Companion within 90 seconds.</p><h2>${escapeAuthHtml(step.challenge.number)}</h2>`
      : '<p>Push verification is unavailable.</p>';
    if (step.fallback) {
      content += '<label for="code">Authenticator or recovery code</label><input id="code" name="code" autocomplete="one-time-code">';
    }
  }
  const form = companionForm(uid, content + '<button type="submit">Continue</button>');
  return renderAuthPage('Verify sign-in', '<h1>Verify sign-in</h1>' + form
    + '<a class="backlink" href="/api/v1/auth/login">Restart sign-in</a>');
}
