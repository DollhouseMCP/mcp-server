/* global document */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { gatewayApproval } from '../../../../src/web-console/modules/supervision/GatewayApprovals.js';
import { statusSchema } from '../../../../src/web-console/modules/supervision/GatewayContract.js';
import { effect, graceStatus, pendingConfirmation, status, unconfiguredStatus } from '../../../helpers/web-console/gatewayFixture.js';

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
    if (url.endsWith('/status')) return { status: 200, body: { linked: true, ...statusSchema.parse(status) } };
    if (url.endsWith('/approvals')) return { status: 200, body: { approvals: [
      gatewayApproval(pendingConfirmation()),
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

  it('shows grace dates from Unix seconds in the local time zone', () => {
    const summary = gateway.overview(statusSchema.parse(graceStatus));
    const banner = summary.querySelector('.gateway-warning').textContent;
    expect(banner).toContain('Read-only grace period');
    expect(banner).toContain(new Date('2027-01-21T02:53:20Z').toLocaleString());
    expect(banner).toContain(new Date('2027-02-20T02:53:20Z').toLocaleString());
    expect(banner).not.toContain('1970');
  });

  it.each(['invalid', 'not_configured', 'revoked', 'disabled'])('explains %s and unavailable snapshots', module_gateway => {
    const entitlement = ['invalid', 'not_configured'].includes(module_gateway) ? { module_gateway } : { module_gateway, retention: '30d' };
    const card = gateway.overview(statusSchema.parse({ ...unconfiguredStatus, entitlement }));
    expect(card.querySelector('.gateway-warning').textContent).toContain(module_gateway.replaceAll('_', ' '));
    expect(card.textContent).toContain('Supervision Credit metering is currently unavailable.');
    expect(card.querySelector('progress')).toBeNull();
    expect(card.textContent).not.toMatch(/undefined|null|NaN/u);
    const values = Array.from(card.querySelectorAll('strong'), (field: Element) => field.textContent);
    expect(values).toEqual(['enforce', '—', '—', '—', module_gateway.replaceAll('_', ' '), 'retention' in entitlement ? '30d' : '—']);
  });

  it('deduplicates credit thresholds and keeps custom alert messages', () => {
    const metering = { ...status.metering, credits_used: 100, remaining: 0,
      alerts: [80, '80%', 100, { threshold: 100 }, { threshold: 90, message: 'Check usage' }, 'Billing notice'] };
    const card = gateway.overview(statusSchema.parse({ ...status, metering }));
    const messages = Array.from(card.querySelectorAll('.gateway-warning'), (field: Element) => field.textContent);
    expect(messages).toHaveLength(4);
    expect(messages).toEqual(expect.arrayContaining(['80% of bundled credits used.', '100% of bundled credits used.',
      'Check usage', 'Billing notice']));
  });

  it('shows activity, credit usage and single-use decisions with countdown and conflict handling', async () => {
    destroy = gateway.init(find('main'), ctx);
    await settle();
    const summary = find('.gateway-card');
    expect(summary.textContent).toContain('Pending approvals1');
    expect(summary.textContent).toContain('85 of 100 bundled credits used');
    expect(summary.querySelectorAll('.gateway-warning')).toHaveLength(1);
    expect(summary.textContent).toContain('80% of bundled credits used.');
    expect(summary.textContent).toContain('9 deterministic checks cost 0 credits');
    const hold = [...document.querySelectorAll('.gateway-queue .data-list-row')].find(row => row.textContent?.includes('Inspect, Publish'));
    expect(hold?.textContent).toContain('Supervision Gateway');
    expect(find('.gateway-queue').textContent).toContain('MCP-AQL');
    await jest.advanceTimersByTimeAsync(1000);
    expect(hold?.textContent).toContain('0:59 left');
    post.mockResolvedValue({ status: 409 });
    hold!.querySelector<HTMLButtonElement>('[data-approval-action=deny]')!.click();
    await settle();
    expect(post).toHaveBeenCalledWith(path + '/approvals/hold/decision', { body: { session_id: 's', decision: 'deny' } });
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('expired'), 'warn');
  });

  it('queries the full ledger, anchors the drawer, escapes traces and preserves audit filters', async () => {
    destroy = gateway.init(find('main'), ctx);
    await settle();
    expect(document.querySelectorAll('.gateway-ledger .data-list-pager')).toHaveLength(2);
    const ledger = '.gateway-ledger';
    expect(find(ledger + ' th[data-field=tool_name]').querySelector('button')).toBeNull();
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
