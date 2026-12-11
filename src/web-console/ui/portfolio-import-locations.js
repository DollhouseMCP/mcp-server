// js-yaml's listener reports node offsets before the reader flattens the file.
export function sourceLocations(text, offset = 0) {
  const stack = [];
  let root;
  const starts = [0];
  for (const match of text.matchAll(/\r\n|\r|\n/gu)) starts.push(match.index + match[0].length);

  function lineAt(position) {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle] > position) high = middle;
      else low = middle;
    }
    return low + 1 + offset;
  }

  function listener(event, state) {
    if (event === 'open') {
      stack.push({ start: state.position, children: [] });
      return;
    }
    const node = stack.pop();
    const first = /\S/u.exec(text.slice(node.start, state.position));
    node.line = lineAt(node.start + (first?.index ?? 0));
    node.endLine = lineAt(Math.max(node.start, state.position - 1));
    node.kind = state.kind;
    node.value = typeof state.result === 'string' ? state.result : undefined;
    node.literal = first?.[0] === '|';
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
  }

  function collect() {
    const fields = new Map();
    if (root) collectNodes(root, '', fields);
    return fields;
  }

  return { listener, collect };
}

function collectNodes(node, path, fields) {
  const { kind, children, line, endLine, literal } = node;
  if (path) fields.set(path, { line: line + (literal ? 1 : 0), endLine, literal });
  if (children.length === 1 && kind === children[0].kind) {
    collectNodes(children[0], path, fields);
  } else if (kind === 'mapping') {
    collectMapping(children, path, fields);
  } else if (kind === 'sequence') {
    children.forEach((child, index) => collectNodes(child, `${path}[${index}]`, fields));
  }
}

function collectMapping(children, path, fields) {
  for (let index = 0; index + 1 < children.length; index += 2) {
    const key = children[index].value;
    if (key !== undefined) collectNodes(children[index + 1], path ? `${path}.${key}` : key, fields);
  }
}

export function locateDiagnostic(diagnostic, locations) {
  const location = locations?.get(diagnostic.fieldPath);
  if (!location) {
    // Server-relative offsets are useful to API callers. In the browser show
    // only original positions or the field path.
    return { ...diagnostic, line: undefined, endLine: undefined };
  }
  const line = location.literal ? Math.min(location.endLine, location.line + (diagnostic.line ?? 1) - 1) : location.line;
  return { ...diagnostic, line, endLine: location.literal ? line : location.endLine };
}

export function normalizeSourceLocations(fields, body, type) {
  for (const key of ['name', 'description', 'instructions', 'goal', 'tags']) {
    if (fields.has(`metadata.${key}`)) fields.set(key, fields.get(`metadata.${key}`));
    else if (fields.has(key)) fields.set(`metadata.${key}`, fields.get(key));
  }
  if (body) fields.set(type === 'memories' ? 'entries[0].content' : 'content', body);
  if (!fields.has('description') && fields.has('metadata')) fields.set('metadata.description', fields.get('metadata'));
  return fields;
}
