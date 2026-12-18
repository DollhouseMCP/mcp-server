import { validConnectClient, connectClientFromSearch } from '../ui/connect-intent.js';
import { DEFAULT_CONSOLE_RETURN_PATH, isSafeConsoleReturnPath, normalizeConsoleReturnPath } from '../platform/ConsoleReturnPaths.js';

export const CONNECT_CLIENT_COOKIE = '__Host-dh_connect_client';
/** Bounded, non-authoritative signup hint: no credential or account identity. */
export function connectClientCookie(client: string | null): string {
  const value = validConnectClient(client);
  return `${CONNECT_CLIENT_COOKIE}=${value ?? ''}; Path=/; Max-Age=${value ? 600 : 0}; Secure; HttpOnly; SameSite=Lax`;
}
export function readConnectClientCookie(header: string | undefined): string | null {
  const values = (header ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(CONNECT_CLIENT_COOKIE + '='));
  return values.length === 1 ? validConnectClient(values[0].slice(CONNECT_CLIENT_COOKIE.length + 1)) : null;
}
/** A validated UI selector can never replace a destination origin or callback URI. */
export function normalizeConnectReturnPath(value: unknown, client?: unknown): string {
  const path = normalizeConsoleReturnPath(value);
  // URL parsers discard some ASCII controls before resolving authority. Refuse
  // them before parsing and verify the resulting origin as well.
  if (/[\p{Cc} ]/u.test(path)) return DEFAULT_CONSOLE_RETURN_PATH;
  const url = new URL(path, 'https://console.invalid');
  // The path will be emitted as a relative Location after URL normalization.
  if (url.origin !== 'https://console.invalid' || !isSafeConsoleReturnPath(url.pathname)) {
    return DEFAULT_CONSOLE_RETURN_PATH;
  }
  if (!['/', '/ui', '/ui/', '/ui/index.html'].includes(url.pathname)) {
    if (!url.searchParams.has('client')) return path;
    url.searchParams.delete('client');
    return url.pathname + url.search + url.hash;
  }
  const selected = client === undefined ? connectClientFromSearch(url.search) : validConnectClient(client);
  if (!url.searchParams.has('client') && !selected) return path;
  url.searchParams.delete('client');
  if (selected) { url.pathname = '/ui'; url.searchParams.set('tab', 'connect'); url.searchParams.set('client', selected); }
  return url.pathname + url.search + url.hash;
}
