import { compareFindings, downloadTriage, effectiveRename, reviewGroup, triageBundle, triagePrompt } from './portfolio-import-triage.js';

const TRUST = 'Trust & import as-is';
const QUARANTINE = 'Save to Quarantine (inactive holding pen)';
const QUARANTINE_HELP = 'Saved in your account for review. AI assistants cannot use quarantined items until you review and release them.';
const DETAILS_HELP = 'Fill in the title and description and we’ll add them automatically. You can also send a plain note to Quarantine.';
const MAX_NAME = 100;
const RULE_LABELS = {
  missing_frontmatter: 'missing_title_description',
  invalid_frontmatter: 'invalid_title_description',
};

function node(doc, tag, value = '', className = '') {
  const result = doc.createElement(tag);
  result.textContent = value;
  if (className) result.className = className;
  return result;
}

function button(doc, label, action) {
  const control = node(doc, 'button', label, 'btn');
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function checkbox(doc, label, descriptionId) {
  const wrapper = node(doc, 'label', '', 'portfolio-import-confirmation');
  const input = node(doc, 'input');
  input.type = 'checkbox';
  if (descriptionId) input.setAttribute('aria-describedby', descriptionId);
  wrapper.append(input, node(doc, 'span', label));
  return { wrapper, input };
}

function textField(doc, caption, value, maxLength, hint) {
  const label = node(doc, 'label', '', 'portfolio-field');
  const title = node(doc, 'span', caption);
  const input = node(doc, 'input');
  input.type = 'text';
  input.maxLength = maxLength;
  input.value = value;
  label.append(title, input);
  if (hint) {
    title.id = `${hint.id}-label`;
    label.append(hint);
    input.setAttribute('aria-labelledby', title.id);
    input.setAttribute('aria-describedby', hint.id);
  }
  return { label, input };
}

function locationText({ fieldPath, line, endLine }) {
  if (!line) return fieldPath;
  const location = endLine > line ? `lines ${line}–${endLine}` : `line ${line}`;
  return `${fieldPath} · ${location}`;
}

function rowStatus(finding, details, rename) {
  const { acknowledgment, diagnostics, outcome } = finding;
  if (outcome === 'ready') return ['ready', 'Ready', finding.rechecked ? 'Passed re-check' : 'Passed preview checks',
    'This element is included in the import.'];
  if (outcome === 'quarantined') return ['quarantine', 'Quarantined', 'Saved to Quarantine', QUARANTINE_HELP];
  if (details) return ['review', 'Needs title', 'Missing title or description', DETAILS_HELP,
    'Skipped until you choose an option below.'];
  if (rename) {
    const truncated = rename.change === 'truncated';
    const label = truncated ? 'Name too long' : 'Needs review';
    const why = rename.proposed ? editedNameMessage(diagnostics) : suggestedNameMessage(rename);
    const note = truncated ? `Truncated to ${rename.maxLength ?? MAX_NAME} characters` : 'Confirm or edit the name';
    return ['review', label, note, why, 'Skipped until you confirm an available name.'];
  }
  if (acknowledgment) return ['review', 'Needs review', 'Choose how to import', diagnostics[0].detail,
    'Skipped unless you choose an action or edit the file.'];
  return ['blocked', 'Blocked', 'Fix the issue to import', diagnostics[0].detail,
    'Skipped until you fix the issue and re-check the file.'];
}

function editedNameMessage(diagnostics) {
  return diagnostics.find(issue => issue.ruleId === 'proposed_name_unavailable')?.detail
    ?? 'Choose a name with letters or numbers. Leave out slashes and pairs of periods.';
}

function suggestedNameMessage(rename) {
  return rename.change === 'truncated' ? 'This name exceeds the portfolio limit.' : 'The portfolio will save this item under a different name.';
}

function detailsControls(doc, repair, apply, note) {
  const fields = node(doc, 'div', '', 'portfolio-import-details-fields');
  const title = textField(doc, 'Title', repair.title, MAX_NAME);
  const description = textField(doc, 'Description', '', 500);
  fields.append(title.label, description.label);
  const actions = node(doc, 'div', '', 'portfolio-import-detail-actions');
  const submit = button(doc, 'Apply & re-check', () => apply(repair, {
    title: title.input.value.trim(), description: description.input.value.trim(),
  }));
  const sync = () => { submit.disabled = !title.input.value.trim() || !description.input.value.trim(); };
  title.input.addEventListener('input', sync);
  description.input.addEventListener('input', sync);
  sync();
  actions.append(submit);
  if (note) actions.append(button(doc, note.label, () => apply(note)));
  return [fields, actions];
}

function renameControls(doc, rename, id, apply, sync) {
  const limit = rename.maxLength ?? MAX_NAME;
  const counter = node(doc, 'small');
  counter.id = `${id}-name-length`;
  const field = textField(doc, 'Name', rename.loaded, limit, counter);
  const confirm = checkbox(doc, 'Import with name above', counter.id);
  const submit = button(doc, 'Use this name', () => apply({
    preserveEditor: true, replace: (item, name) => ({ ...item, proposed_name: name }),
  }, field.input.value.trim()));
  const controls = node(doc, 'div', '', 'portfolio-import-name-actions');
  controls.append(confirm.wrapper, submit);
  if (rename.collision) controls.append(node(doc, 'small', 'This name is already in use. Choose a different name.'));
  function updateName() {
    const value = field.input.value.trim();
    const edited = value !== rename.loaded;
    counter.textContent = `${field.input.value.length} / ${limit}`;
    confirm.input.disabled = rename.collision || edited || rename.proposed === true;
    if (confirm.input.disabled) confirm.input.checked = false;
    submit.disabled = !edited || !value || value.length > limit;
    sync();
  }
  field.input.addEventListener('input', updateName);
  confirm.input.addEventListener('change', sync);
  return { elements: [field.label, controls], input: confirm.input, sync: updateName };
}

function lineRange(text, { line, endLine }) {
  if (!line) return undefined;
  const lines = text.split('\n');
  if (line > lines.length) return undefined;
  const start = lines.slice(0, line - 1).reduce((total, value) => total + value.length + 1, 0);
  const excerpt = lines.slice(line - 1, Math.min(endLine ?? line, line + 3)).join('\n');
  return { start, excerpt };
}

function flaggedRow(doc, issue, editor) {
  const row = node(doc, 'li');
  const range = editor?.value ? lineRange(editor.value, issue) : undefined;
  const rule = RULE_LABELS[issue.ruleId] ?? issue.ruleId;
  row.append(node(doc, 'p', issue.detail),
    node(doc, 'small', `${locationText(issue)} · ${rule}`));
  const excerpt = issue.excerpt ?? range?.excerpt;
  if (excerpt) row.append(node(doc, 'pre', excerpt));
  if (range) row.append(button(doc, 'Select flagged text', () => {
    editor.focus();
    editor.setSelectionRange(range.start, range.start + range.excerpt.length);
  }));
  return row;
}

function inspectDrawer(doc, finding, loadEditor, repairs, apply, id) {
  const drawer = node(doc, 'details', '', 'portfolio-import-inspect');
  drawer.append(node(doc, 'summary', 'Inspect & clean'));
  drawer.addEventListener('toggle', () => {
    if (!drawer.open || drawer.childElementCount > 1) return;
    populateDrawer(drawer, finding, loadEditor?.(finding), repairs, apply, id);
  });
  return drawer;
}

function populateDrawer(drawer, finding, editor, repairs, apply, id) {
  const doc = drawer.ownerDocument;
  const rules = node(doc, 'ul', '', 'portfolio-import-rules');
  if (editor) {
    const input = node(doc, 'textarea');
    input.id = `${id}-source`;
    input.value = editor.text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    input.spellcheck = false;
    rules.append(...(editor.diagnostics ?? finding.diagnostics).map(issue => flaggedRow(doc, issue, input)));
    const label = node(doc, 'label', 'Edit file content', 'portfolio-field');
    label.htmlFor = input.id;
    label.append(input);
    const check = button(doc, 'Re-check file', () => apply(editor, input.value === normalized ? editor.text : input.value));
    const normalized = input.value;
    check.disabled = !normalized;
    input.addEventListener('input', () => { check.disabled = !input.value.trim(); });
    if (!normalized) drawer.append(node(doc, 'p', 'Paste an edited copy below, or redact the secret if that option is available.'));
    drawer.append(rules, label, check);
  } else {
    rules.append(...finding.diagnostics.map(issue => flaggedRow(doc, issue)));
    drawer.append(rules);
  }
  for (const repair of repairs) drawer.append(button(doc, repair.label, () => apply(repair)));
}

export function needsImportReview(finding) {
  return Boolean(reviewGroup(finding));
}

function setOpen(toggle, panel, open) {
  panel.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.lastElementChild.textContent = open ? 'Hide ▾' : 'Details ▸';
}

const ROW_MOVEMENT = new Map([
  ['ArrowDown', 1], ['j', 1],
  ['ArrowUp', -1], ['k', -1],
  ['Home', -Infinity], ['End', Infinity],
]);

function moveRowFocus(toggle, list, offset) {
  const toggles = [...list.querySelectorAll('.portfolio-import-row-toggle')];
  const index = Math.max(0, Math.min(toggles.indexOf(toggle) + offset, toggles.length - 1));
  const target = toggles[index];
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest' });
}

function handleRowKey(event, panel, list, quick) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
  const { key, currentTarget: toggle } = event;
  const offset = ROW_MOVEMENT.get(key);
  if (offset !== undefined) {
    event.preventDefault();
    moveRowFocus(toggle, list, offset);
  } else if (key === 'ArrowRight' || key === 'ArrowLeft') {
    event.preventDefault();
    setOpen(toggle, panel, key === 'ArrowRight');
  } else if ((key === ' ' || key === 'x') && quick && !quick.hidden) {
    event.preventDefault();
    if (!event.repeat) quick.click();
  }
}

