import { z } from 'zod';
import { COMPANION_SOURCES } from '../../../constants/companionSources.js';

// Buffer's decoder also accepts padding, alternate alphabets and nonzero pad bits.
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/u).refine(value => {
  const raw = Buffer.from(value, 'base64url');
  return raw.length === 32 && raw.some(byte => byte !== 0) && raw.toString('base64url') === value;
});

const keyReference = {
  alg: z.literal('x25519-hkdf-sha256-aes256gcm-v1'),
  key_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/u),
};

export const pushEncryptionKey = z.strictObject({ ...keyReference, public_key: publicKey });
export type PushEncryptionKey = z.infer<typeof pushEncryptionKey>;

const envelopeFields = {
  ...keyReference,
  epk: publicKey,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/u),
  ct: z.string().min(22).max(2800).regex(/^[A-Za-z0-9_-]+$/u)
    .refine(value => Buffer.from(value, 'base64url').toString('base64url') === value),
};

const encryptedPayload = z.strictObject({ ...envelopeFields, device_id: z.uuid().toLowerCase() });

export const companionSource = z.enum(COMPANION_SOURCES);
export const encryptedReplyEnvelope = z.strictObject({
  ...envelopeFields,
  reply_id: z.uuid().toLowerCase(),
  source: companionSource,
});
export type EncryptedReplyEnvelope = z.infer<typeof encryptedReplyEnvelope>;

export const encryptedPayloads = z.array(encryptedPayload).min(1).max(20)
  .refine(items => new Set(items.map(item => item.device_id)).size === items.length);
export type EncryptedPayload = z.infer<typeof encryptedPayload>;

export function matchesPushKey(payload: EncryptedPayload, key: PushEncryptionKey | undefined): boolean {
  return key?.key_id === payload.key_id && key.alg === payload.alg;
}
