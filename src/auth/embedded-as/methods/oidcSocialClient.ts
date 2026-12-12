import { createHash } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from 'jose';
import { readBoundedResponseText } from '../../../web-console/modules/integrations/BoundedResponseReader.js';
import { assertSafePublicBaseUrl, joinUrl } from '../../oauth/url.js';
import { constantTimeEquals } from '../signupIntentStore.js';
import type { SocialProvider } from './socialAccount.js';

export const OIDC_FLOW_SECONDS = 600;

/** Trusted application configuration. Never discover endpoints from a callback or token. */
export interface OidcSocialProvider {
  readonly id: Exclude<SocialProvider, 'github'>;
  readonly displayName: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly issuers: readonly string[];
  readonly algorithms: readonly ('RS256' | 'ES256' | 'PS256')[];
  readonly scopes: readonly string[];
  readonly formPostName?: (user: string) => string | undefined;
  readonly pkce: boolean;
  readonly profileFromClaims: (claims: JWTPayload, sub: string) => VerifiedOidcIdentity | null;
}

export interface OidcSocialCredentials {
  clientId: string;
  clientSecret: string | (() => Promise<string>);
  /** Public provider identifiers whose change invalidates local grants. */
  modeIdentity?: string;
  baseUrl: string;
}

interface VerifiedOidcIdentity {
  externalSub: string;
  email?: string;
  displayName?: string;
}

export function isSocialEmail(email: unknown): email is string {
  return typeof email === 'string' && email.length <= 254
    && /^[^\s@\p{Cc}\p{Cf}]+@[^\s@\p{Cc}\p{Cf}]+$/u.test(email);
}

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
      ...(this.provider.formPostName ? { response_mode: 'form_post' } : {}),
      ...(this.provider.pkce ? { code_challenge: sha256(verifier), code_challenge_method: 'S256' } : {}),
    }).toString();
    return url.href;
  }

  /** Neither tokens, arbitrary profile fields nor provider exceptions cross this boundary. */
  async exchange(code: string, verifier: string, nonce: string): Promise<VerifiedOidcIdentity | null> {
    try {
      const { clientSecret } = this.credentials;
      const response = await fetch(this.provider.tokenEndpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: this.credentials.clientId,
          client_secret: typeof clientSecret === 'string' ? clientSecret : await clientSecret(),
          redirect_uri: this.redirectUri,
          ...(this.provider.pkce ? { code_verifier: verifier } : {}),
          code,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = JSON.parse(await readResponse(response, 64 * 1024));
      if (!body || typeof body !== 'object' || 'error' in body
        || !('id_token' in body) || typeof body.id_token !== 'string') return null;
      return await this.verifyIdentity(body.id_token, nonce);
    } catch {
      return null;
    }
  }

  private async verifyIdentity(token: string, nonce: string): Promise<VerifiedOidcIdentity | null> {
    const { clientId } = this.credentials;
    const { payload } = await jwtVerify(token, this.keys, {
      algorithms: [...this.provider.algorithms],
      issuer: [...this.provider.issuers],
      audience: clientId,
      requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
      maxTokenAge: OIDC_FLOW_SECONDS,
      clockTolerance: this.provider.id === 'apple' ? 0 : 30,
    });
    // jose tolerates clock skew for nbf and iat. Never extend expiry or
    // accept a token also addressed to an untrusted client.
    const { sub, exp, iat, aud, azp } = payload;
    if (!exp || !Number.isFinite(exp) || exp <= Date.now() / 1000 || !iat || iat >= exp) return null;
    if (this.provider.id === 'apple' && aud !== clientId) return null;
    if (Array.isArray(aud) && aud.length !== 1) return null;
    if (azp !== undefined && azp !== clientId) return null;
    if (typeof payload.nonce !== 'string' || !constantTimeEquals(payload.nonce, nonce)) return null;
    // OIDC Core subjects are case-sensitive ASCII strings up to 255 characters.
    if (typeof sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(sub)) return null;
    return this.provider.profileFromClaims(payload, sub);
  }
}
