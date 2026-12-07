/* global document */
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { randomUUID } from 'node:crypto';
const get = jest.fn<(...args: any[]) => Promise<any>>(), post = jest.fn<(...args: any[]) => Promise<any>>();
const patch = jest.fn<(...args: any[]) => Promise<any>>(), del = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ get, post, patch, del }));
let dom: JSDOM, ui: typeof import('../../../../src/web-console/ui/local-hooks.js');
const credential = { id: randomUUID(), installationId: randomUUID(), hostPlatform: 'claude_code', bindingMode: 'host-strictest-union', pinnedSessionId: null,
  zeroSessionPolicy: 'unavailable', baselineElements: [], expiresAt: '2099-01-01', createdAt: '2026-01-01' };
const profile = { version: 1, mode: 'remote', endpoint: 'https://hooks.example.test/hooks/v1/evaluate', token: 'ONE_TIME_PRIVATE_TOKEN', installationId: credential.installationId };
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body><main></main></body>', { url: 'https://hooks.example.test/ui/' });
  Object.defineProperties(globalThis, { document: { configurable: true, value: dom.window.document }, navigator: { configurable: true, value: dom.window.navigator },
    location: { configurable: true, value: dom.window.location }, FormData: { configurable: true, value: dom.window.FormData } });
  ui = await import(new URL('../../../../src/web-console/ui/local-hooks.js', import.meta.url).href);
});
beforeEach(() => {
  document.body.innerHTML = '<main></main>'; jest.clearAllMocks();
  get.mockImplementation(async path => ({ status: 200, body: path.endsWith('decisions') ? { decisions: [] } : path.endsWith('sessions') ? { sessions: [] } : { installations: [credential] } }));
  post.mockResolvedValue({ status: 201, body: { credential, token: profile.token, profile } });
});
afterAll(() => { dom.window.close(); for (const key of ['document', 'navigator', 'location', 'FormData']) Reflect.deleteProperty(globalThis, key); });
describe('Connect Local Hooks private owner workflow', () => {
  it('generates a token-free one-command installer and refuses another origin or plaintext remote target', () => {
    const command = ui.hookInstallerCommand(profile, 'claude_code', 'https://hooks.example.test');
    expect(command).toContain('dollhouse-hooks install'); expect(command).not.toContain(profile.token);
    expect(() => ui.hookInstallerCommand({ ...profile, endpoint: 'http://hooks.example.test/hooks/v1/evaluate' }, 'codex', 'http://hooks.example.test')).toThrow();
    expect(() => ui.hookInstallerCommand(profile, 'codex', 'https://other.test')).toThrow();
  });
  it('shows a token only after explicit mint; native settings require a second explicit reveal; dismiss removes the secret', async () => {
    const root = document.querySelector('main')!; await ui.initLocalHooks(root);
    expect(root.querySelector('.connect-hooks-form .connect-hooks-grid')).not.toBeNull();
    expect(root.querySelectorAll('.connect-hooks-check')).toHaveLength(2);
    expect(root.querySelector('[data-hook-row]')?.classList.contains('connect-hooks-row')).toBe(true);
    expect(root.textContent).not.toContain(profile.token);
    root.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(post).toHaveBeenCalledWith(
      '/me/hooks',
      expect.objectContaining({ body: expect.objectContaining({ hostPlatform: 'claude_code', zeroSessionPolicy: 'unavailable' }) }),
    );
    expect(root.querySelector<HTMLInputElement>('input[aria-label="New one-time Hook Token"]')!.value).toBe(profile.token);
    expect(root.querySelector('pre')).toBeNull();
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));
    buttons.find(b => b.textContent!.startsWith('Show native'))!.click();
    expect(root.querySelector('pre')!.textContent).toContain('"onFailure": "block"');
    buttons.find(b => b.textContent === 'Dismiss secret')!.click();
    expect(root.querySelector('pre')).toBeNull(); expect(root.querySelector('input[aria-label="New one-time Hook Token"]')).toBeNull();
  });
  it('renders plain-English option guidance, friendly host names, and toggles baseline fields with the fallback checkbox', async () => {
    const root = document.querySelector('main')!; await ui.initLocalHooks(root);
    const hostSelect = root.querySelector<HTMLSelectElement>('select[name="hostPlatform"]')!;
    const hostOptions = Array.from(hostSelect.options);
    expect(hostOptions.find(option => option.value === 'claude_code')?.textContent).toBe('Claude Code');
    expect(hostOptions.find(option => option.value === 'codex')?.textContent).toBe('Codex CLI');
    expect(root.querySelector('[data-hook-row] strong')?.textContent).toBe('Claude Code');
    expect(root.querySelectorAll('.connect-hooks-form .connect-hooks-hint')).toHaveLength(7);
    expect(root.querySelectorAll('[data-hook-row] .connect-hooks-hint')).toHaveLength(2);

    const baselineToggle = root.querySelector<HTMLInputElement>('input[name="baseline"]')!;
    const baselineType = root.querySelector<HTMLSelectElement>('select[name="baselineType"]')!;
    const baselineName = root.querySelector<HTMLInputElement>('input[name="baselineName"]')!;
    expect(baselineType.disabled).toBe(true);
    expect(baselineName.disabled).toBe(true);

    baselineToggle.checked = true;
    baselineToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(baselineType.disabled).toBe(false);
    expect(baselineName.disabled).toBe(false);

    baselineType.value = 'personas';
    baselineName.value = 'safe-coder';
    root.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(post).toHaveBeenCalledWith(
      '/me/hooks',
      expect.objectContaining({
        body: expect.objectContaining({
          zeroSessionPolicy: 'baseline',
          baselineElements: [{ type: 'personas', name: 'safe-coder' }],
        }),
      }),
    );
  });
});
