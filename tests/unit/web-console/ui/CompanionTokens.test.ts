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

function submit(label = ' Cafe\u0301 ') {
  find<HTMLInputElement>('[name=label]').value = label;
  click('Mint token');
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    document: window.document, navigator: { clipboard: { writeText: copy } },
    addEventListener: window.addEventListener.bind(window),
  })) Object.defineProperty(globalThis, key, { configurable: true, value });
  window.document.body.innerHTML = '<main></main>';
  post.mockResolvedValue({ status: 201, body: { token: secret, token_id: first.token_id } });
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

  it('blocks invalid labels and pasted tokens before sending a mint request', async () => {
    await mount([]);
    for (const invalid of ['x'.repeat(129), 'a\u2028b', 'a\u2029b', '\u2028a', 'b\u2029']) {
      submit(invalid);
      expect(find('.int-form-error').textContent).toContain('visible characters');
    }
    submit('bridge ' + secret + ' backup');
    expect(find('.int-form-error').textContent).toContain('Remove the ingest token');
    expect(find('main').textContent).not.toContain(secret);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    { status: 400, message: 'Check the label, source scope and expiration' },
    { status: 401, message: 'Sign in again' },
    { status: 403, message: 'Sign in again' },
    { status: 429, message: 'Too many requests' },
  ])('explains HTTP $status without reloading the token list', async ({ status, message }) => {
    await mount();
    get.mockClear();
    post.mockResolvedValueOnce({ status, body: { detail: secret } });
    submit();
    await settle();
    expect(find('.int-form-error').textContent).toContain(message);
    expect(find('main').textContent).not.toContain(secret);
    expect(find<HTMLButtonElement>('.int-token-form button').disabled).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'a server error', response: { status: 503 } },
    { outcome: 'a network failure', response: null },
    { outcome: 'a missing token', response: { status: 201, body: {} } },
    { outcome: 'a malformed token', response: { status: 201, body: { token: [secret], token_id: first.token_id } } },
    { outcome: 'a missing ID', response: { status: 201, body: { token: secret } } },
  ])('warns and reloads once after $outcome', async ({ response }) => {
    await mount();
    get.mockClear();
    if (response) post.mockResolvedValueOnce(response);
    else post.mockRejectedValueOnce(new Error('Network failure'));
    submit();
    await settle();
    expect(find('.int-form-error').textContent).toContain('Check the list before retrying');
    expect(find('main').textContent).not.toContain(secret);
    expect(find<HTMLButtonElement>('.int-token-form button').disabled).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(path, expect.anything());
  });

  it('normalizes labels, reveals once, copies locally and clears on dismissal and navigation', async () => {
    await mount([]);
    expect(find('.data-list-status').textContent).toContain('No tokens yet');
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
    finish({ status: 201, body: { token: secret, token_id: first.token_id } });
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
