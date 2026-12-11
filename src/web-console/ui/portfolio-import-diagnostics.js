import { maskCredentialText } from './portfolio-import-secrets.js';

function node(doc, tag, value = '') {
  const result = doc.createElement(tag);
  result.textContent = value;
  return result;
}

function locationText({ fieldPath, line, endLine }) {
  if (!line) return fieldPath;
  const location = endLine > line ? `lines ${line}–${endLine}` : `line ${line}`;
  return `${fieldPath} · ${location}`;
}

const STAGES = { source: 'Source', structure: 'Structure', policy: 'Policy', identity: 'Identity', storage: 'Storage' };
const SEVERITIES = { info: 'Info', warning: 'Warning', error: 'Error' };
const DISPOSITIONS = {
  allow: 'Allowed',
  needs_rename_confirm: 'Name confirmation required',
  eligible_quarantine_override: 'Quarantine available',
  blocked_credential: 'Credential blocked',
  blocked_structure: 'Import blocked',
};

function diagnosticRow(doc, finding) {
  const row = node(doc, 'li');
  const heading = node(doc, 'strong', finding.category);
  const position = node(doc, 'small', `${finding.ruleId} · ${locationText(finding)}`);
  const state = [STAGES[finding.stage], SEVERITIES[finding.severity], DISPOSITIONS[finding.disposition]].filter(Boolean);
  row.append(heading, position, node(doc, 'small', state.join(' · ')), node(doc, 'p', finding.detail));
  return row;
}

function renamePreview(doc, rename) {
  const names = node(doc, 'dl');
  names.className = 'portfolio-import-name-preview';
  for (const [label, name] of [['Requested name', rename.requested], ['Loaded name', rename.loaded],
    ['Destination', rename.canonical]]) {
    names.append(node(doc, 'dt', label), node(doc, 'dd', maskCredentialText(name)));
  }
  const limit = rename.change === 'truncated'
    ? node(doc, 'small', `The memory loader allows up to ${rename.maxLength} characters.`)
    : node(doc, 'small', 'The loader normalizes the requested name.');
  const collision = rename.collision
    ? node(doc, 'p', 'An existing element or another item uses this destination. Your conflict policy will apply.')
    : undefined;
  return [names, limit, collision].filter(Boolean);
}

function checkbox(doc, label, descriptionId) {
  const wrapper = node(doc, 'label');
  const input = node(doc, 'input');
  input.type = 'checkbox';
  input.setAttribute('aria-describedby', descriptionId);
  wrapper.className = 'portfolio-import-confirmation';
  wrapper.append(input, node(doc, 'span', label));
  return { wrapper, input };
}

function consentControls(doc, finding, descriptionId, cards, update) {
  const fields = [];
  if (finding.rename) fields.push(['accepted_name', finding.rename.loaded, 'Import with this name']);
  if (finding.acknowledgment) fields.push(['acknowledgment', finding.acknowledgment, 'Import anyway (quarantined)']);
  if (!fields.length) return [];
  const inputs = fields.map(([key, value, label]) => ({ key, value, ...checkbox(doc, label, descriptionId) }));
  function sync() {
    cards.set(finding.definition, {
      required: true, selected: inputs.every(entry => entry.input.checked),
      fields: Object.fromEntries(inputs.map(entry => [entry.key, entry.value])),
    });
    update();
  }
  for (const { input } of inputs) input.addEventListener('change', sync);
  sync();
  return inputs.map(entry => entry.wrapper);
}

function repairControl(doc, repair, apply) {
  const form = node(doc, 'div');
  const applyButton = node(doc, 'button', repair.label);
  applyButton.type = 'button';
  applyButton.className = 'btn';
  form.className = 'portfolio-import-repair';
  form.append(node(doc, 'p', repair.preview));
  if (!repair.prompt) {
    applyButton.addEventListener('click', () => apply(repair));
  } else {
    const label = node(doc, 'label', repair.prompt);
    const input = node(doc, 'input');
    input.maxLength = 500;
    label.append(input);
    form.append(label);
    applyButton.disabled = true;
    input.addEventListener('input', () => { applyButton.disabled = input.value.trim() === ''; });
    applyButton.addEventListener('click', () => apply(repair, input.value.trim()));
  }
  form.append(applyButton);
  return form;
}

export function renderImportFindings(section, findings, options = {}) {
  if (!findings.length) return;
  const doc = section.ownerDocument;
  const cards = node(doc, 'div');
  cards.className = 'portfolio-import-diagnostics';
  for (const [index, finding] of findings.entries()) {
    const card = node(doc, 'article');
    const heading = node(doc, 'h4', finding.path || 'Selected definition');
    const list = node(doc, 'ul');
    list.id = `portfolio-import-findings-${index}`;
    list.className = 'portfolio-import-rules';
    list.append(...finding.diagnostics.map(issue => diagnosticRow(doc, issue)));
    card.append(heading, list);
    if (finding.rename) card.append(...renamePreview(doc, finding.rename));
    if (finding.outcome === 'quarantined') card.append(node(doc, 'p', 'Saved in private quarantine.'));
    if (options.choices) card.append(...consentControls(doc, finding, list.id, options.choices, options.update));
    for (const repair of options.repairs?.(finding) ?? []) {
      card.append(repairControl(doc, repair, (selected, value) => options.apply(finding, selected, value)));
    }
    cards.append(card);
  }
  section.append(cards);
}
