import type { Request, Response } from 'express';
import type { IAuthMethod } from './IAuthMethod.js';
import { renderAuthPage } from './authPage.js';

/** Methods supply a verified subject, never a user ID. The console owns the binding. */
export interface VerifiedLogin {
  externalSub: string;
  email?: string;
  displayName?: string;
  githubUsername?: string;
  rawProfile?: Record<string, unknown>;
}

export interface AccountLinkCallback {
  state: string;
  method: string;
  cookie: string | undefined;
  /** Called only after the initiating browser has atomically claimed the intent. */
  verify: (verifier: string) => Promise<VerifiedLogin | null>;
}

export interface AccountLinkRegistry {
  readonly methods: readonly IAuthMethod[];
  complete?: (callback: AccountLinkCallback) => Promise<number>;
}

export const LINK_PREFIX = 'link.';
export function isLinkState(value: unknown): value is string {
  return typeof value === 'string' && /^link\.[A-Za-z0-9_-]{43}$/.test(value);
}

/** A linking callback must never fall through to sign-in, even after restart or expiry. */
export async function finishAccountLink(
  registry: AccountLinkRegistry | undefined, req: Request, res: Response,
  state: string, method: string, verify: AccountLinkCallback['verify'],
): Promise<void> {
  const status = await registry?.complete?.({ state, method, cookie: req.headers.cookie, verify }) ?? 400;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const message = status === 200
    ? 'Sign-in method linked.'
    : 'Could not link this sign-in method. Sign in again and retry, or contact support.';
  res.status(status).type('html').send(renderAuthPage('Sign-in methods',
    `<h1>Sign-in methods</h1><p>${message}</p><p><a href="/ui/?security=1">Return to Security</a></p>`));
}
