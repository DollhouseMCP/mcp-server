import { randomBytes } from 'node:crypto';
import express, { type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { IAuthStorageLayer } from '../storage/IAuthStorageLayer.js';
import { sha256 } from './oidcSocialClient.js';

const CONTINUATION_MODEL = 'SocialOidcContinuation';
const parseForm = express.urlencoded({ extended: false, limit: 8192, parameterLimit: 6, inflate: false });
const randomToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const authorizationCode = z.string().min(1).max(2048).regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const form = z.object({
  state: randomToken, code: authorizationCode, user: z.string().optional(), iss: z.string().optional(),
}).strict();
const continuation = z.object({
  key: randomToken, code: authorizationCode, displayName: z.string().optional(),
}).strict();

export function validAuthorizationCode(value: unknown): value is string {
  return authorizationCode.safeParse(value).success;
}

export const parseOidcForm: RequestHandler = (req, res, next) => {
  if (!req.is('application/x-www-form-urlencoded')) {
    res.sendStatus(415);
    return;
  }
  parseForm(req, res, (error?: { status?: number }) => {
    // Never forward the body parser's error (which can contain the raw body).
    if (error) res.sendStatus(error.status === 413 ? 413 : 400);
    else next();
  });
};

export function readOidcForm(req: Request, issuer: string, parseName: (user: string) => string | undefined) {
  const origin = req.get('Origin');
  if (origin && origin !== issuer) return null;
  const parsed = form.safeParse(req.body);
  if (!parsed.success) return null;
  const { state, code, user, iss } = parsed.data;
  if (iss !== undefined && iss !== issuer) return null;
  try {
    return { state, code, displayName: user === undefined ? undefined : parseName(user) };
  } catch {
    return null;
  }
}

/**
 * The cross-site POST has no Lax cookies. Send only a random handle through
 * the top-level GET. Neither this handle nor the POST authorizes exchange:
 * the original signed interaction, live state and single-use CAS still apply.
 */
export async function redirectToContinuation(
  res: Response, storage: IAuthStorageLayer, path: string, data: z.infer<typeof continuation>,
): Promise<void> {
  const ticket = randomBytes(32).toString('base64url');
  await storage.genericSet(CONTINUATION_MODEL, sha256(ticket), data, 60);
  res.redirect(303, `${path}?ticket=${ticket}`);
}

export async function readContinuation(storage: IAuthStorageLayer, ticket: unknown) {
  const parsed = randomToken.safeParse(ticket);
  if (!parsed.success) return null;
  const id = sha256(parsed.data);
  const result = continuation.safeParse(await storage.genericGet(CONTINUATION_MODEL, id));
  if (!result.success) return null;
  return { ...result.data, destroy: () => storage.genericDestroy(CONTINUATION_MODEL, id) };
}
