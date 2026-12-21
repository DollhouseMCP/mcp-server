/* global document */
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { randomUUID } from 'node:crypto';
const get = jest.fn<(...args: any[]) => Promise<any>>(), post = jest.fn<(...args: any[]) => Promise<any>>();
const patch = jest.fn<(...args: any[]) => Promise<any>>(), del = jest.fn<(...args: any[]) => Promise<any>>();
const writeClipboard = jest.fn<(_value: string) => Promise<void>>();
jest.unstable_mockModule('../../../../src/web-console/ui/api', () => ({ get, post, patch, del }));
let dom: JSDOM, ui: typeof import('../../../../src/web-console/ui/local-hooks.js');
let deviceUi: typeof import('../../../../src/web-console/ui/hook-device.js');
const credential = { id: randomUUID(), installationId: randomUUID(), hostPlatform: 'claude_code', bindingMode: 'host-strictest-union', pinnedSessionId: null,
  zeroSessionPolicy: 'unavailable', baselineElements: [], expiresAt: '2099-01-01', createdAt: '2026-01-01' };
const profile = { version: 1, mode: 'remote', endpoint: 'https://hooks.example.test/hooks/v1/evaluate', token: 'ONE_TIME_PRIVATE_TOKEN', installationId: credential.installationId };
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body><main></main></body>', { url: 'https://hooks.example.test/ui/' });
  Object.defineProperties(globalThis, { document: { configurable: true, value: dom.window.document }, navigator: { configurable: true, value: dom.window.navigator },
    location: { configurable: true, value: dom.window.location }, history: { configurable: true, value: dom.window.history }, FormData: { configurable: true, value: dom.window.FormData } });
  Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: writeClipboard } });
  ui = await import(new URL('../../../../src/web-console/ui/local-hooks.js', import.meta.url).href);
  deviceUi = await import(new URL('../../../../src/web-console/ui/hook-device.js', import.meta.url).href);
});
beforeEach(() => {
  document.body.innerHTML = '<main></main>'; jest.resetAllMocks();
  dom.window.history.replaceState(null, '', '/ui/');
  get.mockImplementation(async path => ({ status: 200, body: path.endsWith('decisions') ? { decisions: [] } : path.endsWith('sessions') ? { sessions: [] } : { installations: [credential] } }));
  post.mockResolvedValue({ status: 201, body: { credential, token: profile.token, profile } });
  writeClipboard.mockResolvedValue(undefined);
});
afterAll(() => { dom.window.close(); for (const key of ['document', 'navigator', 'location', 'history', 'FormData']) Reflect.deleteProperty(globalThis, key); });

async function render() {
  const root = document.querySelector('main')!;
  await ui.initLocalHooks(root);
  return root;
}

async function submit(root: HTMLElement) {
  root.querySelector<HTMLButtonElement>('[data-hook-create] button[type="submit"]')!.click();
  await settle();
}

function settle() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

