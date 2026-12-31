/**
 * JSDOM regressions for recent web-console cleanup issues.
 *
 * Covers:
 * - #1868 visible banners for collection/sessions/logs/metrics failures
 * - session filter injection into the current .log-controls container
 */

import { describe, it, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import yaml from 'js-yaml';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PACKAGE_VERSION } from '../../../src/generated/version.js';

let consoleHtml = '';
let setupSource = '';
let appSource = '';
let sessionsSource = '';
let logsSource = '';
let metricsSource = '';
let permissionsSource = '';

type TestWindow = JSDOM['window'] & typeof globalThis & Record<string, any>;

const DEFAULT_WAIT_MS = 25;
const TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS = 10;
const SESSION_FILTER_INJECTION_WAIT_MS = 40;

beforeAll(async () => {
  const base = join(process.cwd(), 'src/web/public');
  [consoleHtml, setupSource, appSource, sessionsSource, logsSource, metricsSource, permissionsSource] = await Promise.all([
    readFile(join(base, 'index.html'), 'utf8'),
    readFile(join(base, 'setup.js'), 'utf8'),
    readFile(join(base, 'app.js'), 'utf8'),
    readFile(join(base, 'sessions.js'), 'utf8'),
    readFile(join(base, 'logs.js'), 'utf8'),
    readFile(join(base, 'metrics.js'), 'utf8'),
    readFile(join(base, 'permissions.js'), 'utf8'),
  ]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDom(html: string): { window: JSDOM['window']; cleanup: () => void } {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
    url: 'http://localhost:41715',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });

  const win = dom.window as unknown as TestWindow;
  const intervalIds: number[] = [];
  const timeoutIds: number[] = [];
  const nativeSetInterval = win.setInterval.bind(win);
  const nativeSetTimeout = win.setTimeout.bind(win);
  win.matchMedia = jest.fn().mockReturnValue({
    matches: false,
    media: '',
    onchange: null,
    addListener() { /* legacy no-op */ },
    removeListener() { /* legacy no-op */ },
    addEventListener() { /* no-op */ },
    removeEventListener() { /* no-op */ },
    dispatchEvent() { return false; },
  });
  win.setInterval = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
    const id = nativeSetInterval(handler, timeout, ...args);
    intervalIds.push(id);
    return id;
  }) as typeof win.setInterval;
  win.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
    const id = nativeSetTimeout(handler, timeout, ...args);
    timeoutIds.push(id);
    return id;
  }) as typeof win.setTimeout;
  win.requestAnimationFrame = (cb: FrameRequestCallback) => win.setTimeout(() => cb(Date.now()), 0);
  win.cancelAnimationFrame = (id: number) => win.clearTimeout(id);
  win.scrollTo = jest.fn();
  win.CSS = { escape: (value: string) => value };
  win.fetch = jest.fn();
  win.DollhouseConsole = win.DollhouseConsole || {};
  win.DollhouseAuth = {
    apiFetch: jest.fn(),
    apiEventSource: jest.fn(),
  };

  return {
    window: win,
    cleanup: () => {
      for (const id of intervalIds) win.clearInterval(id);
      for (const id of timeoutIds) win.clearTimeout(id);
      dom.window.close();
    },
  };
}

function installBannerHelper(win: Record<string, any>) {
  win.DollhouseConsoleUI = {
    showBanner(targetId: string, bannerId: string, message: string) {
      const target = win.document.getElementById(targetId);
      if (!target) return;
      let banner = win.document.getElementById(bannerId);
      if (!banner) {
        banner = win.document.createElement('div');
        banner.id = bannerId;
        banner.className = 'tab-error-banner';
        target.prepend(banner);
      }
      banner.textContent = message;
      banner.hidden = false;
    },
    clearBanner(bannerId: string) {
      const banner = win.document.getElementById(bannerId);
      if (banner) banner.hidden = true;
    },
  };
}

function loadScript(win: JSDOM['window'], source: string) {
  const script = win.document.createElement('script');
  script.textContent = source;
  win.document.body.appendChild(script);
}

