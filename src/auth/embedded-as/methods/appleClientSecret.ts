import { readFile } from 'node:fs/promises';
import { importPKCS8, SignJWT } from 'jose';
import type { Env } from '../../../config/env.js';
import { APPLE_ISSUER } from './appleOidc.js';
import { sha256 } from './oidcSocialClient.js';

const LIFETIME_SECONDS = 600;
const REFRESH_SECONDS = 60;

type AppleEnvironment = Pick<Env,
  'DOLLHOUSE_AUTH_APPLE_CLIENT_ID' | 'DOLLHOUSE_AUTH_APPLE_TEAM_ID' | 'DOLLHOUSE_AUTH_APPLE_KEY_ID'
  | 'DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY' | 'DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE'>;

async function loadSigningKey(read: () => Promise<string>) {
  try {
    const pem = (await read()).trim();
    if (!pem.startsWith('-----BEGIN PRIVATE KEY-----') || !pem.endsWith('-----END PRIVATE KEY-----')) {
      throw new Error('Invalid PEM envelope');
    }
    return { digest: sha256(pem), key: await importPKCS8(pem, 'ES256') };
  } catch {
    // Never propagate filesystem paths, OS diagnostics or key parser errors.
    throw new Error('Apple sign-in requires a readable PKCS#8 P-256 private key');
  }
}

/** Validate before startup. Re-read mounted secrets on every exchange, including cache hits. */
export async function appleCredentials(env: AppleEnvironment) {
  const { DOLLHOUSE_AUTH_APPLE_CLIENT_ID: clientId, DOLLHOUSE_AUTH_APPLE_TEAM_ID: teamId,
    DOLLHOUSE_AUTH_APPLE_KEY_ID: keyId, DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY: inline,
    DOLLHOUSE_AUTH_APPLE_PRIVATE_KEY_FILE: file } = env;
  if (!clientId || !teamId || !keyId || Boolean(file) === Boolean(inline)) {
    throw new Error('Apple sign-in requires DOLLHOUSE_AUTH_APPLE_CLIENT_ID, TEAM_ID, KEY_ID and exactly one private key source.');
  }
  const read = file ? () => readFile(file, 'utf8') : () => Promise.resolve(inline ?? '');
  const initial = await loadSigningKey(read);
  let cached: { digest: string; token: string; issued: number } | undefined;

  const clientSecret = async (): Promise<string> => {
    try {
      const { key, digest } = file ? await loadSigningKey(read) : initial;
      const now = Math.floor(Date.now() / 1000);
      if (cached?.digest === digest && now >= cached.issued
        && now < cached.issued + LIFETIME_SECONDS - REFRESH_SECONDS) return cached.token;
      const token = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: keyId })
        .setIssuer(teamId).setAudience(APPLE_ISSUER).setSubject(clientId)
        .setIssuedAt(now).setExpirationTime(now + LIFETIME_SECONDS).sign(key);
      cached = { digest, token, issued: now };
      return token;
    } catch {
      throw new Error('Apple client authentication unavailable');
    }
  };

  return { clientId, clientSecret, modeIdentity: JSON.stringify([clientId, teamId, keyId]) };
}
