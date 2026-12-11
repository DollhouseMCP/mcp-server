import { needsImportReview, renderImportFindings } from './portfolio-import-diagnostics.js';
import { applyImportRepair, editorForFinding, repairsForFinding } from './portfolio-import-repairs.js';
import { openImportQuarantine } from './portfolio-import-quarantine.js';
import { maskCredentialText } from './portfolio-import-secrets.js';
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

function createDialog(doc, canReview) {
  const dialog = element(doc, 'dialog');
  dialog.id = 'portfolio-import-modal';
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
  const explanation = element(doc, 'p', POLICIES.skip[1]);
  explanation.id = 'portfolio-import-conflict-help';
  const policy = element(doc, 'div');
  policy.className = 'portfolio-import-policy';
  policy.append(field(doc, 'When an element already exists', conflict), explanation);
  fields.append(
    field(doc, 'Local portfolio folder', folder),
    field(doc, 'Portfolio export JSON', bundle),
    policy,
  );
  const counts = element(doc, 'div');
  counts.className = 'portfolio-import-counts';
  counts.setAttribute('aria-label', 'Preview counts');

  const selection = element(doc, 'p');
  selection.className = 'portfolio-import-selection';
  const skipped = element(doc, 'p');
  skipped.className = 'portfolio-import-skipped';
  skipped.hidden = true;
  const status = element(doc, 'p', CHOOSE_SOURCE);
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  status.className = 'portfolio-import-status';
  const results = element(doc, 'section');
  results.setAttribute('aria-label', 'Import summary');
  const actions = element(doc, 'div');
  actions.className = 'portfolio-import-footer';
  const close = button(doc, 'Close', 'btn');
  const preview = button(doc, 'Preview import', 'btn');
  const commit = button(doc, 'Commit import', 'btn btn-primary');
  preview.disabled = true;
  commit.disabled = true;
  const quarantine = button(doc, 'Open Quarantine Review', 'btn');
  const footerActions = element(doc, 'div');
  footerActions.className = 'portfolio-import-footer-actions';
  footerActions.append(close, preview, commit);
  if (canReview) actions.append(quarantine);
  actions.append(footerActions);
  const header = element(doc, 'header');
  header.className = 'portfolio-import-heading';
  header.append(heading);
  const body = element(doc, 'div');
  body.className = 'portfolio-import-body';
  const overview = element(doc, 'div');
  overview.className = 'portfolio-import-overview';
  overview.append(status, counts);
  body.append(fields, selection, skipped, overview, results);
  dialog.append(header, body, actions);
  return { dialog, folder, bundle, conflict, explanation, selection, skipped, status, results, close, preview, commit,
    quarantine, counts };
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

function readyFindings(summary, plan, rechecked) {
  return Array.from(summary.readyDefinitions, definition => ({
    path: plan.paths.get(definition) ?? maskCredentialText(definition.display_name ?? definition.name ?? 'Element'),
    outcome: 'ready',
    diagnostics: [],
    rechecked: rechecked.has(plan.originals.get(definition)),
  }));
}

function renderSummary(section, summary, mode, plan, options) {
  const doc = section.ownerDocument;
  const preview = mode === 'dry_run';
  const report = preview ? element(doc, 'details') : section;
  const label = element(doc, preview ? 'summary' : 'h3', preview ? 'Preview breakdown' : 'Import results');
  section.replaceChildren();
  report.append(label, element(doc, 'p', outcomeText(summary.totals)));
  addBreakdown(report, summary.byType);
  if (summary.completed) {
    const basis = preview ? 'Estimated quota impact' : 'Confirmed quota impact';
    report.append(element(doc, 'p', `${basis} · ${quotaText(summary)}`));
  }
  if (preview) section.append(report);
  renderIssues(section, summary, plan, preview, report);
  const findings = preview ? [...summary.findings, ...readyFindings(summary, plan, options.rechecked)] : summary.findings;
  renderImportFindings(section, findings, options);
}

function renderIssues(section, summary, plan, preview, report) {
  const doc = section.ownerDocument;
  if (preview && plan.chunks.length > 1) {
    const warning = projectedQuotaWarning(summary);
    if (warning) section.append(element(doc, 'p', warning));
    report.append(element(doc, 'p', 'Counts may change as earlier batches use quota or add matching names.'));
  }
  for (const note of importIssueMessages(summary)) report.append(element(doc, 'p', note));
  if (summary.totals.invalid) report.append(element(doc, 'p', validationIssueText(summary)));
  const detailedPaths = new Set(summary.findings.map(finding => finding.path));
  addIssuePaths(section, summary.issues.filter(issue => !detailedPaths.has(issue.path)));
}

function readyCount(totals) {
  return totals.created + totals.updated + totals.renamed;
}

function renderCounts(node, { totals, findings }) {
  const review = findings.filter(needsImportReview).length;
  const stats = [['ready', 'Ready', readyCount(totals)], ['review', 'Needs Review', review], ['blocked', 'Blocked', totals.invalid - review]];
  node.replaceChildren(...stats.map(([state, title, count]) => {
    const pill = element(node.ownerDocument, 'span', `${title} ${count}`);
    pill.className = `portfolio-import-pill is-${state}`;
    return pill;
  }));
}

function summaryStatus(summary, mode, totalChunks) {
  if (summary.failure) return summary.failure;
  if (!totalChunks && !summary.findings.length) return 'No elements are ready to send. Choose a portfolio folder or export with valid definitions.';
  if (mode === 'commit') return 'Import finished.';
  if (!hasWrites(summary.totals) && !summary.findings.length) {
    return 'Preview complete. There are no proposed writes under this policy.';
  }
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
  if (!directory) return `Selected export: ${maskCredentialText(files[0].name)}`;
  const [folder] = files[0].webkitRelativePath.split('/', 1);
  return `Selected folder: ${maskCredentialText(folder)} (${files.length.toLocaleString()} ${files.length === 1 ? 'file' : 'files'})`;
}

function hasWrites(totals) {
  return readyCount(totals) > 0;
}

function sendImport(body, key) {
  return post(PORTFOLIO_IMPORT_PATH, {
    body, idempotencyKey: key, signal: AbortSignal.timeout(120_000),
  });
}

export function openPortfolioImport(trigger, refresh, canReview = false) {
  const doc = trigger.ownerDocument;
  if (doc.querySelector('.portfolio-bulk-import')) return;
  const view = createDialog(doc, canReview);
  let source;
  let plan;
  let parsed;
  let readyItems = 0;
  let quarantined = 0;
  const rechecked = new WeakSet();
  let ready = false;
  const choices = new Map();
  let busy = false;

  function setBusy(value) {
    busy = value;
    for (const control of [view.folder, view.bundle, view.conflict, view.close, view.quarantine]) control.disabled = value;
    view.preview.disabled = value || !source;
    view.results.inert = value;
    view.commit.disabled = true;
  }

  function updateCommit() {
    const counts = { ready: readyItems, quarantine: 0 };
    for (const choice of choices.values()) {
      if (choice.selected) counts[choice.quarantine ? 'quarantine' : 'ready'] += 1;
    }
    const total = counts.ready + counts.quarantine;
    view.commit.disabled = busy || !ready || !total;
    const unit = total === 1 ? 'item' : 'items';
    view.commit.textContent = ready && total
      ? `Commit import (${total} ${unit}: ${counts.ready} ready, ${counts.quarantine} to Quarantine)`
      : 'Commit import';
    view.quarantine.textContent = quarantined ? `Open Quarantine Review (${quarantined})` : 'Open Quarantine Review';
  }

  function resetPreview(message) {
    ready = false;
    choices.clear();
    readyItems = 0;
    view.results.replaceChildren();
    view.counts.replaceChildren();
    updateCommit();
    view.status.textContent = message;
  }

  async function run(mode, previous = new Map()) {
    const summary = await runPortfolioImport(plan, mode, view.conflict.value, {
      send: sendImport,
      progress: message => { view.status.textContent = message; },
      choices,
    });
    if (mode === 'dry_run') {
      for (const definition of summary.rejected) choices.set(definition, { required: true, selected: false });
      renderCounts(view.counts, summary);
      readyItems = readyCount(summary.totals);
      ready = !summary.failure;
      renderSummary(view.results, summary, mode, plan, {
        choices, update: updateCommit, repairs: repairsForFinding, apply: applyRepair,
        priorChoice: finding => previous.get(plan.originals.get(finding.definition)),
        editor: finding => editorForFinding(finding, parsed, plan), rechecked,
      });
    } else {
      ready = false;
      readyItems = 0;
      choices.clear();
      quarantined += summary.totals.quarantined;
      view.counts.replaceChildren();
      renderSummary(view.results, summary, mode, plan);
    }
    view.status.textContent = summaryStatus(summary, mode, plan.chunks.length);
  }

  async function applyRepair(finding, repair, value) {
    if (busy || !parsed) return;
    const previous = new Map([...choices].map(([definition, choice]) => [plan.originals.get(definition), choice.fields]));
    setBusy(true);
    try {
      const item = await applyImportRepair(parsed, plan, finding, repair, value);
      if (item) rechecked.add(item);
      plan = null;
    } catch {
      view.status.textContent = 'The edit could not be read. Check the file format and try again.';
      setBusy(false);
      updateCommit();
      return;
    }
    setBusy(false);
    await preview(previous);
    view.status.focus({ preventScroll: true });
  }

  async function preview(previous) {
    if (busy || !source) return;
    setBusy(true);
    resetPreview('Preparing preview…');
    try {
      parsed ??= await selectedSource(source.files, source.directory);
      plan ??= chunkPortfolio(parsed);
      await run('dry_run', previous);
    } catch {
      view.status.textContent = 'Could not read this selection. Choose a portfolio folder or a complete JSON export from Billing.';
    } finally {
      setBusy(false);
      updateCommit();
    }
  }

  function updateSource(files, directory) {
    plan = null;
    parsed = null;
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
  view.preview.addEventListener('click', () => preview());
  view.commit.addEventListener('click', async () => {
    if (busy || view.commit.disabled) return;
    setBusy(true);
    view.results.replaceChildren();
    try {
      await run('commit');
    } finally {
      setBusy(false);
      updateCommit();
      void refresh();
    }
  });
  view.quarantine.addEventListener('click', () => openImportQuarantine(view.dialog, refresh));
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
