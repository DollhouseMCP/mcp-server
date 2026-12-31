import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { COMPANION_SOURCES } from '../../../../src/constants/companionSources.js';
import { encryptedPayloads, type EncryptedPayload } from '../../../../src/web-console/modules/companion/PushEncryption.js';
import { pushKey } from '../../../helpers/web-console/companionPush.js';

type Http = (path: string, options?: { body?: unknown; signal?: AbortSignal }) => Promise<{ status: number; body?: unknown }>;
const get = jest.fn<Http>();
const post = jest.fn<Http>();
const del = jest.fn<Http>();
const copy = jest.fn(async (_text: string) => {});
jest.unstable_mockModule('../../../../src/web-console/ui/api.js', () => ({ get, post, del, put: jest.fn(), patch: jest.fn() }));
const integrations = await import('../../../../src/web-console/ui/integrations.js');
const path = '/me/companion/ingest-tokens';
const testPath = '/me/companion/test-notification';
const keysPath = '/me/companion/push-keys';
const testLabel = 'Send Test Encrypted Notification';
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

async function mount(tokens = [first], available = true, testPush = false) {
  get.mockImplementation(async target => ({
    status: 200, body: target === path ? { tokens } : { integrations: [] },
  }));
  await integrations.init(find('main'), { hasRoute: (_method: string, route: string) =>
    available && (route.startsWith(path) || (testPush && [keysPath, testPath].includes(route))) });
  if (available) click('Companion');
  await settle();
}

function recipient() {
  const pair = generateKeyPairSync('x25519');
  const public_key = pair.publicKey.export({ format: 'jwk' }).x!;
  const key = { ...pushKey(), public_key, device_id: randomUUID() };
  // Independently open the browser's Web Crypto output using the Companion v1 device contract.
  function open(item: EncryptedPayload, source = 'dollhouse') {
    const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'X25519', x: item.epk } });
    const shared = diffieHellman({ privateKey: pair.privateKey, publicKey });
    const salt = Buffer.concat([item.epk, public_key].map(value => Buffer.from(value, 'base64url')));
    const context = `${key.device_id}|${key.key_id}|${source}`;
    const aes = hkdfSync('sha256', shared, salt, 'dollhouse-companion-push-e2ee-v1|' + context, 32);
    const box = createDecipheriv('aes-256-gcm', Buffer.from(aes), Buffer.from(item.nonce, 'base64url'));
    const ct = Buffer.from(item.ct, 'base64url');
    box.setAAD(Buffer.from(`v1|${key.alg}|${context}`));
    box.setAuthTag(ct.subarray(-16));
    return JSON.parse(Buffer.concat([box.update(ct.subarray(0, -16)), box.final()]).toString());
  }
  return { key, open };
}

async function testNotification(keys: unknown[]) {
  await mount([], true, true);
  get.mockResolvedValueOnce({ status: 200, body: { push_keys: keys } });
  const status = find('#int-companion p[role=status]');
  const complete = new Promise<void>(resolve => {
    const observer = new window.MutationObserver(() => {
      if (!status.textContent?.startsWith('Preparing')) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(status, { childList: true });
  });
  click(testLabel);
  click(testLabel);
  await complete;
  return status.textContent;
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
  it('offers the canonical scopes for minting and filtering without requiring test push support', async () => {
    await mount([first, { ...first, label: 'Core', token_id: randomUUID(), source_scope: 'dollhouse' }]);
    expect(find('main').textContent).not.toContain(testLabel);
    const scope = find<HTMLSelectElement>('.int-token-form select');
    expect([...scope.options].map(option => option.value)).toEqual(COMPANION_SOURCES);
    scope.value = 'dollhouse';
    submit();
    await settle();
    expect(post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ source_scope: 'dollhouse' }) }));
    const facet = find<HTMLSelectElement>('select[name=source_scope]:not(.int-token-form select)');
    facet.value = 'dollhouse';
    facet.dispatchEvent(new window.Event('change'));
    await settle();
    expect(find('tbody').textContent).toContain('Core');
    expect(find('tbody').textContent).not.toContain(first.label);
  });

  it('seals one source-bound message per device and posts no plaintext or credentials', async () => {
    const devices = [recipient(), recipient()];
    post.mockResolvedValue({ status: 200, body: { apns_accepted: 2 } });
    expect(await testNotification(devices.map(device => device.key))).toContain('APNs accepted 2 of 2');
    expect(get).toHaveBeenCalledWith(keysPath, expect.anything());
    expect(post).toHaveBeenCalledTimes(1);
    const [target, options] = post.mock.calls[0];
    expect(target).toBe(testPath);
    const body = options?.body as { encrypted_payloads: unknown };
    expect(Object.keys(body)).toEqual(['encrypted_payloads']);
    const items = encryptedPayloads.parse(body.encrypted_payloads);
    expect(new Set(items.map(item => item.epk)).size).toBe(2);
    devices.forEach(({ key, open }, i) => {
      expect(items[i]).toMatchObject({ device_id: key.device_id, key_id: key.key_id });
      expect(open(items[i])).toEqual({ v: 1, title: 'Dollhouse encryption test', body: expect.any(String) });
      expect(() => open(items[i], 'zulip')).toThrow();
    });
  });

  it('sends nothing for an empty enrollment or an unusable key', async () => {
    expect(await testNotification([])).toContain('Enroll');
    expect(await testNotification([{ ...recipient().key, public_key: 'A'.repeat(43) }])).toContain('Encryption failed');
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    { status: 200, message: 'APNs accepted no notifications' },
    { status: 403, message: 'Sign in again' },
    { status: 409, message: 'Device keys changed' },
    { status: 429, message: 'Too many requests' },
    { status: 503, message: 'Could not send' },
  ])('shows a safe message after test push HTTP $status', async ({ status, message }) => {
    post.mockResolvedValueOnce({ status, body: { apns_accepted: 0, detail: secret } });
    expect(await testNotification([recipient().key])).toContain(message);
    expect(find('main').textContent).not.toContain(secret);
  });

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
