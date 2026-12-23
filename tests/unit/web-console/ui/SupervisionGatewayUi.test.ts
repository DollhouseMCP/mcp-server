/* global document */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { effect, status } from '../../../helpers/web-console/gatewayFixture.js';

const get = jest.fn<(path: string) => Promise<{ status: number; body: unknown }>>();
const post = jest.fn<(...args: unknown[]) => Promise<{ status: number }>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api.js', () => ({
  get, post, del: jest.fn(), put: jest.fn(), patch: jest.fn(), login: jest.fn(), logout: jest.fn(),
  whoami: async () => null, stepUp: jest.fn(), stepDown: jest.fn(),
}));
const gateway = await import('../../../../src/web-console/ui/supervision-gateway.js');
const integrations = await import('../../../../src/web-console/ui/integrations.js');
const dom = new JSDOM('<main></main>', { pretendToBeVisual: true, url: 'https://console.example.test/ui/' });
const globals = ['document', 'location', 'localStorage', 'CustomEvent', 'addEventListener', 'removeEventListener', 'dispatchEvent'] as const;
const toast = jest.fn();
const viewCorrelated = jest.fn();
const ctx = { hasRoute: () => true, toast, viewCorrelated };
const path = '/me/supervision-gateway';
const payload = '<img src=x onerror="throw 1">';
let shell: typeof import('../../../../src/web-console/ui/app.js');
let destroy: (() => void) | undefined;
const settle = () => jest.advanceTimersByTimeAsync(0);
function find(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error('Missing ' + selector);
  return element;
}
function click(label: string, parent: string) {
  const target = [...find(parent).querySelectorAll('button')].find(item => item.textContent === label);
  if (!target) throw new Error('Missing ' + label);
  target.click();
}
function query() {
  const call = get.mock.calls.filter(([url]) => url.includes('/ledger?')).at(-1)!;
  return new URL(call[0], dom.window.location.origin).searchParams;
}
beforeAll(async () => {
  for (const name of globals) {
    const value = dom.window[name];
    const bound = name.endsWith('EventListener') || name === 'dispatchEvent';
    Object.defineProperty(globalThis, name, { configurable: true, value: bound ? (value as typeof dom.window.addEventListener).bind(dom.window) : value });
  }
  shell = await import('../../../../src/web-console/ui/app.js');
});
afterAll(() => {
  dom.window.close();
  for (const name of globals) Reflect.deleteProperty(globalThis, name);
});
beforeEach(() => {
  jest.useFakeTimers();
  document.body.innerHTML = '<button class="console-tab" data-tab="gateway" hidden>Supervision Gateway</button><main></main>';
  get.mockImplementation(async url => {
    if (url === '/me/integrations') return { status: 200, body: { integrations: [] } };
    if (url.endsWith('/status')) return { status: 200, body: { linked: true, ...status } };
    if (url.endsWith('/approvals')) return { status: 200, body: { approvals: [
      { source: 'supervision_gateway', approval_id: 'gateway-hold', session_id: 's', tool_name: payload,
        allowed_scopes: ['once'], expires_at: new Date(Date.now() + 60000).toISOString() },
      { source: 'mcp_aql', approval_id: 'local', session_id: 's', tool_name: 'Read', allowed_scopes: ['once'] },
    ] } };
    if (url.endsWith('/effect')) return { status: 200, body: { ...effect, trace: [payload] } };
    return { status: 200, body: { items: [{ ...effect, tool_name: payload }], page: 1, total_pages: 3 } };
  });
});
afterEach(() => {
  destroy?.();
  destroy = undefined;
  jest.useRealTimers();
  jest.clearAllMocks();
});

describe('conditional gateway console', () => {
  it('keeps the standalone nav clean and the connection card passive', async () => {
    const metadata = { hasRoutes: () => true, hasRoute: () => true };
    shell.configureAvailableTabs(metadata);
    expect(find('[data-tab=gateway]').hidden).toBe(true);
    await integrations.init(find('main'), { hasRoute: (_method: string, url: string) => url === path + '/link' });
    expect(find('.gateway-card').textContent).toContain('Ask your administrator');
    expect(get.mock.calls.map(([url]) => url)).toEqual(['/me/integrations']);
    shell.configureAvailableTabs({ ...metadata, gatewayLinked: true });
    expect(find('[data-tab=gateway]').hidden).toBe(false);
  });

  it('shows grace, both credit thresholds and single-use decisions with countdown and conflict handling', async () => {
    destroy = gateway.init(find('main'), ctx);
    await settle();
    const summary = find('.gateway-card');
    expect(summary.textContent).toContain('GraceReadOnly');
    expect(summary.textContent).toContain('80%');
    expect(summary.textContent).toContain('9 deterministic checks cost 0 credits');
    expect(gateway.overview({ ...status, metering: { ...status.metering, used: 100 } }).textContent).toContain('100%');
    expect(find('.gateway-queue').textContent).toContain('MCP-AQL');
    expect(find('.gateway-queue').textContent).toContain('Supervision Gateway');
    await jest.advanceTimersByTimeAsync(1000);
    expect(find('.gateway-queue').textContent).toContain('0:59 left');
    post.mockResolvedValue({ status: 409 });
    click('Deny', '.gateway-queue');
    await settle();
    expect(post).toHaveBeenCalledWith(path + '/approvals/hold/decision', { body: { session_id: 's', decision: 'deny' } });
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('expired'), 'warn');
  });

  it('queries the full ledger, anchors the drawer, escapes traces and preserves audit filters', async () => {
    destroy = gateway.init(find('main'), ctx);
    await settle();
    expect(document.querySelectorAll('.gateway-ledger .data-list-pager')).toHaveLength(2);
    const ledger = '.gateway-ledger';
    click('When', ledger);
    await settle();
    expect(query().get('sort_dir')).toBe('asc');
    const input = find(ledger + ' [name=q]') as HTMLInputElement;
    input.value = 'a & b';
    input.dispatchEvent(new dom.window.Event('input'));
    await jest.advanceTimersByTimeAsync(600);
    const mode = find(ledger + ' [name=mode]') as HTMLSelectElement;
    mode.value = 'enforce';
    mode.dispatchEvent(new dom.window.Event('change'));
    await settle();
    click('Next', ledger);
    await settle();
    expect(Object.fromEntries(query())).toMatchObject({ page: '2', page_size: '50', mode: 'enforce', q: 'a & b' });
    const row = find(ledger + ' .data-list-row');
    const viewport = find(ledger + ' .data-list-viewport');
    viewport.scrollTop = 120;
    row.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(viewport.scrollTop).toBe(120);
    expect(document.activeElement).toBe(row);
    expect(find('.data-list-drawer').textContent).toContain('Open Deep Trace in Gateway Console');
    expect(find('.data-list-drawer').textContent).toContain('onerror');
    expect(document.querySelector('img')).toBeNull();
    click('Gatekeeper audit by Correlation ID', '.data-list-drawer');
    expect(viewCorrelated).toHaveBeenCalledWith('audit', { correlation_id: 'corr' });
    click('Reset', ledger);
    await settle();
    expect(query().has('mode')).toBe(false);
    expect(query().get('page')).toBe('1');
    expect(document.querySelector('.data-list-drawer')).toBeNull();
  });
});