describe('Connect Local Hooks private owner workflow', () => {
  it('renders model alerts in the owner decision history as text', async () => {
    const report = { provider: 'anthropic', reqs: 11, anomalies: ['ttft_cliff', '<img>'] };
    get.mockImplementation(async path => ({ status: 200, body: path.endsWith('decisions')
      ? { decisions: [{ installationId: credential.installationId, decision: 'deny', model_integrity: report }] }
      : { installations: [credential], sessions: [] } }));
    const root = await render();
    const alert = root.querySelector('[data-hook-decisions] .audit-chip--model')!;
    expect(alert.textContent).toContain('ttft_cliff, <img> · anthropic · 11 requests');
    expect(alert.querySelector('img')).toBeNull();
  });
  it('generates a token-free one-command installer and refuses another origin or plaintext remote target', () => {
    const command = ui.hookInstallerCommand(profile, 'claude_code', 'https://hooks.example.test');
    expect(command).toContain('npx -y @dollhousemcp/hooks install'); expect(command).not.toContain(profile.token);
    expect(() => ui.hookInstallerCommand({ ...profile, endpoint: 'http://hooks.example.test/hooks/v1/evaluate' }, 'codex', 'http://hooks.example.test')).toThrow();
    expect(() => ui.hookInstallerCommand(profile, 'codex', 'https://other.test')).toThrow();
  });
  it('offers CLI setup first, optional manual pairing next, and advanced token setup last', async () => {
    const root = await render();
    const commandRow = root.querySelector('[data-hook-setup-command]')!;
    const pairingForm = root.querySelector<HTMLFormElement>('[data-hook-device-form]')!;
    const installations = root.querySelector('[data-hook-installations]')!;
    const advanced = root.querySelector<HTMLDetailsElement>('details.connect-hooks-advanced')!;
    expect([...root.querySelectorAll('[data-hook-setup-command], [data-hook-device-form], [data-hook-installations], details.connect-hooks-advanced')]).toEqual([
      commandRow, pairingForm, installations, advanced,
    ]);
    expect(root.querySelector('#hook-quickstart-heading')?.textContent).toBe('Step 1 — Quick setup (recommended)');
    expect(commandRow.parentElement?.textContent).toContain('prints a one-time pairing code, and opens this page automatically');
    expect(root.querySelector('#hook-pairing-heading')?.textContent).toBe('Step 2 — Enter a pairing code manually (optional)');
    const pairingHelp = root.querySelector('#hook-pairing-help')!;
    expect(pairingHelp.textContent).toContain('over SSH or on another computer and your browser didn’t open automatically');
    expect(pairingHelp.textContent).toContain('If the browser opened on its own, skip this step.');
    const pairingInput = pairingForm.querySelector('input')!;
    expect(pairingInput.labels?.[0]?.textContent?.trim()).toBe('Pairing code');
    expect(pairingInput.placeholder).toBe('e.g. ABCD-2345');
    expect(pairingInput.getAttribute('aria-describedby')).toBe(pairingHelp.id);
    expect(pairingForm.querySelector('button')?.textContent).toBe('Look up pairing code');
    expect(pairingForm.closest('details')).toBeNull();
    expect(root.querySelector<HTMLElement>('[data-hook-approval]')?.hidden).toBe(true);
    expect(root.querySelector('.connect-hooks-head')?.textContent).toContain('free and unlimited on every plan');
    const command = "npx @dollhousemcp/hooks --endpoint 'https://hooks.example.test'";
    expect(commandRow.querySelector('code')?.textContent).toBe(command);
    expect(ui.hookSetupCommand('https://mcp.dollhousemcp.com')).toBe('npx @dollhousemcp/hooks');
    expect(writeClipboard).not.toHaveBeenCalled();
    commandRow.querySelector('button')!.click();
    expect(writeClipboard).toHaveBeenCalledWith(command);
    expect(advanced.open).toBe(false);
    expect(advanced.querySelector('summary')?.textContent).toContain('Step 3 — Advanced: Manual token setup');
    expect(advanced.querySelector('summary #connect-hooks-setup-note')?.textContent).toBe(
      'Only needed for headless CI, containers, or editing tool config files by hand. Most users should use Step 1 instead.',
    );
    expect(advanced.querySelector<HTMLInputElement>('[name="days"]')).toMatchObject({ value: '30', min: '1', max: '90' });
    expect(advanced.querySelector<HTMLInputElement>('[name="highRisk"]')?.checked).toBe(false);
    expect(root.querySelector('.connect-hooks-primary select[name="hostPlatform"]')).not.toBeNull();
    expect(root.querySelector('.connect-hooks-primary button[type="submit"]')?.textContent).toBe('Generate Setup Token & Command');
    expect(root.querySelector('[style], [onclick]')).toBeNull();
    expect(post).not.toHaveBeenCalled();

    await submit(root);
    expect(post).toHaveBeenCalledWith('/me/hooks', {
      body: { hostPlatform: 'claude_code', expiresInDays: 30, bindingMode: 'host-strictest-union',
        zeroSessionPolicy: 'unavailable', baselineElements: [] },
    });
    expect(advanced.querySelector('.connect-hooks-command')?.textContent).not.toContain('--high-risk-only');
    expect(advanced.open).toBe(true);
  });
  it('preserves a safe login return path, renders the exact tools and device, and refreshes on approval', async () => {
    dom.window.history.replaceState(null, '', '/ui/?tab=connect&hook_device=abcd-2345#tools');
    expect(deviceUi.hookDeviceReturnPath()).toBe('/ui/?hook_device=ABCD-2345');
    const label = '<img src=x onerror=alert(1)> Mick’s MacBook Pro';
    const defaultGet = get.getMockImplementation()!;
    get.mockImplementation(path => path.startsWith('/me/hooks/device/')
      ? Promise.resolve({ status: 200, body: { userCode: 'ABCD-2345', status: 'pending',
        deviceLabel: label, platforms: ['claude_code', 'codex', 'cursor', 'custom'], highRiskOnly: false } })
      : defaultGet(path));
    const root = await render();
    const card = root.querySelector<HTMLElement>('[data-hook-approval]')!;
    expect(card.hidden).toBe(false);
    expect(card.nextElementSibling?.matches('[data-hook-device-error]')).toBe(true);
    expect(card.compareDocumentPosition(root.querySelector('[data-hook-setup-command]')!))
      .toBe(dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    expect(document.activeElement).toBe(card.querySelector('h4'));
    expect(card.textContent).toContain(label);
    expect(card.querySelector('img')).toBeNull();
    expect(Array.from(card.querySelectorAll('li')).map(li => li.textContent)).toEqual([
      'Claude Code', 'Codex CLI', 'Grok Build (Cursor)', 'Custom (Standard PreToolUse)',
    ]);
    expect(get).toHaveBeenCalledWith('/me/hooks/device/ABCD-2345');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ status: 200, body: { status: 'approved' } });
    card.querySelector<HTMLButtonElement>('[data-hook-device-approve]')!.click();
    await settle();
    expect(post).toHaveBeenCalledWith('/me/hooks/device/approve', { body: { userCode: 'ABCD-2345', action: 'approve' } });
    expect(root.querySelector('[data-hook-device-result]')?.textContent).toContain('Approved! Return to your terminal');
    expect(dom.window.location.href).toBe('https://hooks.example.test/ui/?tab=connect#tools');
    expect(get.mock.calls.filter(([path]) => path === '/me/hooks')).toHaveLength(2);
    expect(card.hidden).toBe(true);
    expect(writeClipboard).not.toHaveBeenCalled();
  });
  it('looks up a typed code and sends a denial only when clicked', async () => {
    const root = await render();
    const form = root.querySelector<HTMLFormElement>('[data-hook-device-form]')!;
    form.querySelector('input')!.value = 'abcd2345';
    get.mockResolvedValueOnce({ status: 200, body: { userCode: 'ABCD-2345', status: 'pending',
      platforms: ['vscode'], highRiskOnly: true } });
    form.querySelector('button')!.click();
    await settle();
    const card = root.querySelector('[data-hook-approval]')!;
    expect(form.nextElementSibling).toBe(card);
    expect(document.activeElement).toBe(card.querySelector('h4'));
    expect(card.textContent).toContain('Only high-risk tool calls');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ status: 200, body: { status: 'denied' } });
    root.querySelector<HTMLButtonElement>('[data-hook-device-deny]')!.click();
    await settle();
    expect(post).toHaveBeenCalledWith('/me/hooks/device/approve', { body: { userCode: 'ABCD-2345', action: 'deny' } });
    expect(root.querySelector('[data-hook-device-result]')?.textContent).toContain('Setup denied');
    expect(get.mock.calls.filter(([path]) => path === '/me/hooks')).toHaveLength(1);
  });
  it('shows failed manual lookups beside the form without approving, denying, or minting', async () => {
    const root = await render();
    const form = root.querySelector<HTMLFormElement>('[data-hook-device-form]')!;
    const input = form.querySelector('input')!;
    input.value = 'invalid';
    form.querySelector('button')!.click();
    const feedback = form.parentElement!.querySelector('[data-hook-device-error]')!;
    expect(feedback.textContent).toBe('Enter the pairing code shown in your terminal.');
    expect(get.mock.calls.some(([path]) => path.startsWith('/me/hooks/device/'))).toBe(false);

    input.value = 'ABCD-2345';
    get.mockResolvedValueOnce({ status: 404, body: { message: 'This pairing code has expired.' } });
    form.querySelector('button')!.click();
    await settle();
    expect(feedback.textContent).toBe('This pairing code has expired.');
    expect(root.querySelector<HTMLElement>('[data-hook-approval]')?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>('[data-hook-secret]')?.hidden).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
  it('shows a token only after explicit mint, gates native settings on reveal, and removes the secret on dismiss', async () => {
    const root = await render();
    const secret = root.querySelector<HTMLElement>('[data-hook-secret]')!;
    expect(secret.hidden).toBe(true);
    expect(root.textContent).not.toContain(profile.token);
    await submit(root);

    const token = root.querySelector<HTMLInputElement>('input[aria-label="New one-time Hook Token"]')!;
    expect(token).toMatchObject({ type: 'password', readOnly: true, autocomplete: 'off', value: profile.token });
    const revealToken = secret.querySelector<HTMLButtonElement>('[aria-label="Show Hook Token"]')!;
    revealToken.click();
    expect(token.type).toBe('text');
    expect(revealToken.textContent).toBe('Hide');
    revealToken.click();
    expect(token.type).toBe('password');
    const command = secret.querySelector('.connect-hooks-command')?.textContent;
    expect(command).not.toContain(profile.token);
    expect(secret.querySelector('.connect-hooks-privacy')?.textContent).toContain('Shell wrappers remove file contents');
    expect(root.querySelector('pre')).toBeNull();
    expect(secret.textContent).not.toContain(profile.token);
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));
    expect(writeClipboard).not.toHaveBeenCalled();
    buttons.find(button => button.textContent === 'Copy install command')!.click();
    expect(writeClipboard).toHaveBeenCalledWith(command);
    buttons.find(b => b.textContent!.startsWith('Show native'))!.click();
    expect(root.querySelector('pre')!.textContent).toContain('"onFailure": "block"');
    expect(root.querySelector('pre')!.textContent).toContain(profile.token);
    Array.from(secret.querySelectorAll('button')).find(button => button.textContent === 'Copy JSON')!.click();
    expect(writeClipboard).toHaveBeenCalledWith(root.querySelector('pre')!.textContent);
    buttons.find(b => b.textContent === 'Dismiss secret')!.click();
    expect(secret.hidden).toBe(true);
    expect(secret.childElementCount).toBe(0);
  });
  it('opens advanced options when a collapsed field fails validation', async () => {
    const root = await render();
    const advanced = root.querySelector<HTMLDetailsElement>('details.connect-hooks-advanced')!;
    advanced.querySelector<HTMLInputElement>('[name="days"]')!.value = '91';
    await submit(root);
    expect(advanced.open).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
  it('renders plain-English option guidance, friendly host names, and toggles baseline fields with the fallback checkbox', async () => {
    const root = await render();
    const hostSelect = root.querySelector<HTMLSelectElement>('select[name="hostPlatform"]')!;
    const hostOptions = Array.from(hostSelect.options);
    expect(hostOptions.find(option => option.value === 'claude_code')?.textContent).toBe('Claude Code');
    expect(hostOptions.find(option => option.value === 'codex')?.textContent).toBe('Codex CLI');
    expect(hostOptions.find(option => option.value === 'cursor')?.textContent).toBe('Grok Build (Cursor)');
    expect(root.querySelector('[data-hook-row] strong')?.textContent).toBe('Claude Code');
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
    await submit(root);
    expect(post).toHaveBeenCalledWith(
      '/me/hooks',
      expect.objectContaining({
        body: expect.objectContaining({
          zeroSessionPolicy: 'baseline',
          baselineElements: [{ type: 'personas', name: 'safe-coder' }],
        }),
      }),
    );

    baselineToggle.checked = false;
    baselineToggle.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(baselineType.disabled).toBe(true);
    expect(baselineName.disabled).toBe(true);
  });

  it('manages custom manual setup, redacted decisions and revocation with plain text labels', async () => {
    const custom = { ...credential, hostPlatform: 'custom', revokedAt: '' };
    const label = 'Custom (Standard PreToolUse)';
    const toolName = '<img src=x onerror=alert(1)>';
    get.mockImplementation(async path => ({ status: 200, body: path.endsWith('decisions')
      ? { decisions: [{ toolName, installationId: custom.installationId, decision: 'ask' }] }
      : { installations: [custom], sessions: [] } }));
    post.mockResolvedValueOnce({ status: 201, body: { credential: custom, token: profile.token, profile } });
    const root = await render();
    const select = root.querySelector<HTMLSelectElement>('[name="hostPlatform"]')!;
    select.value = 'custom';
    expect(select.selectedOptions[0].textContent).toBe(label);
    expect(root.querySelector('[data-hook-installations] strong')?.textContent).toBe(label);
    expect(root.querySelector('[data-hook-decisions]')?.textContent).toContain(label);
    expect(root.querySelector('[data-hook-decisions] strong')?.textContent).toBe(toolName);
    expect(root.querySelector('img')).toBeNull();
    await submit(root);
    expect(root.querySelector('[data-hook-secret] code')?.textContent).toContain("--platform 'custom'");
    expect(root.textContent).not.toContain(profile.token);
    del.mockImplementationOnce(async () => { custom.revokedAt = '2026-01-01'; return { status: 204 }; });
    root.querySelector<HTMLButtonElement>('[data-hook-action="revoke"]')!.click();
    await settle();
    expect(root.querySelector('[data-hook-inactive] strong')?.textContent).toBe(label);
    expect(root.querySelector('[data-hook-secret] input')).toBeNull();
  });

  it('includes the high-risk matcher only for supported tools when selected', async () => {
    const root = await render();
    const host = root.querySelector<HTMLSelectElement>('[name="hostPlatform"]')!;
    root.querySelector<HTMLInputElement>('[name="highRisk"]')!.checked = true;
    host.value = 'codex';
    await submit(root);
    expect(post).not.toHaveBeenCalled();
    expect(root.querySelector('[data-hook-error]')?.textContent).toContain('supported by Claude Code and VS Code');

    host.value = 'claude_code';
    await submit(root);
    expect(root.querySelector('[data-hook-secret] .connect-hooks-command')?.textContent).toContain('--high-risk-only');
  });

  it.each([
    { status: 403, body: { error: { message: 'Renew access <strong>in Billing</strong>.' }, detail: 'Lower priority' },
      message: 'Renew access <strong>in Billing</strong>.' },
    { status: 400, body: { detail: 'Choose a valid expiration date.', message: 'Lower priority', code: 'invalid_hook_configuration' },
      message: 'Choose a valid expiration date.' },
    { status: 503, body: { message: 'Try again after maintenance.', code: 'hook_management_unavailable' },
      message: 'Try again after maintenance.' },
    { status: 400, body: { code: 'invalid_hook_configuration' }, message: 'token expiry (1–90 days)' },
    { status: 503, body: { code: 'hook_management_unavailable' }, message: 'Hook management is temporarily unavailable' },
    { status: 403, body: { code: 'csrf_invalid' }, message: 'Reload the page to refresh your security token' },
    { status: 401, body: { code: 'unauthorized' }, message: 'Sign in to the Console again' },
    { status: 502, body: undefined, message: 'Could not generate the setup token and command (HTTP 502).' },
  ])('shows the HTTP $status reason as text: $message', async ({ status, body, message }) => {
    const root = await render();
    post.mockResolvedValueOnce({ status, body });
    await submit(root);
    const feedback = root.querySelector('[data-hook-error]')!;
    expect(feedback.textContent).toContain(message);
    expect(feedback.childElementCount).toBe(0);
    expect(root.querySelector<HTMLButtonElement>('[data-hook-create] button[type="submit"]')?.disabled).toBe(false);
  });

  it.each([
    { reason: 'network failure', rejected: true, message: 'Failed to fetch' },
    { reason: 'unsafe install endpoint', rejected: false, message: 'Unsafe hook setup target' },
  ])('shows the client-side reason for $reason and advises refreshing before retrying', async ({ rejected, message }) => {
    const root = await render();
    if (rejected) post.mockRejectedValueOnce(new TypeError(message));
    else post.mockResolvedValueOnce({ status: 201, body: { credential, token: profile.token,
      profile: { ...profile, endpoint: 'https://other.test/hooks/v1/evaluate' } } });
    await submit(root);
    expect(root.querySelector('[data-hook-error]')?.textContent).toContain(message);
    expect(root.querySelector('[data-hook-error]')?.textContent).toContain('Refresh installations before retrying.');
    expect(root.querySelector<HTMLElement>('[data-hook-secret]')?.hidden).toBe(true);
  });

  it('surfaces installation action errors and clears revealed secrets on successful revoke', async () => {
    const root = await render();
    await submit(root);
    const secret = root.querySelector<HTMLElement>('[data-hook-secret]')!;
    Array.from(secret.querySelectorAll('button')).find(button => button.textContent?.startsWith('Show native'))!.click();
    expect(secret.querySelector('pre')?.textContent).toContain(profile.token);

    patch.mockResolvedValueOnce({ status: 400, body: { code: 'invalid_pin' } });
    root.querySelector<HTMLButtonElement>('[data-hook-action="bind"]')!.click();
    await settle();
    expect(root.querySelector('[data-hook-error]')?.textContent).toContain('Choose an active session for this AI tool');

    post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    root.querySelector<HTMLButtonElement>('[data-hook-action="rotate"]')!.click();
    await settle();
    expect(root.querySelector('[data-hook-error]')?.textContent).toContain('Failed to fetch');

    const revokedAt = '2026-01-02';
    const refreshed = deferred<{ status: number; body: { installations: unknown[] } }>();
    get.mockReturnValueOnce(refreshed.promise);
    del.mockResolvedValueOnce({ status: 204 });
    root.querySelector<HTMLButtonElement>('[data-hook-action="revoke"]')!.click();
    await settle();
    expect(del).toHaveBeenCalledWith('/me/hooks/' + credential.id);
    expect(root.querySelector('[data-hook-installations] [data-hook-row]')).toBeNull();
    const drawer = root.querySelector<HTMLDetailsElement>('details.connect-hooks-inactive')!;
    expect(drawer).toMatchObject({ hidden: false, open: false });
    expect(drawer.querySelector('summary')?.textContent).toBe('Revoked & expired installations (1)');
    expect(drawer.querySelector('[data-hook-row] .connect-hooks-badge')?.textContent).toBe('Revoked');
    expect(root.querySelector('[data-hook-error]')?.textContent).toBe('');
    expect(secret.hidden).toBe(true);
    expect(secret.childElementCount).toBe(0);
    refreshed.resolve({ status: 200, body: { installations: [{ ...credential, revokedAt }] } });
    await settle();
  });

  it('shows only Delete on inactive rows, safely renders metadata and clears both kinds of inactive installations', async () => {
    const expired = { ...credential, id: randomUUID(), hostPlatform: 'cursor', expiresAt: '2026-01-01',
      installationId: '<img src=x onerror=alert(1)>' };
    const revoked = { ...credential, id: randomUUID(), revokedAt: '2026-01-02' };
    let installations = [credential, expired, revoked];
    const defaultGet = get.getMockImplementation()!;
    get.mockImplementation(path => path === '/me/hooks' ? Promise.resolve({ status: 200, body: { installations } }) : defaultGet(path));
    const root = await render();
    expect(root.querySelectorAll('[data-hook-installations] [data-hook-row]')).toHaveLength(1);
    const drawer = root.querySelector<HTMLDetailsElement>('details.connect-hooks-inactive')!;
    expect(drawer.open).toBe(false);
    expect(drawer.querySelector('summary')?.textContent).toBe('Revoked & expired installations (2)');
    expect([...drawer.querySelectorAll('[data-hook-row] button')].map(button => button.textContent)).toEqual(['Delete', 'Delete']);
    expect(drawer.querySelector('select, img, [style], [onclick]')).toBeNull();
    expect(drawer.textContent).toContain(expired.installationId);
    expect(drawer.textContent).toContain('Grok Build (Cursor)');
    expect(drawer.querySelector('.connect-hooks-badge--expired')?.textContent).toBe('Expired');

    drawer.open = true;
    del.mockImplementationOnce(async () => {
      installations = [credential, revoked];
      return { status: 204 };
    });
    drawer.querySelector<HTMLButtonElement>('[data-hook-action="purge"]')!.click();
    await settle();
    expect(del).toHaveBeenCalledWith('/me/hooks/' + expired.id + '/purge');
    expect(drawer.open).toBe(true);
    expect(drawer.querySelector('summary')?.textContent).toBe('Revoked & expired installations (1)');
    del.mockImplementationOnce(async () => {
      installations = [credential];
      return { status: 200, body: { deletedCount: 1 } };
    });
    const clear = drawer.querySelector<HTMLButtonElement>('[data-hook-clear-inactive]')!;
    expect(clear.textContent).toBe('Clear all revoked & expired');
    clear.click();
    await settle();
    expect(del).toHaveBeenCalledWith('/me/hooks/inactive');
    expect(drawer).toMatchObject({ hidden: true, open: false });
    expect(root.querySelector('[data-hook-installations] [data-hook-row]')?.getAttribute('data-hook-row')).toBe(credential.id);
  });
});