describe('Console background requests', () => {
  it.each([
    ['7', 7000],
    ['0', 0],
    ['bad', 15000],
  ] as const)('loads once and owns at most one timer for refresh=%s', (refresh, interval) => {
    const { window: win, cleanup } = createDom('<div id="metrics-dashboard-root"></div>');
    try {
      const start = jest.spyOn(win, 'setInterval');
      const stop = jest.spyOn(win, 'clearInterval');
      win.DollhouseAuth.apiFetch.mockResolvedValue({ ok: false });
      loadScript(win, metricsSource);
      win.DollhouseConsole.metrics.init(new URLSearchParams({ refresh }));
      expect(win.DollhouseAuth.apiFetch).toHaveBeenCalledTimes(1);
      expect(start.mock.calls.map(call => call[1])).toEqual(interval ? [interval] : []);
      win.document.querySelector<HTMLButtonElement>('[data-range="1h"]')!.click();
      expect(win.DollhouseAuth.apiFetch).toHaveBeenLastCalledWith(expect.stringContaining('latest=false'));
      win.DollhouseConsole.metrics.destroy();
      if (interval) expect(stop).toHaveBeenCalledWith(start.mock.results[0].value);
    } finally {
      cleanup();
    }
  });

  it('verifies an email link without a competing saved-license request', async () => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      win.history.replaceState(null, '', '#verify=123456');
      win.DollhouseAuth.apiFetch.mockResolvedValue({ ok: false });
      const license = { tier: 'free-commercial', status: 'active' };
      win.fetch = jest.fn<typeof fetch>().mockResolvedValue(Response.json({ license }));
      loadScript(win, setupSource);
      await wait(0);
      expect(win.fetch).toHaveBeenCalledTimes(1);
      expect(win.fetch).toHaveBeenCalledWith('/api/setup/license/verify', expect.objectContaining({ method: 'POST' }));
      expect(win.document.getElementById('license-active-details')?.hidden).toBe(false);
      expect(win.document.getElementById('license-verification')?.hidden).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('keeps a newer tier selection when the saved license arrives late', async () => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      win.DollhouseAuth.apiFetch.mockResolvedValue({ ok: false });
      win.fetch = jest.fn<typeof fetch>().mockResolvedValue(Response.json({ tier: 'agpl' }));
      loadScript(win, setupSource);
      const tier = win.document.querySelector<HTMLButtonElement>('[data-tier="paid-commercial"]')!;
      tier.click();
      await wait(0);
      expect(tier.getAttribute('aria-pressed')).toBe('true');
    } finally {
      cleanup();
    }
  });

  it.each(['saved license', 'verification link'])('confirms downgrades after an early tier change during %s loading', async source => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      const verifying = source === 'verification link';
      if (verifying) win.history.replaceState(null, '', '#verify=123456');
      const license = { tier: 'free-commercial', status: 'active' };
      win.DollhouseAuth.apiFetch.mockResolvedValue({ ok: false });
      win.fetch = jest.fn<typeof fetch>().mockResolvedValue(Response.json(verifying ? { license } : license));
      win.confirm = jest.fn(() => false);
      loadScript(win, setupSource);
      const tier = win.document.querySelector<HTMLButtonElement>('[data-tier="paid-commercial"]')!;
      tier.click();
      if (!verifying) {
        await wait(0);
        expect(tier.getAttribute('aria-pressed')).toBe('true');
      }
      win.document.querySelector<HTMLButtonElement>('[data-tier="agpl"]')!.click();
      await wait(0);
      expect(win.confirm).toHaveBeenCalledTimes(1);
      expect(win.fetch).toHaveBeenCalledTimes(1);
      expect(win.document.querySelector('.license-tier.is-selected')?.getAttribute('data-tier')).toBe(license.tier);
    } finally {
      cleanup();
    }
  });

  it('rechecks detected settings when the pinned version arrives last', async () => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      let finishVersion!: (response: Response) => void;
      const version = new Promise<Response>(resolve => { finishVersion = resolve; });
      const currentConfig = { command: 'npx', args: ['@dollhousemcp/mcp-server@2.1.0'] };
      win.fetch = jest.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
      win.DollhouseAuth.apiFetch.mockReturnValueOnce(version)
        .mockResolvedValueOnce(Response.json({ claude: { installed: true, currentConfig } }));
      loadScript(win, setupSource);
      win.document.querySelector<HTMLButtonElement>('[data-method="global"]')!.click();
      const install = win.document.querySelector<HTMLButtonElement>('[data-install-client="claude"]')!;
      await wait(0);
      expect(install.disabled).toBe(false);
      finishVersion(Response.json({ running: { version: '2.1.0' } }));
      await wait(0);
      expect(install.textContent).toBe('Already configured');
      expect(install.disabled).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('ignores startup detection that arrives after post-install verification', async () => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      let finishDetection!: (response: Response) => void;
      const startup = new Promise<Response>(resolve => { finishDetection = resolve; });
      const detected = (command: string) => Response.json({ claude: { installed: true, currentConfig: { command } } });
      win.fetch = jest.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
      win.DollhouseAuth.apiFetch.mockResolvedValueOnce({ ok: false })
        .mockReturnValueOnce(startup)
        .mockResolvedValueOnce(Response.json({ success: true }))
        .mockResolvedValueOnce(detected('updated'));
      loadScript(win, setupSource);
      win.document.querySelector<HTMLButtonElement>('[data-install-client="claude"]')!.click();
      await wait(0);
      const config = win.document.querySelector('#setup-panel-claude-desktop .setup-installed-notice code');
      expect(config?.textContent).toContain('updated');
      finishDetection(detected('stale'));
      await wait(0);
      expect(config?.textContent).toContain('updated');
    } finally {
      cleanup();
    }
  });

  it('restores the install button if scheduling the result reset fails', async () => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      const element = { name: 'Example', path: 'personas/example.md', _content: 'Example' };
      win.DollhouseAuth.apiFetch
        .mockResolvedValueOnce(Response.json({ elements: {}, totalCount: 0 }))
        .mockResolvedValueOnce(Response.json({ index: { personas: [element] } }))
        .mockResolvedValueOnce(Response.json({ success: true }));
      win.document.querySelector<HTMLDialogElement>('#element-modal')!.showModal = jest.fn();
      loadScript(win, appSource);
      await wait(0);
      win.document.querySelector<HTMLElement>('.element-card')!.click();
      const install = win.document.querySelector<HTMLButtonElement>('#btn-install')!;
      const label = install.textContent;
      const failure = new Error('Timer unavailable');
      const report = jest.spyOn(win.console, 'error').mockImplementation(() => {});
      jest.spyOn(win, 'setTimeout').mockImplementationOnce(() => { throw failure; });
      install.click();
      expect(install.disabled).toBe(true);
      await wait(0);
      expect(report).toHaveBeenCalledWith(expect.stringContaining('portfolio'), failure);
      expect(install.disabled).toBe(false);
      expect(install.textContent).toBe(label);
    } finally {
      cleanup();
    }
  });
});

