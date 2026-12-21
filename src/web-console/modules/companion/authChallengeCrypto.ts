import { createHash, createPublicKey, randomInt, timingSafeEqual, verify } from 'node:crypto';
import { z } from 'zod';

export const signingKeyId = z.string().regex(/^[A-Za-z0-9._-]{8,128}$/u);
export const challengeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u);

function canonicalBytes(value: string, length: number): boolean {
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value;
}

const coordinate = z.string().length(43).refine(value => canonicalBytes(value, 32));
const publicJwk = z.strictObject({
  kty: z.literal('EC'), crv: z.literal('P-256'), x: coordinate, y: coordinate,
});
export type DevicePublicKey = z.infer<typeof publicJwk>;

function importKey(key: DevicePublicKey) {
  try {
    return createPublicKey({ key, format: 'jwk' });
  } catch {
    return null;
  }
}

export const signingPublicKey = publicJwk.refine(key => importKey(key) !== null);

export function pollDigest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function matchesNumber(expected: string | null, choice?: string): boolean {
  return !!expected && !!choice && /^[0-9]{2}$/u.test(expected) && /^[0-9]{2}$/u.test(choice)
    && timingSafeEqual(Buffer.from(expected), Buffer.from(choice));
}

export function numberMatch() {
  const choices = new Set<string>();
  while (choices.size < 3) choices.add(randomInt(100).toString().padStart(2, '0'));
  // Selecting the answer uniformly after sampling random, ordered choices hides its position.
  const numberChoices = [...choices];
  return { numberChoices, expectedNumber: numberChoices[randomInt(3)] };
}

export function verifyDecision(
  storedKey: unknown,
  challenge: { challengeId: string; origin: string; expiresAt: Date },
  decision: { action: 'approve' | 'deny'; signature: string; number_choice?: string },
): boolean {
  if (challenge.expiresAt.getTime() <= Date.now() || decision.signature.length !== 86
    || !canonicalBytes(decision.signature, 64)) return false;
  const jwk = publicJwk.safeParse(storedKey);
  const key = jwk.success && importKey(jwk.data);
  if (!key) return false;
  const message = ['dollhouse-auth-v1', challenge.challengeId, challenge.origin, decision.action,
    challenge.expiresAt.toISOString(), decision.number_choice ?? ''].join('\n');
  return verify('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(decision.signature, 'base64url'));
}
