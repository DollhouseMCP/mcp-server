import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import yaml from 'js-yaml';
import { init as initPortfolio } from '../../../../src/web-console/ui/portfolio.js';
import { init as initBilling } from '../../../../src/web-console/ui/billing.js';
import { loadConsoleMetadata } from '../../../../src/web-console/ui/console-meta.js';
import { repairsForFinding } from '../../../../src/web-console/ui/portfolio-import-repairs.js';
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
  const json = (body: unknown) => Promise.resolve(Response.json(body));
  const fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    if (url === PATH) return Promise.resolve(send(JSON.parse(String(options?.body))));
    if (url === LIST) return json({ elements: [] });
    if (url === '/api/v1/me/manifest') {
      const routes = [{ method: 'GET', path: LIST }, { method: 'GET', path: '/api/v1/me/billing' }];
      if (advertised) routes.push({ method: 'POST', path: PATH });
      return json({ routes });
    }
    if (url === '/api/v1/me/role-catalog') return json({ roles: [], capabilities: [], grants: {} });
    if (url === '/api/v1/me/billing') return json({ billingEnabled: true });
    return Promise.resolve(new Response(null, { status: 404 }));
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
  function previewButton() { return [...dialog().querySelectorAll('button')].find(button => button.textContent === 'Preview import')!; }
  function status() { return dialog().querySelector('[role="status"]')!.textContent; }
  function fireChange(input: HTMLElement) { input.dispatchEvent(new dom.window.Event('change')); }
  function selectFolder(files: Array<{ webkitRelativePath: string; size?: number; text: () => Promise<string> }>) {
    const input = dialog().querySelector<HTMLInputElement>('input[webkitdirectory]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    fireChange(input);
  }
  function selectBundle(count: number) {
    const input = dialog().querySelector<HTMLInputElement>('input[accept]')!;
    Object.defineProperty(input, 'files', {
      configurable: true, value: [{ name: 'portfolio.json', text: () => Promise.resolve(JSON.stringify(exportBundle(count, UNTRUSTED))) }],
    });
    fireChange(input);
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  it('repairs a nested description in YAML memory content', () => {
    const definition = {
      type: 'memories', metadata: {}, content: 'metadata:\n  description: ""\nentries:\n  - content: Example note',
    };
    const [repair] = repairsForFinding({ definition, diagnostics: [{ ruleId: 'missing_description' }] });
    const edited = repair.replace!(definition, { title: 'Example memory', description: 'Example description' });
    expect(edited.metadata.description).toBe('Example description');
    expect(JSON.parse(edited.content)).toEqual({
      metadata: { name: 'Example memory', description: 'Example description' }, entries: [{ content: 'Example note' }],
    });
  });

  it('keeps flat YAML configuration when only the outer description needs repair', () => {
    const content = 'name: Example memory\nentries:\n  - content: Example note';
    const definition = { type: 'memories', metadata: { description: '' }, content };
    const [repair] = repairsForFinding({ definition, diagnostics: [{ ruleId: 'missing_description' }] });
    const edited = repair.replace!(definition, { title: 'Revised memory', description: 'Example description' });
    expect(JSON.parse(edited.content)).toEqual({
      name: 'Revised memory', description: 'Example description', entries: [{ content: 'Example note' }],
    });
  });

  it('repairs an escaped Unicode character in YAML memory content', () => {
    const definition = {
      type: 'memories', metadata: {}, content: String.raw`entries:
  - content: "\u0391lpha"`,
    };
    const [repair] = repairsForFinding({
      definition, diagnostics: [{ ruleId: 'unicode_confusable', detail: 'Example', replacement: { codePoint: 0x0391, text: 'A' } }],
    });
    const edited = repair.replace!(definition, 'A');
    expect(JSON.parse(edited.content)).toEqual({ entries: [{ content: 'Alpha' }] });
  });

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
    expect(previewButton().disabled).toBe(true);
    selectFolder([{
      webkitRelativePath: 'portfolio/skills/nested/example.md',
      text: () => Promise.resolve('---\nname: Example\n---\n' + UNTRUSTED),
    }]);
    expect(dialog().textContent).toContain('Selected folder: portfolio (1 file)');
    expect(previewButton().disabled).toBe(false);
    expect(commit().disabled).toBe(true);
    expect(importCalls()).toHaveLength(0);
    previewButton().click();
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
    [...dialog().querySelectorAll('button')].find(button => button.textContent === 'Close')!.click();
    expect(doc.querySelector(DIALOG)).toBeNull();
    expect(doc.activeElement).toBe(doc.querySelector(TRIGGER));
  });

  it('shows the local skipped count as text on selection and keeps local paths out of preview and commit', async () => {
    const { importCalls } = routeFixture(true, () => Response.json(importReport(1)));
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    const note = dialog().querySelector<HTMLParagraphElement>('.portfolio-import-skipped')!;
    const setText = jest.spyOn(dom.window.Node.prototype, 'textContent', 'set');
    const read = jest.fn<() => Promise<string>>().mockResolvedValue('---\nname: Example\n---\nGuide.');
    const valid = { webkitRelativePath: 'portfolio/skills/nested/private-guide.md', text: read };
    const readSkipped = jest.fn<() => Promise<string>>();
    const skipped = [`skills/Backups/${UNTRUSTED}.md`, 'agents/.state/hidden.json', 'misc/private.md', 'memories/file.txt']
      .map(path => ({ webkitRelativePath: `portfolio/${path}`, text: readSkipped }));

    selectFolder([valid, skipped[0]]);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe('Skipped 1 backup or non-element file locally (never uploaded).');

    selectFolder([valid, ...skipped]);
    const message = 'Skipped 4 backup or non-element files locally (never uploaded).';
    expect(note.textContent).toBe(message);
    expect(setText).toHaveBeenCalledWith(message);
    expect(read).not.toHaveBeenCalled();
    expect(importCalls()).toHaveLength(0);

    previewButton().click();
    await settle();
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe(message);
    expect(dialog().querySelector('img')).toBeNull();
    commit().click();
    await settle();
    expect(readSkipped).not.toHaveBeenCalled();
    expect(importCalls().map(request => JSON.parse(String(request.body)))).toEqual(
      ['dry_run', 'commit'].map(mode => ({
        mode, onConflict: 'skip', items: [{
          name: 'Example', type: 'skills', display_name: null, metadata: { name: 'Example' }, tags: [], content: 'Guide.',
        }],
      })),
    );

    selectBundle(1);
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe('');
  });

  it('waits for an explicit preview after conflict changes and commits the last previewed policy', async () => {
    const outcomes: Record<string, string> = { skip: 'skipped', overwrite: 'updated', rename: 'renamed' };
    const { importCalls, fetcher } = routeFixture(true, ({ onConflict }) => Response.json(importReport(1, outcomes[onConflict])));
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(1);
    expect(dialog().textContent).toContain('Selected export: portfolio.json');
    previewButton().click();
    await settle();
    expect(commit().disabled).toBe(true);
    expect(dialog().textContent).toContain('1 skipped');
    const conflict = dialog().querySelector('select')!;
    conflict.value = 'overwrite';
    fireChange(conflict);
    expect(commit().disabled).toBe(true);
    expect(status()).toBe('Conflict policy changed. Click Preview import to refresh before committing.');
    expect(dialog().textContent).not.toContain('1 skipped');
    await settle();
    expect(importCalls()).toHaveLength(1);
    expect(conflict.disabled).toBe(false);
    previewButton().click();
    await settle();
    expect(dialog().textContent).toContain('1 updated');
    expect(commit().disabled).toBe(false);
    conflict.value = 'rename';
    fireChange(conflict);
    expect(commit().disabled).toBe(true);
    previewButton().click();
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
    [503, 'The server is temporarily unavailable.'],
  ])('shows actionable preview errors for HTTP %s and prevents commit', async (code, message) => {
    routeFixture(true, () => Response.json({ detail: UNTRUSTED }, { status: code, headers: { 'retry-after': '120' } }));
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(1);
    previewButton().click();
    await settle();
    expect(status()).toContain(message);
    expect(status()).toContain(`Preview stopped on chunk 1 of 1 (HTTP ${code})`);
    expect(status()).toContain('Nothing was changed in your portfolio.');
    expect(status()).not.toMatch(/chunks confirmed|check your portfolio/i);
    expect(dialog().textContent).not.toContain(UNTRUSTED);
    expect(commit().disabled).toBe(true);
  });

  it('estimates quota across chunks and keeps confirmed counts when a later commit chunk fails', async () => {
    let commits = 0;
    routeFixture(true, ({ mode, elements }) => {
      if (mode === 'commit' && ++commits === 2) return Promise.reject(new Error(UNTRUSTED));
      const report = importReport(elements!.length);
      if (mode === 'dry_run' && elements!.length === 200) {
        Object.assign(report.items[0], { outcome: 'invalid', code: 'quota_exceeded' });
        report.quota.delta.elementCount -= 1;
      }
      return Promise.resolve(Response.json(report));
    });
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(201);
    previewButton().click();
    await settle();
    expect(dialog().textContent).toContain('200 new');
    expect(dialog().textContent).toContain('205 of 500 total');
    expect(dialog().textContent).toContain('A plan limit blocked 1 of the selected elements');
    commit().click();
    await settle();
    expect(status()).toContain('Import stopped on chunk 2 of 2');
    expect(status()).toContain('1 of 2 chunks confirmed');
    expect(status()).toContain('Check your portfolio before retrying.');
    expect(dialog().textContent).toContain('199 new');
    expect(dialog().textContent).not.toContain(UNTRUSTED);
  });

  it('maps rejected chunk indexes to local paths and caps the combined text-only issue list', async () => {
    const { importCalls } = routeFixture(true, body => {
      if (!body.items) return Response.json(importReport(1));
      const report = importReport(body.items.length);
      return Response.json({ ...report, items: [
        { index: 2, outcome: 'invalid', reason: 'security_content_rejected' },
        { index: 0, outcome: 'invalid', reason: 'missing_content' },
        { index: 1, outcome: 'created' },
      ] });
    });
    await initPortfolio(doc.querySelector(PORTFOLIO), await loadConsoleMetadata());
    trigger();
    selectBundle(1);
    previewButton().click();
    await settle();
    expect(commit().disabled).toBe(false);

    const payload = '<img src=x onerror=alert(1)>';
    const read = () => Promise.resolve('---\nname: Example\n---\nGuide.');
    const paths = ['skills/missing.md', 'skills/valid.md', `skills/${payload}.md`];
    const sendable = paths.map(path => ({ webkitRelativePath: `portfolio/${path}`, text: read }));
    const unreadable = { webkitRelativePath: 'portfolio/personas/unreadable.md', text: () => Promise.resolve('Missing frontmatter') };
    const oversized = Array.from({ length: 19 }, (_, index) => ({
      webkitRelativePath: `portfolio/personas/large-${index}.md`, size: 2_000_000, text: jest.fn<() => Promise<string>>(),
    }));
    const setText = jest.spyOn(dom.window.Node.prototype, 'textContent', 'set');
    selectFolder([...sendable, unreadable, ...oversized]);
    expect(dialog().textContent).toContain('Selected folder: portfolio (23 files)');
    expect(dialog().querySelector('h3')).toBeNull();
    expect(commit().disabled).toBe(true);
    expect(importCalls()).toHaveLength(1);
    previewButton().click();
    await settle();

    const rows = dialog().querySelectorAll('[aria-label="Local files with import issues"] li');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('blocked by security scan');
    expect(rows[1].textContent).toContain('missing content');
    const diagnostics = dialog().querySelector('.portfolio-import-diagnostics')!;
    expect(diagnostics.querySelectorAll('.portfolio-import-row-toggle[aria-expanded="false"]')).toHaveLength(21);
    const titleRow = [...diagnostics.querySelectorAll('li')].find(item => item.textContent?.includes('personas/unreadable.md'))!;
    expect(titleRow.textContent).toContain('Needs title');
    const toggle = titleRow.querySelector<HTMLButtonElement>('.portfolio-import-row-toggle')!;
    const panel = doc.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(panel.hidden).toBe(true);
    expect(titleRow.querySelector('input[type="checkbox"]')).toBeNull();
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe('unreadable');
    expect(dialog().textContent).not.toMatch(/frontmatter/iu);
    expect(dialog().textContent).toContain('Trim or split this file');
    expect(dialog().textContent).toContain('19 over upload limits');
    expect(dialog().textContent).toContain('1 missing content');
    expect(dialog().textContent).toContain('1 blocked by security scan');
    expect(commit().disabled).toBe(false);

    selectFolder([...sendable, unreadable, oversized[0]]);
    previewButton().click();
    await settle();
    const details = [...dialog().querySelectorAll('.portfolio-import-issue-paths li')].map(row => row.textContent);
    expect(details).toContain('skills/missing.md — missing content');
    expect(details).toContain(`skills/${payload}.md — blocked by security scan`);
    expect(setText).toHaveBeenCalledWith(`skills/${payload}.md — blocked by security scan`);
    expect(dialog().querySelector('img, [style], [onclick], [onerror]')).toBeNull();
    commit().click();
    await settle();
    for (const { body } of importCalls().slice(1)) {
      for (const path of paths) expect(String(body)).not.toContain(path);
      expect(String(body)).not.toContain('personas/');
      expect(String(body)).not.toContain(payload);
    }
  });
});
