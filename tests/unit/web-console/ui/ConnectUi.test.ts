/* global document */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';

const get = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ get, post: jest.fn(), patch: jest.fn(), del: jest.fn() }));

let dom: JSDOM;
let connect: typeof import('../../../../src/web-console/ui/connect');
let connectConfig: typeof import('../../../../src/web-console/ui/connect-config');
let fetchMock: jest.Mock;

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body><main id="panel"></main><button class="console-tab" data-tab="sessions"></button></body>', {
    url: 'https://mcp.example.test/ui/', pretendToBeVisual: true,
  });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: dom.window.document },
    navigator: { configurable: true, value: dom.window.navigator },
    location: { configurable: true, value: dom.window.location },
  });
  connect = await import('../../../../src/web-console/ui/connect');
  connectConfig = await import('../../../../src/web-console/ui/connect-config');
});

beforeEach(() => {
  document.body.innerHTML = '<main id="panel"></main><button class="console-tab" data-tab="sessions"></button>';
  get.mockReset();
  get.mockResolvedValue({ status: 200, body: { sessions: [] } });
  fetchMock = jest.fn(() => Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ resource: 'https://mcp.example.test/mcp' }),
  }));
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn(() => Promise.resolve()) } });
});

afterAll(() => {
  dom.window.close();
  for (const key of ['document', 'navigator', 'location', 'fetch']) Reflect.deleteProperty(globalThis, key);
});

