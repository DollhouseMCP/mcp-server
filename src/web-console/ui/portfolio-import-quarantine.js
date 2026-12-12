import { del, get, post } from './api.js';
import { renderImportFindings } from './portfolio-import-diagnostics.js';
import { maskCredentialText } from './portfolio-import-secrets.js';
import { credentialInImportItem } from './portfolio-import-source.js';

const QUARANTINE = '/me/portfolio/import/quarantine';

function node(doc, tag, text = '') {
  const element = doc.createElement(tag);
  element.textContent = text;
  return element;
}

function button(doc, text, action) {
  const control = node(doc, 'button', text);
  control.className = 'btn';
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function itemPath(digest) {
  return typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest) ? `${QUARANTINE}/${digest}` : undefined;
}

async function showRecords(view) {
  view.records.replaceChildren();
  const { status, body } = await get(QUARANTINE);
  if (status !== 200 || !Array.isArray(body?.records)) throw new Error('Could not load quarantine.');
  view.status.textContent = body.records.length ? 'Choose a record to inspect.' : 'No quarantined imports.';
  for (const record of body.records) {
    const endpoint = itemPath(record.digest);
    if (!endpoint) continue;
    const title = maskCredentialText(record.name ?? 'Quarantined definition');
    const date = new Date(record.createdAt).toLocaleString();
    const row = node(view.doc, 'li');
    row.append(button(view.doc, `${title} · ${date}`, () => runReview(view, () => showRecord(view, endpoint))));
    view.records.append(row);
  }
}

async function runReview(view, work) {
  if (view.dialog.inert) return;
  view.dialog.inert = true;
  try {
    await work();
  } catch {
    view.status.textContent = 'The quarantine request failed. Try again.';
  } finally {
    view.dialog.inert = false;
  }
}

async function showRecord(view, endpoint) {
  const { status, body } = await get(endpoint);
  if (status !== 200 || !body.definition) throw new Error('Record is unavailable.');
  view.editor.replaceChildren();
  const input = node(view.doc, 'textarea');
  input.className = 'portfolio-import-quarantine-editor';
  input.value = JSON.stringify(body.definition, null, 2);
  input.spellcheck = false;
  const label = node(view.doc, 'label', 'Edit definition JSON');
  label.append(input);
  view.status.textContent = 'Review and edit this inert copy before previewing a clean import.';
  const preview = button(view.doc, 'Preview edited copy', () => runReview(view, () => checkEdited(view, review, 'dry_run')));
  const promote = button(view.doc, 'Import validated copy', () => runReview(view, () => checkEdited(view, review, 'commit')));
  promote.disabled = true;
  const discard = button(view.doc, 'Discard quarantined copy', () => runReview(view, () => discardRecord(view, endpoint)));
  const review = { endpoint, input, promote };
  input.addEventListener('input', () => { promote.disabled = true; view.results.replaceChildren(); });
  view.editor.append(label, preview, promote, discard);
}

async function discardRecord(view, endpoint) {
  const { status } = await del(endpoint);
  if (status !== 204) throw new Error('Could not discard quarantine record.');
  view.editor.replaceChildren();
  view.results.replaceChildren();
  await showRecords(view);
}

function editedDefinition(input) {
  try {
    const candidate = JSON.parse(input.value);
    if (credentialInImportItem(candidate)) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

async function checkEdited(view, { input, promote, endpoint }, mode) {
  promote.disabled = true;
  view.results.replaceChildren();
  const definition = editedDefinition(input);
  if (!definition) {
    view.status.textContent = 'Use valid JSON and remove any possible credentials before previewing.';
    return;
  }
  const { status, body } = await post(endpoint, { body: { mode, items: [definition], onConflict: 'skip' } });
  if (status !== 200) throw new Error('Clean validation failed.');
  const result = body.items?.[0];
  if (result?.outcome !== 'created') {
    view.status.textContent = 'No clean write was proposed. Edit the definition or choose an unused name.';
    renderImportFindings(view.results, result?.diagnostics ? [{ path: 'Edited copy', diagnostics: result.diagnostics }] : []);
    return;
  }
  if (mode === 'dry_run') {
    promote.disabled = false;
    view.status.textContent = 'Validation passed. Import the edited copy to add it to your active portfolio.';
  } else {
    view.status.textContent = 'Validated copy imported. You can discard the quarantined source.';
    void view.refresh();
  }
}

export function openImportQuarantine(parent, refresh) {
  const doc = parent.ownerDocument;
  if (doc.querySelector('.portfolio-import-quarantine')) return;
  const dialog = node(doc, 'dialog');
  dialog.className = 'portfolio-bulk-import portfolio-import-quarantine';
  dialog.setAttribute('aria-labelledby', 'portfolio-quarantine-heading');
  const heading = node(doc, 'h2', 'Import quarantine');
  heading.id = 'portfolio-quarantine-heading';
  const status = node(doc, 'p', 'Loading quarantine…');
  status.setAttribute('role', 'status');
  const view = { doc, dialog, status, records: node(doc, 'ul'), editor: node(doc, 'section'), results: node(doc, 'section'), refresh };
  const close = button(doc, 'Close quarantine', () => dialog.close());
  dialog.append(heading, status, view.records, view.editor, view.results, close);
  dialog.addEventListener('close', () => dialog.remove());
  doc.body.append(dialog);
  dialog.showModal();
  void runReview(view, () => showRecords(view));
}
