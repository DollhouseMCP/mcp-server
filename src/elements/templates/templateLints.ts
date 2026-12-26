import type { CompiledTemplate, TemplateMetadata, TemplateSections, TemplateVariable } from './Template.js';

const MULTILINE = /\b(?:lists?|rows?|commands?|multi[- ]?line|multiple items|several items|newlines?)\b/i;

function variableName(path: string, declared: ReadonlySet<string>): string {
  // resolveVariable traverses the root even when save also derived the full path.
  const root = path.split('.', 1)[0];
  return declared.has(root) || !declared.has(path) ? root : path;
}

function tableCells(line: string): string[] {
  if (!line.includes('|')) return [];
  const trimmed = line.trim();
  const parts = trimmed.split('|');
  if (trimmed.startsWith('|')) parts.shift();
  if (trimmed.endsWith('|')) parts.pop();
  return parts;
}

function fragileCells(body: string, variables: TemplateVariable[], references: ReadonlyMap<string, string>): Set<string> {
  const multiline = new Set(variables.filter(v => v.type === 'array' || MULTILINE.test(v.description ?? '')).map(v => v.name));
  const cells = new Set<string>();
  if (!multiline.size) return cells;
  for (const line of body.split('\n')) {
    for (const cell of tableCells(line)) {
      const name = references.get(cell.trim());
      if (name && multiline.has(name)) cells.add(name);
    }
  }
  return cells;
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
    fragile: metadata.output_format === 'markdown' ? fragileCells(content, variables, references) : [],
    hasExample: metadata.examples?.some(({ output, variables: inputs }) => {
      if (output?.trim()) return true;
      if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return false;
      return Object.keys(inputs).length > 0 && requiredInputs.every(({ name }) =>
        Object.hasOwn(inputs, name) && inputs[name] !== undefined);
    }),
  };
}