describe('hosted connection endpoint validation', () => {
  it('allows only official setup pages and supported native install schemes', () => {
    expect(connect.safeSetupHref('https://claude.ai/customize/connectors')).toBe(true);
    expect(connect.safeSetupHref('cursor://anysphere.cursor-deeplink/mcp/install?name=safe')).toBe(true);
    expect(connect.safeSetupHref('vscode:mcp/install?name=safe')).toBe(true);
    expect(connect.safeSetupHref('https://claude.ai.evil.test/connectors')).toBe(false);
    expect(connect.safeSetupHref('javascript:alert(1)')).toBe(false);
    expect(connect.safeSetupHref('data:text/html,evil')).toBe(false);
    expect(connect.safeSetupHref('cursor://evil/mcp/install?name=safe')).toBe(false);
  });

  it('accepts only the same-origin canonical MCP resource', () => {
    expect(connect.validateHostedMcpEndpoint('https://mcp.example.test/mcp', 'https://mcp.example.test')).toBe('https://mcp.example.test/mcp');
    expect(connect.validateHostedMcpEndpoint('http://localhost:3000/mcp', 'http://localhost:3000')).toBe('http://localhost:3000/mcp');
  });

  it.each([
    'http://mcp.example.test/mcp',
    'https://other.example.test/mcp',
    'https://user:secret@mcp.example.test/mcp',
    'https://mcp.example.test/mcp?token=secret',
    'https://mcp.example.test/mcp#secret',
    'https://mcp.example.test/mcp\n',
    'https://mcp.example.test/mcp\\evil',
    '/mcp',
    'data:text/plain,secret',
  ])('rejects unsafe endpoint %s', endpoint => {
    expect(() => connect.validateHostedMcpEndpoint(endpoint, 'https://mcp.example.test')).toThrow();
  });

  it('rejects a same-origin hostname containing a shell quote', () => {
    expect(() => connect.validateHostedMcpEndpoint("https://a'b.example/mcp", "https://a'b.example"))
      .toThrow('safe endpoint');
    expect(() => connect.validateHostedMcpEndpoint('https://a%27b.example/mcp', 'https://a%27b.example'))
      .toThrow('safe endpoint');
    expect(() => connect.validateHostedMcpEndpoint('https://a＇b.example/mcp', 'https://a＇b.example'))
      .toThrow('safe endpoint');
  });

  it('generates distinct hosted commands and a Cursor base64 JSON link', () => {
    const artifacts = connect.connectionArtifacts('https://mcp.example.test/mcp', 'https://mcp.example.test');
    expect(artifacts.claudeAdd).toBe("claude mcp add --transport http --scope user dollhouse-beta 'https://mcp.example.test/mcp'");
    expect(artifacts.codexLogin).toBe('codex mcp login dollhouse-beta');
    const link = new URL(artifacts.cursorLink);
    expect(link.protocol).toBe('cursor:');
    expect(link.searchParams.get('name')).toBe('dollhouse-beta');
    expect(JSON.parse(Buffer.from(link.searchParams.get('config')!, 'base64').toString('utf8'))).toEqual({ url: artifacts.endpoint });
    expect(JSON.parse(artifacts.cursorConfig)).toEqual({ mcpServers: { 'dollhouse-beta': { url: artifacts.endpoint } } });
  });

  it('generates artifacts for an authoritative custom MCP path', () => {
    const artifacts = connect.connectionArtifacts('https://mcp.example.test/remote-mcp', 'https://mcp.example.test');
    expect(artifacts.endpoint).toBe('https://mcp.example.test/remote-mcp');
    expect(artifacts.claudeAdd).toContain("'https://mcp.example.test/remote-mcp'");
    expect(JSON.parse(artifacts.cursorConfig)).toEqual({
      mcpServers: { 'dollhouse-beta': { url: 'https://mcp.example.test/remote-mcp' } },
    });
  });

  it('keeps artifact generation bound to the page origin', () => {
    expect(() => connect.connectionArtifacts('https://evil.example/mcp', 'https://mcp.example.test'))
      .toThrow('safe endpoint');
  });

  it.each(['', ' ', 'a b', 'a\n', 'a\r', '-server', '_server', 'a;rm', 'a$(echo)', 'a`echo`', 'a/b', 'a'.repeat(65)])('rejects invalid names before generating any native link or command: %s', name => {
    expect(() => connectConfig.connectionArtifacts('https://mcp.example.test/mcp', 'https://mcp.example.test', name)).toThrow('Use 1–64');
  });

  it('round-trips custom names and deployment paths through both native formats without secrets', () => {
    const endpoint = 'https://mcp.example.test/remote/v2/mcp';
    const artifacts = connectConfig.connectionArtifacts(endpoint, 'https://mcp.example.test', 'Research_2');
    expect(artifacts.profile).toEqual({
      schemaVersion: 1, connectionName: 'Research_2', endpoint, transport: 'streamable-http',
    });
    expect(artifacts.claudeAdd).toContain("Research_2 'https://mcp.example.test/remote/v2/mcp'");
    expect(artifacts.codexAdd).toContain("Research_2 --url 'https://mcp.example.test/remote/v2/mcp'");

    const cursorLink = new URL(artifacts.cursorLink);
    expect(cursorLink.searchParams.get('name')).toBe('Research_2');
    expect(JSON.parse(Buffer.from(cursorLink.searchParams.get('config')!, 'base64').toString('utf8'))).toEqual({ url: endpoint });
    expect(JSON.parse(artifacts.cursorConfig)).toEqual({ mcpServers: { Research_2: { url: endpoint } } });

    const vscodeLink = new URL(artifacts.vscodeLink);
    expect(vscodeLink.protocol).toBe('vscode:');
    expect(vscodeLink.pathname).toBe('mcp/install');
    expect(JSON.parse(decodeURIComponent(vscodeLink.search.slice(1)))).toEqual({ name: 'Research_2', type: 'http', url: endpoint });
    expect(JSON.parse(artifacts.vscodeConfig)).toEqual({ servers: { Research_2: { type: 'http', url: endpoint } } });
    expect(JSON.stringify(artifacts)).not.toMatch(/token|secret|authorization|password/i);
  });
});

