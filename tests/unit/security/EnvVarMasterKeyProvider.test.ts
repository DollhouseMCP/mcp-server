import { describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { EnvVarMasterKeyProvider } from '../../../src/security/keys/EnvVarMasterKeyProvider.js';

const active = randomBytes(32).toString('base64');
const retired = randomBytes(32).toString('base64');

describe('OAuth master versions', () => {
  it('keeps retired versions decrypt-only and returns defensive copies', async () => {
    const provider = new EnvVarMasterKeyProvider(active, 7, '2=' + retired);
    (await provider.getKey(2)).key.fill(0);
    expect((await provider.getKey(2)).key.toString('base64')).toBe(retired);
    expect(await provider.getCurrentKey()).toEqual({ key: Buffer.from(active, 'base64'), version: 7 });
    await expect(provider.getKey(1)).rejects.toThrow(/not available/);
  });

  it.each([0, -1, 1.5, 2147483648, Number.NaN])('rejects invalid version %d', version => {
    expect(() => new EnvVarMasterKeyProvider(active, version)).toThrow();
  });

  it.each(['1', '0', '01', '-1', '1.5', '2147483648', '2=wrong,3', ''])('rejects retired entry %#', id => {
    expect(() => new EnvVarMasterKeyProvider(active, 1, id + '=' + retired)).toThrow();
  });

  it('rejects duplicate retired IDs and permissive base64 variants', () => {
    const entry = '2=' + retired;
    expect(() => new EnvVarMasterKeyProvider(active, 1, [entry, entry].join(','))).toThrow(/Duplicate/);
    expect(() => new EnvVarMasterKeyProvider(active.slice(0, -1))).toThrow();
    expect(() => new EnvVarMasterKeyProvider(active + '!')).toThrow();
  });
});
