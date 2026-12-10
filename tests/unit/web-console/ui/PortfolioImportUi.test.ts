import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import yaml from 'js-yaml';
import { init as initPortfolio } from '../../../../src/web-console/ui/portfolio.js';
import { init as initBilling } from '../../../../src/web-console/ui/billing.js';
import { loadConsoleMetadata } from '../../../../src/web-console/ui/console-meta.js';
import { exportBundle, importReport } from '../../../helpers/web-console/portfolioImportClient.js';

const PATH = '/api/v1/me/portfolio/import';
const LIST = '/api/v1/me/portfolio/elements';
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u;
const TRIGGER = '#pf-import-portfolio';
const DIALOG = '.portfolio-bulk-import';
const PORTFOLIO = '#portfolio';
const BILLING = '#billing';
const UNTRUSTED = '<img src="x">private definition';

type ImportCall = {
  mode: 'dry_run' | 'commit'; onConflict: string; elements?: unknown[]; items?: unknown[];
};

function routeFixture(advertised: boolean, send: (body: ImportCall) => Response | Promise<Response>) {
  const fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (url === PATH) return send(JSON.parse(String(options?.body)));
    if (url === LIST) return Response.json({ elements: [] });
    if (url === '/api/v1/me/manifest') {
      const routes = [{ method: 'GET', path: LIST }, { method: 'GET', path: '/api/v1/me/billing' }];
      if (advertised) routes.push({ method: 'POST', path: PATH });
      return Response.json({ routes });
    }
    if (url === '/api/v1/me/role-catalog') return Response.json({ roles: [], capabilities: [], grants: {} });
    if (url === '/api/v1/me/billing') return Response.json({ billingEnabled: true });
    return new Response(null, { status: 404 });
  });
  return {
    fetcher,
    importCalls: () => fetcher.mock.calls.filter(([url]) => url === PATH).map(([, options]) => options!),
  };
}

