import { randomBytes, randomUUID } from 'node:crypto';
import type { EncryptedPayload, PushEncryptionKey } from '../../../src/web-console/modules/companion/PushEncryption.js';

export function pushKey(key_id: string = randomUUID()): PushEncryptionKey {
  return { alg: 'x25519-hkdf-sha256-aes256gcm-v1', key_id, public_key: randomBytes(32).toString('base64url') };
}

export function envelope(device_id: string, { key_id, alg }: PushEncryptionKey): EncryptedPayload {
  return { device_id, key_id, alg, epk: randomBytes(32).toString('base64url'),
    nonce: randomBytes(12).toString('base64url'), ct: randomBytes(48).toString('base64url') };
}
