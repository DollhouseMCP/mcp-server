/**
 * securityHeaders middleware — must-fix #7 + Phase 7 hardening.
 *
 * Pins the headers every embedded-AS response should carry:
 *   - restrictive CSP with style nonces
 *   - X-Frame-Options: DENY
 *   - Cache-Control: no-store
 *   - Referrer-Policy: no-referrer
 *
 * Without these regression tests, a misconfigured router order or a
 * later middleware that overwrites response headers could silently
 * regress all four. The previous implementation only set the first two
 * and was untested.
 */

import { describe, it, expect } from '@jest/globals';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  allowCspFormActionOrigin,
  buildContentSecurityPolicy,
  securityHeaders,
} from '../../../../src/auth/embedded-as/securityHeaders.js';

const STYLE_SRC_NONCE_PATTERN = /style-src 'self' 'nonce-([^']+)'/;

function extractStyleNonce(csp: string): string {
  const match = STYLE_SRC_NONCE_PATTERN.exec(csp);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

async function bootApp(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders());
  app.get('/x', (_req, res) => {
    res.type('html').send('<!doctype html><html><head><style>body{color:#181816}</style></head><body>ok</body></html>');
  });
  app.get('/oauth-consent', (_req, res) => {
    allowCspFormActionOrigin(res, 'https://claude.ai');
    res.type('html').send('<!doctype html><html><head><style>body{color:#181816}</style></head><body>ok</body></html>');
  });
  app.get('/json', (_req, res) => res.json({ display_name: '<style>literal name</style>' }));
  app.get('/text', (_req, res) => res.type('text').send('<style>literal text</style>'));
  app.get('/implicit-html', (_req, res) => res.send('<style>body{color:red}</style>'));
  app.get('/native-consent', (_req, res) => {
    allowCspFormActionOrigin(res, 'com.dollhouse.companion:/oauth/callback');
    allowCspFormActionOrigin(res, 'com.dollhouse.companion:/oauth/callback');
    res.send('ok');
  });
  app.get('/invalid-form-action', (_req, res) => {
    allowCspFormActionOrigin(res, 'javascript:alert(1)');
    res.type('html').send('<!doctype html><html><body>ok</body></html>');
  });
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
    server.once('error', reject);
  });
}

describe('OAuth form-action sources', () => {
  it.each([
    ['com.dollhouse.companion:/oauth/callback', 'com.dollhouse.companion:'],
    ['org.example.2-test:/cb?state=opaque', 'org.example.2-test:'],
    [`com.${'a'.repeat(60)}:/cb`, `com.${'a'.repeat(60)}:`],
    ['https://client.example/cb', 'https://client.example'],
    ['http://127.0.0.1:3000/cb', 'http://127.0.0.1:3000'],
  ])('includes only the normalized source for %s, once', (uri, source) => {
    const policy = buildContentSecurityPolicy('nonce', [uri, uri]);
    expect(policy).toContain(`form-action 'self' ${source};`);
  });

  it.each([
    'javascript:alert(1)', 'data:text/html,...', 'vbscript:msgbox(1)', 'blob:https://client.example/id',
    'file:///etc/passwd', 'about:blank', 'mailto:user@example.org', 'http:', 'https:', 'myapp:/callback',
    '.com.foo:/cb', 'com..foo:/cb', 'com.foo.:/cb', 'com.-foo:/cb', 'com.foo-:/cb', 'com.foo+bar:/cb',
    'com.*:/cb', 'com.foo,bar:/cb', 'com.foo bar:/cb', 'com.fo\no:/cb', ' com.foo:/cb',
    'Com.Foo:/cb', 'com.foo://host/cb', 'com.foo:opaque', 'com.foo:; script-src *',
    'com.foo:', 'com.foo:/cb\u0000', 'com.foo:/cb\u007f', 'com.foo:/cb\u0085',
    'com.foo:/cb;script-src', 'com.foo:/cb x', 'com.foo:/cb,x', 'com.foo:/cb*',
    'https://*.example.org/cb', 'https://client.example%3B/cb', 'https://client.example%2C/cb',
    "com.foo.bar; script-src 'unsafe-inline':/cb", `com.${'a'.repeat(61)}:/cb`,
  ])('keeps the default policy for %s', uri => {
    expect(buildContentSecurityPolicy('nonce', [uri])).toBe(buildContentSecurityPolicy('nonce'));
  });
});

describe('securityHeaders middleware', () => {
  it('sets hardening headers on responses', async () => {
    const { url, close } = await bootApp();
    try {
      const resp = await fetch(`${url}/x`);
      expect(resp.status).toBe(200);
      const csp = resp.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("img-src 'self' data:");
      expect(csp).toContain("font-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("script-src 'none'");
      expect(csp).toContain("style-src 'self' 'nonce-");
      expect(csp).not.toContain("'unsafe-inline'");
      expect(resp.headers.get('x-frame-options')).toBe('DENY');
      expect(resp.headers.get('cache-control')).toBe('no-store');
      expect(resp.headers.get('referrer-policy')).toBe('no-referrer');
    } finally {
      await close();
    }
  });

  it('adds the CSP style nonce to rendered inline styles', async () => {
    const { url, close } = await bootApp();
    try {
      const resp = await fetch(`${url}/x`);
      const csp = resp.headers.get('content-security-policy') ?? '';
      const nonce = extractStyleNonce(csp);
      const body = await resp.text();
      expect(body).toContain(`<style nonce="${nonce}">body{color:#181816}</style>`);
    } finally {
      await close();
    }
  });

  it('preserves JSON and explicit plain text while noncing implicit HTML', async () => {
    const { url, close } = await bootApp();
    try {
      const json = await fetch(`${url}/json`);
      expect(json.headers.get('cache-control')).toBe('no-store');
      expect(await json.json()).toEqual({ display_name: '<style>literal name</style>' });
      expect(await (await fetch(`${url}/text`)).text()).toBe('<style>literal text</style>');
      const html = await fetch(`${url}/implicit-html`);
      const nonce = extractStyleNonce(html.headers.get('content-security-policy') ?? '');
      expect(await html.text()).toBe(`<style nonce="${nonce}">body{color:red}</style>`);
    } finally { await close(); }
  });

  it('also sets Pragma: no-cache for HTTP/1.0 proxies', async () => {
    const { url, close } = await bootApp();
    try {
      const resp = await fetch(`${url}/x`);
      expect(resp.headers.get('pragma')).toBe('no-cache');
    } finally {
      await close();
    }
  });

  it('can allow the active OAuth callback origin for consent form redirects', async () => {
    const { url, close } = await bootApp();
    try {
      const resp = await fetch(`${url}/oauth-consent`);
      const csp = resp.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("form-action 'self' https://claude.ai");
    } finally {
      await close();
    }
  });

  it('limits a repeated native opt-in to the consent response', async () => {
    const { url, close } = await bootApp();
    try {
      const consent = await fetch(`${url}/native-consent`);
      expect(consent.headers.get('content-security-policy')).toContain("form-action 'self' com.dollhouse.companion:;");
      const other = await fetch(`${url}/x`);
      expect(other.headers.get('content-security-policy')).toContain("form-action 'self';");
    } finally {
      await close();
    }
  });

  it('ignores unsafe form-action sources', async () => {
    const { url, close } = await bootApp();
    try {
      const resp = await fetch(`${url}/invalid-form-action`);
      const csp = resp.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toContain('javascript:');
    } finally {
      await close();
    }
  });
});
