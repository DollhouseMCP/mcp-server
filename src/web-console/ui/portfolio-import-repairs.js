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
  if (item.type !== 'memories') return item;
  let parsed;
  try {
    parsed = JSON.parse(item.content);
  } catch {
    return item;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return item;
  return { ...item, content: JSON.stringify(patch(parsed)) };
}

function withDescription(item, description) {
  const updated = { ...item, metadata: { ...item.metadata, description } };
  return patchMemory(updated, definition => ({ ...definition, metadata: { ...definition.metadata, description } }));
}

export function repairsForFinding(finding) {
  if (finding.repairs) return finding.repairs;
  if (!finding.definition) return [];
  const repairs = [];
  for (const issue of finding.diagnostics) {
    if (issue.ruleId === 'missing_description') {
      repairs.push({ label: 'Apply description', prompt: 'Description',
        preview: 'Add a description to the local copy, then preview the updated definition.',
        replace: withDescription });
    }
    if (issue.ruleId === 'unicode_confusable' && issue.replacement) {
      repairs.push({ label: 'Apply Unicode correction', preview: issue.detail,
        replace: item => replaceConfusable(item, issue.replacement) });
    }
  }
  return repairs;
}

export async function applyImportRepair(source, plan, finding, repair, value) {
  const original = finding.original ?? plan.originals?.get(finding.definition);
  if (original && repair.replace) {
    const replacement = repair.replace(original, value);
    source.items = source.items.map(item => item === original ? replacement : item);
    const locations = source.locations?.get(original);
    const path = source.paths?.get(original);
    if (path) source.paths.set(replacement, path);
    if (locations) source.locations.set(replacement, locations);
    return;
  }
  const { item, issue, path, locations } = await repair.apply(value);
  source.issues = source.issues.filter(existing => existing !== finding);
  if (issue) source.issues.push(issue);
  if (item) {
    source.items.push(item);
    if (path) source.paths.set(item, path);
    if (locations) source.locations.set(item, locations);
  }
}