describe('Web console cleanup regressions', () => {
  it('reads declared local folder descriptions without displaying memory entries as card text', async () => {
    const { window: win, cleanup } = createDom(consoleHtml);
    try {
      const button = win.document.createElement('button');
      button.id = 'btn-portfolio';
      win.document.body.appendChild(button);
      win.jsyaml = yaml;
      const text = jest.fn(async () => 'metadata:\n  description: Notes <img>\nentries:\n  - content: Private body');
      win.showDirectoryPicker = async () => ({
        async getDirectoryHandle(name: string) {
          if (name !== 'memories') throw new Error('No directory');
          return { entries: () => [['example.yaml', { kind: 'file', getFile: async () => ({ text }) }]] };
        },
      });
      win.DollhouseAuth.apiFetch
        .mockResolvedValueOnce(Response.json({ elements: {}, totalCount: 0 }))
        .mockResolvedValueOnce(Response.json({ index: {} }));
      loadScript(win, appSource);
      await wait(0);
      button.click();
      await wait(0);
      expect(text).toHaveBeenCalledTimes(1);
      const grid = win.document.querySelector('#elements-grid')!;
      expect(grid.querySelector('.card-description')?.textContent).toBe('Notes <img>');
      expect(grid.querySelector('.card-description img')).toBeNull();
      expect(grid.textContent).not.toContain('Private body');
    } finally {
      cleanup();
    }
  });

  it('shows the running server version in the footer', async () => {
    const { window: win, cleanup } = createDom(`
      <meta name="dollhouse-server-version" content="${PACKAGE_VERSION}">
      <button id="theme-toggle"></button>
      <span id="theme-toggle-icon"></span>
      <span id="theme-toggle-label"></span>
      <link id="hljs-theme-light">
      <link id="hljs-theme-dark">
      <div id="view-toggle"><button class="view-btn" data-view="grid"></button></div>
      <select id="sort-select"><option value="date-desc">date-desc</option></select>
      <input id="search-input">
      <div id="source-toggle"><button data-source="all"></button></div>
      <button id="btn-portfolio"></button>
      <div id="console-tabs"><button class="console-tab active" data-tab="portfolio"></button></div>
      <div id="tab-portfolio" class="tab-panel active"></div>
      <div id="stats"></div>
      <div><div id="type-filters"></div></div>
      <div id="topic-filters"></div>
      <div id="results-count"></div>
      <div id="results-announcer"></div>
      <div id="elements-grid"></div>
      <div id="pagination" hidden><button id="btn-prev-page"></button><button id="btn-next-page"></button><span id="page-info"></span></div>
      <div id="footer-version" aria-live="polite" aria-atomic="true"></div>
      <div id="footer-updated"></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/elements') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ elements: { personas: [] }, totalCount: 0 }),
        });
      }
      if (url === '/api/collection') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ index: { personas: [] } }),
        });
      }
      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.eval(appSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    expect(win.document.getElementById('footer-version')?.textContent).toBe(`Version: ${PACKAGE_VERSION}`);
    expect(win.document.getElementById('footer-version')?.getAttribute('aria-live')).toBe('polite');

    cleanup();
  });

  it('collapses wrapped console tabs into a menu instead of a second row', async () => {
    const { window: win, cleanup } = createDom(`
      <button id="theme-toggle"></button>
      <span id="theme-toggle-icon"></span>
      <span id="theme-toggle-label"></span>
      <link id="hljs-theme-light">
      <link id="hljs-theme-dark">
      <div id="view-toggle"><button class="view-btn" data-view="grid"></button></div>
      <select id="sort-select"><option value="date-desc">date-desc</option></select>
      <input id="search-input">
      <div id="source-toggle"><button data-source="all"></button></div>
      <button id="btn-portfolio"></button>
      <div class="header-nav-row">
        <div id="console-tabs">
          <button class="console-tab active" data-tab="portfolio">Portfolio</button>
          <button class="console-tab" data-tab="permissions">Permissions</button>
        </div>
        <div id="console-tab-menu-shell">
          <button id="console-tab-menu-toggle" hidden aria-expanded="false" aria-haspopup="menu"></button>
          <div id="console-tab-menu" role="menu" hidden></div>
        </div>
      </div>
      <div id="tab-portfolio" class="tab-panel active"></div>
      <div id="tab-permissions" class="tab-panel"></div>
      <div id="session-indicator"></div>
      <div id="stats"></div>
      <div><div id="type-filters"></div></div>
      <div id="topic-filters"></div>
      <div id="results-count"></div>
      <div id="results-announcer"></div>
      <div id="elements-grid"></div>
      <div id="pagination" hidden><button id="btn-prev-page"></button><button id="btn-next-page"></button><span id="page-info"></span></div>
      <div id="footer-updated"></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/elements') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ elements: { personas: [] }, totalCount: 0 }),
        });
      }
      if (url === '/api/collection') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ index: { personas: [] } }),
        });
      }
      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.eval(appSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    const tabButtons = Array.from(win.document.querySelectorAll('#console-tabs .console-tab')) as HTMLElement[];
    Object.defineProperty(tabButtons[0], 'offsetTop', { configurable: true, get: () => 0 });
    Object.defineProperty(tabButtons[1], 'offsetTop', { configurable: true, get: () => 24 });
    win.dispatchEvent(new win.Event('resize'));
    await wait(DEFAULT_WAIT_MS);

    const navRow = win.document.querySelector('.header-nav-row');
    const menuToggle = win.document.getElementById('console-tab-menu-toggle') as HTMLButtonElement | null;
    expect(navRow?.classList.contains('header-nav-row--collapsed')).toBe(true);
    expect(menuToggle?.hidden).toBe(false);

    menuToggle?.click();
    await wait(DEFAULT_WAIT_MS);
    const menuButton = win.document.querySelector('.console-tab-menu-item[data-tab="permissions"]') as HTMLButtonElement | null;
    expect(menuButton).not.toBeNull();
    menuButton?.click();
    await wait(DEFAULT_WAIT_MS);

    expect((win.document.querySelector('#console-tabs .console-tab.active') as HTMLElement | null)?.dataset.tab).toBe('permissions');
    expect(win.document.getElementById('tab-permissions')?.classList.contains('active')).toBe(true);

    cleanup();
  });

  it('supports keyboard navigation in the collapsed console tab menu', async () => {
    const { window: win, cleanup } = createDom(`
      <button id="theme-toggle"></button>
      <span id="theme-toggle-icon"></span>
      <span id="theme-toggle-label"></span>
      <link id="hljs-theme-light">
      <link id="hljs-theme-dark">
      <div id="view-toggle"><button class="view-btn" data-view="grid"></button></div>
      <select id="sort-select"><option value="date-desc">date-desc</option></select>
      <input id="search-input">
      <div id="source-toggle"><button data-source="all"></button></div>
      <button id="btn-portfolio"></button>
      <div class="header-nav-row">
        <div id="console-tabs">
          <button class="console-tab active" data-tab="portfolio">Portfolio</button>
          <button class="console-tab" data-tab="permissions">Permissions</button>
        </div>
        <div id="console-tab-menu-shell">
          <button id="console-tab-menu-toggle" hidden aria-expanded="false" aria-haspopup="menu"></button>
          <div id="console-tab-menu" role="menu" hidden></div>
        </div>
      </div>
      <div id="tab-portfolio" class="tab-panel active"></div>
      <div id="tab-permissions" class="tab-panel"></div>
      <div id="session-indicator"></div>
      <div id="stats"></div>
      <div><div id="type-filters"></div></div>
      <div id="topic-filters"></div>
      <div id="results-count"></div>
      <div id="results-announcer"></div>
      <div id="elements-grid"></div>
      <div id="pagination" hidden><button id="btn-prev-page"></button><button id="btn-next-page"></button><span id="page-info"></span></div>
      <div id="footer-updated"></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/elements') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ elements: { personas: [] }, totalCount: 0 }),
        });
      }
      if (url === '/api/collection') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ index: { personas: [] } }),
        });
      }
      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.eval(appSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    const tabButtons = Array.from(win.document.querySelectorAll('#console-tabs .console-tab')) as HTMLElement[];
    Object.defineProperty(tabButtons[0], 'offsetTop', { configurable: true, get: () => 0 });
    Object.defineProperty(tabButtons[1], 'offsetTop', { configurable: true, get: () => 24 });
    win.dispatchEvent(new win.Event('resize'));
    await wait(DEFAULT_WAIT_MS);

    const menuToggle = win.document.getElementById('console-tab-menu-toggle') as HTMLButtonElement | null;
    const menu = win.document.getElementById('console-tab-menu');
    menuToggle?.focus();
    menuToggle?.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await wait(DEFAULT_WAIT_MS);

    const menuItems = Array.from(win.document.querySelectorAll('.console-tab-menu-item')) as HTMLButtonElement[];
    expect(menu?.hidden).toBe(false);
    expect(win.document.activeElement).toBe(menuItems[0]);

    menuItems[0]?.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await wait(DEFAULT_WAIT_MS);
    expect(win.document.activeElement).toBe(menuItems[1]);

    menuItems[1]?.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(DEFAULT_WAIT_MS);
    expect(menu?.hidden).toBe(true);
    expect(win.document.activeElement).toBe(menuToggle);

    cleanup();
  });

  it('shows a visible collection banner when the community collection fetch fails', async () => {
    const { window: win, cleanup } = createDom(`
      <button id="theme-toggle"></button>
      <span id="theme-toggle-icon"></span>
      <span id="theme-toggle-label"></span>
      <link id="hljs-theme-light">
      <link id="hljs-theme-dark">
      <div id="view-toggle"><button class="view-btn" data-view="grid"></button></div>
      <select id="sort-select"><option value="date-desc">date-desc</option></select>
      <input id="search-input">
      <div id="source-toggle"><button data-source="all"></button></div>
      <button id="btn-portfolio"></button>
      <div id="console-tabs"><button class="console-tab active" data-tab="portfolio"></button></div>
      <div id="tab-portfolio" class="tab-panel active"></div>
      <div id="stats"></div>
      <div><div id="type-filters"></div></div>
      <div id="topic-filters"></div>
      <div id="results-count"></div>
      <div id="results-announcer"></div>
      <div id="elements-grid"></div>
      <div id="pagination" hidden><button id="btn-prev-page"></button><button id="btn-next-page"></button><span id="page-info"></span></div>
      <div id="footer-updated"></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/elements') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ elements: { personas: [] }, totalCount: 0 }),
        });
      }
      if (url === '/api/collection') {
        return Promise.reject(new Error('collection request failed'));
      }
      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.eval(appSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    const banner = win.document.getElementById('collection-error-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Community collection unavailable');
    expect(win.document.getElementById('tab-portfolio')?.firstElementChild?.id).toBe('collection-error-banner');

    cleanup();
  });

  it('shows a visible sessions banner when session fetch fails', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn().mockRejectedValue(new Error('network down'));
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };

    win.eval(sessionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    const banner = win.document.getElementById('sessions-error-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toBe('Failed to load sessions.');

    cleanup();
  });

  it('renders explicit client platform labels and update-available metadata in the session dropdown', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        sessions: [
          {
            sessionId: 'session-new',
            status: 'active',
            displayName: 'Bert',
            startedAt: '2026-04-20T18:00:00.000Z',
            isLeader: true,
            authenticated: true,
            kind: 'mcp',
            color: '#1d4ed8',
            serverVersion: '2.0.27',
            clientPlatform: 'claude-code',
            clientPlatformLabel: 'Claude Code',
          },
          {
            sessionId: 'session-old',
            status: 'active',
            displayName: 'Teddy',
            startedAt: '2026-04-20T17:30:00.000Z',
            isLeader: false,
            authenticated: false,
            kind: 'mcp',
            color: '#92400e',
            serverVersion: '2.0.26',
            clientPlatform: 'codex',
            clientPlatformLabel: 'Codex',
          },
          {
            sessionId: 'console-1',
            status: 'active',
            displayName: 'Web Console',
            startedAt: '2026-04-20T18:00:00.000Z',
            isLeader: false,
            authenticated: true,
            kind: 'console',
            color: '#6366f1',
            serverVersion: '2.0.27',
            clientPlatform: 'web-console',
            clientPlatformLabel: 'Web Console',
          },
        ],
      }),
    });
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };

    win.eval(sessionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    (win.document.querySelector('.session-box') as HTMLButtonElement | null)?.click();
    await wait(DEFAULT_WAIT_MS);

    const leaderItem = win.document.querySelector('.session-dropdown-item[data-session-id="session-new"]') as HTMLElement | null;
    const oldItem = win.document.querySelector('.session-dropdown-item[data-session-id="session-old"]') as HTMLElement | null;
    const consoleItem = win.document.querySelector('.session-dropdown-item[data-session-id="console-1"]') as HTMLElement | null;

    expect(leaderItem?.querySelector('.session-dropdown-version')?.textContent).toBe('v2.0.27');
    expect(leaderItem?.querySelector('.session-dropdown-client-label')?.textContent).toBe('Claude Code');

    expect(oldItem?.querySelector('.session-dropdown-version')?.textContent).toBe('v2.0.26');
    expect(oldItem?.querySelector('.session-dropdown-client-label')?.textContent).toBe('Codex');
    expect(oldItem?.querySelector('.session-dropdown-update')?.textContent).toBe('Update available');
    expect(oldItem?.querySelector('.session-dropdown-update')?.getAttribute('title')).toBe(
      'A newer local DollhouseMCP session version is active.',
    );

    expect(consoleItem?.querySelector('.session-dropdown-client-label')?.textContent).toBe('Web Console');

    cleanup();
  });

  it('handles prerelease update comparisons and missing platform metadata safely', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        sessions: [
          {
            sessionId: 'session-new',
            status: 'active',
            displayName: 'Bert',
            startedAt: '2026-04-20T18:00:00.000Z',
            isLeader: true,
            authenticated: true,
            kind: 'mcp',
            color: '#1d4ed8',
            serverVersion: '2.0.27-rc.17',
            clientPlatform: 'claude-code',
            clientPlatformLabel: 'Claude Code',
          },
          {
            sessionId: 'session-old',
            status: 'active',
            displayName: 'Teddy',
            startedAt: '2026-04-20T17:30:00.000Z',
            isLeader: false,
            authenticated: false,
            kind: 'mcp',
            color: '#92400e',
            serverVersion: '2.0.27-rc.16',
            clientPlatform: null,
            clientPlatformLabel: null,
          },
        ],
      }),
    });
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };

    win.eval(sessionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(DEFAULT_WAIT_MS);

    (win.document.querySelector('.session-box') as HTMLButtonElement | null)?.click();
    await wait(DEFAULT_WAIT_MS);

    const oldItem = win.document.querySelector('.session-dropdown-item[data-session-id="session-old"]') as HTMLElement | null;

    expect(oldItem?.querySelector('.session-dropdown-version')?.textContent).toBe('v2.0.27-rc.16');
    expect(oldItem?.querySelector('.session-dropdown-update')?.textContent).toBe('Update available');
    expect(oldItem?.querySelector('.session-dropdown-client-label')).toBeNull();

    cleanup();
  });

  it('injects the log session filter into .log-controls and populates active sessions', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        sessions: [
          {
            sessionId: 'session-1',
            status: 'active',
            displayName: 'Barbie',
            startedAt: '2026-04-09T10:00:00.000Z',
            isLeader: true,
            color: '#ff00ff',
          },
          {
            sessionId: 'session-2',
            status: 'ended',
            displayName: 'Ken',
            startedAt: '2026-04-09T10:05:00.000Z',
          },
        ],
      }),
    });
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };

    win.eval(sessionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(SESSION_FILTER_INJECTION_WAIT_MS);

    const select = win.document.getElementById('log-session-filter') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    expect(win.document.querySelector('#tab-logs .log-controls #log-session-filter')).not.toBeNull();
    expect(select?.options).toHaveLength(2);
    expect(select?.options[1].value).toBe('session-1');
    expect(select?.options[1].textContent).toContain('Barbie');
    expect(select?.options[1].textContent).toContain('(leader)');

    cleanup();
  });

  it('keeps aggregate policy sources visible when selecting a persisted policy session', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
      <div id="console-tabs"><button class="console-tab" data-tab="permissions">Permissions</button></div>
      <div id="permissions-dashboard-root"></div>
    `);

    const apiFetch = jest.fn((url: string) => {
      if (url === '/api/sessions') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            sessions: [{
              sessionId: 'console-1',
              status: 'active',
              displayName: 'Web Console',
              startedAt: '2026-04-13T20:00:00.000Z',
              isLeader: false,
              authenticated: true,
              kind: 'console',
              color: '#6366f1',
            }],
          }),
        });
      }

      if (url === '/api/permissions/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            activeElementCount: 2,
            hasAllowlist: true,
            denyPatterns: ['Bash:rm -rf *', 'Bash:git clean -f*'],
            allowPatterns: [],
            confirmPatterns: ['Bash:git push*'],
            elements: [
              {
                type: 'ensemble',
                element_name: 'drawing-room-safety',
                description: 'Shared baseline restrictions',
                allowPatterns: ['Bash:git status*'],
                allowRules: ['Bash:git status*'],
                confirmPatterns: [],
                confirmRules: [],
                denyPatterns: [],
                denyRules: [],
                sessionIds: ['session-alpha'],
              },
              {
                type: 'agent',
                element_name: 'autonomy-scout-demo',
                description: 'Selected session details',
                allowPatterns: ['mcp__DollhouseMCP__mcp_aql_read*'],
                allowRules: ['mcp__DollhouseMCP__mcp_aql_read*'],
                confirmPatterns: ['mcp__DollhouseMCP__mcp_aql_execute*'],
                confirmRules: ['mcp__DollhouseMCP__mcp_aql_execute*'],
                denyPatterns: ['mcp__DollhouseMCP__mcp_aql_delete*'],
                denyRules: ['mcp__DollhouseMCP__mcp_aql_delete*'],
                sessionIds: ['session-focus'],
              },
            ],
            knownSessions: [
              { sessionId: 'session-alpha', displayName: 'session-alpha', source: 'policy' },
              { sessionId: 'session-focus', displayName: 'session-focus', source: 'policy' },
            ],
            recentDecisions: [],
            permissionPromptActive: false,
            allowRules: ['Bash:git status*'],
            confirmRules: ['Bash:git push*'],
            denyRules: ['Bash:rm -rf *', 'Bash:git clean -f*'],
          }),
        });
      }

      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.DollhouseAuth.apiFetch = apiFetch;
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };

    win.eval(sessionsSource);
    win.eval(permissionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    win.DollhouseConsole.permissions.init();
    await wait(200);

    expect(win.document.getElementById('perm-source-list')?.textContent).toContain('No active elements with policies');
    expect(win.document.getElementById('perm-selected-card')?.hidden).toBe(true);

    const sessionBox = win.document.querySelector('.session-box') as HTMLButtonElement | null;
    expect(sessionBox).not.toBeNull();
    sessionBox?.click();
    await wait(DEFAULT_WAIT_MS);

    const debugHeading = Array.from(win.document.querySelectorAll('.session-dropdown-heading'))
      .map(node => node.textContent);
    expect(debugHeading.some(text => text?.includes('Persisted Policy State (Debug Info)'))).toBe(true);
    const debugToggle = win.document.querySelector('.session-dropdown-switch') as HTMLButtonElement | null;
    expect(debugToggle?.dataset.state).toBe('off');
    expect(win.document.querySelector('.session-dropdown-item[data-session-id="session-focus"]')).toBeNull();

    debugToggle?.click();
    await wait(DEFAULT_WAIT_MS);

    expect((win.document.querySelector('.session-dropdown') as HTMLDivElement | null)?.hidden).toBe(false);
    const enabledToggle = win.document.querySelector('.session-dropdown-switch') as HTMLButtonElement | null;
    expect(enabledToggle?.dataset.state).toBe('on');

    const persistedItem = win.document.querySelector('.session-dropdown-item[data-session-id="session-focus"]') as HTMLElement | null;
    expect(persistedItem).not.toBeNull();
    persistedItem?.click();
    await wait(DEFAULT_WAIT_MS);

    const sourceItems = Array.from(win.document.querySelectorAll('#perm-source-list .perm-source-item'));
    expect(sourceItems).toHaveLength(2);
    expect(win.document.getElementById('perm-source-list')?.textContent).toContain('drawing-room-safety');
    expect(win.document.getElementById('perm-source-list')?.textContent).toContain('autonomy-scout-demo');
    expect(win.document.getElementById('perm-allow-list')?.textContent).toContain('Bash:git status*');

    const highlighted = win.document.querySelectorAll('#perm-source-list .perm-source-item--selected');
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]?.textContent).toContain('autonomy-scout-demo');

    const selectedCard = win.document.getElementById('perm-selected-card');
    expect(selectedCard?.hidden).toBe(false);
    expect(win.document.getElementById('perm-selected-title')?.textContent).toContain('session-focus');
    expect(win.document.getElementById('perm-selected-badge')?.textContent).toContain('Persisted Policy State (Debug Info)');
    expect(win.document.getElementById('perm-selected-source-list')?.textContent).toContain('autonomy-scout-demo');
    expect(win.document.getElementById('perm-selected-deny-list')?.textContent).toContain('mcp__DollhouseMCP__mcp_aql_delete*');
    const selectedSessionRequests = apiFetch.mock.calls
      .map(([url]) => url)
      .filter((url): url is string => typeof url === 'string' && url.includes('sessionId=session-focus'));
    expect(selectedSessionRequests).toHaveLength(0);

    const currentSessionBox = win.document.querySelector('.session-box') as HTMLButtonElement | null;
    currentSessionBox?.click();
    await wait(DEFAULT_WAIT_MS);
    const hideToggle = win.document.querySelector('.session-dropdown-switch') as HTMLButtonElement | null;
    hideToggle?.click();
    await wait(DEFAULT_WAIT_MS);

    expect(win.document.querySelector('.session-dropdown-item[data-session-id="session-focus"]')).toBeNull();
    expect(win.document.getElementById('perm-selected-card')?.hidden).toBe(true);
    expect(win.document.getElementById('perm-source-list')?.textContent).toContain('No active elements with policies');

    cleanup();
  });

  it('shows invalid gatekeeper warnings in the permissions dashboard without hiding the source', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
      <div id="console-tabs"><button class="console-tab" data-tab="permissions">Permissions</button></div>
      <div id="permissions-dashboard-root"></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/sessions') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessions: [] }),
        });
      }

      if (url === '/api/permissions/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            activeElementCount: 1,
            hasAllowlist: false,
            denyPatterns: [],
            allowPatterns: [],
            confirmPatterns: [],
            denyRules: [],
            allowRules: [],
            confirmRules: [],
            invalidPolicyElementCount: 1,
            advisory: '1 active element has malformed gatekeeper policy. The element remains active, but that policy is not enforceable until fixed.',
            elements: [
              {
                type: 'skill',
                element_name: 'broken-guardian',
                description: 'Still useful, but with bad policy',
                allowPatterns: [],
                allowRules: [],
                confirmPatterns: [],
                confirmRules: [],
                denyPatterns: [],
                denyRules: [],
                invalidGatekeeperPolicy: true,
                invalidGatekeeperMessage: 'externalRestrictions must be nested under gatekeeper',
              },
            ],
            recentDecisions: [],
            permissionPromptActive: false,
          }),
        });
      }

      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };

    win.eval(sessionsSource);
    win.eval(permissionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    win.DollhouseConsole.permissions.init();
    await wait(200);

    expect(win.document.getElementById('perm-all-invalid-policy-summary')?.textContent).toContain('malformed gatekeeper policy');
    expect(win.document.getElementById('perm-source-list')?.textContent).toContain('broken-guardian');
    expect(win.document.getElementById('perm-source-list')?.textContent).toContain('policy invalid');

    cleanup();
  });

  it('renders the authority card as a human-only control and disables unsupported authoritative hosts', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
      <div id="console-tabs"><button class="console-tab" data-tab="permissions">Permissions</button></div>
      <div id="permissions-dashboard-root"></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/sessions') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessions: [] }),
        });
      }

      if (url === '/api/permissions/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            activeElementCount: 0,
            hasAllowlist: false,
            denyPatterns: [],
            allowPatterns: [],
            confirmPatterns: [],
            denyRules: [],
            allowRules: [],
            confirmRules: [],
            elements: [],
            knownSessions: [],
            recentDecisions: [],
            permissionPromptActive: false,
            authority: {
              defaultMode: 'shared',
              hosts: {
                'claude-code': { mode: 'shared', updatedAt: '2026-04-17T14:00:00.000Z' },
                codex: { mode: 'off', updatedAt: '2026-04-17T14:00:00.000Z' },
              },
            },
            authoritySupportedHosts: ['claude-code', 'codex'],
          }),
        });
      }

      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };

    win.eval(sessionsSource);
    win.eval(permissionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    win.DollhouseConsole.permissions.init();
    await wait(SESSION_FILTER_INJECTION_WAIT_MS);

    expect(win.document.getElementById('perm-authority-card')?.hidden).toBe(false);
    expect(win.document.getElementById('perm-authority-note')?.textContent).toContain('Human-only control');
    expect(win.document.getElementById('perm-authority-authoritative-note')?.hidden).toBe(true);
    expect(win.document.getElementById('perm-authority-dirty-state')?.hidden).toBe(true);
    expect(win.document.getElementById('perm-authority-current-host-list')?.textContent).toContain('Claude Code');
    expect(win.document.getElementById('perm-authority-current-host-list')?.textContent).toContain('Codex');
    expect(win.document.getElementById('perm-authority-option-off')?.textContent).toContain('steps out of the way');
    expect(win.document.getElementById('perm-authority-selected-host')?.textContent).toContain('Claude Code');

    const authoritativeRadio = win.document.getElementById('perm-authority-mode-authoritative') as HTMLInputElement | null;
    expect(authoritativeRadio?.disabled).toBe(false);

    const codexHostButton = win.document.querySelector('.perm-authority-current-host[data-host="codex"]') as HTMLButtonElement | null;
    expect(codexHostButton).not.toBeNull();
    codexHostButton?.click();
    await wait(DEFAULT_WAIT_MS);

    expect(authoritativeRadio?.disabled).toBe(true);
    expect(win.document.getElementById('perm-authority-authoritative-note')?.hidden).toBe(false);
    expect(win.document.getElementById('perm-authority-authoritative-note')?.textContent).toContain('Claude Code only');
    expect(win.document.getElementById('perm-authority-selected-host')?.textContent).toContain('Codex');

    const sharedRadio = win.document.getElementById('perm-authority-mode-shared') as HTMLInputElement | null;
    sharedRadio!.checked = true;
    sharedRadio!.dispatchEvent(new win.Event('change', { bubbles: true }));
    await wait(DEFAULT_WAIT_MS);

    expect(win.document.getElementById('perm-authority-dirty-state')?.hidden).toBe(false);
    expect(win.document.getElementById('perm-authority-dirty-state')?.textContent).toContain('Codex');
    expect(win.document.getElementById('perm-authority-save-btn')?.textContent).toContain('Save Shared Permissioning Mode for Codex');
    expect((win.document.getElementById('perm-authority-save-shell') as HTMLElement | null)?.dataset.dirty).toBe('true');

    cleanup();
  });

  it('posts authority-mode changes from the permissions card through the human-only local API', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
      <div id="console-tabs"><button class="console-tab" data-tab="permissions">Permissions</button></div>
      <div id="permissions-dashboard-root"></div>
    `);

    const apiFetch = jest.fn((url: string, options?: any) => {
      if (url === '/api/sessions') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessions: [] }),
        });
      }

      if (url === '/api/permissions/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            activeElementCount: 0,
            hasAllowlist: false,
            denyPatterns: [],
            allowPatterns: [],
            confirmPatterns: [],
            denyRules: [],
            allowRules: [],
            confirmRules: [],
            elements: [],
            knownSessions: [],
            recentDecisions: [],
            permissionPromptActive: false,
            authority: {
              defaultMode: 'shared',
              hosts: {
                'claude-code': { mode: 'shared', updatedAt: '2026-04-17T14:00:00.000Z' },
              },
            },
            authoritySupportedHosts: ['claude-code'],
          }),
        });
      }

      if (url === '/api/permissions/authority') {
        expect(options?.method).toBe('POST');
        expect(JSON.parse(options?.body || '{}')).toEqual({
          host: 'claude-code',
          mode: 'authoritative',
          reason: 'Hands-off bridge run',
        });

        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            success: true,
            authority: {
              defaultMode: 'shared',
              hosts: {
                'claude-code': {
                  mode: 'authoritative',
                  updatedAt: '2026-04-17T14:05:00.000Z',
                  lastSyncedAt: '2026-04-17T14:05:00.000Z',
                },
              },
            },
          }),
        });
      }

      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.DollhouseAuth.apiFetch = apiFetch;
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };
    win.confirm = jest.fn().mockReturnValue(true);

    win.eval(sessionsSource);
    win.eval(permissionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    win.DollhouseConsole.permissions.init();
    await wait(SESSION_FILTER_INJECTION_WAIT_MS);

    const authoritativeRadio = win.document.getElementById('perm-authority-mode-authoritative') as HTMLInputElement | null;
    authoritativeRadio!.checked = true;
    authoritativeRadio!.dispatchEvent(new win.Event('change', { bubbles: true }));

    const reasonInput = win.document.getElementById('perm-authority-reason') as HTMLInputElement | null;
    reasonInput!.value = 'Hands-off bridge run';
    reasonInput!.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(reasonInput?.getAttribute('placeholder')).toContain('permission authority mode');

    const saveButton = win.document.getElementById('perm-authority-save-btn') as HTMLButtonElement | null;
    expect(saveButton?.textContent).toContain('Save Dollhouse-Controlled Permissions Mode for Claude Code');
    expect(win.document.getElementById('perm-authority-dirty-state')?.textContent).toContain('Unsaved change');
    saveButton?.click();
    await wait(DEFAULT_WAIT_MS);

    expect(win.confirm).toHaveBeenCalled();
    expect(win.document.getElementById('perm-authority-current-host-list')?.textContent).toContain('Dollhouse-Controlled Permissions');
    expect(win.document.getElementById('perm-authority-message')?.textContent).toContain('Saved Dollhouse-Controlled Permissions mode');
    expect((win.document.getElementById('perm-authority-save-shell') as HTMLElement | null)?.dataset.dirty).toBe('false');
    expect(win.document.getElementById('perm-authority-save-btn')?.textContent).toContain('Saved for Claude Code');

    cleanup();
  });

  it('ignores malformed persisted policy session entries in the picker', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
    `);

    win.DollhouseAuth.apiFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        sessions: [{
          sessionId: 'console-1',
          status: 'active',
          displayName: 'Web Console',
          startedAt: '2026-04-13T20:00:00.000Z',
          isLeader: false,
          authenticated: true,
          kind: 'console',
          color: '#6366f1',
        }],
      }),
    });
    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };

    win.eval(sessionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    await wait(SESSION_FILTER_INJECTION_WAIT_MS);

    win.DollhouseSessions.setPolicySessions([
      null,
      { sessionId: '', displayName: 'empty' },
      { sessionId: 'session-good', displayName: 'session-good' },
      { sessionId: 'session-good', displayName: 'duplicate' },
      { sessionId: 42, displayName: 'bad-type' },
    ]);

    expect(Array.from((win.document.getElementById('log-session-filter') as HTMLSelectElement | null)?.options ?? []).map(option => option.value)).toEqual([
      '',
      'console-1',
    ]);

    const sessionBox = win.document.querySelector('.session-box') as HTMLButtonElement | null;
    sessionBox?.click();
    await wait(DEFAULT_WAIT_MS);
    const debugToggle = win.document.querySelector('.session-dropdown-switch') as HTMLButtonElement | null;
    expect(debugToggle?.dataset.state).toBe('off');
    debugToggle?.click();
    await wait(DEFAULT_WAIT_MS);

    const select = win.document.getElementById('log-session-filter') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    const options = Array.from(select?.options ?? []).map(option => ({
      value: option.value,
      label: option.textContent,
    }));

    expect(options).toEqual([
      { value: '', label: 'All Sessions' },
      { value: 'console-1', label: 'Web Console' },
      { value: 'session-good', label: 'session-good (policy only)' },
    ]);

    cleanup();
  });

  it('renders an expanded audit modal with scrollable decision context details', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
      <div id="console-tabs"><button class="console-tab" data-tab="permissions">Permissions</button></div>
      <div id="permissions-dashboard-root"></div>
    `);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(win.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/sessions') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessions: [] }),
        });
      }

      if (url === '/api/permissions/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            activeElementCount: 1,
            hasAllowlist: false,
            denyPatterns: [],
            allowPatterns: [],
            confirmPatterns: [],
            denyRules: [],
            allowRules: [],
            confirmRules: [],
            elements: [],
            recentDecisions: [
              {
                id: 'd-1',
                timestamp: '2026-04-15T20:10:11.000Z',
                tool_name: 'Edit',
                decision: 'ask',
                reason: 'Needs confirmation before editing a protected file.',
                platform: 'cursor',
                target: '/opt/dollhouse/important.txt',
                targetLabel: 'File',
                details: [
                  { label: 'Platform', value: 'cursor', monospace: true },
                  { label: 'File', value: '/opt/dollhouse/important.txt', monospace: true },
                  { label: 'Matched Pattern', value: 'Edit:*', monospace: true },
                ],
              },
            ],
            permissionPromptActive: false,
          }),
        });
      }

      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
      permissionDetailRefreshSpinnerDelayMs: 0,
    };

    win.eval(sessionsSource);
    win.eval(permissionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    win.DollhouseConsole.permissions.init();
    await wait(SESSION_FILTER_INJECTION_WAIT_MS + DEFAULT_WAIT_MS);

    const openButton = win.document.getElementById('perm-feed-expand-btn') as HTMLButtonElement | null;
    expect(openButton).not.toBeNull();
    openButton?.click();
    await wait(DEFAULT_WAIT_MS);

    const modal = win.document.getElementById('perm-audit-modal');
    const modalFeed = win.document.getElementById('perm-audit-modal-feed');
    expect(modal?.hasAttribute('open')).toBe(true);
    expect(win.document.getElementById('perm-audit-modal-title')?.textContent).toContain('All Sessions Audit View');
    expect(modalFeed?.textContent).toContain('Needs confirmation before editing a protected file.');
    expect(modalFeed?.textContent).toContain('/opt/dollhouse/important.txt');
    expect(modalFeed?.textContent).toContain('Matched Pattern');
    expect(modalFeed?.textContent).toContain('Exact Time');
    expect(modalFeed?.querySelector('.perm-audit-entry')).not.toBeNull();

    const details = modalFeed?.querySelector('details') as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    details?.setAttribute('open', '');

    const copyButton = win.document.getElementById('perm-audit-copy-btn') as HTMLButtonElement | null;
    expect(copyButton).not.toBeNull();
    expect(copyButton?.parentElement?.classList.contains('modal-header-actions')).toBe(true);
    expect(copyButton?.nextElementSibling?.id).toBe('perm-audit-modal-close');
    copyButton?.click();
    await wait(DEFAULT_WAIT_MS);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain('# DollhouseMCP Permissions Audit');
    expect(writeText.mock.calls[0][0]).toContain('## 1. Edit');
    expect(writeText.mock.calls[0][0]).toContain('Matched Pattern: Edit:*');

    const closeButton = win.document.getElementById('perm-audit-modal-close') as HTMLButtonElement | null;
    closeButton?.click();
    await wait(DEFAULT_WAIT_MS);
    expect(modal?.hasAttribute('open')).toBe(false);

    cleanup();
  });

  it('falls back to selection-based copy when the clipboard API write fails', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="session-indicator"></div>
      <div id="tab-logs"><div class="log-controls"></div></div>
      <div id="console-tabs"><button class="console-tab" data-tab="permissions">Permissions</button></div>
      <div id="permissions-dashboard-root"></div>
    `);

    const writeText = jest.fn().mockRejectedValue(new Error('clipboard denied'));
    Object.defineProperty(win.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const execCommand = jest.fn().mockImplementation((command: string) => {
      if (command !== 'copy') {
        return false;
      }
      const event = new win.Event('copy', { bubbles: true, cancelable: true }) as Event & {
        clipboardData?: { setData: jest.Mock };
      };
      event.clipboardData = { setData: jest.fn() };
      win.document.dispatchEvent(event);
      return true;
    });
    Object.defineProperty(win.document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    win.DollhouseAuth.apiFetch = jest.fn((url: string) => {
      if (url === '/api/sessions') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ sessions: [] }),
        });
      }

      if (url === '/api/permissions/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            activeElementCount: 1,
            hasAllowlist: false,
            denyPatterns: [],
            allowPatterns: [],
            confirmPatterns: [],
            denyRules: [],
            allowRules: [],
            confirmRules: [],
            elements: [],
            recentDecisions: [
              {
                id: 'd-1',
                timestamp: '2026-04-15T20:10:11.000Z',
                tool_name: 'Edit',
                decision: 'ask',
                reason: 'Needs confirmation before editing a protected file.',
                platform: 'cursor',
                target: '/opt/dollhouse/important.txt',
                targetLabel: 'File',
                details: [
                  { label: 'Platform', value: 'cursor', monospace: true },
                ],
              },
            ],
            permissionPromptActive: false,
          }),
        });
      }

      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    win.DollhouseConsole = { logs: { refilter: jest.fn() } };
    win.DollhouseConsoleConfig = {
      sessionFilterInjectionRetryIntervalMs: TEST_SESSION_FILTER_INJECTION_RETRY_INTERVAL_MS,
      sessionFilterInjectionMaxRetries: 5,
    };

    win.eval(sessionsSource);
    win.eval(permissionsSource);
    win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
    win.DollhouseConsole.permissions.init();
    await wait(SESSION_FILTER_INJECTION_WAIT_MS);

    const openButton = win.document.getElementById('perm-feed-expand-btn') as HTMLButtonElement | null;
    openButton?.click();
    await wait(DEFAULT_WAIT_MS);

    const copyButton = win.document.getElementById('perm-audit-copy-btn') as HTMLButtonElement | null;
    copyButton?.click();
    await wait(DEFAULT_WAIT_MS);

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copyButton?.textContent).toBe('Copied!');

    cleanup();
  });

  it('shows a visible logs banner when the SSE stream disconnects', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="tab-logs"></div>
      <div id="log-viewer-root"></div>
    `);
    installBannerHelper(win);

    const eventSource = {
      onopen: null as null | (() => void),
      onmessage: null as null | ((event: MessageEvent) => void),
      onerror: null as null | (() => void),
      close: jest.fn(),
    };
    win.DollhouseAuth.apiEventSource = jest.fn().mockReturnValue(eventSource);

    win.eval(logsSource);
    win.DollhouseConsole.logs.init();
    eventSource.onerror?.();

    const banner = win.document.getElementById('logs-error-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toBe('Connection lost - reconnecting...');

    cleanup();
  });

  it('shows a visible metrics banner when the latest metrics fetch fails', async () => {
    const { window: win, cleanup } = createDom(`
      <div id="tab-metrics"></div>
      <div id="metrics-dashboard-root"></div>
    `);
    installBannerHelper(win);

    win.DollhouseAuth.apiFetch = jest.fn().mockRejectedValue(new Error('metrics unavailable'));

    win.eval(metricsSource);
    win.DollhouseConsole.metrics.init();
    await wait(DEFAULT_WAIT_MS);

    const banner = win.document.getElementById('metrics-error-banner');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toBe('Failed to load metrics — retrying...');

    cleanup();
  });

});
