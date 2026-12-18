/* global document */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
const get = jest.fn<(...args: any[]) => Promise<any>>(), whoami = jest.fn<() => Promise<any>>(), login = jest.fn();
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ post: jest.fn(), get, whoami, login, logout: jest.fn() }));
jest.unstable_mockModule('../../../../src/web-console/ui/elevation', () => ({ initElevation: jest.fn() }));
jest.unstable_mockModule('../../../../src/web-console/ui/security', () => ({ openSecurityPanel: jest.fn() }));
jest.unstable_mockModule('../../../../src/web-console/ui/account-settings', () => ({ openAccountSettings: jest.fn() }));
jest.unstable_mockModule('../../../../src/web-console/ui/portfolio', () => ({ init: jest.fn() }));
let dom: JSDOM | undefined, connect: typeof import('../../../../src/web-console/ui/connect.js') | undefined;
const globals = ['document', 'location', 'navigator', 'localStorage', 'CustomEvent', 'CSS', 'addEventListener', 'dispatchEvent', 'fetch'];
afterEach(() => { connect?.dispose(); dom?.window.close(); for (const key of globals) Reflect.deleteProperty(globalThis, key); });
async function launch(search: string, firstRun: boolean, authenticated = true) {
  jest.resetModules(); jest.clearAllMocks();
  const html = await readFile(new URL('../../../../src/web-console/ui/index.html', import.meta.url), 'utf8');
  dom = new JSDOM(html, { url: 'https://console.example.test/ui' + search, pretendToBeVisual: true });
  const window = dom.window;
  const values: Record<string, unknown> = { document: window.document, location: window.location, navigator: window.navigator, localStorage: window.localStorage,
    CustomEvent: window.CustomEvent, CSS: { escape: (value: string) => value }, addEventListener: window.addEventListener.bind(window), dispatchEvent: window.dispatchEvent.bind(window),
    fetch: jest.fn(async () => ({ ok: true, json: async () => ({ resource: 'https://console.example.test/mcp' }) })) };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value });
  whoami.mockResolvedValue(authenticated ? { user_id: 'fixture', auth_sub: 'github_fixture' } : null);
  const routes = ['/me/sessions', '/me/portfolio/elements'].map(path => ({ method: 'GET', path: '/api/v1' + path }));
  get.mockImplementation(async path => ({ status: 200, body: path === '/me/manifest' ? { routes } : path === '/me/role-catalog' ? { roles: [], capabilities: [], grants: {} }
    : path === '/me/sessions' ? { sessions: [], connect: { first_run: firstRun, default_connection_name: 'dollhouse' } } : { display_name: 'Fixture' } }));
  await import(new URL('../../../../src/web-console/ui/app.js', import.meta.url).href);
  connect = await import(new URL('../../../../src/web-console/ui/connect.js', import.meta.url).href);
  for (let i = 0; i < 100; i++) {
    if (authenticated ? document.querySelector('.tab-panel.active') : !(document.getElementById('auth-gate') as HTMLElement).hidden) break;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  await new Promise(resolve => setTimeout(resolve, 0));
}
describe('actual Console shell first-run landing and sign-in handoff', () => {
  it('honors ?tab=portfolio for a first-run account', async () => {
    await launch('?tab=portfolio', true);
    expect(document.querySelector('.tab-panel.active')!.id).toBe('tab-portfolio');
  });
  it('prioritizes a valid client hint over the requested tab and loads the first-run Connect checklist', async () => {
    await launch('?tab=portfolio&client=cursor', true);
    expect(document.querySelector('.tab-panel.active')!.id).toBe('tab-connect');
    expect(document.querySelectorAll('[data-connect-step]')).toHaveLength(3);
    expect((document.querySelector('[data-connect-checklist]') as HTMLElement).hidden).toBe(false);
    expect(document.querySelector('[data-client="cursor"]')!.getAttribute('aria-pressed')).toBe('true');
  });
  it('keeps normal landing behavior for a user with historical sessions and no client hint', async () => {
    await launch('?tab=portfolio', false); expect(document.querySelector('.tab-panel.active')!.id).toBe('tab-portfolio');
  });
  it('opens Connect for a pairing code even with prior sessions and a different requested tab', async () => {
    await launch('?tab=portfolio&hook_device=abcd2345', false);
    expect(document.querySelector('.tab-panel.active')!.id).toBe('tab-connect');
  });
  it.each([
    ['?hook_device=abcd2345&client=cursor', '/ui/?hook_device=ABCD-2345&client=cursor'],
    ['?hook_device=abcd2345&client=unknown', '/ui/?hook_device=ABCD-2345'],
    ['?hook_device=invalid&client=codex', '/ui?tab=connect&client=codex'],
    ['?tab=billing', '/ui?tab=billing'],
  ])('preserves only validated pairing and Console hints for %s', async (search, expected) => {
    await launch(search, false, false);
    document.getElementById('auth-gate-signin')!.click();
    expect(login).toHaveBeenCalledWith(expected);
  });
  it('preserves only an allowlisted client in the Sign in return path', async () => {
    await launch('?client=antigravity&return_to=https://evil.test', true, false);
    document.getElementById('auth-gate-signin')!.click(); expect(login).toHaveBeenCalledWith('/ui?tab=connect&client=antigravity');
  });
});
