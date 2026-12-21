import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { openAccountSettings } from '../../../../src/web-console/ui/account-settings';
import { openStream, request } from '../../../../src/web-console/ui/api';
import { initElevation } from '../../../../src/web-console/ui/elevation';
import * as logs from '../../../../src/web-console/ui/logs';
import { createOperationalSessionsView } from '../../../../src/web-console/ui/operations-sessions';
import { createOperationalLogsView } from '../../../../src/web-console/ui/operations-telemetry';
import * as sessions from '../../../../src/web-console/ui/sessions';

let dom: JSDOM;
let panel: HTMLElement;
const offline = new TypeError('offline');
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => {
  dom = new JSDOM('<main></main>', { url: 'https://console.example.test/', pretendToBeVisual: true });
  const { window } = dom;
  panel = window.document.querySelector('main')!;
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: window.sessionStorage });
  Object.assign(globalThis, {
    document: window.document,
    CustomEvent: window.CustomEvent,
    Option: window.Option,
    addEventListener: window.addEventListener.bind(window),
    dispatchEvent: window.dispatchEvent.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
  });
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(offline);
});

afterEach(() => {
  jest.restoreAllMocks();
  dom.window.close();
});

it.each(['GET', 'PUT'])('disables the browser cache for %s requests', async method => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({}));
  await request(method, '/me/settings');
  expect(fetch).toHaveBeenCalledWith('/api/v1/me/settings', expect.objectContaining({ method, cache: 'no-store' }));
});

it('binds appearance, export and deletion actions while the profile is still loading', async () => {
  const { document } = dom.window;
  let rejectProfile!: (reason: Error) => void;
  const profile = new Promise<Response>((_, reject) => { rejectProfile = reject; });
  jest.mocked(fetch)
    .mockReturnValueOnce(profile)
    .mockResolvedValueOnce(Response.json({ display_config: { theme: 'dark' }, etag: 'original' }));
  const opened = openAccountSettings({ hasRoute: () => true, toast: jest.fn() });
  await nextTurn();
  const theme = document.querySelector<HTMLFormElement>('#account-theme-form')!;
  theme.requestSubmit();
  await nextTurn();
  theme.querySelector<HTMLButtonElement>('[data-theme-reset]')!.click();
  document.querySelector<HTMLButtonElement>('#account-export-portfolio-btn')!.click();
  const confirmation = document.querySelector<HTMLInputElement>('#account-delete-confirm')!;
  confirmation.value = 'DELETE';
  confirmation.dispatchEvent(new dom.window.Event('input'));
  document.querySelector<HTMLButtonElement>('#account-delete-submit')!.click();
  rejectProfile(offline);
  await expect(opened).resolves.toBeUndefined();
  expect(jest.mocked(fetch).mock.calls.slice(2).map(([url, options]) => [url, options?.method])).toEqual([
    ['/api/v1/me/settings/display_config.theme', 'PUT'],
    ['/api/v1/me/settings/display_config.theme', 'DELETE'],
    ['/api/v1/me/portfolio/export', 'GET'],
    ['/api/v1/me/account/delete', 'POST'],
  ]);
});

it('retries a thrown profile load independently and enables profile submission', async () => {
  const { document } = dom.window;
  jest.mocked(fetch)
    .mockImplementationOnce(() => { throw offline; })
    .mockResolvedValueOnce(Response.json({ display_config: { theme: 'dark' } }))
    .mockResolvedValueOnce(Response.json({ display_name: 'Alice', username: 'alice' }));
  await openAccountSettings({ hasRoute: () => true, toast: jest.fn() });
  const profile = document.querySelector<HTMLFormElement>('#account-profile-form')!;
  const name = profile.querySelector('input')!;
  const theme = document.querySelector('select')!;
  expect(theme.disabled).toBe(false);
  expect(theme.value).toBe('dark');
  expect(name.disabled).toBe(true);
  const feedback = profile.querySelector('[data-profile-feedback]')!;
  expect(feedback.textContent).toContain('Profile could not be loaded.');
  const retry = feedback.querySelector('button')!;
  expect(retry.getAttribute('aria-label')).toBe('Retry loading profile');
  retry.focus();
  retry.click();
  retry.click();
  await nextTurn();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(feedback.textContent).toBe('');
  expect(name.value).toBe('Alice');
  expect(name.disabled).toBe(false);
  expect(document.activeElement).toBe(name);
  profile.requestSubmit();
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/me/profile', expect.objectContaining({ method: 'PATCH' }));
  await nextTurn();
});

