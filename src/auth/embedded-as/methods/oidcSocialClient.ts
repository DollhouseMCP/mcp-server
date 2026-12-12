import { createHash } from 'node:crypto';
import { createRemoteJWKSet, customFetch, exportJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';
import { readBoundedResponseText } from '../../../web-console/modules/integrations/BoundedResponseReader.js';
import { assertSafePublicBaseUrl, joinUrl } from '../../oauth/url.js';
import { constantTimeEquals } from '../signupIntentStore.js';
import type { VerifiedSocialProfile } from './socialAccount.js';

export const OIDC_FLOW_SECONDS = 600;

/** Trusted application configuration. Never discover endpoints from a callback or token. */
interface OidcMetadata {
  readonly displayName: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly algorithms: readonly ('RS256' | 'ES256' | 'PS256')[];
  readonly scopes: readonly string[];
  readonly displayNameFromClaims: (claims: JWTPayload) => string | undefined;
}

export type OidcSocialProvider = OidcMetadata & (
  | { readonly id: 'google'; readonly issuers: readonly string[] }
  | {
    readonly id: 'microsoft';
    readonly tenant: string;
    acceptsCallbackIssuer(issuer: string): boolean;
    validateIssuer(claims: JWTPayload, keyIssuer: unknown): boolean;
  }
);

export interface OidcSocialCredentials {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
}

type VerifiedOidcIdentity = Exclude<VerifiedSocialProfile, { provider: 'github' }>;

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

async function readResponse(response: Response, limit: number): Promise<string> {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new Error('OIDC provider request failed');
  }
  return readBoundedResponseText(response, limit);
}

/** A single remote resolver per method provides key caching, rotation and reload cooldown. */
export class OidcSocialClient {
  readonly callbackPath: string;
  private readonly redirectUri: string;
  private readonly keys: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    private readonly provider: OidcSocialProvider,
    private readonly credentials: OidcSocialCredentials,
  ) {
    this.callbackPath = `/auth/social/${provider.id}/callback`;
    this.redirectUri = joinUrl(assertSafePublicBaseUrl(credentials.baseUrl), this.callbackPath);
    this.keys = createRemoteJWKSet(new URL(provider.jwksUri), {
      timeoutDuration: 5000,
      [customFetch]: async (url, options) => {
        const response = await fetch(url, { ...options, redirect: 'error' });
        return new Response(await readResponse(response, 256 * 1024));
      },
    });
  }

  authorizationUrl(state: string, nonce: string, verifier: string): string {
    const url = new URL(this.provider.authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.credentials.clientId,
      redirect_uri: this.redirectUri,
      scope: this.provider.scopes.join(' '),
      state, nonce,
      code_challenge: sha256(verifier),
      code_challenge_method: 'S256',
    }).toString();
    return url.href;
  }

  private acceptsCallbackIssuer(issuer: string): boolean {
    return this.provider.id === 'google'
      ? this.provider.issuers.includes(issuer)
      : this.provider.acceptsCallbackIssuer(issuer);
  }

  /** Neither tokens, arbitrary profile fields nor provider exceptions cross this boundary. */
  async exchange(code: string, verifier: string, nonce: string, issuer?: string): Promise<VerifiedOidcIdentity | null> {
    if (issuer !== undefined && !this.acceptsCallbackIssuer(issuer)) return null;
    try {
      const response = await fetch(this.provider.tokenEndpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: this.credentials.clientId,
          client_secret: this.credentials.clientSecret,
          redirect_uri: this.redirectUri,
          code_verifier: verifier,
          code,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = JSON.parse(await readResponse(response, 64 * 1024));
      if (!body || typeof body !== 'object' || 'error' in body
        || !('id_token' in body) || typeof body.id_token !== 'string') return null;
      return await this.verifyIdentity(body.id_token, nonce, issuer);
    } catch {
      return null;
    }
  }

  private async verifyIdentity(token: string, nonce: string, issuer?: string): Promise<VerifiedOidcIdentity | null> {
    const { clientId } = this.credentials;
    const { provider } = this;
    const requiredClaims = ['sub', 'exp', 'iat', 'nonce'];
    const checks = provider.id === 'google'
      ? { issuer: [...provider.issuers], requiredClaims: [...requiredClaims, 'email', 'email_verified'] }
      : { requiredClaims: [...requiredClaims, 'iss', 'tid', 'nbf'] };
    const { payload, protectedHeader, key } = await jwtVerify(token, this.keys, {
      ...checks,
      algorithms: [...provider.algorithms],
      audience: clientId,
      maxTokenAge: OIDC_FLOW_SECONDS,
      clockTolerance: 30,
    });
    if (!validTokenClaims(payload, clientId, nonce)) return null;
    const { sub, email } = payload;
    if (typeof sub !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sub)) return null;
    const displayName = provider.displayNameFromClaims(payload);
    if (provider.id === 'microsoft') {
      if (issuer !== undefined && issuer !== payload.iss) return null;
      const keyIssuer = this.signingKeyIssuer(protectedHeader.kid, await exportJWK(key));
      if (!provider.validateIssuer(payload, keyIssuer)) return null;
      // OIDC subjects are issuer-local. Encode the complete pair within the
      // 64-character user ID limit. No Microsoft claim proves mailbox control.
      return { provider: provider.id, externalSub: sha256(`${payload.iss}\0${sub}`), displayName };
    }
    if (payload.email_verified !== true || typeof email !== 'string' || email.length > 254
      || !/^[^\s@\p{Cc}\p{Cf}]+@[^\s@\p{Cc}\p{Cf}]+$/u.test(email)) return null;
    if (provider.id.length + 1 + sub.length > 64) return null;
    return { provider: provider.id, externalSub: sub, email, displayName };
  }

  /** Bind issuer metadata to the RSA key actually used, even if the JWKS rotated during verification. */
  private signingKeyIssuer(kid: string | undefined, verified: JWK): unknown {
    if (typeof kid !== 'string' || !kid) return undefined;
    const matches = this.keys.jwks()?.keys.filter(jwk => jwk.kid === kid);
    if (matches?.length !== 1) return undefined;
    const [jwk] = matches;
    if (jwk.kty !== 'RSA' || jwk.n !== verified.n || jwk.e !== verified.e) return undefined;
    return 'issuer' in jwk ? jwk.issuer : undefined;
  }
}

function validTokenClaims(payload: JWTPayload, clientId: string, nonce: string): boolean {
  // jose tolerates clock skew for nbf and iat. Never extend expiry or
  // accept a token also addressed to an untrusted client.
  const { exp, iat, aud, azp } = payload;
  if (!exp || !Number.isFinite(exp) || exp <= Date.now() / 1000 || !iat || iat >= exp) return false;
  if (Array.isArray(aud) && aud.length !== 1) return false;
  if (azp !== undefined && azp !== clientId) return false;
  return typeof payload.nonce === 'string' && constantTimeEquals(payload.nonce, nonce);
}
