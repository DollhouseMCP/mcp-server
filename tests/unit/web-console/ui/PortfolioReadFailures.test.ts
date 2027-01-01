/* global document */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';

const get = jest.fn<(...args: any[]) => Promise<any>>();
let refresh: () => Promise<void>;
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ get, post: jest.fn(), del: jest.fn() }));
jest.unstable_mockModule('../../../../src/web-console/ui/portfolio-authoring', () => ({
  createPortfolioAuthoring: (options: { refresh: () => Promise<void> }) => {
    refresh = options.refresh;
    return { capabilities: {} };
  },
}));

let dom: JSDOM;
let portfolio: typeof import('../../../../src/web-console/ui/portfolio.js');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body><main></main></body>');
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
  portfolio = await import('../../../../src/web-console/ui/portfolio.js');
});

afterAll(() => {
  dom.window.close();
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else Reflect.deleteProperty(globalThis, 'document');
});

describe('portfolio read failure display', () => {
  it('keeps a memory header description visible when its YAML body only contains entries', async () => {
    const panel = document.querySelector('main')!;
    const memory = { name: 'Example', type: 'memories', description: 'Notes <img>' };
    get.mockClear().mockResolvedValueOnce({ status: 200, body: { elements: [memory] } })
      .mockResolvedValueOnce({ status: 200, body: { metadata: {}, content: 'entries: []' } });
    await portfolio.init(panel, { hasRoute: () => false });
    expect(panel.querySelector('.card-description')?.textContent).toBe(memory.description);
    panel.querySelector<HTMLElement>('.element-card')!.click();
    await new Promise(resolve => setImmediate(resolve));
    const body = document.querySelector('#pf-modal-body')!;
    expect(body.textContent).toContain(memory.description);
    expect(body.querySelector('img')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('renders and searches all six types on the first list response, and refreshes without fetching details', async () => {
    const types = ['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'];
    const elements = types.map(type => ({
      type, name: type, description: `Indexed <img> ${type}`, author: 'A. Writer', category: 'Examples',
      tags: ['fixture'], version: 1, element_version: '2.3.0', validation_status: 'unknown',
    }));
    const panel = document.querySelector('main')!;
    get.mockClear().mockResolvedValue({ status: 200, body: { elements } });
    await portfolio.init(panel, { hasRoute: (_method: string, path: string) => path === '/me/portfolio' });
    expect(get.mock.calls).toEqual([['/me/portfolio/elements']]);
    expect(panel.querySelector('#pf-summary')!.textContent).toBe('6 portfolio elements');
    expect(panel.querySelectorAll('.card-description')).toHaveLength(6);
    expect(panel.querySelector('.card-description img, .unavailable-badge')).toBeNull();
    expect(panel.querySelector('.meta-version')!.textContent).toBe('v2.3.0');
    expect(panel.querySelector('.meta-category')!.textContent).toBe('Examples');
    expect(panel.querySelector('.meta-author')!.textContent).toBe('A. Writer');
    const search = panel.querySelector<HTMLInputElement>('#pf-search')!;
    search.value = 'INDEXED <img> memories';
    search.dispatchEvent(new dom.window.Event('input'));
    expect(panel.querySelectorAll('.element-card')).toHaveLength(1);
    expect(panel.querySelector('.card-description')!.textContent).toBe('Indexed <img> memories');
    search.value = '';
    search.dispatchEvent(new dom.window.Event('input'));
    get.mockResolvedValue({ status: 200, body: { elements: [{ ...elements[0], description: 'Refreshed' }] } });
    await refresh();
    expect(get.mock.calls).toEqual([['/me/portfolio/elements'], ['/me/portfolio/elements']]);
    expect(panel.querySelector('.card-description')!.textContent).toBe('Refreshed');
    expect(panel.querySelector('#pf-summary')!.textContent).toBe('1 portfolio element');
    get.mockResolvedValue({ status: 200, body: { metadata: { description: 'Detailed <img>', version: '  ' }, content: 'Body' } });
    panel.querySelector<HTMLElement>('.element-card')!.click();
    await new Promise(resolve => setImmediate(resolve));
    expect(get).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenLastCalledWith('/me/portfolio/elements/personas/personas');
    const body = document.querySelector('#pf-modal-body')!;
    expect(body.textContent).toContain('Detailed <img>');
    expect(body.querySelector('img')).toBeNull();
    expect(document.querySelector('#pf-modal-body .detail-validation-warn')).toBeNull();
    expect(document.querySelector('#pf-modal-version')!.textContent).toBe('v2.3.0');
  });

  it.each(['', '  '])('uses the portfolio version for blank versions (%j) and omits warnings without a status', async blank => {
    const panel = document.querySelector('main')!;
    const elements = [{ name: 'Demo', type: 'skills', version: 7, element_version: blank }];
    get.mockResolvedValue({ status: 200, body: { elements } });
    await portfolio.init(panel, { hasRoute: () => false });
    expect(panel.querySelector('.meta-version')?.textContent).toBe('v7');

    get.mockResolvedValue({ status: 200, body: { metadata: { version: blank, description: 'Demo details' } } });
    panel.querySelector<HTMLElement>('.element-card')!.click();
    await new Promise(resolve => setImmediate(resolve));
    expect(document.querySelector('#pf-modal-body')!.textContent).toContain('Demo details');
    expect(document.querySelector('#pf-modal-body .detail-validation-warn')).toBeNull();
    expect(document.querySelector('#pf-modal-version')!.textContent).toBe('v7');
  });

  it('shows escaped failure evidence alongside survivors and clears it after a healthy refresh', async () => {
    const elements = [{ name: 'Healthy', type: 'skills', tags: [], updated_at: '2026-01-01T00:00:00Z' }];
    get.mockResolvedValue({ status: 200, body: { elements, complete: false,
      failures: [{ reference: '<img src=x>.md', reason: 'Definition could not be read' }] } });
    const panel = document.querySelector('main')!;
    await portfolio.init(panel, { hasRoute: () => false });
    const notice = panel.querySelector<HTMLElement>('#pf-read-failures');
    expect(notice).not.toBeNull();
    expect(notice!.hidden).toBe(false);
    expect(notice!.textContent).toContain('<img src=x>.md');
    expect(notice!.textContent).toContain('Definition could not be read');
    expect(notice!.querySelector('img')).toBeNull();
    expect(panel.querySelector('#pf-grid')!.textContent).toContain('Healthy');
    get.mockResolvedValue({ status: 200, body: { elements, complete: true, failures: [] } });
    await refresh();
    expect(notice!.hidden).toBe(true);
    expect(notice!.textContent).toBe('');

    const detail = '<img src=x>.md: tools.allowed[0] contains a direction mark in an identifier';
    get.mockResolvedValue({ status: 503, body: { detail, failures: [{ reason: detail }] } });
    panel.querySelector<HTMLElement>('.element-card')!.click();
    await new Promise(resolve => setImmediate(resolve));
    expect(get).toHaveBeenLastCalledWith('/me/portfolio/elements/skills/Healthy');
    const body = document.querySelector('#pf-modal-body')!;
    expect(body.textContent).toBe(detail);
    expect(body.querySelector('img')).toBeNull();
  });
});