it('keeps profile edits across repeated settings failures and saves with the retried ETag', async () => {
  const { document } = dom.window;
  const detail = '<img src=x onerror="alert(1)">';
  jest.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ display_name: 'Alice' }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ detail }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ display_config: { theme: 'dark' } }, { headers: { ETag: '"latest"' } }));
  await openAccountSettings({ hasRoute: () => true, toast: jest.fn() });
  const name = document.querySelector<HTMLInputElement>('[name="display_name"]')!;
  expect(name.disabled).toBe(false);
  name.value = 'Unsubmitted edit';
  const theme = document.querySelector<HTMLFormElement>('#account-theme-form')!;
  const feedback = theme.querySelector('[data-theme-feedback]')!;
  expect(feedback.textContent).toContain('Settings could not be loaded.');
  expect(theme.querySelector('select')!.disabled).toBe(true);
  const retry = feedback.querySelector('button')!;
  expect(retry.type).toBe('button');
  expect(retry.getAttribute('aria-label')).toBe('Retry loading settings');
  retry.focus();
  retry.click();
  await nextTurn();
  expect(feedback.textContent).toContain(detail);
  expect(feedback.querySelector('img')).toBeNull();
  expect(document.activeElement).toBe(feedback.querySelector('button'));
  feedback.querySelector('button')!.click();
  await nextTurn();
  expect(feedback.textContent).toBe('');
  expect(name.value).toBe('Unsubmitted edit');
  expect(theme.querySelector('select')!.value).toBe('dark');
  expect(document.activeElement).toBe(theme.querySelector('select'));
  expect(theme.querySelector('select')!.disabled).toBe(false);
  expect(theme.querySelector<HTMLButtonElement>('[data-theme-reset]')!.disabled).toBe(false);
  theme.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/me/settings/display_config.theme', expect.objectContaining({
    method: 'PUT', headers: expect.objectContaining({ 'if-match': '"latest"' }),
  }));
  await nextTurn();
});

it.each(['save', 'reset'])('recovers from a failed conflict reload after a theme %s', async action => {
  jest.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ display_config: { theme: 'dark' }, etag: 'original' }))
    .mockResolvedValueOnce(Response.json({}, { status: 412 }));
  await openAccountSettings({ hasRoute: (_method: string, path: string) => path.startsWith('/me/settings'), toast: jest.fn() });
  const form = dom.window.document.querySelector<HTMLFormElement>('#account-theme-form')!;
  if (action === 'save') form.requestSubmit();
  else form.querySelector<HTMLButtonElement>('[data-theme-reset]')!.click();
  await nextTurn();
  expect(form.querySelector('[data-theme-feedback]')?.textContent).toContain('could not reach the server');
  expect(form.querySelector('select')?.disabled).toBe(false);
});

it('marks a malformed filtered log response as disconnected', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ items: [] })).mockResolvedValueOnce(Response.json({ items: 42 }));
  await logs.init(panel);
  try {
    logs.refilter('session');
    await nextTurn();
    expect(panel.querySelector('#log-status-text')?.textContent).toBe('disconnected');
  } finally {
    dom.window.dispatchEvent(new dom.window.CustomEvent('dh:tab-activated', { detail: { name: 'sessions' } }));
  }
});

it.each([
  { name: 'logs', createView: createOperationalLogsView },
  { name: 'sessions', createView: createOperationalSessionsView },
])('reports failed filter requests for operational $name', async ({ createView }) => {
  createView().mount(panel);
  panel.querySelector('form')!.requestSubmit();
  await nextTurn();
  expect(panel.textContent).toContain('could not reach the server');
});

it('reports a session refresh failure on tab activation', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ sessions: [] })).mockResolvedValueOnce(Response.json({ sessions: [] }));
  await sessions.init(panel);
  dom.window.dispatchEvent(new dom.window.CustomEvent('dh:tab-activated', { detail: { name: 'sessions' } }));
  await nextTurn();
  expect(panel.textContent).toContain("Couldn't load your sessions.");
});

it('delivers a stream failure to its error callback', async () => {
  const onError = jest.fn();
  openStream('/events', { onError });
  await nextTurn();
  expect(onError).toHaveBeenCalledWith(offline);
});

it('keeps elevation available after a failed factor lookup', async () => {
  panel.innerHTML = '<div id="elevation-control"></div><div id="admin-band"></div>';
  const toast = jest.fn();
  initElevation({ available_admin_capabilities: ['admin'] }, { toast, hasRoute: () => true });
  const button = panel.querySelector<HTMLButtonElement>('#elevate-btn')!;
  button.click();
  await nextTurn();
  expect(button.disabled).toBe(false);
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Could not verify'), 'warn');
});
