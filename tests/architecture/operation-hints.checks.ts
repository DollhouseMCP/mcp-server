/**
 * A hint must name a real operation, use only its declared parameters, supply
 * the required ones and give each a literal of the declared kind. For unknown
 * types we check literal data, including whether the formatter can render it
 * in a formatter call. When dispatch has a pure validator for one parameter,
 * we use that validator too.
 *
 * Handler tests cover rules that depend on other fields or stored state.
 * We do not match configuration values to their paths, decide whether an HTTP
 * method permits a body, or check whether an import target already exists.
 * Creation checks that an imported element has a supported type and a usable name.
 */
import { parseImportDetails } from '../../src/handlers/mcp-aql/SchemaDispatcher.js';
import { SearchParamsNormalizer } from '../../src/handlers/mcp-aql/normalizers/SearchParamsNormalizer.js';
import { OperationRegistry } from '../../src/handlers/mcp-aql/OperationRegistry.js';
import { AuthorizedIntegrationGateway, AuthorizedIntegrationOperationCatalog } from '../../src/web-console/modules/integrations/AuthorizedIntegrationGateway.js';
import type { IntegrationOperationCatalog } from '../../src/web-console/modules/integrations/IntegrationOperationCatalog.js';
import type { IntegrationRequestPolicyEnforcer } from '../../src/web-console/modules/integrations/IntegrationRequestPolicy.js';
import ts from 'typescript';
import { OPERATION_ROUTES } from '../../src/handlers/mcp-aql/OperationRouter.js';
import type { OperationDef } from '../../src/handlers/mcp-aql/OperationSchema.js';

const DISCRETE = ['activate_element', 'browse_collection', 'check_github_auth', 'clear_github_auth', 'clear_user_identity', 'complete_agent_goal', 'configure_collection_submission', 'configure_indicator', 'configure_oauth', 'continue_agent_execution', 'create_element', 'deactivate_element', 'delete_element', 'dollhouse_config', 'edit_element', 'execute_agent', 'find_similar_elements', 'get_active_elements', 'get_agent_state', 'get_build_info', 'get_collection_cache_health', 'get_collection_content', 'get_collection_submission_config', 'get_element_details', 'get_element_relationships', 'get_indicator_config', 'get_relationship_stats', 'get_user_identity', 'import_persona', 'init_portfolio', 'install_collection_content', 'list_elements', 'oauth_helper_status', 'portfolio_config', 'portfolio_element_manager', 'portfolio_status', 'record_agent_step', 'reload_elements', 'render_template', 'search_all', 'search_by_verb', 'search_collection', 'search_collection_enhanced', 'search_portfolio', 'set_user_identity', 'setup_github_auth', 'submit_collection_content', 'sync_portfolio', 'validate_element'];
const OLDER = ['list_personas', 'list_portfolio', 'activate_persona', 'deactivate_persona', 'get_active_persona', 'get_persona_details', 'validate_persona', 'create_persona', 'edit_persona', 'reload_personas', 'export_persona', 'export_all_personas', 'list_operations', 'describe_operation', 'ingest_openapi_spec', 'regenerate_integration_skill', 'integration_request'];
export const integrationRegistry = new OperationRegistry(
  new AuthorizedIntegrationOperationCatalog({ catalog: {} as IntegrationOperationCatalog, policyEnforcer: {} as IntegrationRequestPolicyEnforcer }),
  {} as AuthorizedIntegrationGateway,
);
const INTEGRATION_OPERATIONS = new Set(Object.keys(integrationRegistry.routes).filter(name => !Object.hasOwn(OPERATION_ROUTES, name)));
export const REMOVED = ['activate_persona', 'browse_marketplace', 'clear_user_identity', 'complete_agent_goal', 'configure_collection_submission', 'configure_indicator', 'continue_agent_execution', 'create_persona', 'create_template', 'deactivate_persona', 'describe_operation', 'edit_persona', 'execute_agent_goal', 'export_all_personas', 'export_persona', 'get_active_persona', 'get_agent_state', 'get_collection_submission_config', 'get_indicator_config', 'get_marketplace_persona', 'get_persona_details', 'get_user_identity', 'ingest_openapi_spec', 'install_persona', 'list_agents', 'list_operations', 'list_personas', 'list_portfolio', 'list_skills', 'list_templates', 'record_agent_step', 'regenerate_integration_skill', 'reload_elements', 'reload_personas', 'render_template', 'search_marketplace', 'set_user_identity', 'share_persona', 'submit_persona', 'validate_persona'];

