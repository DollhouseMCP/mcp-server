/* global document */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
const get = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ post: jest.fn(), get }));
let dom: JSDOM, ui: typeof import('../../../../src/web-console/ui/connect.js');
let intent: typeof import('../../../../src/web-console/ui/connect-intent.js'), onboarding: typeof import('../../../../src/web-console/ui/connect-onboarding.js');
const fresh = { sessions: [], connect: { first_run: true, default_connection_name: 'dollhouse' } };
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body><main></main></body>', { url: 'https://console.example.test/ui', pretendToBeVisual: true });
  Object.defineProperties(globalThis, { document: { configurable: true, value: dom.window.document }, location: { configurable: true, value: dom.window.location }, navigator: { configurable: true, value: dom.window.navigator } });
  ui = await import(new URL('../../../../src/web-console/ui/connect.js', import.meta.url).href);
  intent = await import(new URL('../../../../src/web-console/ui/connect-intent.js', import.meta.url).href);
  onboarding = await import(new URL('../../../../src/web-console/ui/connect-onboarding.js', import.meta.url).href);
});
beforeEach(() => {
  jest.clearAllMocks(); document.body.innerHTML = '<main></main>'; dom.reconfigure({ url: 'https://console.example.test/ui' });
  get.mockResolvedValue({ status: 200, body: fresh });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: jest.fn(async () => ({ ok: true, json: async () => ({ resource: 'https://console.example.test/mcp' }) })) });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn(async () => {}) } });
});
afterEach(() => { ui.dispose(); jest.useRealTimers(); });
afterAll(() => { dom.window.close(); for (const key of ['document', 'location', 'navigator', 'fetch']) Reflect.deleteProperty(globalThis, key); });
const root = () => document.querySelector('main')!;
const clickClient = (id: string) => (root().querySelector(`[data-client="${id}"]`) as HTMLButtonElement).click();
const session = (name: string) => ({ session_id: 'fixture', status: 'active', client_info: { name } });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
describe('first-run Connect checklist and safe client hints', () => {
  it.each(['claude-code', 'cursor', 'vscode', 'claude', 'codex', 'antigravity'])('preselects %s and shows the three-step checklist for a fresh account', async client => {
    dom.reconfigure({ url: 'https://console.example.test/ui?client=' + client });
    await ui.init(root());
    expect(root().querySelector(`[data-client="${client}"]`)!.getAttribute('aria-pressed')).toBe('true');
    expect((root().querySelector('[data-connect-checklist]') as HTMLElement).hidden).toBe(false);
    expect(root().querySelectorAll('[data-connect-step]')).toHaveLength(3);
    expect(root().querySelector('#connect-name')).toHaveProperty('value', 'dollhouse');
    expect(root().querySelector('[data-connect-step="3"]')!.getAttribute('data-complete')).toBe('false');
  });
  it.each(['', 'unknown', '<img src=x onerror=alert(1)>', 'javascript:alert(1)', 'cursor&client=codex'])('falls back without injecting %s', async value => {
    dom.reconfigure({ url: 'https://console.example.test/ui?client=' + encodeURIComponent(value) }); await ui.init(root());
    expect(root().querySelector('[data-client="claude-code"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(root().querySelector('img')).toBeNull(); expect(root().innerHTML).not.toContain('onerror');
    expect(intent.connectClientFromSearch('?client=cursor&client=codex')).toBeNull();
  });
  it('does not show a first-run checklist for an account with connection history', async () => {
    get.mockResolvedValue({ status: 200, body: { sessions: [], connect: { first_run: false, default_connection_name: 'dollhouse' } } });
    await ui.init(root()); expect((root().querySelector('[data-connect-checklist]') as HTMLElement).hidden).toBe(true);
  });
  it('does not mistake unavailable history/session verification for an empty account', async () => {
    get.mockResolvedValue({ status: 503 }); await ui.init(root());
    expect((root().querySelector('[data-connect-checklist]') as HTMLElement).hidden).toBe(true); expect(root().textContent).toContain('Could not check connected apps');
  });
  it('honors a validated server default and refuses a malicious override without placing it in markup', async () => {
    get.mockResolvedValueOnce({ status: 200, body: { ...fresh, connect: { ...fresh.connect, default_connection_name: 'my-server' } } });
    await ui.init(root()); clickClient('claude-code');
    expect(root().querySelector('#connect-name')).toHaveProperty('value', 'my-server'); expect(root().textContent).toContain('my-server');
    get.mockResolvedValueOnce({ status: 200, body: { ...fresh, connect: { ...fresh.connect, default_connection_name: '<script>alert(1)</script>' } } });
    await ui.init(root()); expect(root().querySelector('#connect-name')).toHaveProperty('value', 'dollhouse'); expect(root().querySelector('script')).toBeNull();
  });
  it('only completes authorization and the green badge after a matching live session, and resets after disconnection', async () => {
    dom.reconfigure({ url: 'https://console.example.test/ui?client=cursor' }); await ui.init(root());
    const native = root().querySelector<HTMLAnchorElement>('a[href^="cursor:"]')!; native.dispatchEvent(new dom.window.Event('click', { cancelable: true }));
    expect(root().querySelector('[data-connect-step="2"]')!.getAttribute('data-complete')).toBe('false');
    get.mockResolvedValueOnce({ status: 200, body: { ...fresh, sessions: [session('codex')] } });
    (root().querySelector('#connect-refresh') as HTMLButtonElement).click(); await tick();
    expect(root().querySelector('.connect-verified')).toBeNull();
    get.mockResolvedValueOnce({ status: 200, body: { ...fresh, sessions: [session('Cursor')] } });
    (root().querySelector('#connect-refresh') as HTMLButtonElement).click(); await tick();
    expect(root().querySelector('.connect-verified')!.textContent).toContain('Live session verified');
    expect(root().querySelectorAll('[data-connect-step][data-complete="true"]')).toHaveLength(3);
    get.mockResolvedValueOnce({ status: 200, body: fresh }); (root().querySelector('#connect-refresh') as HTMLButtonElement).click(); await tick();
    expect(root().querySelector('.connect-verified')).toBeNull();
  });
  it.each([
    ['cursor', ' Cursor-VSCode '],
    ['antigravity', 'Google Antigravity'],
    ['claude', 'Claude Desktop'],
    ['codex', 'codex_cli_rs'],
  ])('only accepts active aliases for %s', (client, name) => {
    expect(onboarding.hasSelectedLiveSession([session(name)], client)).toBe(true);
    expect(onboarding.hasSelectedLiveSession([{ ...session(name), status: 'closed' }], client)).toBe(false);
    expect(onboarding.hasSelectedLiveSession([session(name + '-other')], client)).toBe(false);
  });

  it('V08 antigravity-reconnect clears stale verification on error until a fresh match', async () => {
    jest.useFakeTimers();
    dom.reconfigure({ url: 'https://console.example.test/ui?client=antigravity' });
    const history = { ...fresh.connect, first_run: false };
    const connected = { status: 200, body: { connect: history, sessions: [session('google-antigravity')] } };
    get.mockResolvedValueOnce(connected)
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 200, body: { connect: history, sessions: [] } })
      .mockResolvedValueOnce(connected);
    await ui.init(root());
    // Returning users refresh manually. Only the first-run checklist polls.
    const refresh = async () => {
      root().querySelector<HTMLButtonElement>('#connect-refresh')!.click();
      await jest.advanceTimersByTimeAsync(0);
    };
    const apps = root().querySelector('#connect-session-state')!;
    const badge = root().querySelector('[data-connect-verified]')!;
    expect(root().querySelector('[data-connect-checklist]')).toHaveProperty('hidden', true);
    expect(apps.textContent).toContain('google-antigravity');
    expect(badge.classList.contains('connect-verified')).toBe(true);
    await refresh();
    expect(apps.textContent).toContain('Could not check connected apps');
    expect(badge.classList.contains('connect-verified')).toBe(false);
    await refresh();
    expect(apps.textContent).toContain('No connected apps yet');
    expect(badge.classList.contains('connect-verified')).toBe(false);
    await refresh();
    expect(apps.textContent).toContain('google-antigravity');
    expect(badge.classList.contains('connect-verified')).toBe(true);
  });

  it('auto-verifies while visible, pauses off-tab and clears polling on dispose', async () => {
    jest.useFakeTimers(); await ui.init(root()); get.mockClear();
    get.mockResolvedValue({ status: 200, body: { ...fresh, sessions: [session('claude-code')] } });
    await jest.advanceTimersByTimeAsync(5000); expect(root().querySelector('.connect-verified')).not.toBeNull();
    (root() as HTMLElement).hidden = true; const calls = get.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5000); expect(get).toHaveBeenCalledTimes(calls);
    ui.dispose(); await jest.advanceTimersByTimeAsync(5000); expect(get).toHaveBeenCalledTimes(calls);
  });
  it('updates verification without replacing focused instructions or the manual copy selection', async () => {
    jest.useFakeTimers();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    await ui.init(root(), { connectBootstrap: fresh });
    root().querySelector<HTMLButtonElement>('[data-route="terminal"]')!.click();
    const copy = root().querySelector<HTMLButtonElement>('#connect-client-panel .connect-value button')!;
    copy.focus();
    get.mockResolvedValueOnce({ status: 200, body: { ...fresh, sessions: [session('claude-code')] } });
    await jest.advanceTimersByTimeAsync(5000);
    expect(root().querySelector('.connect-verified')).not.toBeNull();
    expect(document.activeElement).toBe(copy);

    copy.click();
    const fallback = root().querySelector<HTMLTextAreaElement>('#connect-client-panel .connect-copy-fallback')!;
    expect(fallback.value).toContain('dollhouse');
    fallback.focus();
    fallback.setSelectionRange(2, 9);
    await jest.advanceTimersByTimeAsync(5000);
    expect(root().querySelector('.connect-verified')).toBeNull();
    expect(document.activeElement).toBe(fallback);
    expect([fallback.selectionStart, fallback.selectionEnd]).toEqual([2, 9]);
  });
  it('does not let an older live response override a newer disconnected check', async () => {
    dom.reconfigure({ url: 'https://console.example.test/ui?client=cursor' }); await ui.init(root());
    let complete!: (value: unknown) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    (root().querySelector('#connect-refresh') as HTMLButtonElement).click();
    get.mockResolvedValueOnce({ status: 200, body: fresh });
    (root().querySelector('#connect-refresh') as HTMLButtonElement).click(); await tick();
    complete({ status: 200, body: { ...fresh, sessions: [session('cursor')] } }); await tick();
    expect(root().querySelector('.connect-verified')).toBeNull();
  });
  it('keeps the user’s chosen connection name when live polling refreshes metadata', async () => {
    await ui.init(root()); const input = root().querySelector<HTMLInputElement>('#connect-name')!;
    input.value = 'keep-my-name'; input.dispatchEvent(new dom.window.Event('input'));
    get.mockResolvedValueOnce({ status: 200, body: { ...fresh, connect: { ...fresh.connect, default_connection_name: 'other-default' } } });
    (root().querySelector('#connect-refresh') as HTMLButtonElement).click(); await tick(); expect(input.value).toBe('keep-my-name');
  });
  it('defaults to Connect when the requested tab is missing or unavailable', () => {
    expect(onboarding.initialConsoleTab(['portfolio', 'connect'], '')).toBe('connect');
    expect(onboarding.initialConsoleTab(['portfolio', 'connect'], '?tab=billing')).toBe('connect');
  });
  it('respects available tabs and prioritizes valid client hints', () => {
    expect(onboarding.initialConsoleTab(['connect', 'portfolio'], '?tab=portfolio')).toBe('portfolio');
    expect(onboarding.initialConsoleTab(['connect', 'portfolio'], '?tab=portfolio&client=cursor')).toBe('connect');
    expect(onboarding.initialConsoleTab(['portfolio'], '?client=cursor')).toBe('portfolio');
    expect(intent.consoleLoginReturnPath('?client=cursor&return_to=https://evil.test')).toBe('/ui?tab=connect&client=cursor');
    expect(intent.consoleLoginReturnPath('?client=%3Cscript%3E&tab=logs')).toBe('/ui?tab=logs');
  });
});
