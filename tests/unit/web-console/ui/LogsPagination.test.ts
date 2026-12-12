import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';

let dom: JSDOM;
let logs: typeof import('../../../../src/web-console/ui/logs.js');
const originals = new Map<string, PropertyDescriptor | undefined>();
const get = jest.fn<(path: string) => Promise<{ status: number; body?: unknown }>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api.js', () => ({ get }));

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const found = dom.window.document.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}

function page(ids: number[], older: string | null = null, tail: string | null = null) {
  const items = ids.map(id => ({
    id: String(id), level: 'info', ts: '2026-07-06T12:00:00.000Z', category: 'application',
    source: 'Importer', message: `<img src=x> entry ${id}`, session_id: 's-1',
  }));
  return { status: 200, body: { items, page: { next_cursor: older, has_more: !!older, tail_cursor: tail } } };
}

function lastQuery() {
  return new URL(get.mock.calls.at(-1)![0], 'https://console.example.test').searchParams;
}

function change(selector: string, value: string, event = 'change') {
  const input = element<HTMLInputElement>(selector);
  input.value = value;
  input.dispatchEvent(new dom.window.Event(event));
}

async function start() {
  await logs.init(element('main'));
  const viewport = element('#log-viewport');
  Object.defineProperties(viewport, {
    clientHeight: { value: 44 },
    scrollHeight: { get: () => Number.parseInt(element('#log-scroll-spacer').style.height, 10) },
  });
  return viewport;
}

const settle = () => jest.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  jest.resetModules();
  jest.useFakeTimers();
  get.mockReset();
  dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
  const globals = {
    document: dom.window.document,
    addEventListener: dom.window.addEventListener.bind(dom.window),
    requestAnimationFrame: (callback: FrameRequestCallback) => callback(0),
    Option: dom.window.Option,
  };
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  logs = await import('../../../../src/web-console/ui/logs.js');
});

afterEach(() => {
  dom.window.dispatchEvent(new dom.window.CustomEvent('dh:tab-activated', { detail: { name: 'other' } }));
  dom.window.close();
  jest.useRealTimers();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originals.clear();
});