describe('hosted connection UI', () => {
  it('keeps device approval first and offers account pairing alongside Local Hooks', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    dom.window.history.replaceState(null, '', '/ui/?hook_device=ABCD-2345');
    get.mockImplementation(async path => {
      if (path === '/me/hooks/device/ABCD-2345') {
        return { status: 200, body: { status: 'pending', userCode: 'ABCD-2345', platforms: ['claude_code'] } };
      }
      return { status: 200, body: { sessions: [], installations: [], decisions: [] } };
    });
    jest.useFakeTimers();
    try {
      await connect.init(panel, { hasRoute: (method: string, path: string) => method === 'GET' && path === '/me/hooks' });
      const first = panel.querySelector('.connect-page')!.firstElementChild!;
      expect(first.querySelector('[data-hook-device-approve]')).not.toBeNull();
      expect(first.querySelector('.connect-hooks-user-code')?.textContent).toBe('ABCD-2345');
      expect(first.querySelector('[data-hook-setup-command] code')?.textContent).toContain('@dollhousemcp/hooks');
      expect(panel.querySelectorAll('[data-pair-command]')).toHaveLength(1);
      expect(panel.querySelector('[data-pair-command]')?.textContent).toContain('@dollhousemcp/mcp-server connect');
      panel.replaceChildren();
      jest.advanceTimersByTime(15_000);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
      dom.window.history.replaceState(null, '', '/ui/');
    }
  });

  it('renders honest empty and connected states from the current-user session API', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    expect(fetchMock).toHaveBeenCalledWith('/.well-known/oauth-protected-resource', {
      headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'error',
    });
    expect(panel.textContent).toContain('No connected apps yet.');
    expect(panel.textContent).not.toContain('Connected successfully');

    get.mockResolvedValueOnce({ status: 200, body: { sessions: [{ client_info: { name: '<Claude>', version: '1.2' }, last_active_at: new Date().toISOString() }] } });
    (panel.querySelector('#connect-refresh') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(panel.textContent).toContain('1 connected app');
    expect(panel.textContent).toContain('<Claude> 1.2');
    expect(panel.textContent).toContain('last active');
    expect(panel.querySelector('.connect-state img')).toBeNull();
  });

  it('fails closed for bad discovery metadata and shows session API errors', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ resource: 'https://evil.example/mcp' }) });
    get.mockResolvedValueOnce({ status: 503, body: {} });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    expect(panel.textContent).toContain('Connection setup is unavailable.');
    expect(panel.textContent).toContain('Could not check connected apps.');
    expect(panel.querySelector('[href^="cursor:"]')).toBeNull();
    for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-client]')) button.click();
    expect(panel.textContent).toContain('Setup instructions will appear when endpoint discovery is available.');
    expect(panel.querySelector('[href^="cursor:"]')).toBeNull();
    expect(panel.querySelector('[href^="vscode:"]')).toBeNull();
  });

  it('reports clipboard failure and selects a manual fallback without claiming connection', async () => {
    const toast = jest.fn();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn(() => Promise.reject(new Error('denied'))) } });
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast });
    (panel.querySelector('.connect-client-panel .connect-value button') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(toast).toHaveBeenCalledWith('Copy failed. The text is selected so you can copy it manually.', 'warn');
    expect(panel.querySelector<HTMLTextAreaElement>('.connect-copy-fallback')?.selectionEnd).toBeGreaterThan(0);
    expect(panel.textContent).not.toContain('connected successfully');
  });

  it('omits the Sessions link when the combined Sessions surface is unavailable', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, {
      toast: jest.fn(),
      hasRoute: (_method: string, path: string) => path === '/me/sessions',
    });
    expect(panel.querySelector('#connect-open-sessions')).toBeNull();
  });

  it('opens Sessions when both required routes are available', async () => {
    const sessionsTab = document.querySelector<HTMLButtonElement>('[data-tab="sessions"]')!;
    const clicked = jest.fn();
    sessionsTab.addEventListener('click', clicked);
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn(), hasRoute: (_method: string, path: string) => ['/me/sessions', '/me/security/sessions'].includes(path) });
    panel.querySelector<HTMLButtonElement>('#connect-open-sessions')!.click();
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('clears stale setup actions as the name changes and uses the new name after correction', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    panel.querySelector<HTMLButtonElement>('[data-client="vscode"]')!.click();
    expect(panel.querySelector<HTMLAnchorElement>('[href^="vscode:"]')).not.toBeNull();

    const input = panel.querySelector<HTMLInputElement>('#connect-name')!;
    input.value = 'bad name';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(panel.querySelector('.connect-client-panel')).toBeNull();
    expect(panel.querySelector('[href^="vscode:"]')).toBeNull();
    expect(panel.textContent).not.toContain('Copy manual JSON');

    input.value = 'Research_2';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(panel.querySelector('#connect-name-error')?.textContent).toBe('');
    const link = panel.querySelector<HTMLAnchorElement>('[href^="vscode:"]')!;
    expect(JSON.parse(decodeURIComponent(new URL(link.href).search.slice(1))).name).toBe('Research_2');
    expect(panel.textContent).toContain('Research_2');
  });

  it('keeps a client selected while endpoint discovery is pending', async () => {
    let completeFetch!: (response: any) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { completeFetch = resolve; }));
    const panel = document.querySelector<HTMLElement>('#panel')!;
    const ready = connect.init(panel, { toast: jest.fn() });
    panel.querySelector<HTMLButtonElement>('[data-client="vscode"]')!.click();
    expect(panel.querySelector<HTMLButtonElement>('[data-client="vscode"]')!.getAttribute('aria-pressed')).toBe('true');
    completeFetch({ ok: true, json: () => Promise.resolve({ resource: 'https://mcp.example.test/alternate-mcp' }) });
    await ready;
    const link = panel.querySelector<HTMLAnchorElement>('[href^="vscode:"]')!;
    expect(JSON.parse(decodeURIComponent(new URL(link.href).search.slice(1))).url)
      .toBe('https://mcp.example.test/alternate-mcp');
    expect(panel.querySelector<HTMLButtonElement>('[data-client="claude-code"]')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps client selection and native-link handoff keyboard accessible without claiming success', async () => {
    const toast = jest.fn();
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast });
    const cursorTab = panel.querySelector<HTMLButtonElement>('[data-client="cursor"]')!;
    cursorTab.focus();
    cursorTab.click();
    expect(cursorTab.getAttribute('aria-pressed')).toBe('true');
    expect(panel.querySelector('[href^="cursor:"]')).not.toBeNull();

    const vscodeTab = panel.querySelector<HTMLButtonElement>('[data-client="vscode"]')!;
    vscodeTab.focus();
    vscodeTab.click();
    const link = panel.querySelector<HTMLAnchorElement>('[href^="vscode:"]')!;
    expect(vscodeTab.getAttribute('aria-pressed')).toBe('true');
    expect(cursorTab.getAttribute('aria-pressed')).toBe('false');
    expect(link.tagName).toBe('A');
    link.focus();
    expect(document.activeElement).toBe(link);
    link.addEventListener('click', event => event.preventDefault());
    link.click();
    expect(toast).toHaveBeenCalledWith('Review the import in VS Code / GitHub Copilot, then complete OAuth and verify a Dollhouse tool call.', 'info');
    expect(panel.textContent).toContain('No connected apps yet.');
    expect(panel.textContent).not.toMatch(/installed successfully|connected successfully/i);
  });

  it('filters the growing client catalog without changing the selected setup', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    const search = panel.querySelector<HTMLInputElement>('#connect-search')!;
    search.value = 'cowork';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(panel.querySelector<HTMLButtonElement>('[data-client="claude-cowork"]')!.hidden).toBe(false);
    expect(panel.querySelector<HTMLButtonElement>('[data-client="codex"]')!.hidden).toBe(true);
    expect(panel.querySelector('#connect-search-empty')?.hasAttribute('hidden')).toBe(true);
    panel.querySelector<HTMLButtonElement>('[data-client="claude-cowork"]')!.click();
    expect(panel.querySelector('#connect-client-panel')?.textContent).toContain('Resume in Cowork');
    search.value = 'nothing matches';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(panel.querySelector('#connect-search-empty')?.hasAttribute('hidden')).toBe(false);
    expect(panel.querySelector('#connect-client-panel')?.textContent).toContain('Resume in Cowork');
  });

  it('shows distinct supported routes and keeps route switching keyboard focused', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    panel.querySelector<HTMLButtonElement>('[data-client="codex"]')!.click();
    expect(panel.querySelector('[data-route="inside"]')).not.toBeNull();
    expect(panel.querySelector('[data-route="terminal"]')).not.toBeNull();
    expect(panel.textContent).toContain('Settings → MCP servers');
    panel.querySelector<HTMLButtonElement>('[data-route="terminal"]')!.click();
    expect(document.activeElement?.getAttribute('data-route')).toBe('terminal');
    expect(panel.textContent).toContain('codex mcp add');
    expect(panel.textContent).toContain('codex mcp login');
    expect(panel.textContent).not.toContain('Save, restart');
  });

  it('orders in-app guidance before terminal and keeps documented install actions beside the routes', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    const routes = () => [...panel.querySelectorAll<HTMLButtonElement>('[data-route]')].map(button => button.dataset.route);
    panel.querySelector<HTMLButtonElement>('[data-client="claude-code"]')!.click();
    expect(routes()).toEqual(['inside', 'terminal']);
    panel.querySelector<HTMLButtonElement>('[data-client="copilot-cli"]')!.click();
    expect(routes()).toEqual(['in-app', 'terminal']);
    panel.querySelector<HTMLButtonElement>('[data-client="hermes"]')!.click();
    expect(routes()).toEqual(['in-app', 'config']);

    for (const [id, scheme] of [
      ['vscode', 'vscode:'], ['cursor', 'cursor:'],
      ['kiro', 'https://kiro.dev/launch/mcp/add'], ['lm-studio', 'lmstudio:'],
    ]) {
      panel.querySelector<HTMLButtonElement>(`[data-client="${id}"]`)!.click();
      expect(routes()[0]).toMatch(/^(inside|manual)$/);
      const action = panel.querySelector<HTMLAnchorElement>('.connect-route-header .connect-direct-action a')!;
      expect(action).not.toBeNull();
      expect(action.href.startsWith(scheme)).toBe(true);
      expect(action.classList.contains('btn-primary')).toBe(true);
      expect(panel.querySelector('.connect-direct-action')?.textContent).toContain('Direct install');
      expect(panel.querySelector('.connect-direct-action')?.textContent).toContain('then authorize');
      panel.querySelector<HTMLButtonElement>('[data-route="native"]')!.click();
      expect(panel.querySelectorAll('.connect-client-panel a[href^="' + scheme + '"]')).toHaveLength(1);
      panel.querySelector<HTMLButtonElement>(`[data-route="${routes()[0]}"]`)!.click();
      expect(panel.querySelector<HTMLAnchorElement>('.connect-direct-action a')?.href).toBe(action.href);
    }
    for (const id of ['codex', 'goose', 'cherry-studio', 'microsoft-copilot-personal']) {
      panel.querySelector<HTMLButtonElement>(`[data-client="${id}"]`)!.click();
      expect(panel.querySelector('.connect-direct-action')).toBeNull();
    }
  });

  it('does not imply ChatGPT or Claude plugin publication or hook readiness', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    panel.querySelector<HTMLButtonElement>('[data-client="chatgpt"]')!.click();
    expect(panel.textContent).toContain('developer mode');
    expect(panel.textContent).toContain('Codex configuration does not automatically add it to ChatGPT');
    expect(panel.textContent).not.toMatch(/Add to Claude|plugin marketplace|hooks enabled/i);
    expect(panel.textContent).toContain('Local permission hooks require separate setup.');
  });

  it('opens official setup guidance separately while keeping native app handoffs direct', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    panel.querySelector<HTMLButtonElement>('[data-client="claude"]')!.click();
    const docs = panel.querySelector<HTMLAnchorElement>('.connect-client-heading a')!;
    expect(docs.target).toBe('_blank');
    expect(docs.rel).toBe('noopener noreferrer');
    expect(docs.getAttribute('aria-label')).toContain('opens in a new tab');
    panel.querySelector<HTMLButtonElement>('[data-client="cursor"]')!.click();
    const native = panel.querySelector<HTMLAnchorElement>('[href^="cursor:"]')!;
    expect(native.target).toBe('');
  });

  it('renders every catalog client and each route with approved links', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    const clientIds = [...panel.querySelectorAll<HTMLButtonElement>('[data-client]')].map(button => button.dataset.client!);
    expect(clientIds).toHaveLength(40);
    expect(new Set(clientIds).size).toBe(40);
    for (const id of clientIds) {
      panel.querySelector<HTMLButtonElement>(`[data-client="${id}"]`)!.click();
      const routeIds = [...panel.querySelectorAll<HTMLButtonElement>('[data-route]')].map(button => button.dataset.route!);
      expect(routeIds.length).toBeGreaterThan(0);
      expect(panel.querySelectorAll('.connect-direct-action')).toHaveLength(routeIds.includes('native') ? 1 : 0);
      const insideRoute = routeIds.find(route => route === 'inside' || route === 'in-app');
      if (insideRoute) expect(routeIds[0]).toBe(insideRoute);
      if (insideRoute && routeIds.includes('terminal')) expect(routeIds[1]).toBe('terminal');
      expect(panel.querySelector('.connect-client-heading a')).not.toBeNull();
      for (const routeId of routeIds) {
        panel.querySelector<HTMLButtonElement>(`[data-route="${routeId}"]`)!.click();
        expect(panel.querySelectorAll('.connect-steps li').length).toBeGreaterThan(0);
        for (const link of panel.querySelectorAll<HTMLAnchorElement>('.connect-client-panel a[href]')) {
          expect(connect.safeSetupHref(link.href)).toBe(true);
        }
      }
    }
  });

  it('shows qualification limits instead of setup payloads for unsupported clients', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    for (const id of ['microsoft-copilot-personal', 'google-ai-studio']) {
      panel.querySelector<HTMLButtonElement>(`[data-client="${id}"]`)!.click();
      expect(panel.querySelector('#connect-client-panel')?.textContent).toMatch(/No verified|unverified/i);
      expect(panel.querySelector('.connect-client-panel .connect-value')).toBeNull();
      expect(panel.querySelector('.connect-client-panel .connect-oauth-note')).toBeNull();
    }
  });

  it('finds agent and platform clients and regenerates native payloads with the connection name', async () => {
    const panel = document.querySelector<HTMLElement>('#panel')!;
    await connect.init(panel, { toast: jest.fn() });
    const search = panel.querySelector<HTMLInputElement>('#connect-search')!;
    for (const term of ['Hermes', 'Copilot', 'Gemini']) {
      search.value = term;
      search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      expect([...panel.querySelectorAll<HTMLButtonElement>('[data-client]')].some(button => !button.hidden)).toBe(true);
    }
    search.value = '';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    panel.querySelector<HTMLButtonElement>('[data-client="kiro"]')!.click();
    expect(panel.querySelector<HTMLAnchorElement>('[href^="https://kiro.dev/launch/mcp/add"]')?.classList.contains('btn-primary')).toBe(true);
    panel.querySelector<HTMLButtonElement>('[data-client="lm-studio"]')!.click();
    const input = panel.querySelector<HTMLInputElement>('#connect-name')!;
    input.value = 'Research_2';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const native = panel.querySelector<HTMLAnchorElement>('[href^="lmstudio:"]')!;
    expect(native.classList.contains('btn-primary')).toBe(true);
    expect(new URL(native.href).searchParams.get('name')).toBe('Research_2');
    expect(native.href).not.toMatch(/token|secret|password/i);
    input.value = 'bad name';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(panel.querySelector('[href^="lmstudio:"]')).toBeNull();
  });

  it('matches the AI client picker column height to the right-hand client box on desktop and restores mobile scroll cap', () => {
    const css = readFileSync(new URL('../../../../src/web-console/ui/connect.css', import.meta.url), 'utf8');
    expect(css).toContain('.connect-setup-layout { display: grid; grid-template-columns: clamp(230px, 28%, 310px) minmax(0, 1fr); gap: 1rem; align-items: stretch; }');
    expect(css).toContain('.connect-picker { contain: size; display: flex; flex-direction: column; gap: .65rem; min-height: 0; height: 100%; }');
    expect(css).toContain('#connect-client-panel { display: flex; flex-direction: column; min-width: 0; min-height: 440px; }');
    expect(css).toContain('flex: 1 1 0; min-height: 0; overflow: auto;');
    const mobileIdx = css.indexOf('@media (max-width: 700px)');
    expect(mobileIdx).toBeGreaterThan(-1);
    const mobileBlock = css.slice(mobileIdx);
    expect(mobileBlock).toContain('.connect-picker { contain: none; height: auto; }');
    expect(mobileBlock).toContain('.connect-client-list { flex: none; max-height: 260px; }');
  });
});
