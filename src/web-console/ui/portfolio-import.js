import { post } from './api.js';
import {
  chunkPortfolio, classifyPortfolioFile, parsePortfolioBundle, PORTFOLIO_IMPORT_PATH, readPortfolioFolder,
} from './portfolio-import-source.js';
import {
  importIssueMessages, outcomeText, projectedQuotaWarning, quotaText, runPortfolioImport, validationIssueText,
} from './portfolio-import-runner.js';

const POLICIES = {
  skip: ['Skip existing', 'Add new elements and leave existing elements as they are.'],
  overwrite: ['Overwrite existing', 'Replace matching elements in your hosted portfolio.'],
  rename: ['Keep both', 'Import matching elements as copies with new names.'],
};
const ISSUE_PATH_LIMIT = 20;
const CHOOSE_SOURCE = 'Choose a source to preview your import.';

function element(doc, tag, text = '') {
  const node = doc.createElement(tag);
  node.textContent = text;
  return node;
}

function field(doc, label, control) {
  const wrapper = element(doc, 'label');
  wrapper.className = 'portfolio-field';
  wrapper.append(element(doc, 'span', label), control);
  return wrapper;
}

function fileInput(doc, directory) {
  const input = element(doc, 'input');
  input.type = 'file';
  if (directory) input.setAttribute('webkitdirectory', '');
  else input.accept = '.json,application/json';
  return input;
}

function button(doc, label, className) {
  const node = element(doc, 'button', label);
  node.type = 'button';
  node.className = className;
  return node;
}

function createDialog(doc) {
  const dialog = element(doc, 'dialog');
  dialog.className = 'portfolio-bulk-import';
  dialog.setAttribute('aria-labelledby', 'portfolio-bulk-import-heading');
  const heading = element(doc, 'h2', 'Import portfolio');
  heading.id = 'portfolio-bulk-import-heading';

  const fields = element(doc, 'div');
  fields.className = 'portfolio-bulk-fields';
  const folder = fileInput(doc, true);
  const bundle = fileInput(doc, false);
  const conflict = element(doc, 'select');
  conflict.setAttribute('aria-describedby', 'portfolio-import-conflict-help');
  for (const [value, [label]] of Object.entries(POLICIES)) {
    const option = element(doc, 'option', label);
    option.value = value;
    conflict.append(option);
  }
  fields.append(
    field(doc, 'Local portfolio folder', folder),
    field(doc, 'Portfolio export JSON', bundle),
    field(doc, 'When an element already exists', conflict),
  );

  const explanation = element(doc, 'p', POLICIES.skip[1]);
  explanation.id = 'portfolio-import-conflict-help';
  const selection = element(doc, 'p');
  selection.className = 'portfolio-import-selection';
  const skipped = element(doc, 'p');
  skipped.className = 'portfolio-import-skipped';
  skipped.hidden = true;
  const status = element(doc, 'p', CHOOSE_SOURCE);
  status.setAttribute('role', 'status');
  const results = element(doc, 'section');
  results.setAttribute('aria-label', 'Import summary');
  const actions = element(doc, 'div');
  actions.className = 'portfolio-command-actions';
  const close = button(doc, 'Close', 'btn');
  const preview = button(doc, 'Preview import', 'btn');
  const commit = button(doc, 'Commit import', 'btn btn-primary');
  preview.disabled = true;
  commit.disabled = true;
  actions.append(close, preview, commit);
  dialog.append(heading, fields, explanation, selection, skipped, status, results, actions);
  return { dialog, folder, bundle, conflict, explanation, selection, skipped, status, results, close, preview, commit };
}

function addBreakdown(section, byType) {
  const doc = section.ownerDocument;
  const list = element(doc, 'ul');
  for (const [type, counts] of Object.entries(byType)) {
    if (Object.values(counts).every(count => count === 0)) continue;
    const row = element(doc, 'li');
    row.append(element(doc, 'strong', type[0].toUpperCase() + type.slice(1)), ` · ${outcomeText(counts)}`);
    list.append(row);
  }
  if (list.childElementCount) section.append(list);
}

function addIssuePaths(section, issues) {
  const files = issues.filter(issue => issue.path);
  if (!files.length) return;
  const doc = section.ownerDocument;
  const list = element(doc, 'ul');
  list.className = 'portfolio-import-issue-paths';
  list.setAttribute('aria-label', 'Local files with import issues');
  for (const { path, label } of files.slice(0, ISSUE_PATH_LIMIT)) {
    list.append(element(doc, 'li', `${path} — ${label}`));
  }
  const remaining = files.length - ISSUE_PATH_LIMIT;
  if (remaining > 0) list.append(element(doc, 'li', `and ${remaining.toLocaleString()} more`));
  section.append(list);
}

function renderSummary(section, summary, mode, plan) {
  const doc = section.ownerDocument;
  const preview = mode === 'dry_run';
  section.replaceChildren(
    element(doc, 'h3', preview ? 'Preview' : 'Import results'),
    element(doc, 'p', outcomeText(summary.totals)),
  );
  addBreakdown(section, summary.byType);
  if (summary.completed) {
    const basis = preview ? 'Estimated quota impact' : 'Confirmed quota impact';
    section.append(element(doc, 'p', `${basis} · ${quotaText(summary)}`));
  }
  if (preview && plan.chunks.length > 1) {
    const warning = projectedQuotaWarning(summary);
    if (warning) section.append(element(doc, 'p', warning));
    section.append(element(doc, 'p', 'Each chunk is previewed against your current portfolio. The final counts may change as earlier chunks use quota or add matching names.'));
  }
  for (const note of importIssueMessages(summary)) section.append(element(doc, 'p', note));
  if (summary.totals.invalid) section.append(element(doc, 'p', validationIssueText(summary)));
  addIssuePaths(section, summary.issues);
}

