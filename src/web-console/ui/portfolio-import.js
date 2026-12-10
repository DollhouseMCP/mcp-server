import { post } from './api.js';
import {
  chunkPortfolio, parsePortfolioBundle, PORTFOLIO_IMPORT_PATH, readPortfolioFolder,
} from './portfolio-import-source.js';
import {
  importIssueMessages, outcomeText, projectedQuotaWarning, quotaText, runPortfolioImport,
} from './portfolio-import-runner.js';

const POLICIES = {
  skip: ['Skip existing', 'Add new elements and leave existing elements as they are.'],
  overwrite: ['Overwrite existing', 'Replace matching elements in your hosted portfolio.'],
  rename: ['Keep both', 'Import matching elements as copies with new names.'],
};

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
  const status = element(doc, 'p', 'Choose a source to preview your import.');
  status.setAttribute('role', 'status');
  const results = element(doc, 'section');
  results.setAttribute('aria-label', 'Import summary');
  const actions = element(doc, 'div');
  actions.className = 'portfolio-command-actions';
  const close = button(doc, 'Close', 'btn');
  const commit = button(doc, 'Commit import', 'btn btn-primary');
  commit.disabled = true;
  actions.append(close, commit);
  dialog.append(heading, fields, explanation, status, results, actions);
  return { dialog, folder, bundle, conflict, explanation, status, results, close, commit };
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

function renderSummary(section, summary, mode, totalChunks) {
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
  if (preview && totalChunks > 1) {
    const warning = projectedQuotaWarning(summary);
    if (warning) section.append(element(doc, 'p', warning));
    section.append(element(doc, 'p', 'Each chunk is previewed against your current portfolio. The final counts may change as earlier chunks use quota or add matching names.'));
  }
  for (const note of importIssueMessages(summary)) section.append(element(doc, 'p', note));
}

function summaryStatus(summary, mode, totalChunks) {
  if (summary.failure) return `${summary.failure} ${summary.completed} of ${totalChunks} chunks confirmed.`;
  if (!totalChunks) return 'No elements are ready to send. Choose a portfolio folder or export with valid definitions.';
  if (mode === 'commit') return 'Import finished.';
  if (!hasWrites(summary.totals)) return 'Preview complete. There are no proposed writes under this policy.';
  return 'Preview complete. Review the results before committing.';
}

function selectedSource(files, directory) {
  if (!directory) return files[0].text().then(parsePortfolioBundle);
  return readPortfolioFolder(files.map(file => ({
    path: file.webkitRelativePath.split('/').slice(1).join('/'),
    size: file.size,
    text: () => file.text(),
  })));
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
  let plan;
  let busy = false;

  function setBusy(value) {
    busy = value;
    for (const control of [view.folder, view.bundle, view.conflict, view.close]) control.disabled = value;
    view.commit.disabled = true;
  }

  async function run(mode) {
    const summary = await runPortfolioImport(plan, mode, view.conflict.value, {
      send: sendImport,
      progress: message => { view.status.textContent = message; },
    });
    renderSummary(view.results, summary, mode, plan.chunks.length);
    view.status.textContent = summaryStatus(summary, mode, plan.chunks.length);
    return mode === 'dry_run' && !summary.failure && hasWrites(summary.totals);
  }

  async function preview(loadSource) {
    setBusy(true);
    view.results.replaceChildren();
    view.status.textContent = 'Preparing preview…';
    let canCommit = false;
    try {
      if (loadSource) {
        plan = null;
        plan = chunkPortfolio(await loadSource());
      }
      if (plan) canCommit = await run('dry_run');
    } catch {
      view.status.textContent = 'Could not read this selection. Choose a portfolio folder or a complete JSON export from Billing.';
    } finally {
      setBusy(false);
      view.commit.disabled = !canCommit;
    }
  }

  for (const [input, directory] of [[view.folder, true], [view.bundle, false]]) {
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? []);
      if (!files.length || busy) return;
      view.folder.value = '';
      view.bundle.value = '';
      void preview(() => selectedSource(files, directory));
    });
  }
  view.conflict.addEventListener('change', () => {
    view.explanation.textContent = POLICIES[view.conflict.value][1];
    if (plan && !busy) void preview();
  });
  view.commit.addEventListener('click', async () => {
    if (busy || view.commit.disabled) return;
    setBusy(true);
    view.results.replaceChildren();
    try {
      await run('commit');
    } finally {
      plan = null;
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