function quickSelection(header, panel, { name, quarantine, trust }, path) {
  const primary = quarantine ?? name;
  if (!primary) return undefined;
  const quick = node(header.ownerDocument, 'input', '', 'portfolio-import-quick-select');
  quick.type = 'checkbox';
  const label = quarantine ? 'Select for Quarantine' : 'Confirm suggested name';
  const note = header.querySelector('.portfolio-import-row-note');
  const original = note.textContent;
  const sync = () => {
    const choice = trust?.checked ? trust : primary;
    quick.hidden = choice.disabled;
    quick.checked = choice.checked;
    const action = trust?.checked ? 'Clear active import' : label;
    quick.setAttribute('aria-label', action + ' · ' + path);
    if (quarantine) {
      quick.setAttribute('aria-describedby', choice.getAttribute('aria-describedby'));
      const selected = trust?.checked ? 'Selected for active import' : 'Selected for Quarantine';
      note.textContent = choice.checked ? selected : original;
    }
  };
  quick.addEventListener('click', () => (trust?.checked ? trust : primary).click());
  trust?.addEventListener('change', sync);
  primary.addEventListener('change', sync);
  panel.addEventListener('input', sync);
  sync();
  header.append(quick);
  return quick;
}

function findingHeader(doc, path, [state, label, note], panel) {
  const header = node(doc, 'div', '', 'portfolio-import-row-header');
  const toggle = button(doc, '', () => setOpen(toggle, panel, panel.hidden));
  toggle.className = 'portfolio-import-row-toggle';
  toggle.setAttribute('aria-controls', panel.id);
  const caption = node(doc, 'span', '', 'portfolio-import-row-caption');
  const title = node(doc, 'strong', path, 'portfolio-import-row-path');
  title.id = `${panel.id}-path`;
  title.title = path;
  const pill = node(doc, 'span', label, `portfolio-import-pill is-${state}`);
  pill.id = `${panel.id}-status`;
  toggle.setAttribute('aria-labelledby', `${title.id} ${pill.id}`);
  caption.append(title, node(doc, 'span', note, 'portfolio-import-row-note'));
  toggle.append(caption, pill, node(doc, 'span', '', 'portfolio-import-row-action'));
  setOpen(toggle, panel, false);
  header.append(toggle);
  return { header, toggle };
}

