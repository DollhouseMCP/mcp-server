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

  it('discards late list and detail completions, even during a search debounce or teardown', async () => {
    await mount();
    let finishDetail!: (response: { status: number; body: unknown }) => void;
    let finishList!: typeof finishDetail;
    get.mockReturnValueOnce(new Promise(resolve => { finishDetail = resolve; }));
    click('Open');
    const detailSignal = get.mock.calls.at(-1)![1].signal;
    get.mockReturnValueOnce(new Promise(resolve => { finishList = resolve; }));
    click('Next');
    expect(detailSignal.aborted).toBe(true);
    const signal = get.mock.calls.at(-1)![1].signal;
    input(SEARCH, 'a[.*]', 'input');
    expect(signal.aborted).toBe(true);
    finishDetail({ status: 200, body: second });
    finishList(page([second]));
    await settle(249);
    expect(dom.window.document.querySelector(ROW)).toBeNull();
    expect(dom.window.document.querySelector(DETAIL)).toBeNull();
    await settle(1);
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
    await settle(250);
    expect(get).toHaveBeenCalledTimes(5);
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
    await settle(250);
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
    await settle(250);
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