const routes = Object.keys(OPERATION_ROUTES);
const common = new Set(['search', 'render', 'clear']);
const alternatives = (names: string[]) => [...new Set(names)].sort((a, b) => b.length - a.length).join('|');
const names = [...routes, ...REMOVED, ...DISCRETE, ...OLDER, ...INTEGRATION_OPERATIONS].filter(name => /_|.[A-Z]/.test(name));
const routeNames = alternatives([...routes, ...DISCRETE, ...OLDER].filter(name => !common.has(name)));
const command = '(?:Run|run|Use|use|Try|try|Call|call|Retry|retry|using|Using|running|Running|calling|Calling)';
const verb = '(?:' + command + '|with|With|prefer|Prefer)';
const allNames = alternatives(names);
const endpointNames = alternatives([...names, ...common, 'introspect']);
/** Sub-commands of the `dollhouse` CLI recognised after the command name. */
const CLI_SUBCOMMANDS = [
  'create', 'validate', 'list', 'config', 'show', 'install', 'run', 'init', 'sync', 'activate',
  'deactivate', 'get', 'set', 'export', 'import', 'status', 'search', 'edit', 'delete',
];
const patterns: Record<string, RegExp[]> = {
  'removed tools': [new RegExp(String.raw`\b(?:${alternatives(REMOVED)})\b`, 'g')],
  'tool labels': [new RegExp(String.raw`\b(?:${allNames})[\x60']?\s+(?:MCP\s+)?tools?\b`, 'g')],
  'positional arguments': [new RegExp(String.raw`\b(?:${allNames})\s+"`, 'g'), new RegExp(String.raw`\x60(?:${allNames})\s+\$\{\}`, 'g')],
  'bare parameter lists': [new RegExp(String.raw`\b(?:${allNames})\s+[a-zA-Z_]+:\s`, 'g')],
  'equals syntax': [new RegExp(String.raw`\b(?:${allNames})\x60?\s+(?:with\s+)?\x60?[a-z_]+=`, 'g')],
  'command flags': [new RegExp(String.raw`\b(?:${allNames})\s+--[a-z]`, 'g'), /--(?:type|force|confirm|action|setting|value)(?:=|\s+(?:flag|parameter)\b)/g, /\bomit --[a-z]/g],
  'endpoint-specific calls': [/\bOn mcp_aql_(?:create|read|update|delete|execute)\s+send\s+(?=\{|\$\{)/gi, new RegExp(String.raw`\bmcp_aql_(?:create|read|update|delete|execute)(?:\s*\(|\s+(?:${endpointNames})\b|\s*/\s*(?:${endpointNames})\b)`, 'g'), /\bmcp_aql_\$\{\}\s*\//g],
  'quoted commands': [new RegExp(String.raw`\b${verb}\b:?\s+[\x60'](?:${allNames})\b`, 'g')],
  'imperative commands': [new RegExp(String.raw`\b${verb}\b:?\s+[\x60']?(?:${routeNames})\b(?![\x60']?\s+operation)`, 'g')],
  'imperative commands with common verbs': [new RegExp(String.raw`\b${verb}\b:?\s+[\x60'"](?:search|render|clear)\b(?![\x60'"]?\s+operation)`, 'g'), new RegExp(String.raw`\b${command}\b:?\s+(?:search|render|clear)\b(?!\s+operation)`, 'g')],
  'CLI commands': [new RegExp(String.raw`(?:^|[\s\x60'"(]|\$\()dollhouse\s+(?:${CLI_SUBCOMMANDS.join('|')})\b`, 'g')],
};

// Operations that honour a top-level element_type besides the schema-sourced ones:
// MCPAQLHandler.dispatchActivation and SearchHandler.
const ENVELOPE_TYPE_EXTRA = new Set(['activate_element', 'deactivate_element', 'get_active_elements', 'query_elements', 'search_elements']);

export interface RequestSpan {
  /** Offset of the opening brace. */
  readonly start: number;
  /** Offset just after the matching closing brace, or -1 when the request is never closed. */
  readonly end: number;
  /** The request text; up to the end of the input when it is never closed. */
  readonly text: string;
  /** The outer operation name, when its value is a quoted name ("…" or '…'). */
  readonly operation: string | undefined;
  /** The quote around the outer name, or undefined when the value is not a quoted name. */
  readonly operationQuote: '"' | "'" | undefined;
  /** Offsets of the outer `operation: "name"` head, from the key (with its quote) to the name's closing quote. */
  readonly headStart: number;
  readonly headEnd: number;
}

interface ObjectKeys {
  readonly end: number;
  readonly keys: ReadonlyMap<string, { readonly keyStart: number; readonly valueStart: number }>;
}

const SPACE = /\s*/y;
const KEY = /(["']?)([A-Za-z_$][\w$]*)\1\s*:\s*/y;
const OPERATION_NAME = /(["'])([A-Za-z_]\w*)\1/y;

/** The offset just after the string whose quote is at `pos`, or the input length if it never closes. */
function skipString(text: string, pos: number): number {
  const quote = text[pos];
  let i = pos + 1;
  while (i < text.length && text[i] !== quote) {
    i += text[i] === '\\' ? 2 : 1;
  }
  return Math.min(i + 1, text.length);
}

/** A key at `pos` (after optional space): its name, where it starts, and where its value starts. */
function readKey(text: string, pos: number): { name: string; keyStart: number; valueStart: number } | undefined {
  SPACE.lastIndex = pos;
  SPACE.exec(text);
  const keyStart = SPACE.lastIndex;
  KEY.lastIndex = keyStart;
  const key = KEY.exec(text);
  return key ? { name: key[2], keyStart, valueStart: KEY.lastIndex } : undefined;
}

/** The end of the object opened at `start` (-1 if never closed) and its own top-level keys. */
function readObjectKeys(text: string, start: number): ObjectKeys {
  const keys = new Map<string, { keyStart: number; valueStart: number }>();
  let depth = 0;
  let pos = start;
  while (pos < text.length) {
    const c = text[pos];
    if (c === '"' || c === "'") {
      pos = skipString(text, pos);
      continue;
    }
    pos += 1;
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return { end: pos, keys };
    const key = (c === '{' || c === ',') && depth === 1 ? readKey(text, pos) : undefined;
    if (key) {
      if (!keys.has(key.name)) keys.set(key.name, key);
      pos = key.valueStart;
    }
  }
  return { end: -1, keys };
}

/**
 * Every outer request literal: an object with its own top-level `operation` key, in
 * any key order and quoting. An object inside a request (such as
 * `params: { operation: … }`) is part of that request, never a request of its own.
 */
export function findRequestSpans(text: string): RequestSpan[] {
  const spans: RequestSpan[] = [];
  let coveredUntil = 0;
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    if (start < coveredUntil) continue;
    const { end, keys } = readObjectKeys(text, start);
    const head = keys.get('operation');
    if (!head) continue;
    OPERATION_NAME.lastIndex = head.valueStart;
    const name = OPERATION_NAME.exec(text);
    spans.push({
      start,
      end,
      text: text.slice(start, end === -1 ? text.length : end),
      operation: name?.[2],
      operationQuote: name?.[1] as '"' | "'" | undefined,
      headStart: head.keyStart,
      headEnd: name ? OPERATION_NAME.lastIndex : head.valueStart,
    });
    coveredUntil = end === -1 ? text.length : end;
  }
  return spans;
}

const known = (name: string) => Object.hasOwn(OPERATION_ROUTES, name) || INTEGRATION_OPERATIONS.has(name);
type Fields = Map<string, ts.Expression>;
function fieldsOf(node: ts.Expression | undefined): Fields | undefined {
  const result: Fields = new Map();
  if (!node) return result;
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  for (const prop of node.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) result.set(prop.name.text, prop.name);
    else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      result.set(prop.name.text, prop.initializer);
    } else return undefined;
  }
  return result;
}

function kind(node: ts.Expression): string {
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) return 'string';
  if (ts.isNumericLiteral(node)) return 'number';
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return 'boolean';
  if (ts.isObjectLiteralExpression(node)) return 'object';
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(ts.isStringLiteralLike) ? 'string[]' : 'array';
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) return 'reference';
  return 'expression';
}

function isLiteralData(node: ts.Expression): boolean {
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every(prop => ts.isPropertyAssignment(prop)
      && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && isLiteralData(prop.initializer));
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(isLiteralData);
  if (ts.isPrefixUnaryExpression(node)) return node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand);
  return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)
    || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind);
}

