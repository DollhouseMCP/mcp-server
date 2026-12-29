import type { CompiledTemplate, TemplateExample, TemplateMetadata, TemplateSections, TemplateVariable } from './Template.js';

export const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\}\}/g;
const MULTILINE_WORDS = /\b(?:list|row|command|newline)s?\b/i;
const MULTILINE_PHRASES = /\b(?:multi[- ]?(?:line|item)s?|multiple items|several items)\b/i;

function variableName(path: string, declared: ReadonlySet<string>): string {
  // resolveVariable traverses the root even when save also derived the full path.
  const root = path.split('.', 1)[0];
  return declared.has(root) || !declared.has(path) ? root : path;
}

// Allow tables without leading/trailing pipes. A shell pipeline inside a fenced
// example and an escaped literal pipe are not table delimiters.
function* tableRows(body: string): Generator<string> {
  let fence = '';
  for (const line of body.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
    } else if (marker) {
      fence = marker;
    } else if (/(?<!\\)\|/.test(line)) {
      yield line;
    }
  }
}

function maySpanLines(variable: TemplateVariable): boolean {
  if (variable.type === 'array') return true;
  const description = variable.description ?? '';
  return MULTILINE_WORDS.test(description) || MULTILINE_PHRASES.test(description)
    || (typeof variable.default === 'string' && /[\r\n]/.test(variable.default));
}

function fragileCells(body: string, variables: TemplateVariable[], references: ReadonlyMap<string, string>): Set<string> {
  const multiline = new Set(variables.filter(maySpanLines).map(v => v.name));
  const cells = new Set<string>();
  if (!multiline.size) return cells;
  for (const line of tableRows(body)) {
    for (const [token] of line.matchAll(VARIABLE_PATTERN)) {
      const name = references.get(token);
      if (name && multiline.has(name)) cells.add(name);
    }
  }
  return cells;
}

function workedExample(example: TemplateExample, required: readonly TemplateVariable[], used: ReadonlySet<string>): boolean {
  if (example.output?.trim()) return true;
  const inputs = example.variables;
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return false;
  const supplied = (name: string) => {
    if (!Object.hasOwn(inputs, name)) return false;
    const value = inputs[name];
    return value != null && (typeof value !== 'string' || value.trim().length > 0);
  };
  return required.every(({ name }) => supplied(name)) && Object.keys(inputs).some(name => used.has(name) && supplied(name));
}

export function splitTemplateSections(content: string): TemplateSections {
  // Matches bare section tags: <template>, <style>, <script> (no attributes).
  // Tags with attributes (e.g. <template id="x">) are treated as plain HTML,
  // not section markers — this is intentional for forward compatibility.
  const pattern = /<(template|style|script)>([\s\S]*?)<\/\1>/gi;
  const sections: Record<string, string> = {};
  let found = false;
  let match;

  while ((match = pattern.exec(content)) !== null) {
    found = true;
    sections[match[1].toLowerCase()] = match[2];
  }

  return {
    isSectionMode: found,
    templateSection: sections['template'] ?? '',
    styleSection: sections['style'] ?? '',
    scriptSection: sections['script'] ?? '',
  };
}

// A }} with no pending {{ is literal text. Only nested or unfinished {{ delimiters are unmatched.
export function scanPlaceholders(content: string) {
  const placeholders = new Set<string>();
  let opens = 0;
  let start = -1;
  let nested = false;
  for (const match of content.matchAll(/\{\{|\}\}/gu)) {
    const brace = match[0];
    if (brace === '{{') {
      opens++;
      nested ||= start >= 0;
      start = match.index;
    } else if (start >= 0) {
      if (match.index > start + 2) placeholders.add(content.slice(start, match.index + 2));
      start = -1;
    }
  }
  return {placeholders, opens, unmatched: nested || start >= 0};
}

export function inspectTemplate({ content, tokens }: CompiledTemplate, metadata: TemplateMetadata) {
  const variables = metadata.variables ?? [];
  const declared = new Set(variables.map(v => v.name));
  const requiredInputs = variables.filter(v => v.required && v.default === undefined);
  // Only compiled tokens are substituted. Blocks and helpers introduce no local scope.
  const references = new Map(tokens.map(({ token, variable }) => [token, variableName(variable, declared)]));
  const used = new Set(references.values());
  const {opens, unmatched} = scanPlaceholders(content);
  return {
    unmatched,
    unsupported: !unmatched && opens > tokens.length,
    undeclared: [...used].filter(name => !declared.has(name)),
    unused: variables.filter(v => v.required && !used.has(v.name)).map(v => v.name),
    fragile: metadata.output_format?.toLowerCase() === 'markdown' ? fragileCells(content, variables, references) : [],
    hasExample: metadata.examples?.some(example => workedExample(example, requiredInputs, used)),
  };
}
