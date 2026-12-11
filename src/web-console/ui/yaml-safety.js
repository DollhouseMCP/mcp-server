/** Browser-side YAML parsing boundary for the self-hosted console. */

const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_STRUCTURE_DEPTH = 64;
const MAX_STRUCTURE_NODES = 10_000;
const MAX_TEXT_EXPANSION_RATIO = 6;

const UNSAFE_PORTFOLIO_YAML = [
  /(?:^|[\s:[{,])!(?:!|<|[a-z])[\w!:/.-]*/mu,
  /(?:^|[\s:[{,])[&*][\w-]+(?=[\s,\]}]|$)/mu,
  /(?:^|[\s{,])['"]?(?:__proto__|constructor|prototype|<<)['"]?\s*:/mu,
];

export function unsafePortfolioYamlOffset(text) {
  const offset = Math.min(...UNSAFE_PORTFOLIO_YAML.map(pattern => pattern.exec(text)?.index ?? Infinity));
  return Number.isFinite(offset) ? offset : undefined;
}

export function assertTextWithinByteLimit(source, maxBytes = DEFAULT_MAX_BYTES) {
  if (typeof source !== 'string') throw new Error('YAML input must be text.');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid YAML size limit.');
  if (new TextEncoder().encode(source).byteLength > maxBytes) {
    throw new Error(`YAML input exceeds the ${maxBytes}-byte limit.`);
  }
}

export function parseBrowserYaml(source, options = {}) {
  const { maxBytes = DEFAULT_MAX_BYTES, schema = 'core', requireObject = true, yaml = globalThis.jsyaml, listener } = options;
  assertTextWithinByteLimit(source, maxBytes);

  if (!yaml) throw new Error('YAML support is not available in this browser session.');
  const selectedSchema = selectSchema(yaml, schema);
  const parsed = yaml.load(source, { schema: selectedSchema, json: false, listener });

  if (requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new Error('YAML input must contain an object.');
  }
  assertBoundedStructure(parsed, source.length);
  return parsed;
}

function selectSchema(jsyaml, schema) {
  switch (schema) {
    case 'failsafe':
      return jsyaml.FAILSAFE_SCHEMA;
    case 'json':
      return jsyaml.JSON_SCHEMA;
    case 'core':
      return jsyaml.CORE_SCHEMA;
    default:
      throw new Error(`Unsupported YAML schema: ${schema}`);
  }
}

function assertBoundedStructure(root, sourceLength) {
  const visiting = new WeakSet();
  const maxExpandedTextCharacters = Math.max(sourceLength, 1) * MAX_TEXT_EXPANSION_RATIO;
  let nodes = 0;
  let expandedTextCharacters = 0;

  const visit = (value, depth) => {
    nodes += 1;
    if (nodes > MAX_STRUCTURE_NODES || depth > MAX_STRUCTURE_DEPTH) {
      throw new Error('YAML structure exceeds the console safety limit.');
    }
    if (typeof value === 'string') {
      expandedTextCharacters += value.length;
      if (expandedTextCharacters > maxExpandedTextCharacters) {
        throw new Error('YAML content expansion exceeds the console safety limit.');
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (visiting.has(value)) throw new Error('YAML aliases may not create cyclic data.');
    visiting.add(value);
    for (const [key, child] of Object.entries(value)) {
      expandedTextCharacters += key.length;
      if (expandedTextCharacters > maxExpandedTextCharacters) {
        throw new Error('YAML content expansion exceeds the console safety limit.');
      }
      visit(child, depth + 1);
    }
    visiting.delete(value);
  };

  visit(root, 0);
}