describe('PortfolioImportUi', () => {
  let dom: JSDOM;
  let doc: Document;
  let originalDocument: PropertyDescriptor | undefined;
  let originalYaml: PropertyDescriptor | undefined;

  beforeEach(() => {
    dom = new JSDOM('<main id="portfolio"></main><main id="billing"></main>', { url: 'https://console.example.test/' });
    doc = dom.window.document;
    originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    originalYaml = Object.getOwnPropertyDescriptor(globalThis, 'jsyaml');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
    Object.defineProperty(globalThis, 'jsyaml', { configurable: true, value: yaml });
    doc.cookie = 'dh_csrf=test-csrf';
    const prototype = dom.window.HTMLDialogElement.prototype;
    prototype.showModal = function () { this.setAttribute('open', ''); };
    prototype.close = function () {
      this.removeAttribute('open');
      this.dispatchEvent(new dom.window.Event('close'));
    };
  });

  afterEach(() => {
    dom.window.close();
    for (const [key, descriptor] of Object.entries({ document: originalDocument, jsyaml: originalYaml })) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    jest.restoreAllMocks();
  });

  function trigger() { doc.querySelector<HTMLButtonElement>(TRIGGER)!.click(); }
  function dialog() { return doc.querySelector<HTMLDialogElement>(DIALOG)!; }
  function commit() { return dialog().querySelector<HTMLButtonElement>('.btn-primary')!; }
  function status() { return dialog().querySelector('[role="status"]')!.textContent; }
  function fireChange(input: HTMLElement) { input.dispatchEvent(new dom.window.Event('change')); }
  function selectFolder(files: Array<{ webkitRelativePath: string; text: () => Promise<string> }>) {
    const input = dialog().querySelector<HTMLInputElement>('input[webkitdirectory]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    fireChange(input);
  }
  function selectBundle(count: number) {
    const input = dialog().querySelector<HTMLInputElement>('input[accept]')!;
    Object.defineProperty(input, 'files', {
      configurable: true, value: [{ text: async () => JSON.stringify(exportBundle(count, UNTRUSTED)) }],
    });
    fireChange(input);
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  it('hides both entry points when the Console manifest omits the route', async () => {
    const { importCalls } = routeFixture(false, () => Response.json(importReport(1)));
    const { hasRoute } = await loadConsoleMetadata();
    await initPortfolio(doc.querySelector(PORTFOLIO), { hasRoute });
    await initBilling(doc.querySelector(BILLING), { hasRoute });
    expect(doc.querySelector(TRIGGER)).toBeNull();
    expect(doc.querySelector('#billing-import-portfolio')).toBeNull();
    expect(importCalls()).toHaveLength(0);
  });

  it('connects Billing to the import dialog and previews a local folder before offering commit', async () => {
    const { importCalls } = routeFixture(true, () => Response.json(importReport(1)));
    const { hasRoute } = await loadConsoleMetadata();
    await initPortfolio(doc.querySelector(PORTFOLIO), { hasRoute });
    const viewPortfolioImport = jest.fn(trigger);
    await initBilling(doc.querySelector(BILLING), { hasRoute, viewPortfolioImport });
    doc.querySelector<HTMLButtonElement>('#billing-import-portfolio')!.click();
    expect(viewPortfolioImport).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
    expect(commit().disabled).toBe(true);
    selectFolder([{
      webkitRelativePath: 'portfolio/skills/nested/example.md',
      text: async () => '---\nname: Example\n---\n' + UNTRUSTED,
    }]);
    await settle();
    expect(dialog().textContent).toContain('Estimated quota impact');
    expect(dialog().textContent).toContain('6 of 500 total');
    expect(dialog().textContent).toContain('Skills');
    expect(dialog().querySelector('img, [style], [onclick]')).toBeNull();
    expect(dialog().textContent).not.toContain(UNTRUSTED);
    expect(commit().disabled).toBe(false);
    const [preview] = importCalls();
    expect(preview.headers).toMatchObject({
      'x-console-request': '1', 'x-csrf-token': 'test-csrf', 'idempotency-key': expect.stringMatching(UUID),
    });
    expect(JSON.parse(String(preview.body))).toMatchObject({
      mode: 'dry_run', onConflict: 'skip', items: [{ name: 'Example', type: 'skills', content: UNTRUSTED }],
    });
    dialog().querySelector<HTMLButtonElement>('.btn')!.click();
    expect(doc.querySelector(DIALOG)).toBeNull();
    expect(doc.activeElement).toBe(doc.querySelector(TRIGGER));
  });

  it('repeats dry-run on each conflict change, then commits the last previewed policy', async () => {
    const outcomes: Record<string, string> = { skip: 'skipped', overwrite: 'updated', rename: 'renamed' };
    const { importCalls, fetcher } = routeFixture(true, ({ onConflict }) => Response.json(importReport(1, outcomes[onConflict])));
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(1);
    await settle();
    expect(commit().disabled).toBe(true);
    expect(dialog().textContent).toContain('1 skipped');
    const conflict = dialog().querySelector('select')!;
    conflict.value = 'overwrite';
    fireChange(conflict);
    expect(commit().disabled).toBe(true);
    await settle();
    expect(dialog().textContent).toContain('1 updated');
    conflict.value = 'rename';
    fireChange(conflict);
    await settle();
    expect(dialog().textContent).toContain('1 renamed');
    expect(dialog().textContent).toContain('copies with new names');
    commit().click();
    await settle();
    expect(status()).toBe('Import finished.');
    expect(dialog().textContent).toContain('Confirmed quota impact');
    expect(commit().disabled).toBe(true);
    const requests = importCalls();
    expect(requests.map(options => JSON.parse(String(options.body)))).toMatchObject([
      { mode: 'dry_run', onConflict: 'skip' }, { mode: 'dry_run', onConflict: 'overwrite' },
      { mode: 'dry_run', onConflict: 'rename' }, { mode: 'commit', onConflict: 'rename' },
    ]);
    expect(new Set(requests.map(options => new Headers(options.headers).get('idempotency-key'))).size).toBe(4);
    expect(fetcher.mock.calls.filter(([url]) => url === LIST)).toHaveLength(2);
  });

  it.each([
    [402, 'Check Billing'],
    [429, 'Try again in 120 seconds'],
  ])('shows actionable preview errors for HTTP %s and prevents commit', async (code, message) => {
    routeFixture(true, () => Response.json({ detail: UNTRUSTED }, { status: code, headers: { 'retry-after': '120' } }));
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(1);
    await settle();
    expect(status()).toContain(message);
    expect(dialog().textContent).not.toContain(UNTRUSTED);
    expect(commit().disabled).toBe(true);
  });

  it('estimates quota across chunks and keeps confirmed counts when a later commit chunk fails', async () => {
    let commits = 0;
    routeFixture(true, ({ mode, elements }) => {
      if (mode === 'commit' && ++commits === 2) return Promise.reject(new Error(UNTRUSTED));
      const report = importReport(elements!.length);
      if (mode === 'dry_run' && elements!.length === 1) {
        Object.assign(report.items[0], { outcome: 'invalid', code: 'quota_exceeded' });
        report.quota.delta.elementCount = 0;
      }
      return Response.json(report);
    });
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(201);
    await settle();
    expect(dialog().textContent).toContain('200 new');
    expect(dialog().textContent).toContain('205 of 500 total');
    expect(dialog().textContent).toContain('A plan limit blocked 1 of the selected elements');
    commit().click();
    await settle();
    expect(status()).toContain('Chunk 2 of 2 stopped');
    expect(status()).toContain('1 of 2 chunks confirmed');
    expect(dialog().textContent).toContain('200 new');
    expect(dialog().textContent).not.toContain(UNTRUSTED);
  });
});