function renderFinding(list, finding, options, id) {
  const doc = list.ownerDocument;
  const repairs = options.repairs?.(finding) ?? [];
  const details = repairs.find(repair => repair.details);
  const note = repairs.find(repair => repair.label === 'Import as plain note');
  const rename = options.choices ? effectiveRename(finding) : undefined;
  const status = rowStatus(finding, details, rename);
  const panel = node(doc, 'div', '', 'portfolio-import-row-panel');
  panel.id = id;
  const [, , , why, next] = status;
  panel.append(node(doc, 'p', why));
  if (next) panel.append(node(doc, 'p', next));
  const apply = (repair, value) => options.apply(finding, repair, value);
  if (details) panel.append(...detailsControls(doc, details, apply, note));
  const controls = options.choices ? consentControls(panel, finding, rename, options, id, apply) : {};
  const extraRepairs = repairs.filter(repair => repair !== details && (!details || repair !== note));
  if (finding.diagnostics?.length) panel.append(inspectDrawer(doc, finding, options.editor, extraRepairs, apply, id));
  const path = finding.path || 'Selected definition';
  const { header, toggle } = findingHeader(doc, path, status, panel);
  const row = node(doc, 'li');
  row.append(header, panel);
  const quick = quickSelection(header, panel, controls, path);
  toggle.addEventListener('keydown', event => handleRowKey(event, panel, list, quick));
  list.append(row);
  return { ...controls, row, finding };
}

