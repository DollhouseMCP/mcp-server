import { randomBytes } from 'node:crypto';
import { validateKeyId } from '../../config/databaseSecretKeys.js';
import {
  AeadSecretEncryptionService, type AeadSecretKey, type SecretEncryptionContext,
} from '../../web-console/security/SecretEncryption.js';

export interface SecretIdentity {
  table: 'auth_signing_keys' | 'audit_hmac_keys' | 'companion_push_devices';
  kind: 'jwks' | 'cookie' | 'invite' | 'audit' | 'allowlist-deny' | 'apns';
  kid: string;
}

const FORMAT = 2;
const INNER_ID = 'dek';
const RECORD_OVERHEAD = 3 + 12 + 16; // AEAD header, nonce and tag
const MAX_BYTES = 64 * 1024;
const MAX_ENCODED = Math.ceil((MAX_BYTES + 512) / 3) * 4;

function context(identity: SecretIdentity, version: string, purpose: 'data' | 'wrap'): SecretEncryptionContext {
  const { table, kind, kid } = identity;
  if (!kid || kid.length > 255) throw new Error('Invalid database secret identity');
  return {
    secretClass: `database-secret-${purpose}`,
    ownerId: JSON.stringify([table, kind, kid, FORMAT, version]),
  };
}

// version | uint16be wrapped length | wrapped DEK record | data record
function parse(encoded: string) {
  if (typeof encoded !== 'string' || encoded.length > MAX_ENCODED) throw new Error('Invalid envelope size');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || bytes.length < 3 || bytes[0] !== FORMAT) {
    throw new Error('Invalid database secret envelope');
  }
  const end = 3 + bytes.readUInt16BE(1);
  const wrap = bytes.subarray(3, end);
  const data = bytes.subarray(end);
  if (wrap.length !== RECORD_OVERHEAD + wrap[2] + 32) throw new Error('Invalid wrapped key record');
  const version = wrap.subarray(3, 3 + wrap[2]).toString('utf8');
  validateKeyId(version);
  const size = data.length - RECORD_OVERHEAD - INNER_ID.length;
  if (size < 1 || size > MAX_BYTES || data[2] !== INNER_ID.length) throw new Error('Invalid data record');
  return { wrap, data, version };
}

export class DatabaseSecretEnvelope {
  private readonly service: AeadSecretEncryptionService;
  private readonly version: string;

  constructor(active: AeadSecretKey, retired: readonly AeadSecretKey[] = []) {
    const ids = new Set<string>();
    for (const { keyId } of [active, ...retired]) {
      validateKeyId(keyId);
      if (ids.has(keyId)) throw new Error('Duplicate database wrapping key ID');
      ids.add(keyId);
    }
    this.version = active.keyId;
    this.service = new AeadSecretEncryptionService(active, retired);
  }

  seal(identity: SecretIdentity, bytes: Buffer): string {
    if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('Invalid database secret size');
    const dek = randomBytes(32);
    try {
      const inner = new AeadSecretEncryptionService({ keyId: INNER_ID, key: dek });
      const data = inner.encrypt(bytes, context(identity, this.version, 'data'));
      const wrap = this.service.encrypt(dek, context(identity, this.version, 'wrap'));
      const header = Buffer.alloc(3);
      header[0] = FORMAT;
      header.writeUInt16BE(wrap.length, 1);
      return Buffer.concat([header, wrap, data]).toString('base64');
    } finally {
      dek.fill(0);
    }
  }

  /** Routing hint only. Callers must authenticate the record before skipping a reseal. */
  usesActiveKey(encoded: string): boolean {
    return parse(encoded).version === this.version;
  }

  open(identity: SecretIdentity, encoded: string): Buffer {
    const { wrap, data, version } = parse(encoded);
    const dek = this.service.decrypt(wrap, context(identity, version, 'wrap'));
    try {
      const inner = new AeadSecretEncryptionService({ keyId: INNER_ID, key: dek });
      return inner.decrypt(data, context(identity, version, 'data'));
    } finally {
      dek.fill(0);
    }
  }
}