function summaryStatus(summary, mode, totalChunks) {
  if (summary.failure) return summary.failure;
  if (!totalChunks) return 'No elements are ready to send. Choose a portfolio folder or export with valid definitions.';
  if (mode === 'commit') return 'Import finished.';
  if (!hasWrites(summary.totals)) return 'Preview complete. There are no proposed writes under this policy.';
  return 'Preview complete. Review the results before committing.';
}

function folderRelativePath(file) {
  const path = file.webkitRelativePath;
  const separator = path.indexOf('/');
  return separator < 0 ? '' : path.slice(separator + 1);
}

function* folderEntries(files) {
  for (const file of files) {
    const path = folderRelativePath(file);
    yield { path, displayPath: path, size: file.size, text: () => file.text() };
  }
}

function selectedSource(files, directory) {
  if (!directory) return files[0].text().then(text => parsePortfolioBundle(text, files[0].name));
  return readPortfolioFolder(folderEntries(files));
}

function showSkippedFiles(note, files) {
  let skippedCount = 0;
  for (const file of files) {
    if (!classifyPortfolioFile(folderRelativePath(file))) skippedCount += 1;
  }
  const unit = skippedCount === 1 ? 'file' : 'files';
  note.hidden = skippedCount === 0;
  note.textContent = note.hidden ? '' : `Skipped ${skippedCount.toLocaleString()} backup or non-element ${unit} locally (never uploaded).`;
}

function selectionText(files, directory) {
  if (!directory) return `Selected export: ${files[0].name}`;
  const [folder] = files[0].webkitRelativePath.split('/', 1);
  return `Selected folder: ${folder} (${files.length.toLocaleString()} ${files.length === 1 ? 'file' : 'files'})`;
}

function hasWrites(totals) {
  return totals.created + totals.updated + totals.renamed > 0;
}

function sendImport(body, key) {
  return post(PORTFOLIO_IMPORT_PATH, {
    body, idempotencyKey: key, signal: AbortSignal.timeout(120_000),
  });
}

export function openPortfolioImport(trigger, refresh) {
  const doc = trigger.ownerDocument;
  if (doc.querySelector('.portfolio-bulk-import')) return;
  const view = createDialog(doc);
  let source;
  let plan;
  let busy = false;

  function setBusy(value) {
    busy = value;
    for (const control of [view.folder, view.bundle, view.conflict, view.close]) control.disabled = value;
    view.preview.disabled = value || !source;
    view.commit.disabled = true;
  }

  function resetPreview(message) {
    view.results.replaceChildren();
    view.commit.disabled = true;
    view.status.textContent = message;
  }

  async function run(mode) {
    const summary = await runPortfolioImport(plan, mode, view.conflict.value, {
      send: sendImport,
      progress: message => { view.status.textContent = message; },
    });
    renderSummary(view.results, summary, mode, plan);
    view.status.textContent = summaryStatus(summary, mode, plan.chunks.length);
    return mode === 'dry_run' && !summary.failure && hasWrites(summary.totals);
  }

  async function preview() {
    if (busy || !source) return;
    setBusy(true);
    resetPreview('Preparing preview…');
    let canCommit = false;
    try {
      plan ??= chunkPortfolio(await selectedSource(source.files, source.directory));
      canCommit = await run('dry_run');
    } catch {
      view.status.textContent = 'Could not read this selection. Choose a portfolio folder or a complete JSON export from Billing.';
    } finally {
      setBusy(false);
      view.commit.disabled = !canCommit;
    }
  }

  function updateSource(files, directory) {
    plan = null;
    source = files.length ? { files, directory } : null;
    view.selection.textContent = source ? selectionText(files, directory) : '';
    showSkippedFiles(view.skipped, directory ? files : []);
    view.preview.disabled = !source;
    resetPreview(source ? 'Click Preview import to review the proposed changes.' : CHOOSE_SOURCE);
  }

  for (const [input, otherInput] of [[view.folder, view.bundle], [view.bundle, view.folder]]) {
    input.addEventListener('change', () => {
      if (busy) return;
      const files = Array.from(input.files ?? []);
      const directory = input === view.folder;
      if (!files.length && source?.directory !== directory) return;
      otherInput.value = '';
      updateSource(files, directory);
    });
  }
  view.conflict.addEventListener('change', () => {
    view.explanation.textContent = POLICIES[view.conflict.value][1];
    if (plan && !busy) resetPreview('Conflict policy changed. Click Preview import to refresh before committing.');
  });
  view.preview.addEventListener('click', preview);
  view.commit.addEventListener('click', async () => {
    if (busy || view.commit.disabled) return;
    setBusy(true);
    view.results.replaceChildren();
    try {
      await run('commit');
    } finally {
      setBusy(false);
      void refresh();
    }
  });
  view.close.addEventListener('click', () => view.dialog.close());
  view.dialog.addEventListener('cancel', event => {
    if (busy) event.preventDefault();
  });
  view.dialog.addEventListener('close', () => {
    view.dialog.remove();
    trigger.focus();
  });
  doc.body.append(view.dialog);
  view.dialog.showModal();
}
