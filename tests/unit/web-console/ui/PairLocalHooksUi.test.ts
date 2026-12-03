/* global document */
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { randomUUID } from 'node:crypto';
const get = jest.fn<(...args: any[]) => Promise<any>>(), del = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ get, del }));
let dom: JSDOM, ui: typeof import('../../../../src/web-console/ui/pair-local-hooks.js');
const credential = { id: randomUUID(), installationId: randomUUID(), hostPlatform: 'claude_code', createdAt: '2026-12-01', expiresAt: '2099-01-01', lastUsedAt: null, revokedAt: null };
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body><main></main></body>', { url: 'https://mcp.example.test/ui/' });
  Object.defineProperties(globalThis, { document: { configurable: true, value: dom.window.document }, navigator: { configurable: true, value: dom.window.navigator }, location: { configurable: true, value: dom.window.location } });
  ui = await import(new URL('../../../../src/web-console/ui/pair-local-hooks.js', import.meta.url).href);
});
beforeEach(() => {
  document.body.innerHTML = '<main></main>'; jest.clearAllMocks();
  get.mockResolvedValue({ status: 200, body: { installations: [credential] } }); del.mockResolvedValue({ status: 204 });
});
afterAll(() => { dom.window.close(); for (const key of ['document', 'navigator', 'location']) Reflect.deleteProperty(globalThis, key); });
describe('Console account-linked Pair local hooks card', () => {
  it('shows an exact token-free command, live metadata, and revokes through the existing Console API', async () => {
    const root = document.querySelector('main')!;
    const cleanup = await ui.initPairLocalHooks(root);
    try {
      expect(root.querySelector('code')!.textContent).toBe('npx @dollhousemcp/mcp-server connect --url https://mcp.example.test --with-hooks');
      expect(root.textContent).toContain('dhk_' + credential.id.slice(0, 8)); expect(root.textContent).toContain('last used never');
      expect(root.textContent).not.toContain('Authorization');
      get.mockResolvedValueOnce({ status: 200, body: { installations: [{ ...credential, revokedAt: '2026-12-02' }] } });
      Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Revoke')!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(del).toHaveBeenCalledWith('/me/hooks/' + credential.id);
      expect(root.textContent).toContain('No active hook installations');
    } finally { cleanup(); }
  });
  it('refuses insecure remote commands and reports failed revocation without claiming success', async () => {
    expect(() => ui.pairLocalHooksCommand('http://remote.example.test')).toThrow();
    const root = document.querySelector('main')!; const cleanup = await ui.initPairLocalHooks(root);
    try {
      del.mockResolvedValueOnce({ status: 403 });
      Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Revoke')!.click();
      await new Promise(resolve => setTimeout(resolve, 0)); expect(root.textContent).toContain('Revocation failed');
    } finally { cleanup(); }
  });
});
