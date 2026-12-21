import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { ConsoleDataList } from '../../../../src/web-console/ui/console-data-list.js';

const get = jest.fn<(path: string, options: { signal: AbortSignal }) => Promise<{ status: number; body: unknown }>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api.js', () => ({ get, openStream: jest.fn() }));
const audit = await import('../../../../src/web-console/ui/audit.js');

let dom: JSDOM;
const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
const ROW = '.data-list-row';
const DETAIL = '.data-list-detail';
const SEARCH = 'input[type=search]';
const SEARCH_DELAY_MS = 600;
const payload = '<img src=x onerror="throw 1">a[.*]';
const first = { id: '1', operation: payload, result: 'approved', actor_sub: 'admin', args_redacted: { payload } };
const second = { id: '2', operation: 'lookup', result: 'failed', actor_sub: 'other' };
const page = (items = [first, second], cursor: string | null = 'older') => ({
  status: 200, body: { items, page: { next_cursor: cursor } },
});
const settle = (ms = 0) => jest.advanceTimersByTimeAsync(ms);

function find<T extends HTMLElement = HTMLElement>(selector: string, index = 0) {
  const found = dom.window.document.querySelectorAll<T>(selector)[index];
  if (!found) throw new Error(`Missing ${selector} at ${index}`);
  return found;
}

function click(label: string, scope = '.data-list') {
  const node = [...find(scope).querySelectorAll('button')].find(item => item.textContent === label);
  if (!node) throw new Error(`Missing button ${label}`);
  node.click();
}

function key(name: string, node = dom.window.document.activeElement) {
  node?.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
}

function input(selector: string, value: string, type = 'change') {
  const node = find<HTMLInputElement>(selector);
  node.value = value;
  node.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
}

function lastQuery() {
  return new URL(get.mock.calls.at(-1)![0], 'https://console.example.test').searchParams;
}

function deferRead() {
  let finish!: (response: Awaited<ReturnType<typeof get>>) => void;
  get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return finish;
}

async function mount(feed = 'admin') {
  get.mockResolvedValue(page());
  audit.init(find('main'), { hasRoute: (_method: string, path: string) => path === `/admin/audit/${feed}` });
  await settle();
}

beforeEach(() => {
  jest.useFakeTimers();
  get.mockReset();
  dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
});

afterEach(() => {
  audit.destroy();
  dom.window.close();
  jest.useRealTimers();
  if (original) Object.defineProperty(globalThis, 'document', original);
  else Reflect.deleteProperty(globalThis, 'document');
});

