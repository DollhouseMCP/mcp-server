export const DEFAULT_TOTP_ISSUER = 'DollhouseMCP';

export interface TotpSite {
  readonly host?: string;
  readonly issuer: string;
}

/** Derive the display name from configuration, never from request headers. */
export function resolveTotpSite(publicBaseUrl?: string, issuerUrl?: string): TotpSite {
  const url = parseSiteUrl(publicBaseUrl) ?? parseSiteUrl(issuerUrl);
  if (!url) return { issuer: DEFAULT_TOTP_ISSUER };

  // Authenticator labels reserve ':' as the issuer/account separator. Spell
  // out the port and escape IPv6 separators within the issuer name.
  const issuerHost = url.hostname.replaceAll(':', '%3A');
  const port = url.port ? ` port ${url.port}` : '';
  return { host: url.host, issuer: `${DEFAULT_TOTP_ISSUER} (${issuerHost}${port})` };
}

function parseSiteUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : undefined;
  } catch {
    return undefined;
  }
}
