import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { openAccountSettings } from '../../../../src/web-console/ui/account-settings';
import { openStream } from '../../../../src/web-console/ui/api';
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
