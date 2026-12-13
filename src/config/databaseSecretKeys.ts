/** Pure parsing shared by env validation, providers and the migration CLI. */
export function keyBytes(encoded: string): Buffer {
  if (encoded.length === 44) {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length === 32 && bytes.toString('base64') === encoded) return bytes;
    bytes.fill(0);
  }
  throw new Error('Expected canonical base64 encoding of exactly 32 bytes');
}

export function keyVersion(value: string | number): number {
  if (!/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > 2147483647) {
    throw new Error('Invalid master key version');
  }
  return Number(value);
}

export function validateKeyId(id: string): void {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(id)) throw new Error('Invalid database wrapping key ID');
}

export function retiredKeys(raw?: string): { keyId: string; key: Buffer }[] {
  if (raw === undefined) return [];
  if (raw.length > 16384) throw new Error('Retired key list too large');
  return raw.split(',').map(entry => {
    const split = entry.indexOf('=');
    if (split <= 0) throw new Error('Expected keyId=base64');
    const keyId = entry.slice(0, split).trim();
    validateKeyId(keyId);
    return { keyId, key: keyBytes(entry.slice(split + 1)) };
  });
}

interface KeyConfig {
  DOLLHOUSE_DB_SECRET_KEK?: string;
  DOLLHOUSE_DB_SECRET_KEK_ID?: string;
  DOLLHOUSE_DB_SECRET_KEKS_RETIRED?: string;
  DOLLHOUSE_MASTER_ENCRYPTION_KEY?: string;
  DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION: number;
  DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED?: string;
  DOLLHOUSE_COOKIE_SIGNING_SECRET?: string;
  DOLLHOUSE_INVITE_TOKEN_SECRET?: string;
  DOLLHOUSE_AUDIT_HMAC_SECRET?: string;
  DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEY?: string;
  DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEYS_RETIRED?: string;
}

function checkRing(activeId: string, encoded: string | undefined, retired: string | undefined, numeric: boolean) {
  if (encoded === undefined && retired === undefined) return [];
  if (!encoded) throw new Error('Missing active key');
  validateKeyId(activeId);
  const ids = new Set([activeId]);
  const bytes = [keyBytes(encoded)];
  for (const { keyId, key } of retiredKeys(retired)) {
    if (numeric) keyVersion(keyId);
    if (ids.has(keyId)) throw new Error('Duplicate key ID');
    ids.add(keyId);
    bytes.push(key);
  }
  return bytes;
}

function otherSecrets(config: KeyConfig): Buffer[] {
  const hex = [config.DOLLHOUSE_COOKIE_SIGNING_SECRET, config.DOLLHOUSE_INVITE_TOKEN_SECRET,
    config.DOLLHOUSE_AUDIT_HMAC_SECRET];
  const consoleKeys = (config.DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEYS_RETIRED ?? '')
    .split(',').map(entry => entry.slice(entry.indexOf('=') + 1));
  consoleKeys.push(config.DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEY ?? '');
  return [
    ...hex.map(value => Buffer.from(value ?? '', 'hex')),
    ...consoleKeys.map(value => Buffer.from(value, 'base64')),
  ];
}

export function validDatabaseKeys(config: KeyConfig): boolean {
  const owned: Buffer[] = [];
  try {
    const id = config.DOLLHOUSE_DB_SECRET_KEK_ID;
    if (id !== undefined && !config.DOLLHOUSE_DB_SECRET_KEK) return false;
    const db = checkRing(id ?? '', config.DOLLHOUSE_DB_SECRET_KEK, config.DOLLHOUSE_DB_SECRET_KEKS_RETIRED, false);
    owned.push(...db);
    const master = checkRing(String(config.DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION),
      config.DOLLHOUSE_MASTER_ENCRYPTION_KEY, config.DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED, true);
    owned.push(...master, ...otherSecrets(config));
    return db.every(key => owned.filter(candidate => key.equals(candidate)).length === 1);
  } catch {
    return false;
  } finally {
    for (const key of owned) key.fill(0);
  }
}
