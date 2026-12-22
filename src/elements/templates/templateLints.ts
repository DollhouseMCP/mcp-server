import type { TemplateMetadata, TemplateVariable } from './Template.js';

const LOCAL_NAMES = new Set(['this', 'else']);
const LITERALS = new Set(['true', 'false', 'null', 'undefined']);
const MULTILINE = /\b(?:lists?|rows?|commands?|multi[- ]?line|multiple items|several items|newlines?)\b/i;

function variableName(path: string, declared: ReadonlySet<string>): string {
  if (declared.has(path)) return path;
  return path.split('.', 1)[0];
}

/**
 * Inspect references without evaluating helpers. Inside each/with, unqualified
 * paths belong to the local context. Explicit root paths still address inputs.
 */
function references(body: string, declared: ReadonlySet<string>): Set<string> {
  const used = new Set<string>();
  let localDepth = 0;
  for (const match of body.matchAll(/\{\{([^{}]+)\}\}/g)) {
    const expression = match[1].trim().replaceAll('~', '');
    if (/^\/(?:each|with)\b/.test(expression)) localDepth = Math.max(0, localDepth - 1);
    if (/^[!/>]/.test(expression)) continue;
    // A call's head is the helper. Ignore quoted literals and block aliases.
    const words = expression.replace(/^else\s+/, '').split(/\s+/);
    const args = words.length > 1 ? words.slice(1).filter(word => !LITERALS.has(word)) : words;
    for (const path of inputPaths(args, localDepth)) used.add(variableName(path, declared));
    if (/^#(?:each|with)\b/.test(expression)) localDepth++;
  }
  return used;
}

function* inputPaths(args: string[], depth: number) {
  let quote = '';
  for (const arg of args) {
    if (arg === 'as' && !quote) break;
    if (!quote && (arg.startsWith('"') || arg.startsWith("'"))) quote = arg[0];
    if (quote) {
      if (arg.endsWith(quote)) quote = '';
      continue;
    }
    const path = inputPath(arg.replace(/\){1,16}$/, ''), depth);
    if (path) yield path;
  }
}

function inputPath(arg: string, depth: number): string | undefined {
  const path = arg.replace(/^@root\./, '').replace(/^(?:\.\.\/)+/, '');
  if (depth && path === arg) return undefined;
  if (!/^[a-z_]\w*(?:\.[a-z_]\w*)*$/i.test(path) || LOCAL_NAMES.has(path)) return undefined;
  return path.startsWith('this.') ? path.slice(5) : path;
}

function fragileCells(body: string, variables: TemplateVariable[], declared: ReadonlySet<string>): Set<string> {
  const multiline = new Set(variables.filter(v => v.type === 'array' || MULTILINE.test(v.description ?? '')).map(v => v.name));
  const cells = new Set<string>();
  if (!multiline.size) return cells;
  for (const line of body.split('\n')) {
    const parts = line.split('|');
    for (const cell of parts.slice(1, -1)) {
      const token = /^\{\{\s*([a-z_]\w*(?:\.[a-z_]\w*)*)\s*\}\}$/i.exec(cell.trim());
      if (!token) continue;
      const name = variableName(token[1], declared);
      if (multiline.has(name)) cells.add(name);
    }
  }
  return cells;
}

export function inspectTemplate(body: string, metadata: TemplateMetadata) {
  const variables = metadata.variables ?? [];
  const declared = new Set(variables.map(v => v.name));
  const used = references(body, declared);
  return {
    undeclared: [...used].filter(name => !declared.has(name)),
    unused: variables.filter(v => v.required && !used.has(v.name)).map(v => v.name),
    fragile: metadata.output_format === 'markdown' ? fragileCells(body, variables, declared) : [],
    hasExample: metadata.examples?.some(example => example.output?.trim() || Object.keys(example.variables ?? {}).length > 0),
  };
}
