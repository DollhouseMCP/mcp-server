import type { CompiledTemplate, TemplateMetadata, TemplateVariable } from './Template.js';

const MULTILINE = /\b(?:lists?|rows?|commands?|multi[- ]?line|multiple items|several items|newlines?)\b/i;

function variableName(path: string, declared: ReadonlySet<string>): string {
  if (declared.has(path)) return path;
  return path.split('.', 1)[0];
}

function fragileCells(body: string, variables: TemplateVariable[], references: ReadonlyMap<string, string>): Set<string> {
  const multiline = new Set(variables.filter(v => v.type === 'array' || MULTILINE.test(v.description ?? '')).map(v => v.name));
  const cells = new Set<string>();
  if (!multiline.size) return cells;
  for (const line of body.split('\n')) {
    const parts = line.split('|');
    for (const cell of parts.slice(1, -1)) {
      const name = references.get(cell.trim());
      if (name && multiline.has(name)) cells.add(name);
    }
  }
  return cells;
}

export function inspectTemplate({ content, tokens }: CompiledTemplate, metadata: TemplateMetadata) {
  const variables = metadata.variables ?? [];
  const declared = new Set(variables.map(v => v.name));
  // Only compiled tokens are substituted. Blocks and helpers introduce no local scope.
  const references = new Map(tokens.map(({ token, variable }) => [token, variableName(variable, declared)]));
  const used = new Set(references.values());
  const open = content.match(/\{\{/g)?.length ?? 0;
  const close = content.match(/\}\}/g)?.length ?? 0;
  return {
    unmatched: open !== close,
    unsupported: open === close && open > tokens.length,
    undeclared: [...used].filter(name => !declared.has(name)),
    unused: variables.filter(v => v.required && !used.has(v.name)).map(v => v.name),
    fragile: metadata.output_format === 'markdown' ? fragileCells(content, variables, references) : [],
    hasExample: metadata.examples?.some(example => example.output?.trim() || Object.keys(example.variables ?? {}).length > 0),
  };
}