/** Convert only the literal syntax admitted by isLiteralData, never execute example code. */
function literalValue(node: ts.Expression): unknown {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node)) return -Number(literalValue(node.operand));
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literalValue);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries([...fieldsOf(node)!].map(([key, value]) => [key, literalValue(value)]));
  }
  return node.kind === ts.SyntaxKind.NullKeyword ? null : node.kind === ts.SyntaxKind.TrueKeyword;
}

function checkHandlerLiteral(op: string, schema: OperationDef, key: string, value: unknown): string[] {
  if (schema.normalizer === 'searchParams' && key === 'scope') {
    // Isolate scope from unrelated required inputs and pagination defaults.
    const result = new SearchParamsNormalizer().normalize({ query: 'test', scope: value }, {
      operation: op, endpoint: schema.endpoint, handler: schema.handler, method: schema.method,
    });
    if (!result.success) return [result.error];
  }
  if (schema.method === '__import__' && key === 'data') {
    try {
      parseImportDetails(value);
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  }
  return [];
}

function checkKind(
  op: string, schema: OperationDef, key: string, type: string, node: ts.Expression, example: boolean,
): string[] {
  if (type === 'unknown' && isLiteralData(node)) {
    return checkHandlerLiteral(op, schema, key, literalValue(node));
  }
  const actual = kind(node);
  if (actual === type) return [];
  if (example && type === 'array' && actual === 'string[]') return [];
  if (type === 'string | string[]' && ['string', 'string[]'].includes(actual)) return [];
  if (!example && actual === 'reference' && ['string', 'string[]'].includes(type)) return [];
  if (actual === 'expression') return ['non-literal value that is not an identifier or property access'];
  return [key + ' is ' + type + ', got a ' + actual + ' literal'];
}

function checkParams(op: string, params: Fields, envelope?: Fields, schema = integrationRegistry.getSchema(op)): string[] {
  if (!schema) return ['unknown operation'];
  const errors: string[] = [];
  const declared = schema.params ?? {};
  for (const [key, value] of params) {
    if (!Object.hasOwn(declared, key)) {
      errors.push((envelope ? 'unknown param ' : 'unknown parameter ') + key);
      continue;
    }
    const def = declared[key];
    errors.push(...checkKind(op, schema, key, def.type, value, !!envelope));
    if (def.enum && ts.isStringLiteralLike(value) && !def.enum.includes(value.text)) {
      errors.push(key + ' must be one of ' + def.enum.join(', '));
    }
  }
  const hasType = envelope?.has('element_type') || envelope?.has('elementType');
  for (const [key, def] of Object.entries(declared)) {
    if (def.required && !params.has(key) && !(key === 'element_type' && hasType)) errors.push('missing required ' + key);
  }
  return errors;
}

function checkEnvelope(op: string, fields: Fields, schema = integrationRegistry.getSchema(op)): string[] {
  const errors: string[] = [];
  const allowType = ENVELOPE_TYPE_EXTRA.has(op) || schema?.params?.element_type?.sources?.includes('input.element_type');
  for (const key of fields.keys()) {
    if (key === 'elementType' || key === 'element_type') {
      if (!allowType) errors.push('top-level ' + key + ' is ignored by this operation');
    } else if (!['operation', 'params'].includes(key)) errors.push('unknown top-level key ' + key);
  }
  const params = fieldsOf(fields.get('params'));
  return errors.concat(params ? checkParams(op, params, fields, schema) : ['invalid params']);
}

function normalizeText(text: string): string {
  return text.replaceAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$\{\}/gs, part =>
    part === '\x24{}' ? '"x"' : part.replaceAll('\n', String.raw`\n`).replaceAll('\x24{}', 'x'));
}