function consentControls(panel, finding, rename, options, id, apply) {
  const doc = panel.ownerDocument;
  const help = node(doc, 'small', QUARANTINE_HELP, 'portfolio-import-quarantine-help');
  help.id = id + '-quarantine';
  const quarantine = finding.acknowledgment ? checkbox(doc, QUARANTINE, help.id) : undefined;
  const trust = finding.trust ? checkbox(doc, TRUST, id + '-trust') : undefined;
  const name = rename ? renameControls(doc, rename, id, apply, sync) : undefined;
  const previous = options.priorChoice?.(finding);
  if (quarantine) quarantine.input.checked = Boolean(previous?.acknowledgment);
  if (trust) trust.input.checked = Boolean(previous?.trust_acknowledgment);
  if (name) name.input.checked = previous?.accepted_name === rename.loaded;
  function sync() {
    const fields = {};
    if (name?.input.checked && !rename.proposed) fields.accepted_name = rename.loaded;
    if (quarantine?.input.checked) fields.acknowledgment = finding.acknowledgment;
    if (trust?.input.checked) fields.trust_acknowledgment = finding.trust;
    options.choices.set(finding.definition, {
      required: true,
      selected: (!name || name.input.checked) && (!quarantine || quarantine.input.checked || Boolean(trust?.input.checked)),
      quarantine: Boolean(quarantine?.input.checked),
      fields,
    });
    options.update();
  }
  if (name) panel.append(...name.elements);
  if (trust) {
    const hint = node(doc, 'small', 'Adds this item to your active portfolio. AI assistants can use it.', 'portfolio-import-quarantine-help');
    hint.id = id + '-trust';
    panel.append(trust.wrapper, hint);
    bindChoice(trust.input, quarantine.input, sync);
  }
  if (quarantine) {
    panel.append(quarantine.wrapper, help);
    bindChoice(quarantine.input, trust?.input, sync);
  }
  if (name) name.sync();
  else if (quarantine) sync();
  return { name: name?.input, quarantine: quarantine?.input, trust: trust?.input };
}

function bindChoice(input, other, sync) {
  input.addEventListener('change', () => {
    if (input.checked && other?.checked) {
      other.checked = false;
      other.dispatchEvent(new input.ownerDocument.defaultView.Event('change'));
    }
    sync();
  });
}

function bulkControl(bar, inputs, label, refresh) {
  const eligible = inputs.filter(input => !input.disabled);
  if (!eligible.length) return;
  const bulk = checkbox(bar.ownerDocument, `${label} (${eligible.length})`);
  const update = () => {
    const available = eligible.filter(input => !input.disabled);
    const selected = available.filter(input => input.checked).length;
    bulk.input.disabled = !available.length;
    bulk.input.checked = available.length > 0 && selected === available.length;
    bulk.input.indeterminate = selected > 0 && selected < available.length;
    bulk.wrapper.lastElementChild.textContent = `${label} (${available.length})`;
  };
  bulk.input.addEventListener('change', () => {
    const selected = bulk.input.checked;
    for (const input of eligible) {
      if (input.disabled || input.checked === selected) continue;
      input.checked = selected;
      input.dispatchEvent(new bar.ownerDocument.defaultView.Event('change'));
    }
    update();
    refresh();
  });
  for (const input of eligible) input.addEventListener('change', update);
  bar.append(bulk.wrapper);
  return update;
}

