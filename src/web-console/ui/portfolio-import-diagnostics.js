const QUARANTINE = 'Import to Quarantine (safe holding area)';
const QUARANTINE_HELP = 'Saved in your account for review. AI assistants cannot use quarantined items until you review and release them.';
const DETAILS_HELP = 'Fill in the title and description and we’ll add them automatically. You can also send a plain note to Quarantine.';
const MAX_NAME = 100;
const EDITED_NAME_RULES = new Set(['proposed_name_unavailable', 'invalid_item_shape', 'invalid_name', 'name_changes_on_load']);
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
  if (acknowledgment) return ['review', 'Needs review', 'Skipped unless quarantined or cleaned', diagnostics[0].detail,
    'Skipped unless you clean it or import it to Quarantine.'];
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

function effectiveRename(finding) {
  if (finding.rename) return finding.rename;
  const proposed = finding.definition?.proposed_name;
  if (!proposed || !finding.diagnostics.some(issue => EDITED_NAME_RULES.has(issue.ruleId))) return undefined;
  return { loaded: proposed, proposed: true, change: 'normalized' };
}

export function needsImportReview(finding) {
  return Boolean(finding.acknowledgment || effectiveRename(finding) ||
    finding.diagnostics.some(issue => issue.ruleId === 'missing_frontmatter' || issue.ruleId === 'missing_description'));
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

function quickSelection(header, panel, { name, quarantine }, path) {
  const primary = quarantine ?? name;
  if (!primary) return undefined;
  const quick = node(header.ownerDocument, 'input', '', 'portfolio-import-quick-select');
  quick.type = 'checkbox';
  const label = quarantine ? 'Select for Quarantine' : 'Confirm suggested name';
  quick.setAttribute('aria-label', `${label} · ${path}`);
  if (quarantine) quick.setAttribute('aria-describedby', quarantine.getAttribute('aria-describedby'));
  const sync = () => {
    quick.hidden = primary.disabled;
    quick.checked = primary.checked;
  };
  quick.addEventListener('click', () => primary.click());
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
  return controls;
}

function consentControls(panel, finding, rename, options, id, apply) {
  const doc = panel.ownerDocument;
  const help = node(doc, 'small', QUARANTINE_HELP, 'portfolio-import-quarantine-help');
  help.id = `${id}-quarantine`;
  const quarantine = finding.acknowledgment ? checkbox(doc, QUARANTINE, help.id) : undefined;
  const name = rename ? renameControls(doc, rename, id, apply, sync) : undefined;
  const previous = options.priorChoice?.(finding);
  if (quarantine) quarantine.input.checked = Boolean(previous?.acknowledgment);
  if (name) name.input.checked = previous?.accepted_name === rename.loaded;
  function sync() {
    const accepted = name?.input.checked;
    const toQuarantine = quarantine?.input.checked;
    const fields = {};
    if (accepted && !rename.proposed) fields.accepted_name = rename.loaded;
    if (toQuarantine) fields.acknowledgment = finding.acknowledgment;
    options.choices.set(finding.definition, {
      required: true,
      selected: (!name || accepted) && (!quarantine || toQuarantine),
      quarantine: Boolean(quarantine),
      fields,
    });
    options.update();
  }
  if (name) panel.append(...name.elements);
  if (quarantine) {
    panel.append(quarantine.wrapper, help);
    quarantine.input.addEventListener('change', sync);
  }
  if (name) name.sync();
  else if (quarantine) sync();
  return { name: name?.input, quarantine: quarantine?.input };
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
  const actionable = controls.filter(({ name, quarantine }) => quarantine || (name && !name.disabled));
  if (actionable.length >= 2) {
    const bar = node(section.ownerDocument, 'div', '', 'portfolio-import-bulk');
    bulkControl(bar, controls.flatMap(({ quarantine }) => quarantine ?? []), 'Select all eligible for Quarantine', update);
    const syncNames = bulkControl(bar, controls.flatMap(({ name }) => name ?? []), 'Confirm all suggested names', update);
    if (syncNames) list.addEventListener('input', syncNames);
    section.append(bar);
  }
  const hint = actionable.length ? '↑/↓ Move · Enter Details · Space Select' : '↑/↓ Move · Enter Details';
  section.append(node(section.ownerDocument, 'p', hint, 'portfolio-import-keyboard-hint'));
}

export function renderImportFindings(section, findings, options) {
  if (!findings.length) return;
  options ??= {};
  const list = node(section.ownerDocument, 'ul', '', 'portfolio-import-diagnostics');
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', 'Portfolio import items');
  const scope = section.closest('dialog')?.getAttribute('aria-labelledby') ?? 'portfolio-import';
  const controls = findings.map((finding, index) => renderFinding(list, finding, options, `${scope}-item-${index}`));
  renderBulkActions(section, list, controls, options.update);
  section.append(list);
}