describe('ConsoleDataList', () => {
  it('documents the distinct Audit row shortcuts in the console help dialog', () => {
    const html = readFileSync(new URL('../../../../src/web-console/ui/index.html', import.meta.url), 'utf8');
    const shell = new JSDOM(html);
    const heading = [...shell.window.document.querySelectorAll('#shortcut-help h3')]
      .find(node => node.textContent === 'Audit rows');
    const entries = [...(heading?.nextElementSibling?.querySelectorAll('dt') ?? [])];
    const shortcuts = new Map(entries.map(node => [node.textContent, node.nextElementSibling?.textContent]));
    expect(shortcuts.get('Enter')).toBe('Open or close inline details');
    expect(shortcuts.get('Space')).toBe('Toggle row selection');
    shell.window.close();
  });

  it('keeps the row in place, steps across expanded rows and separates selection from inspection', async () => {
    await mount();
    const row = find(ROW);
    const other = find(ROW, 1);
    get.mockResolvedValueOnce({ status: 200, body: first });
    find('td[data-field=operation]').click();
    await settle();
    expect(dom.window.document.activeElement).toBe(row);
    expect(row.nextElementSibling).toBe(find(DETAIL));
    expect(find(DETAIL).nextElementSibling).toBe(other);
    expect(row.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
    expect(dom.window.document.querySelectorAll('td.is-highlighted')).toHaveLength(2);
    expect(find(DETAIL).textContent).toContain('onerror');
    expect(dom.window.document.querySelector('img')).toBeNull();
    key(' ');
    expect(row.classList.contains('is-selected')).toBe(true);
    expect(find(DETAIL)).toBeTruthy();
    key('ArrowDown');
    expect(dom.window.document.activeElement).toBe(other);
    key('ArrowUp');
    expect(dom.window.document.activeElement).toBe(row);
    key('ArrowDown');
    key('Escape');
    expect(dom.window.document.activeElement).toBe(row);
    expect(dom.window.document.querySelector(DETAIL)).toBeNull();
    key('Enter');
    expect(find(DETAIL)).toBeTruthy();
    key('Enter');
    expect(dom.window.document.querySelector(DETAIL)).toBeNull();
    key(' ');
    expect(row.classList.contains('is-selected')).toBe(false);
  });

  it('keeps old rows visible and ignores stale responses during search and teardown', async () => {
    await mount();
    const originalRow = find(ROW);
    const finishDetail = deferRead();
    click('Open');
    const detailSignal = get.mock.calls.at(-1)![1].signal;
    const finishList = deferRead();
    click('Next');
    expect(detailSignal.aborted).toBe(true);
    expect(find(ROW)).toBe(originalRow);
    expect(find('tbody').inert).toBe(true);
    input(SEARCH, 'a[.*]', 'input');
    finishDetail({ status: 200, body: second });
    finishList(page([second]));
    await settle(SEARCH_DELAY_MS - 1);
    expect(find(ROW)).toBe(originalRow);
    expect(find('table').getAttribute('aria-busy')).toBe('true');
    expect(dom.window.document.querySelector(DETAIL)).toBeNull();
    await settle(1);
    expect(find('tbody').inert).toBe(false);
    expect(find('table').getAttribute('aria-busy')).toBe('false');
    expect(lastQuery().get('q')).toBe('a[.*]');
    expect(lastQuery().has('cursor')).toBe(false);
    expect(find('mark').textContent).toBe('a[.*]');
    expect(dom.window.document.querySelector('img')).toBeNull();
    get.mockResolvedValueOnce({ status: 200, body: first });
    click('Open');
    await settle();
    expect(find('pre mark').textContent).toBe('a[.*]');
    expect(dom.window.document.querySelector('img')).toBeNull();
    input(SEARCH, 'pending', 'input');
    audit.destroy();
    await settle(SEARCH_DELAY_MS);
    expect(get).toHaveBeenCalledTimes(5);
  });

  it('debounces typing, flushes once on Enter and queues only the latest search behind a slow scan', async () => {
    await mount();
    const finish = deferRead();
    for (const value of ['l', 'lo', 'loo']) {
      input(SEARCH, value, 'input');
      await settle(300);
    }
    expect(get).toHaveBeenCalledTimes(1);
    key('Enter', find(SEARCH));
    expect(lastQuery().get('q')).toBe('loo');
    key('Enter', find(SEARCH));
    await settle(SEARCH_DELAY_MS);
    input(SEARCH, 'look', 'input');
    await settle(SEARCH_DELAY_MS);
    input(SEARCH, 'lookup', 'input');
    await settle(SEARCH_DELAY_MS);
    expect(get).toHaveBeenCalledTimes(2);
    finish(page([], null));
    await settle();
    expect(get).toHaveBeenCalledTimes(3);
    expect(lastQuery().get('q')).toBe('lookup');
    expect(find('mark').textContent).toBe('lookup');
  });

  it('waits for composition to finish before submitting a text filter', async () => {
    await mount();
    const actor = find<HTMLInputElement>('[name=actor]');
    input('[name=actor]', 'a', 'input');
    actor.dispatchEvent(new dom.window.CompositionEvent('compositionstart'));
    actor.value = 'aに';
    actor.dispatchEvent(new dom.window.InputEvent('input', { isComposing: true }));
    actor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    await settle(SEARCH_DELAY_MS);
    expect(get).toHaveBeenCalledTimes(1);
    actor.dispatchEvent(new dom.window.CompositionEvent('compositionend'));
    await settle(SEARCH_DELAY_MS);
    expect(lastQuery().get('actor')).toBe(actor.value);
  });

  it('aborts the running scan and drops queued work when removed', async () => {
    await mount();
    const finish = deferRead();
    click('Refresh');
    const signal = get.mock.calls.at(-1)![1].signal;
    input(SEARCH, 'pending', 'input');
    await settle(SEARCH_DELAY_MS);
    audit.destroy();
    expect(signal.aborted).toBe(true);
    finish(page());
    await settle();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('normalizes search and maps repeated folded matches back to the original row and detail text', async () => {
    await mount();
    const operation = 'İ Café İ Cafe\u0301';
    const record = { ...first, operation };
    get.mockResolvedValue(page([record]));
    input(SEARCH, 'cafe\u0301', 'input');
    key('Enter', find(SEARCH));
    await settle();
    expect(lastQuery().get('q')).toBe('café');
    const cell = find('td[data-field=operation]');
    expect(cell.textContent).toBe(operation);
    expect([...cell.querySelectorAll('mark')].map(node => node.textContent)).toEqual(['Café', 'Cafe\u0301']);
    get.mockResolvedValueOnce({ status: 200, body: record });
    click('Open');
    await settle();
    expect(find('.audit-detail mark').textContent).toBe('Café');
    input(SEARCH, 'İ', 'input');
    await settle(SEARCH_DELAY_MS);
    expect(find('td[data-field=operation] mark').textContent).toBe('İ');
  });

  it('renders model alerts as text separately from approval chain verification', async () => {
    await mount('approvals');
    expect(find('td[data-field=model_integrity]').textContent).toBe('—');
    expect(dom.window.document.querySelector('.audit-chip--model')).toBeNull();
    const record = { ...first, model_integrity: { provider: 'anthropic', reqs: 17, anomalies: ['cache_wipe', '<img>'] } };
    get.mockResolvedValueOnce(page([record]));
    click('Refresh');
    await settle();
    expect(find('.audit-chip--model').textContent).toBe('cache_wipe, <img>');
    expect(find('.audit-chip--model').querySelector('img')).toBeNull();
    get.mockResolvedValueOnce({ status: 200, body: record });
    key('Enter', find(ROW));
    await settle();
    expect(find('.audit-detail-grid').textContent).toContain('Requests observed17');
    expect(find('.audit-detail-grid').querySelector('img')).toBeNull();
  });

  it('shows a failed integrity chip and the chain failure reason on inline inspection', async () => {
    await mount();
    const record = { ...first, integrity: { status: 'failed', reason: 'chain_prev_mismatch' } };
    get.mockResolvedValueOnce(page([record]));
    click('Refresh');
    await settle();
    expect(find('.audit-chip--failed').textContent).toBe('failed');
    get.mockResolvedValueOnce({ status: 200, body: record });
    key('Enter', find(ROW));
    await settle();
    expect(find('.audit-detail-note').textContent).toBe(record.integrity.reason);
    expect(find('.audit-detail-grid').textContent).toContain('Integrityfailed');
  });

  it('shares paging controls, restarts sorting and filtering, and preserves selection by ID', async () => {
    await mount();
    expect(dom.window.document.querySelectorAll('.data-list-pager')).toHaveLength(2);
    expect(find('th[aria-sort]').getAttribute('aria-sort')).toBe('descending');
    find(ROW).focus();
    key(' ');
    get.mockResolvedValueOnce(page([second], null));
    key('PageDown');
    await settle();
    expect(lastQuery().get('cursor')).toBe('older');
    expect(lastQuery().get('page')).toBe('2');
    expect(find('.data-list-range', 1).textContent).toBe('51–51 · Page 2');
    expect(dom.window.document.activeElement).toBe(find(ROW));
    key('PageUp');
    await settle();
    expect(find(ROW).classList.contains('is-selected')).toBe(true);
    input('.data-list-bottom input', '7');
    click('Go', '.data-list-bottom');
    await settle();
    expect(lastQuery().get('page')).toBe('7');
    click('Operation');
    await settle();
    expect(lastQuery().get('page')).toBe('1');
    expect(lastQuery().get('sortBy')).toBe('operation');
    expect(lastQuery().has('cursor')).toBe(false);
    expect(find('th[aria-sort]').getAttribute('aria-sort')).toBe('ascending');
    click('Operation');
    await settle();
    expect(lastQuery().get('sortDir')).toBe('desc');
    input('.data-list-top select', '10');
    await settle();
    expect(find<HTMLSelectElement>('.data-list-bottom select').value).toBe('10');
    input('[name=result]', 'failed');
    input('[name=actor]', 'owner', 'input');
    await settle(SEARCH_DELAY_MS);
    expect(lastQuery().get('result')).toBe('failed');
    expect(lastQuery().get('actor')).toBe('owner');
    expect(dom.window.document.querySelectorAll('.data-list-chips button')).toHaveLength(2);
    find('.data-list-chips button').click();
    await settle();
    expect(lastQuery().has('actor')).toBe(false);
    click('Reset');
    await settle();
    expect(lastQuery().has('result')).toBe(false);
    expect(dom.window.document.querySelector('.data-list-chips button')).toBeNull();
  });

  it('distinguishes empty, no matches and failure, and leaves native inputs alone', async () => {
    await mount('approvals');
    get.mockResolvedValue(page([], null));
    click('Refresh');
    await settle();
    expect(find('.data-list-status').textContent).toMatch(/No approval/);
    input('[name=decision_source]', 'owner', 'input');
    await settle(SEARCH_DELAY_MS);
    expect(find('.data-list-status').textContent).toMatch(/No matches/);
    expect(lastQuery().get('decision_source')).toBe('owner');
    key('PageDown', find(SEARCH));
    expect(get).toHaveBeenCalledTimes(3);
    get.mockResolvedValueOnce({ status: 400, body: { detail: payload } });
    click('Reset');
    await settle();
    expect(find('.data-list-status').textContent).toBe(payload);
    expect(dom.window.document.querySelector('img')).toBeNull();
  });

  it('opens authentication metadata locally without requesting a privileged detail endpoint', async () => {
    await mount('authentication');
    click('Open');
    await settle();
    expect(find(DETAIL).textContent).toContain('admin');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('accepts a different schema with selection disabled and optional detail', async () => {
    const list = new ConsoleDataList(find('main'), {
      label: 'Messages', columns: [{ key: 'message', label: 'Message' }], sortableFields: ['message'],
      fetchPage: () => Promise.resolve({ items: [{ message: 'hello' }], page: { next_cursor: null } }),
      renderDetail: () => dom.window.document.createTextNode('world'),
    });
    list.activate();
    await settle();
    expect(dom.window.document.querySelector('input[type=checkbox]')).toBeNull();
    find(ROW).focus();
    key(' ');
    await settle();
    expect(find(DETAIL).textContent).toBe('world');
    list.destroy();
    expect(dom.window.document.querySelector(ROW)).toBeNull();
  });
});
