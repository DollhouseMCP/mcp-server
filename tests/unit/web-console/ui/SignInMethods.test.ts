import { describe, expect, it } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { renderSignInMethods } from '../../../../src/web-console/ui/sign-in-methods.js';

describe('Security sign-in methods', () => {
  const payload = '"><img src=x onerror=alert(1)>';
  const login = { label: 'GitHub', name: payload, sub: 'github_42', active: true, current: true };
  const methods = [{ id: 'future', label: payload, email: false }];

  it('escapes labels and names and keeps the last working login even with an unavailable alternative', () => {
    const html = renderSignInMethods({ methods, logins: [login, { ...login, active: false, current: false }] });
    const { document } = new JSDOM(html).window;
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('option')?.textContent).toBe(payload);
    expect(document.querySelector('li')?.textContent).toContain(payload);
    expect(document.querySelector('[data-unlink="0"]')?.hasAttribute('disabled')).toBe(true);
    expect(document.getElementById('keep-login')?.textContent).toContain('at least one working sign-in method');
    expect(document.querySelector('[data-unlink="1"]')?.hasAttribute('disabled')).toBe(false);
  });

  it('allows removal of either working login when two are available', () => {
    const html = renderSignInMethods({ methods, logins: [login, { ...login, label: 'Google' }] });
    const { document } = new JSDOM(html).window;
    expect(document.querySelectorAll('[data-unlink]:enabled')).toHaveLength(2);
    expect(document.querySelector('form button[type=submit]')?.textContent).toBe('Link method');
  });
});
