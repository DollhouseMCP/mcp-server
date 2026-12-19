/**
 * Authentication Provider Interface
 *
 * The pluggable contract for credential validation. Implementations
 * validate a bearer token and return identity claims. The provider
 * knows nothing about Express, sessions, or the database — those
 * concerns live in the middleware and session wiring layers.
 *
 * Three implementations ship today (selected via DOLLHOUSE_AUTH_PROVIDER):
 * - `EmbeddedAuthorizationServer` (DOLLHOUSE_AUTH_PROVIDER=embedded):
 *   the §8.1 on-box authorization server. Issues + validates ES256
 *   `at+jwt` access tokens. Multi-method (GitHub, magic-link,
 *   local-password, trivial-consent). The recommended choice for
 *   production deployments.
 * - `OidcAuthProvider` (DOLLHOUSE_AUTH_PROVIDER=oidc): bridge mode that
 *   validates tokens issued by an external OIDC provider against its
 *   JWKS. Use when an upstream IdP already exists.
 * - `LocalDevAuthProvider` (DOLLHOUSE_AUTH_PROVIDER=local): self-signed
 *   ES256 JWTs for solo dev. Generates a keypair on first use.
 *
 * Swapping providers is a config change (DOLLHOUSE_AUTH_PROVIDER env var),
 * not a code change.
 *
 * @module auth/IAuthProvider
 */

/** Claims extracted from a validated credential. */
export interface AuthClaims {
  /** Unique subject identifier (e.g. "todd", a UUID, an OIDC sub claim). */
  sub: string;
  /** Verified token identity used to bind stream credential renewal. */
  credentialBinding?: CredentialBinding;
  /** Human-readable display name, if available. */
  displayName?: string;
  /** Email address, if available. */
  email?: string;
  /** Tenant ID for multi-tenant deployments. null for single-tenant. */
  tenantId?: string | null;
  /** OAuth scopes granted by the token (e.g. `['mcp', 'offline_access']`). */
  scopes?: string[];
  /**
   * Authorization roles assigned to the subject. Sourced from
   * `StoredAccount.roles` and emitted by `extraTokenClaims` as the JWT
   * `roles` claim. Distinct from `scopes` — scopes describe what the
   * token CAN do (OAuth permission), roles describe what the user IS
   * (org-level role assignment). The bootstrap CLI sets `['admin']` on
   * the pre-claimed admin identity (must-fix #22 / spec L923).
   */
  roles?: string[];
  /** Token expiration as Unix epoch seconds, if applicable. */
  exp?: number;
}

/** Result of a credential validation attempt. */
export type AuthResult =
  | { ok: true; claims: AuthClaims }
  | { ok: false; reason: string };

export type AccessTokenScope = 'mcp' | 'companion:mobile';

/** The pluggable authentication provider interface. */
export interface IAuthProvider {
  /** Human-readable provider name for logging (e.g. "local-dev", "auth0"). */
  readonly name: string;

  /**
   * Validate a bearer token extracted from an HTTP request.
   * Returns claims on success or a reason string on failure.
   */
  validate(token: string, requiredScope?: AccessTokenScope): Promise<AuthResult>;

  /**
   * Whether a credential this provider already validated is still good.
   * Long-lived streams call this between requests, because validate() only
   * runs when a request arrives. Providers that cannot revoke before expiry
   * omit it.
   */
  isCredentialActive?(claims: AuthClaims): Promise<boolean>;

  /**
   * Issue a signed token for a subject. Implemented by:
   *   - `LocalDevAuthProvider` for the dev-convenience startup token
   *     printed to stderr at boot.
   *   - `EmbeddedAuthorizationServer` for integration-test convenience:
   *     mints a token bypassing the OAuth flow so transport-layer tests
   *     don't have to drive /authorize + /token. Production code MUST
   *     use the standard flow — tokens minted via `issue()` are not
   *     attached to a Grant and cannot be reached from
   *     `revokeByGrantId`.
   * The OIDC bridge does not issue at all.
   */
  issue?(sub: string, options?: IssueOptions): Promise<string>;
}

/** Options for IAuthProvider.issue(). */
export interface IssueOptions {
  displayName?: string;
  email?: string;
  scopes?: string[];
  /** Token lifetime in seconds. Default: provider-specific. */
  ttlSeconds?: number;
}

/** Refresh-stable identity only: never token jti, iat, or mutable auth_time. */
export interface CredentialBinding {
  issuer?: string;
  clientId?: string;
  authorizedParty?: string;
  grantId?: string;
  sessionId?: string;
}

/** Call only with a signature-verified payload. Preserve both client claims. */
export function credentialBindingFromPayload(payload: Record<string, unknown>): CredentialBinding {
  const claim = (name: string): string | undefined => typeof payload[name] === 'string' && payload[name].length > 0 ? payload[name] : undefined;
  return { issuer: claim('iss'), clientId: claim('client_id'), authorizedParty: claim('azp'), grantId: claim('grant_id'), sessionId: claim('sid') };
}
