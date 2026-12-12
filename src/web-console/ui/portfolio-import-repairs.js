import { locateDiagnostic, sourceLocations } from './portfolio-import-locations.js';
import { maskCredentialText } from './portfolio-import-secrets.js';
import { plainNote, readMemoryImportData } from './portfolio-import-source.js';

function updateFields(value, from, to) {
  if (typeof value === 'string') return value.replaceAll(from, to);
  if (Array.isArray(value)) return value.map(child => updateFields(child, from, to));
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value).map(([key, child]) => [key.replaceAll(from, to), updateFields(child, from, to)]);
  if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error('The repair would duplicate a key.');
  return Object.fromEntries(entries);
}

function replaceConfusable(item, { codePoint, text }) {
  const before = String.fromCodePoint(codePoint);
  const updated = updateFields(item, before, text);
  return patchMemory(updated, definition => updateFields(definition, before, text));
}

function patchMemory(item, patch) {
  const parsed = readMemoryImportData(item);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return item;
  if (!Object.hasOwn(parsed, 'metadata') && !Object.hasOwn(parsed, 'entries')) return item;
  const updated = patch(parsed);
  return updated === parsed ? item : { ...item, content: JSON.stringify(updated) };
}

function withDetails(item, { title, description }) {
  const details = { name: title, description };
  const updated = { ...item, name: title, display_name: title, metadata: { ...item.metadata, ...details } };
  delete updated.proposed_name;
  return patchMemory(updated, definition => {
    if (!Object.hasOwn(definition, 'metadata')) return { ...definition, ...details };
    return { ...definition, metadata: { ...definition.metadata, ...details } };
  });
}

export function repairsForFinding(finding) {
  if (finding.repairs) return finding.repairs;
  if (!finding.definition) return [];
  const repairs = [];
  for (const issue of finding.diagnostics) {
    if (issue.ruleId === 'missing_description') {
      const title = maskCredentialText(finding.definition.display_name ?? finding.definition.name);
      repairs.push({ details: true, title, replace: withDetails },
        { label: 'Import as plain note', apply: () => plainNote(finding.definition.content, finding.path, title) });
    }
    if (issue.ruleId === 'unicode_confusable' && issue.replacement) {
      repairs.push({ label: 'Apply character correction', preview: issue.detail,
        replace: item => replaceConfusable(item, issue.replacement) });
    }
  }
  return repairs;
}

function definitionForEditor(item) {
  const definition = { ...item };
  delete definition.acknowledgment;
  delete definition.trust_acknowledgment;
  delete definition.accepted_name;
  delete definition.proposed_name;
  delete definition.raw_note;
  return definition;
}

function editedJson(text, original) {
  const definition = JSON.parse(text);
  if (definition?.type !== original.type) throw new Error('Keep the original item type when editing JSON.');
  return definitionForEditor(definition);
}

function fieldValue(item, path) {
  const keys = path.replaceAll('[', '.').replaceAll(']', '').split('.');
  return keys.reduce((value, key) => value && Object.hasOwn(value, key) ? value[key] : undefined, item);
}

function jsonDiagnostic(issue, fields, original) {
  const direct = fieldValue(original, issue.fieldPath);
  const value = direct ?? fieldValue(readMemoryImportData(original), issue.fieldPath);
  const excerpt = typeof value === 'string' && issue.fieldLine
    ? value.split(/\r\n|\r|\n/u)[issue.fieldLine - 1] : undefined;
  const fieldPath = direct === undefined && value !== undefined ? 'content' : issue.fieldPath;
  const location = locateDiagnostic({ ...issue, fieldPath }, fields);
  return { ...location, fieldPath: issue.fieldPath, excerpt };
}

function jsonEditor(original, diagnostics) {
  const text = JSON.stringify(definitionForEditor(original), null, 2);
  const mapper = sourceLocations(text);
  let fields;
  try {
    globalThis.jsyaml?.load(text, { schema: globalThis.jsyaml.JSON_SCHEMA, listener: mapper.listener });
    fields = mapper.collect();
  } catch {
    // The editor still accepts valid JSON when source locations cannot be mapped.
  }
  return {
    text,
    diagnostics: diagnostics.map(issue => jsonDiagnostic(issue, fields, original)),
    replace: value => editedJson(value, original),
  };
}

export function editorForFinding(finding, source, plan) {
  if (finding.editor) return finding.editor;
  const original = finding.original ?? plan.originals.get(finding.definition);
  if (!original) return undefined;
  const local = source.editors?.get(original);
  const credential = finding.diagnostics.some(issue => issue.disposition === 'blocked_credential');
  if (credential || finding.diagnostics.some(issue => issue.ruleId === 'memory_scan_incomplete')) {
    if (local) return { ...local, text: '' };
    return { text: '', replace: value => editedJson(value, original) };
  }
  return local ?? jsonEditor(original, finding.diagnostics);
}

function saveReplacement(source, result, original) {
  const { item, path, locations, editor } = result;
  if (result.plainNote || source.plainNotes?.has(original)) {
    item.raw_note = true;
    source.plainNotes ??= new WeakSet();
    source.plainNotes.add(item);
  }
  if (path) source.paths?.set(item, path);
  if (locations) source.locations?.set(item, locations);
  if (editor) source.editors?.set(item, editor);
}

export async function applyImportRepair(source, plan, finding, repair, value) {
  const original = finding.original ?? plan.originals?.get(finding.definition);
  const result = repair.replace
    ? { item: repair.replace(original, value), path: source.paths?.get(original),
      editor: repair.preserveEditor ? source.editors?.get(original) : undefined,
      locations: repair.preserveEditor ? source.locations?.get(original) : undefined }
    : await repair.apply(value);
  if (original) {
    const index = source.items.indexOf(original);
    if (result.item) source.items[index] = result.item;
    else source.items.splice(index, 1);
  } else {
    source.issues = source.issues.filter(existing => existing !== finding);
    if (result.item) source.items.push(result.item);
  }
  if (result.issue) source.issues.push(result.issue);
  if (result.item) saveReplacement(source, result, original);
  return result.item;
}
