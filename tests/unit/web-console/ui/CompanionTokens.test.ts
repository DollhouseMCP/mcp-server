import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';

type Http = (path: string, options?: { body?: unknown; signal?: AbortSignal }) => Promise<{ status: number; body?: unknown }>;
const get = jest.fn<Http>();
const post = jest.fn<Http>();
const del = jest.fn<Http>();
const copy = jest.fn(async (_text: string) => {});
jest.unstable_mockModule('../../../../src/web-console/ui/api.js', () => ({ get, post, del, put: jest.fn(), patch: jest.fn() }));
const integrations = await import('../../../../src/web-console/ui/integrations.js');
const path = '/me/companion/ingest-tokens';
const secret = 'dhc_ing_' + randomBytes(32).toString('base64url');
const first = {
  token_id: randomUUID(), label: '<img src=x>Bridge', source_scope: 'zulip', status: 'active',
  created_at: '2026-09-10T00:00:00Z', expires_at: '2026-10-10T00:00:00Z', last_used_at: null,
};
const original = Object.getOwnPropertyDescriptors(globalThis);
const dom = new JSDOM('<main></main>', { url: 'https://console.example.test/ui' });
const { window } = dom;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function find<T extends HTMLElement = HTMLElement>(selector: string) {
  const node = window.document.querySelector<T>(selector);
  if (!node) throw new Error('Missing ' + selector);
  return node;
}

function click(label: string) {
  const node = [...window.document.querySelectorAll('button')].find(item => item.textContent === label);
  if (!node) throw new Error('Missing ' + label);
  node.click();
}

async function mount(tokens = [first], available = true) {
  get.mockImplementation(async target => ({
    status: 200, body: target === path ? { tokens } : { integrations: [] },
  }));
  await integrations.init(find('main'), { hasRoute: (_method: string, route: string) => available && route.startsWith(path) });
  if (available) click('Companion');
  await settle();
}

function submit() {
  find<HTMLInputElement>('[name=label]').value = ' Cafe\u0301 ';
  click('Mint token');
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    document: window.document, navigator: { clipboard: { writeText: copy } },
    addEventListener: window.addEventListener.bind(window),
  })) Object.defineProperty(globalThis, key, { configurable: true, value });
  window.document.body.innerHTML = '<main></main>';
  post.mockResolvedValue({ status: 201, body: { token: secret } });
});

afterEach(() => {
  window.dispatchEvent(new window.Event('pagehide'));
  jest.resetAllMocks();
  for (const key of ['document', 'navigator', 'addEventListener']) {
    if (original[key]) Object.defineProperty(globalThis, key, original[key]);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe('Integrations → Companion', () => {
  it('omits the panel when the deployment does not advertise management', async () => {
    await mount([], false);
    expect(window.document.querySelector('[data-int-view=companion]')).toBeNull();
  });

  it('normalizes labels, reveals once, copies locally and clears on dismissal and navigation', async () => {
    await mount([]);
    expect(find('.data-list-status').textContent).toContain('No tokens yet');
    find<HTMLInputElement>('[name=label]').value = 'x'.repeat(129);
    click('Mint token');
    expect(post).not.toHaveBeenCalled();
    submit();
    await settle();
    expect(post).toHaveBeenCalledWith(path, expect.objectContaining({
      body: { label: 'Café', source_scope: 'zulip', expires_in_days: 30 }, idempotencyKey: null,
    }));
    expect(find('code').textContent).toBe('DOLLHOUSE_COMPANION_INGEST_TOKEN=' + secret);
    expect(find('main').textContent).toContain('never be shown again');
    click('Copy');
    click('Copy environment variable');
    expect(copy.mock.calls).toEqual([[secret], ['DOLLHOUSE_COMPANION_INGEST_TOKEN=' + secret]]);
    click('Dismiss');
    expect(find('main').textContent).not.toContain(secret);
    submit();
    await settle();
    click('Connections');
    expect(find('main').textContent).not.toContain(secret);
    click('Companion');
    submit();
    await settle();
    window.dispatchEvent(new window.CustomEvent('dh:tab-activated', { detail: { name: 'audit' } }));
    expect(find('main').textContent).not.toContain(secret);
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain(secret);
  });

  it('discards a delayed mint after leaving the panel', async () => {
    let finish!: (response: Awaited<ReturnType<Http>>) => void;
    post.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await mount();
    submit();
    click('Connections');
    click('Companion');
    finish({ status: 201, body: { token: secret } });
    await settle();
    expect(post.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(find('main').textContent).not.toContain(secret);
  });

  it('sorts, combines search with facets, safely renders labels and confirms before revoking', async () => {
    const row = { ...first };
    await mount([row, { ...first, label: 'Other', status: 'expired', token_id: randomUUID() }]);
    expect(window.document.querySelector('img')).toBeNull();
    expect(find('tbody').textContent).toContain(first.label);
    expect(window.document.querySelectorAll('tbody button')).toHaveLength(1);
    click('Label');
    await settle();
    expect(find('th[data-field=label]').getAttribute('aria-sort')).toBe('ascending');
    const search = find<HTMLInputElement>('input[type=search]');
    search.value = 'bridge';
    search.dispatchEvent(new window.Event('input'));
    const status = find<HTMLSelectElement>('select[name=status]');
    status.value = 'expired';
    status.dispatchEvent(new window.Event('change'));
    await settle();
    expect(find('.data-list-status').textContent).toContain('No matches');
    click('Reset');
    await settle();
    find('td[data-field=label]').click();
    expect(window.document.querySelector('[role=dialog]')).toBeNull();
    click('Revoke');
    click('Cancel');
    expect(del).not.toHaveBeenCalled();
    del.mockImplementation(async () => {
      row.status = 'revoked';
      return { status: 200 };
    });
    click('Revoke');
    find('[data-confirm="1"]').click();
    await settle();
    expect(del).toHaveBeenCalledWith(path + '/' + row.token_id, expect.anything());
    expect(find('tbody').textContent).toContain('revoked');
    expect(window.document.querySelector('tbody button')).toBeNull();
  });
});