function parseObject(text: string): Fields | undefined {
  const file = ts.createSourceFile('example.ts', 'const __x = ' + normalizeText(text) + ';', ts.ScriptTarget.Latest, true);
  if ((file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) return undefined;
  const statement = file.statements[0];
  if (!ts.isVariableStatement(statement)) return undefined;
  return fieldsOf(statement.declarationList.declarations[0].initializer);
}

function isReference(span: RequestSpan): boolean {
  return span.end !== -1 && (/,\s*\.\.\.\s*}$/.test(span.text) || span.text.startsWith('\x24{}', span.headEnd - span.start));
}

function checkSpan(span: RequestSpan, schema?: OperationDef): string[] {
  if (span.end === -1) return ['unterminated request'];
  if (isReference(span)) return ['abbreviated request'];
  if (span.operationQuote !== '"' || !span.operation) return ['outer operation name is not a double-quoted string'];
  if (span.text.includes('\x24{}')) return ['request values must be literal data'];
  const fields = parseObject(span.text);
  if (!fields) return ['unparsable example'];
  if (![...fields.values()].every(isLiteralData)) return ['request values must be literal data'];
  if (!known(span.operation)) return ['unknown operation'];
  const definition = schema ?? integrationRegistry.getSchema(span.operation);
  return definition ? checkEnvelope(span.operation, fields, definition) : ['unknown operation'];
}