function renderBulkActions(section, list, controls, update) {
  const groups = { names: 0, details: 0, warnings: 0 };
  for (const { finding } of controls) {
    const group = reviewGroup(finding);
    if (group) groups[group] += 1;
  }
  const actionable = controls.filter(({ name, quarantine }) => quarantine || (name && !name.disabled));
  if (groups.names + groups.details + groups.warnings > 0 && update) {
    const bar = node(section.ownerDocument, 'div', '', 'portfolio-import-bulk');
    const counts = node(section.ownerDocument, 'strong',
      'Pattern warnings (' + groups.warnings + ') + Suggested renames (' + groups.names +
      ') + Needs title/description (' + groups.details + ')',
      'portfolio-import-breakdown');
    bar.append(counts);
    bulkControl(bar, controls.flatMap(({ trust }) => trust ?? []), TRUST, update);
    bulkControl(bar, controls.flatMap(({ quarantine }) => quarantine ?? []), 'Select all eligible for Quarantine', update);
    const syncNames = bulkControl(bar, controls.flatMap(({ name }) => name ?? []), 'Confirm all suggested names', update);
    if (syncNames) list.addEventListener('input', syncNames);
    section.append(bar);
  }
  const hint = actionable.length ? '↑/↓ Move · Enter Details · Space Select' : '↑/↓ Move · Enter Details';
  const toolbar = node(section.ownerDocument, 'div', '', 'portfolio-import-tools');
  toolbar.append(node(section.ownerDocument, 'p', hint, 'portfolio-import-keyboard-hint'));
  if (controls.length > 1) toolbar.append(sortControls(list, controls));
  section.append(toolbar);
}

function sortControls(list, controls) {
  const doc = list.ownerDocument;
  const label = node(doc, 'label', 'Sort by ');
  const select = node(doc, 'select');
  for (const [key, text] of [['preview', 'Preview order'], ['date', 'Newest first (Date)'],
    ['category', 'Block reason / category'], ['type', 'Element type'], ['name', 'Name (A–Z)']]) {
    const option = node(doc, 'option', text);
    option.value = key;
    select.append(option);
  }
  select.addEventListener('change', () => {
    const rows = select.value === 'preview' ? controls : [...controls].sort((a, b) => {
      // Keep flagged items above the (potentially thousands of) ready rows.
      const ready = Number(a.finding.outcome === 'ready') - Number(b.finding.outcome === 'ready');
      return ready || compareFindings(a.finding, b.finding, select.value);
    });
    list.replaceChildren(...rows.map(control => control.row));
  });
  label.append(select);
  return label;
}

function handoff(section, findings) {
  const bundle = triageBundle(findings);
  if (!bundle.items.length) return;
  const doc = section.ownerDocument;
  const bar = node(doc, 'div', '', 'portfolio-import-handoff');
  const heading = node(doc, 'div');
  heading.append(node(doc, 'strong', 'Hand off flagged items to your AI'),
    node(doc, 'small', 'Download a redacted report for a local agent. No AI call is made.'));
  const message = node(doc, 'small');
  message.setAttribute('aria-live', 'polite');
  const download = button(doc, 'Download triage bundle (.json)', () => downloadTriage(doc, bundle));
  const copy = button(doc, 'Copy AI agent prompt', async () => {
    const prompt = triagePrompt(bundle);
    try {
      await doc.defaultView.navigator.clipboard.writeText(prompt);
      message.textContent = 'Prompt copied. Give your local agent the downloaded bundle.';
    } catch {
      const text = node(doc, 'textarea');
      text.readOnly = true;
      text.value = prompt;
      text.setAttribute('aria-label', 'AI agent prompt');
      message.replaceChildren('Copy this prompt for your local agent.', text);
      text.select();
    }
  });
  bar.append(heading, download, copy, message);
  section.append(bar);
}

export function renderImportFindings(section, findings, options) {
  if (!findings.length) return;
  options ??= {};
  const list = node(section.ownerDocument, 'ul', '', 'portfolio-import-diagnostics');
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', 'Portfolio import items');
  const scope = section.closest('dialog')?.getAttribute('aria-labelledby') ?? 'portfolio-import';
  const controls = findings.map((finding, index) => renderFinding(list, finding, options, `${scope}-item-${index}`));
  handoff(section, findings);
  renderBulkActions(section, list, controls, options.update);
  section.append(list);
}
