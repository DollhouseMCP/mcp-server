import { expect } from '@jest/globals';

/** Check the rendered template together with the policy that permits its styles. */
export function expectHostedAuthPage(response: Response, html: string, callbackSource?: string): void {
  expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
  expect(html).toContain('@media (prefers-color-scheme: dark)');
  expect(html).toContain('env(safe-area-inset-left');
  expect(html).toContain('overflow-wrap: anywhere');
  expect(html).toMatch(/\.auth-panel input:not\([^)]+\)\s*\{[^}]*min-height: 44px;[^}]*font-size: 16px;/);
  expect(html).toMatch(/\.btn, \.auth-panel button\s*\{[^}]*min-height: 44px;/);

  const csp = response.headers.get('content-security-policy') ?? '';
  expect(csp).toContain(callbackSource ? `form-action 'self' ${callbackSource};` : "form-action 'self';");
  expect(csp).toContain("script-src 'none'");
  expect(csp).not.toContain('unsafe-inline');
  const nonce = /style-src 'self' 'nonce-([^']+)'/.exec(csp)?.[1];
  expect(nonce).toBeTruthy();
  expect(html.match(/<style\b[^>]*>/g)).toEqual([`<style nonce="${nonce}">`]);
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('cache-control')).toBe('no-store');
}