export function checkSchemaExample(owner: string, example: string, schema = integrationRegistry.getSchema(owner)): string[] {
  const spans = findRequestSpans(example);
  if (spans.length !== 1) return ['expected exactly one request'];
  const [span] = spans;
  if (span.operation !== owner) return ['expected operation ' + owner];
  return schema ? checkSpan(span, schema) : ['unknown operation'];
}

export function checkRequestLiterals(text: string): string[] {
  return validateExamples(findRequestSpans(text));
}

function validateExamples(spans: RequestSpan[]): string[] {
  return spans.flatMap(span => checkSpan(span).map(error => (span.operation ?? '?') + ': ' + error));
}

export interface Violation {
  file: string;
  line: number;
  rule: string;
  match: string;
}

function applies(rule: string, file: string): boolean {
  if (rule === 'endpoint-specific calls') return file !== 'server/tools/MCPAQLTools.ts';
  if (rule.startsWith('imperative commands')) return file !== 'web-console/modules/integrations/IntegrationOperationCatalog.ts';
  return true;
}

function patternMatches(text: string, file: string): Array<{ rule: string; match: string }> {
  return Object.entries(patterns)
    .filter(([rule]) => applies(rule, file))
    .flatMap(([rule, regexes]) => regexes.flatMap(regex => [...text.matchAll(regex)].map(([match]) => ({ rule, match }))));
}

