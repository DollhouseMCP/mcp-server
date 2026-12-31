import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';

import { bindDialogKeys, nextIndex, shortcutAllowed } from '../../../../src/web-console/ui/keyboard-nav.js';
import { init as initLogs } from '../../../../src/web-console/ui/logs.js';
import { createPortfolioAuthoring } from '../../../../src/web-console/ui/portfolio-authoring.js';

const CURRENT_LOG = '.log-entry[tabindex="0"]';
const CURRENT_CARD = '.element-card[tabindex="0"]';
const SEARCH = '#pf-search';
const payload = '<img src=x onerror="bad()">';

let dom: JSDOM;
let doc: Document;
const originals = new Map<string, PropertyDescriptor | undefined>();

function element(selector: string) {
  const found = doc.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Missing test element: ${selector}`);
  return found;
}

function press(key: string, options: KeyboardEventInit = {}) {
  const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  doc.activeElement!.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(() => {
  dom = new JSDOM('<main></main>', { url: 'https://console.example.test/' });
  doc = dom.window.document;
  const globals = {
    document: doc,
    addEventListener: dom.window.addEventListener.bind(dom.window),
    requestAnimationFrame: (callback: FrameRequestCallback) => callback(0),
    Option: dom.window.Option,
    HTMLElement: dom.window.HTMLElement,
    FormData: dom.window.FormData,
  };
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const prototype = dom.window.HTMLDialogElement.prototype;
  prototype.showModal = function () {
    this.open = true;
    this.querySelector<HTMLElement>('[autofocus]')?.focus();
  };
  prototype.close = function () { this.open = false; };
});

afterEach(() => {
  dom.window.dispatchEvent(new dom.window.CustomEvent('dh:tab-activated', { detail: { name: 'other' } }));
  dom.window.close();
  jest.useRealTimers();
  jest.restoreAllMocks();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originals.clear();
});

describe('console keyboard navigation', () => {
  it('cycles single steps, clamps page jumps and ignores unavailable movements', () => {
    expect(nextIndex('ArrowDown', 5, 6)).toBe(0);
    expect(nextIndex('k', 0, 6)).toBe(5);
    expect(nextIndex('PageDown', 4, 6, 3)).toBe(5);
    expect(nextIndex('PageUp', 2, 6, 3)).toBe(0);
    expect(nextIndex('PageUp', 2, 6)).toBe(-1);
    expect(nextIndex('Home', 0, 0)).toBe(-1);
  });

  it('protects typing, nested editable content, composition, modified chords and open modals', () => {
    doc.body.innerHTML = `<input><select></select><textarea></textarea><div contenteditable><span tabindex="0"></span></div>
      <button>Trigger</button><dialog></dialog><section role="dialog" aria-modal="true" hidden></section>`;
    doc.addEventListener('keydown', event => {
      if (shortcutAllowed(event)) event.preventDefault();
    });
    for (const control of doc.querySelectorAll<HTMLElement>('input, select, textarea, span')) {
      control.focus();
      for (const key of ['j', 'k', '/', '?']) expect(press(key)).toBe(false);
    }
    element('button').focus();
    for (const option of ['ctrlKey', 'metaKey', 'altKey', 'isComposing']) {
      for (const key of ['j', 'k', '/', '?']) expect(press(key, { [option]: true })).toBe(false);
    }
    expect(press('?', { shiftKey: true })).toBe(true);
    element('dialog').setAttribute('open', '');
    expect(press('/')).toBe(false);
    element('dialog').removeAttribute('open');
    element('section').hidden = false;
    expect(press('j')).toBe(false);
    expect(press('?')).toBe(false);
  });

  it('cycles Tab past hidden and disabled controls and scopes Escape to the active panel', () => {
    const panel = element('main');
    panel.innerHTML = '<button>First</button><div hidden><input></div><button disabled>Skip</button><a href="#">Last</a>';
    const close = jest.fn();
    bindDialogKeys(panel, close);
    element('button').focus();
    press('Tab', { shiftKey: true });
    expect(doc.activeElement).toBe(element('a'));
    press('Tab');
    expect(doc.activeElement).toBe(element('button'));
    press('Escape');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('moves beyond the virtual window, expands text safely and returns from details and search', async () => {
    const items = Array.from({ length: 90 }, (_, index) => ({
      id: String(index), level: 'info', source: 'test', message: payload, correlation_id: payload,
    })).reverse();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ items }));
    await initLogs(element('main'));
    Object.defineProperty(element('#log-viewport'), 'clientHeight', { value: 110 });
    element(CURRENT_LOG).focus();
    press('PageDown');
    expect(element(CURRENT_LOG).dataset.entryId).toBe('5');
    press('End');
    expect(element(CURRENT_LOG).dataset.entryId).toBe('89');
    press('j');
    press('ArrowDown');
    press('k');
    expect(element(CURRENT_LOG).dataset.entryId).toBe('0');
    expect(doc.querySelectorAll(CURRENT_LOG)).toHaveLength(1);
    const row = element(CURRENT_LOG);
    press('ArrowRight');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(element('#log-detail-body').textContent).toContain(payload);
    expect(doc.querySelector('img')).toBeNull();
    expect(press('j')).toBe(false);
    press('ArrowLeft');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(doc.activeElement).toBe(row);
    press('/');
    expect(doc.activeElement).toBe(element('#log-search'));
    expect(press('k')).toBe(false);
    press('Escape');
    expect(doc.activeElement).toBe(row);
  });

  it('keeps the expanded row and focus target stable when a poll appends entries', async () => {
    jest.useFakeTimers();
    Object.defineProperty(doc, 'visibilityState', { value: 'visible' });
    const first = { id: 'original', level: 'warn', message: 'First' };
    jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [first] }))
      .mockResolvedValueOnce(Response.json({ items: [{ ...first, id: 'new' }] }));
    await initLogs(element('main'));
    const opener = element(CURRENT_LOG);
    opener.focus();
    press('Enter');
    await jest.advanceTimersByTimeAsync(2500);
    expect(doc.querySelectorAll('.log-entry')).toHaveLength(2);
    expect(element(CURRENT_LOG)).toBe(opener);
    expect(opener.getAttribute('aria-expanded')).toBe('true');
    element('#log-detail-modal').dispatchEvent(new dom.window.Event('cancel', { cancelable: true }));
    expect(doc.activeElement).toBe(opener);
    press('ArrowDown');
    expect(element(CURRENT_LOG).dataset.entryId).toBe('new');
  });

  it('preserves card identity across list refresh, detail paging, editing and search without hijacking actions', async () => {
    // Capture the real refresh callback while keeping the editor and its focus handling intact.
    let refresh!: () => Promise<void>;
    const captureRefresh: typeof createPortfolioAuthoring = options => {
      refresh = options.refresh;
      return createPortfolioAuthoring(options);
    };
    jest.unstable_mockModule('../../../../src/web-console/ui/portfolio-authoring.js', () => ({
      createPortfolioAuthoring: captureRefresh,
    }));
    const { init: initPortfolio } = await import('../../../../src/web-console/ui/portfolio.js');

    const list = '/api/v1/me/portfolio/elements';
    const skill = (name: string) => ({ type: 'skills', name, description: `${name} summary`, tags: [] });
    const elements = ['Alpha', 'Beta', 'Gamma'].map(skill);
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (url === list) return Response.json({ elements });
      return Response.json({ metadata: { metadata: { description: 'Imported details' } }, content: 'Text' }, { headers: { etag: '"v1"' } });
    });
    const requests = () => fetch.mock.calls.map(([url]) => url);

    await initPortfolio(element('main'), { hasRoute: (method: string) => method === 'PATCH' });
    expect(requests()).toEqual([list]);
    expect(Array.from(doc.querySelectorAll('.card-description'), node => node.textContent))
      .toEqual(['Alpha summary', 'Beta summary', 'Gamma summary']);
    element(CURRENT_CARD).focus();
    press('j');
    const opener = element(CURRENT_CARD);
    expect(opener.dataset.name).toBe('Beta');
    expect(doc.activeElement).toBe(opener);

    const blur = jest.fn();
    opener.addEventListener('blur', blur);
    elements[1].description = 'Loaded';
    elements.unshift(skill('Aardvark'));
    await refresh();
    expect(requests()).toEqual([list, list]);
    expect(doc.querySelectorAll('.element-card')[2]).toBe(opener);
    expect(element(CURRENT_CARD)).toBe(opener);
    expect(opener.textContent).toContain('Loaded');
    expect(blur).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(opener);

    expect(press('Enter')).toBe(true);
    expect(element('#pf-modal-title').textContent).toBe('Beta');
    expect(doc.activeElement).toBe(element('#pf-modal-body'));
    element('[data-act="next"]').click();
    expect(element('#pf-modal-title').textContent).toBe('Gamma');
    expect(doc.activeElement).toBe(element('#pf-modal-body'));
    expect(requests()).toEqual([list, list, `${list}/skills/Beta`, `${list}/skills/Gamma`]);
    element('#pf-modal').dispatchEvent(new dom.window.Event('cancel', { cancelable: true }));
    expect(element('#pf-modal').hasAttribute('open')).toBe(false);
    expect(element(CURRENT_CARD)).toBe(opener);
    expect(doc.activeElement).toBe(opener);
    expect(doc.body.classList.contains('modal-open')).toBe(false);

    const edit = element(`${CURRENT_CARD} [data-action="edit"]`);
    edit.focus();
    expect(press('Enter')).toBe(false);
    expect(press(' ')).toBe(false);
    edit.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(element('[data-portfolio-authoring]').hidden).toBe(false);
    expect(doc.querySelector<HTMLInputElement>('[data-portfolio-authoring] [name="description"]')?.value).toBe('Imported details');
    expect(doc.activeElement).toBe(element('[data-portfolio-authoring] [name="name"]'));
    press('Escape');
    expect(element('[data-portfolio-authoring]').hidden).toBe(true);
    expect(element(CURRENT_CARD)).toBe(opener);
    expect(doc.activeElement).toBe(edit);

    press('/');
    expect(doc.activeElement).toBe(element(SEARCH));
    press('Escape');
    expect(element(CURRENT_CARD)).toBe(opener);
    expect(doc.activeElement).toBe(edit);
  });
});
