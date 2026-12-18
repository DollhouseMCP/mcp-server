import { describe, expect, it } from '@jest/globals';
import { connectClientCookie, CONNECT_CLIENT_COOKIE, normalizeConnectReturnPath, readConnectClientCookie } from '../../../../src/web-console/auth/ConnectIntent.js';
import { defaultConnectionName } from '../../../../src/config/connection-name.js';

describe('allowlisted Connect presentation state', () => {
  it.each(['claude-code', 'cursor', 'vscode', 'claude', 'codex', 'antigravity'])('preserves %s only on a relative Console destination', client => {
    expect(normalizeConnectReturnPath('/ui?client=' + client)).toBe('/ui?tab=connect&client=' + client);
    expect(normalizeConnectReturnPath('https://evil.test', client)).toBe('/ui?tab=connect&client=' + client);
    expect(normalizeConnectReturnPath('/admin/accounts', client)).toBe('/admin/accounts');
    const cookie = connectClientCookie(client); expect(cookie).toContain('Max-Age=600; Secure; HttpOnly; SameSite=Lax');
    expect(readConnectClientCookie(cookie)).toBe(client);
  });
  it.each(['', 'unknown', 'cursor\n', '<script>alert(1)</script>', '//evil.test', ['cursor', 'codex']])('drops invalid/ambiguous hints %j without reflecting them', hint => {
    expect(normalizeConnectReturnPath('/ui', hint)).toBe('/ui');
    expect(normalizeConnectReturnPath('/ui?tab=portfolio&client=' + encodeURIComponent(String(hint)))).toBe('/ui?tab=portfolio');
    expect(connectClientCookie(hint as string)).toContain('Max-Age=0');
  });
  it('rejects duplicate cookies and query selectors and keeps unrelated paths stable', () => {
    expect(readConnectClientCookie(`${CONNECT_CLIENT_COOKIE}=cursor; ${CONNECT_CLIENT_COOKIE}=codex`)).toBeNull();
    expect(normalizeConnectReturnPath('/ui?client=cursor&client=codex')).toBe('/ui');
    expect(normalizeConnectReturnPath('//evil.test')).toBe('/ui/');
    expect(normalizeConnectReturnPath('/\t/evil.test')).toBe('/ui/');
    expect(normalizeConnectReturnPath('/\u0000/evil.test')).toBe('/ui/');
    expect(normalizeConnectReturnPath('/other?client=%3Cscript%3E')).toBe('/other');
    expect(normalizeConnectReturnPath(String.raw`/\evil.test`)).toBe('/ui/');
    expect(normalizeConnectReturnPath('/console')).toBe('/console');
    expect(normalizeConnectReturnPath('/other/..//evil.test?client=cursor')).toBe('/ui/');
    expect(normalizeConnectReturnPath('/ui/?hook_device=ABCD-2345&client=cursor'))
      .toBe('/ui?hook_device=ABCD-2345&tab=connect&client=cursor');
  });
  it.each([undefined, '', 'bad name', 'bad\n', '-bad', '<script>', 'a'.repeat(65)])('uses the GA fallback for invalid operator default %s', input => {
    expect(defaultConnectionName(input)).toBe('dollhouse');
  });
  it('keeps a valid operator override exactly', () => { expect(defaultConnectionName('company-tools_1')).toBe('company-tools_1'); });
});