function checkText(text: string, file: string, line: number, seed = false): Violation[] {
  const results: Violation[] = [];
  const add = (rule: string, match: string) => results.push({ file, line, rule, match });
  for (const { rule, match } of patternMatches(text, file)) add(rule, match);
  for (const [match, op] of text.matchAll(/the '(\w+)' operation/g)) {
    if (!known(op)) add('operation references', match);
  }
  for (const m of text.matchAll(/\{\s*operation:\s*"([a-z_A-Z]+)"/g)) {
    if (!text.slice(0, m.index).endsWith('params: ') && !known(m[1])) add('literal names', m[0]);
  }
  if (!seed) validateExamples(findRequestSpans(text).map(span => ({ ...span, text: normalizeText(span.text) }))).forEach(error => add('request examples', error));
  return results;
}

function containsNull(node: ts.Node): boolean {
  return node.kind === ts.SyntaxKind.NullKeyword || ts.forEachChild(node, containsNull) === true;
}

export function checkFormatter(args: readonly ts.Expression[]): string[] {
  const op = args[0];
  if (!op || !ts.isStringLiteral(op) || !Object.hasOwn(OPERATION_ROUTES, op.text)) return ['unknown operation'];
  const params = fieldsOf(args[1]);
  if (!params) return ['invalid params'];
  if ([...params.values()].some(containsNull)) return ['formatter cannot render null'];
  return checkParams(op.text, params);
}

function literalText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return undefined;
  return [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join('\x24{}');
}

export function checkSource(file: string, source: string): Violation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const results: Violation[] = [];
  function visit(node: ts.Node): void {
    const text = literalText(node);
    const line = () => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    // The formatter builds the request envelope itself. Its callers supply the checked operation and params.
    if (file === 'utils/operationCall.ts' && ts.isTemplateExpression(node)
        && node.getText(sf) === '`{ operation: ${JSON.stringify(operation)}${paramsPart} }`') return;
    if (text && !/^[A-Za-z_][\w.:-]*$/.test(text)) results.push(...checkText(text, file, line()));
    if (file !== 'utils/operationCall.ts' && ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && node.expression.text === 'formatOperationCall') {
      for (const match of checkFormatter(node.arguments)) results.push({ file, line: line(), rule: 'formatter arguments', match });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return results;
}

function checkJson(text: string): string[] {
  try {
    const obj = JSON.parse(text);
    if (!Object.hasOwn(OPERATION_ROUTES, obj?.operation)) return ['unknown operation'];
    const params = fieldsOf(parseObject(JSON.stringify(obj))?.get('params'));
    return params ? checkParams(obj.operation, params) : ['invalid params'];
  } catch {
    return ['invalid seed JSON'];
  }
}

const FENCE = '\x60\x60\x60';

/** Fenced ```json blocks: the fence's offset and the text up to the closing fence. */
function jsonBlocks(text: string): Array<{ index: number; body: string }> {
  const blocks: Array<{ index: number; body: string }> = [];
  let start = text.indexOf(FENCE + 'json');
  while (start !== -1) {
    const lineEnd = text.indexOf('\n', start);
    const end = lineEnd === -1 ? -1 : text.indexOf(FENCE, lineEnd + 1);
    if (end === -1) break;
    if (text.slice(start + FENCE.length + 4, lineEnd).trim() === '') blocks.push({ index: start, body: text.slice(lineEnd + 1, end) });
    start = text.indexOf(FENCE + 'json', end + FENCE.length);
  }
  return blocks;
}

export function checkSeed(file: string, text: string): Violation[] {
  const results = text.split('\n').flatMap((line, i) => checkText(line, file, i + 1, true));
  for (const block of jsonBlocks(text)) {
    const line = text.slice(0, block.index).split('\n').length;
    for (const match of checkJson(block.body)) results.push({ file, line, rule: 'seed requests', match });
  }
  return results;
}