describe('hosted Logs history', () => {
  it('prepends older pages, preserving the scroll anchor, selection and independent live boundary', async () => {
    get.mockResolvedValueOnce(page([8, 7, 6, 5, 4], 'older-one', 'tail'))
      .mockResolvedValueOnce(page([3, 2], 'older-two', 'unused'))
      .mockResolvedValueOnce(page([9], null, 'next-tail'))
      .mockResolvedValueOnce(page([1]));
    const viewport = await start();
    viewport.scrollTop = 7;
    viewport.dispatchEvent(new dom.window.Event('scroll'));
    element('[data-entry-id="4"] .log-checkbox').click();
    const older = element<HTMLButtonElement>('#log-older-btn');
    expect(element('#log-entry-count').textContent).toContain('5 loaded · More available');
    older.click();
    older.click();
    expect(older.disabled).toBe(true);
    await settle();
    expect(get).toHaveBeenCalledTimes(2);
    expect(lastQuery().get('cursor')).toBe('older-one');
    expect(viewport.scrollTop).toBe(7 + 2 * 22);
    expect(element('[data-entry-id="4"]').classList.contains('selected')).toBe(true);
    await jest.advanceTimersByTimeAsync(2500);
    expect(lastQuery().get('cursor')).toBe('tail');
    expect(viewport.scrollTop).toBe(51);
    older.click();
    await settle();
    expect(lastQuery().get('cursor')).toBe('older-two');
    expect(element('#log-entry-count').textContent).toBe('9 loaded · End of history');
    expect(older.disabled).toBe(true);
    expect(element('#log-select-count').textContent).toBe('1');
    expect(viewport.querySelector('img')).toBeNull();
    expect(element('[data-entry-id="4"] .log-message').textContent).toContain('<img src=x>');
  });

  it('resets both cursors on filter changes and discards an older response from the previous query', async () => {
    let resolveOlder!: (value: ReturnType<typeof page>) => void;
    get.mockResolvedValueOnce(page([4], 'old', 'old-tail'))
      .mockReturnValueOnce(new Promise(resolve => { resolveOlder = resolve; }))
      .mockResolvedValueOnce(page([3], 'filtered', 'filtered-tail'))
      .mockResolvedValueOnce(page([2], null, 'unused'))
      .mockResolvedValueOnce(page([]));
    await start();
    element('#log-older-btn').click();
    change('#log-source', 'Import', 'input');
    change('#log-search', 'entry', 'input');
    await jest.advanceTimersByTimeAsync(300);
    expect(lastQuery().has('cursor')).toBe(false);
    resolveOlder(page([1], 'stale'));
    await settle();
    expect(element('#log-entry-count').textContent).toContain('1 loaded');
    element('#log-older-btn').click();
    await settle();
    expect(Object.fromEntries(lastQuery())).toMatchObject({
      source: 'Import', message: 'entry', level: 'info', cursor: 'filtered',
    });
    await jest.advanceTimersByTimeAsync(2500);
    expect(lastQuery().get('cursor')).toBe('filtered-tail');
    expect(element('#log-entry-count').textContent).toBe('2 loaded · End of history');
  });

  it.each([false, true])('restores the search opener after a pending reload unless focus moved (moved: %s)', async moved => {
    let finish!: (value: ReturnType<typeof page>) => void;
    get.mockResolvedValueOnce(page([3, 2, 1]))
      .mockResolvedValueOnce(page([]))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await start();
    const opener = '[data-entry-id="2"]';
    const press = (key: string) => dom.window.document.activeElement!.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
    element(opener).focus();
    press('/');
    change('#log-search', 'missing', 'input');
    await jest.advanceTimersByTimeAsync(300);
    expect(dom.window.document.querySelector(opener)).toBeNull();
    change('#log-search', '', 'input');
    await jest.advanceTimersByTimeAsync(300);
    press('Escape');
    if (moved) element('#log-pause-btn').focus();
    finish(page([3, 2, 1]));
    await settle();
    expect(dom.window.document.activeElement).toBe(element(moved ? '#log-pause-btn' : opener));
  });

  it('sends category, session, severity and local time bounds on all pages', async () => {
    get.mockResolvedValue(page([2], 'continue', 'tail'));
    await start();
    const after = '2026-07-05T11:00';
    const before = '2026-07-07T11:00';
    change('#log-category', 'application');
    change('#log-level', 'warn');
    change('#log-session', 's-1');
    change('#log-since', after);
    change('#log-until', before);
    await settle();
    expect(lastQuery().has('cursor')).toBe(false);
    element('#log-older-btn').click();
    await settle();
    expect(Object.fromEntries(lastQuery())).toMatchObject({
      category: 'application', level: 'warn', session_id: 's-1', cursor: 'continue',
      since: new Date(after).toISOString(), until: new Date(before).toISOString(),
    });
  });

  it('continues with Page Up at the top, retries a failed page and stops at an empty end', async () => {
    get.mockResolvedValueOnce(page([3], 'older', 'tail'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([]));
    const viewport = await start();
    viewport.focus();
    viewport.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'PageUp', cancelable: true }));
    await settle();
    expect(lastQuery().get('cursor')).toBe('older');
    const older = element<HTMLButtonElement>('#log-older-btn');
    expect(older.disabled).toBe(false);
    older.click();
    await settle();
    expect(lastQuery().get('cursor')).toBe('older');
    expect(older.disabled).toBe(true);
    expect(element('#log-entry-count').textContent).toBe('1 loaded · End of history');
  });

  it('keeps inspected rows until the user explicitly restarts an expired walk', async () => {
    get.mockResolvedValueOnce(page([3], 'expired', 'tail'))
      .mockResolvedValueOnce({ status: 400 })
      .mockResolvedValueOnce(page([]));
    await start();
    const older = element<HTMLButtonElement>('#log-older-btn');
    older.click();
    await settle();
    expect(older.textContent).toBe('Reload logs');
    expect(element('#log-entry-count').textContent).toBe('1 loaded · History expired');
    older.click();
    await settle();
    expect(lastQuery().has('cursor')).toBe(false);
    expect(element('#log-entry-count').textContent).toBe('0 loaded · End of history');
  });
});
