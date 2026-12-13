import { keyBytes, keyVersion, retiredKeys } from '../../config/databaseSecretKeys.js';
import type { MasterKey, MasterKeyProvider } from './MasterKeyProvider.js';

export class EnvVarMasterKeyProvider implements MasterKeyProvider {
  private readonly keys = new Map<number, Buffer>();

  constructor(encodedKey: string | undefined, private readonly version = 1, retired?: string) {
    if (!encodedKey) throw new Error('Database storage requires DOLLHOUSE_MASTER_ENCRYPTION_KEY');
    this.keys.set(keyVersion(version), keyBytes(encodedKey));
    for (const { keyId, key } of retiredKeys(retired)) {
      const id = keyVersion(keyId);
      if (this.keys.has(id)) throw new Error('Duplicate master key version');
      this.keys.set(id, key);
    }
  }

  async getCurrentKey(): Promise<MasterKey> {
    return this.getKey(this.version);
  }

  async getKey(version: number): Promise<MasterKey> {
    const key = this.keys.get(version);
    if (!key) throw new Error('Master encryption key version is not available');
    return { key: Buffer.from(key), version };
  }
}
