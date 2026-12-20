import { JSON_SCHEMA, load } from 'js-yaml';
import type { HandlerRegistry } from '../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { SchemaDispatcher } from '../../src/handlers/mcp-aql/SchemaDispatcher.js';
import { describe, expect, it, beforeAll, jest } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { OPERATION_ROUTES } from '../../src/handlers/mcp-aql/OperationRouter.js';
import { getAnyOperationSchema } from '../../src/handlers/mcp-aql/OperationSchema.js';
import { OperationRegistry } from '../../src/handlers/mcp-aql/OperationRegistry.js';
import { validateConfigPath } from '../../src/config/configSchema.js';
import { checkFormatter, integrationRegistry, checkSchemaExample, checkRequestLiterals, checkSeed, checkSource, findRequestSpans, REMOVED, type Violation } from './operation-hints.checks.js';

const EXEMPTIONS = [
  { file: 'server/tools/MCPAQLTools.ts', rule: 'imperative commands', match: 'calling execute_agent',
    reason: 'Factual: "(calling execute_agent twice creates two separate executions)" states a consequence; it is not an instruction.' },
  { file: 'web-console/middleware/ConsoleCookies.ts', rule: 'imperative commands with common verbs', match: 'use clear',
    reason: 'Factual: "use clear instead" names the console cookie directive operation \'clear\' in an internal error, not the MCP-AQL route.' },
] as const;

const POSITIVE_CONTROLS: ReadonlyArray<readonly [source: string, rules: readonly string[]]> = [
  ["const a = 'Send { operation: \"execute_agent\", ... }';", ["request examples"]],
  ["const a = 'On mcp_aql_read send { operation: \"get_active_elements\" }';", ["endpoint-specific calls"]],
  ["const a = `      Browse: \\`browse_collection ${browsePath}\\`\\n`;", ["positional arguments"]],
  ["const a = `...\\n\\nUse 'render_template' to generate content with this template.`;", ["removed tools","quoted commands","imperative commands"]],
  ["const a = '\\`\\`\\`\\nconfigure_collection_submission autoSubmit: true/false\\n\\`\\`\\`';", ["removed tools","bare parameter lists"]],
  ["const a = '`sync_portfolio operation: \"upload\", element_name: \"name\", element_type: \"type\"`';", ["bare parameter lists"]],
  ["const a = 'File not found in collection. Try using search to get the correct path: search_collection_enhanced \"your-search-term\"';", ["positional arguments","imperative commands with common verbs"]],
  ["const a = `- Use: import_persona \"<paste the base64 data here>\"`;", ["positional arguments","imperative commands"]],
  ["const a = `  • Use \\`sync_portfolio\\` with \\`dry_run=true\\` to preview issues\\n\\n`;", ["equals syntax","quoted commands","imperative commands"]],
  ["const a = `The authentication request has expired. Run \\`setup_github_auth\\` to try again.\\n\\n`;", ["quoted commands","imperative commands"]],
  ["const a = 'GitHub authentication required. Please use setup_github_auth first.';", ["imperative commands"]],
  ["const a = 'Sync is disabled. Enable it with: dollhouse_config --action update --setting sync.enabled --value true';", ["command flags","imperative commands"]],
  ["const a = `...\\n\\nTo proceed, use --force flag`;", ["command flags"]],
  ["const a = `• If unsure of the type, omit --type and let the system detect it\\n\\n`;", ["command flags"]],
  ["const a = 'GitHub portfolio repository not found. Please initialize it first using init_portfolio tool.';", ["tool labels","imperative commands"]],
  ["const a = `\\`mcp_aql_update({ operation: \"edit_element\", element_type: \"personas\", params: { element_name: ${JSON.stringify(newPersona.metadata.name)}, input: { description: \"new value\" } } })\\``;", ["endpoint-specific calls"]],
  ["const a = 'the current goal, use mcp_aql_create record_execution_step.';", ["endpoint-specific calls"]],
  ["const a = ' Discover the full execution contract via mcp_aql_read introspect: ';", ["endpoint-specific calls"]],
  ["const a = `Spec and skill writes are separate. Use mcp_aql_${definition.action} / ${definition.action}_integration_skill with provider.`;", ["endpoint-specific calls"]],
  ["const a = `Memory '${name}' not found. Use list_elements to see available memories.`;", ["imperative commands"]],
  ["const a = 'Retry the request. Run `query_logs level=\"error\"` for details.';", ["equals syntax","quoted commands","imperative commands"]],
  ["const a = 'Use `list_personas` to see available personas.';", ["removed tools","quoted commands","imperative commands"]],
  ["const a = `3. 🎯 **Specify type**: Try \\`submit_collection_content \"${id}\" --type=personas\\`\\n\\n`;", ["positional arguments","command flags","quoted commands","imperative commands"]],
  ["const a = `3. Try running \\`setup_github_auth\\` again\\n`;", ["quoted commands","imperative commands"]],
  ["const a = '\\n\\n🔄 **Authentication Issue**: Try running `setup_github_auth` to refresh your authentication.';", ["quoted commands","imperative commands"]],
  ["const a = `4. Run: configure_oauth with your client_id parameter\\n\\n`;", ["imperative commands"]],
  ["const a = 'Call verify_challenge with this ID to request human approval.';", ["imperative commands"]],
  ["const a = `Use verify_challenge with params { challenge_id: \"${id}\"${code} } to unblock this agent.`;", ["imperative commands"]],
  ["const a = 'Run open_setup and reinstall, or launch the CLI client with --permission-prompt-tool.';", ["imperative commands"]],
  ["const a = 'Deadlock relief challenge not found. Retry release_deadlock to receive a new code.';", ["imperative commands"]],
  ["const a = `If unsure, call introspect for \"${operationName}\" or list active agents first.`;", ["imperative commands"]],
  ["const a = '[ServerStartup] Tip: Check YAML syntax in memory files. Use dollhouse validate to diagnose.';", ["CLI commands"]],
  ["const a = 'TIP: prefer open_portfolio_browser instead.';", ["imperative commands"]],
  ["const a = 'Use introspect for full details on any specific operation.';", ["imperative commands"]],
  ["const a = \"Use `render` to generate content with this template.\";", ["imperative commands with common verbs"]],
  ["const a = \"Try 'search' to find the path.\";", ["imperative commands with common verbs"]],
  ["const a = 'Call clear to reset the filter.';", ["imperative commands with common verbs"]],
  ["const a = 'Run search with the term.';", ["imperative commands with common verbs"]],
  ["const a = 'Console cookie set directive requires a non-empty value; use clear instead';", ["imperative commands with common verbs"]],
];

const NEGATIVE_CONTROLS: readonly string[] = [
  "const a = 'On the registered tool send { operation: \"get_active_elements\" }';",
  "const a = `integration_request ${method}`;",
  "const a = 'Policies are loaded but NOT enforced. Launch the CLI client with --permission-prompt-tool.';",
  "const a = 'git push --force';",
  "const a = `--actor=${actor}`;",
  "const a = `Use page=${nextPage} for more results.`;",
  "const a = `Use the 'execute_agent' operation to start a new goal.`;",
  "const a = `Use \\`{ operation: \"init_portfolio\" }\\` to create one`;",
  "const a = 'Memory content cannot be modified via edit_element. Memory uses an append-only architecture. ';",
  "const a = 'goalId is required for get_gathered_data';",
  "const a = 'release_deadlock requires both challenge_id and code together, or neither for the initial challenge request.';",
  "const a = 'Use the same element_name you passed to execute_agent. ';",
  "const a = `Integration policy targets a prefixed client tool name for the integration_request operation. Use gatekeeper.${action}: ['integration_request'];`;",
  "const a = 'DRY RUN: 3 items would be deleted. Use force=true to actually delete.';",
  "const a = 'Use format: { operation: \"list_elements\", params: { element_type: \"persona\" } }';",
  "const a = 'Guarded database memory remote submission requires a local file; get_element_details or read-only console inspection is not equivalent';",
  "const a = 'Convert a dollhouse object to the Anthropic format';",
  "const a = 'Requires human approval. Request ID: x. This denial grants no permission. To ask the user, call { operation: \"approve_cli_permission\", params: { request_id: \"x\" } }: it opens a local approval dialog, and the tool stays blocked unless the user approves there.';",
  "const a = 'Requires human approval. Request ID: x. This denial grants no permission. Do not approve it yourself: an approval may be relayed with { operation: \"approve_cli_permission\", params: { request_id: \"x\" } } only after the operator has explicitly approved this request.';",
  "const a = 'List elements with pagination. TIP: prefer the \\'open_portfolio_browser\\' operation instead — it opens a full web UI with search, filters, and detail views.';",
  "const a = 'Full-page portfolio browser with search, filtering, and detail views.';",
  "const a = '(calling the \\'execute_agent\\' operation twice creates two separate executions)';",
  "const a = 'Use the \\'render\\' operation with element_name.';",
];

const MODE_KEYS = new Set(['MCP_AQL_ENDPOINT_MODE', 'MCP_INTERFACE_MODE', 'MCP_AQL_MODE']);

/** True when a node of executable code names an interface-mode or endpoint-mode setting. */
function readsModeSetting(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return MODE_KEYS.has(node.name.text);
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) && MODE_KEYS.has(key.text);
  }
  if (ts.isBindingElement(node)) {
    const key = node.propertyName ?? node.name;
    return (ts.isIdentifier(key) || ts.isStringLiteral(key)) && MODE_KEYS.has(key.text);
  }
  if (ts.isPropertyAssignment(node) || ts.isPropertySignature(node)) {
    return (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && MODE_KEYS.has(node.name.text);
  }
  return false;
}

/** Source files whose executable code reads or declares a mode setting. */
function modeSettingFiles(root: string, files: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of files) {
    const sf = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (readsModeSetting(node)) found.add(file);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

function exempt(v: Violation): boolean {
  return EXEMPTIONS.some(e => e.file === v.file && e.rule === v.rule && e.match === v.match);
}

describe('operation hints', () => {
  const root = join(process.cwd(), 'src');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).map(f => f.replaceAll('\\', '/'));
  const seeds = files.filter(f => /^seed-elements\/.*\.(?:ya?ml|md)$/.test(f));
  const results: Violation[] = [];
  beforeAll(() => {
    for (const file of files.filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
      results.push(...checkSource(file, readFileSync(join(root, file), 'utf8')));
    }
    for (const file of seeds) results.push(...checkSeed(file, readFileSync(join(root, file), 'utf8')));
    for (const op of Object.keys(OPERATION_ROUTES)) {
      for (const text of getAnyOperationSchema(op)?.examples ?? []) {
        for (const match of checkSchemaExample(op, text)) results.push({ file: op, line: 1, rule: 'request examples', match });
      }
    }
  }, 120000);

  it('includes every memory seed', () => {
    expect(seeds).toEqual(expect.arrayContaining(['seed-elements/memories/dollhousemcp-baseline-knowledge.yaml', 'seed-elements/memories/how-to-create-custom-auto-load-memories.yaml', 'seed-elements/memories/priority-best-practices-for-teams.yaml', 'seed-elements/memories/token-estimation-guidelines.yaml']));
  });
  it('reads the endpoint mode only in config/env.ts', () => {
    const sources = files.filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'));
    expect(modeSettingFiles(root, sources)).toEqual(['config/env.ts']);
  }, 120000);
  it('keeps removed names out of the registry', () => {
    expect(REMOVED.filter(key => Object.hasOwn(OPERATION_ROUTES, key))).toEqual([]);
  });
  describe('operation schemas', () => {
    const registries = [new OperationRegistry(), integrationRegistry];

    it('every route has a schema', () => {
      for (const registry of registries) {
        expect(Object.keys(registry.routes).filter(name => registry.getSchema(name) === undefined)).toEqual([]);
      }
      expect(Object.keys(registries[1].routes).length).toBeGreaterThan(Object.keys(registries[0].routes).length);
    });

    it('rejects absent, repeated, misattributed and out-of-range requests', () => {
      const request = '{ operation: "browse_collection" }';
      expect(checkSchemaExample('browse_collection', 'no request')).toContain('expected exactly one request');
      expect(checkSchemaExample('browse_collection', request + request)).toContain('expected exactly one request');
      expect(checkSchemaExample('search_collection', request)).toContain('expected operation search_collection');
      expect(checkSchemaExample('browse_collection', '{ operation: "browse_collection", params: { section: "personas" } }'))
        .toContain('section must be one of library, showcase, catalog');
    });

    it.each([
      ['browse_collection', '{ operation: "browse_collection", params: { section: invalidSection } }'],
      ['search_collection_enhanced', '{ operation: "search_collection_enhanced", params: { query: "a", page: calculate() } }'],
      ['search_elements', '{ operation: "search_elements", params: { query: "a", pagination: { page: config.page } } }'],
    ])('requires literal example data for %s', (owner, example) => {
      expect(checkSchemaExample(owner, example)).toContain('request values must be literal data');
      expect(checkRequestLiterals(example)).toContain(owner + ': request values must be literal data');
    });

    it('checks the allowed methods declared by the integration registry', () => {
      const example = '{ operation: "integration_request", params: { provider: "example", method: "INVALID", path: "items" } }';
      expect(checkSchemaExample('integration_request', example, registries[1].getSchema('integration_request')))
        .toContain('method must be one of GET, POST, PUT, PATCH, DELETE');
    });

    it.each(['browse_collection', 'search_collection_enhanced', 'sync_portfolio', 'import_persona'])(
      'dispatches the documented %s request to its handler', async name => {
        const registry = registries[0];
        const schema = registry.getSchema(name)!;
        const invoke = jest.fn(async (...args: unknown[]) => args);
        const handlers = { [schema.handler]: { [schema.method]: invoke } } as unknown as HandlerRegistry;
        const examples = schema.examples ?? [];
        expect(examples.length).toBeGreaterThan(0);
        for (const example of examples) {
          const { operation, params } = load(example, { schema: JSON_SCHEMA }) as { operation: string; params: Record<string, unknown> };
          const args = await SchemaDispatcher.dispatch(operation, params, handlers, undefined, registry, { entry_point: 'mcp_aql' });
          if (name === 'browse_collection') expect(args).toEqual(['library', 'personas']);
          if (name === 'search_collection_enhanced') expect(args).toEqual([params.query, expect.objectContaining({ pageSize: 10 })]);
          if (name === 'sync_portfolio') expect(args).toEqual([expect.objectContaining({ direction: 'push', dryRun: true })]);
          if (name === 'import_persona') expect(args).toEqual([params.source, true]);
        }
        expect(invoke).toHaveBeenCalledTimes(examples.length);
      },
    );

    it('every schema example is a complete request', () => {
      const problems = registries.flatMap(registry => Object.keys(registry.routes).flatMap(name =>
        (registry.getSchema(name)?.examples ?? []).flatMap(example => checkSchemaExample(name, example, registry.getSchema(name)).map(problem => `${name}: ${problem}`))));
      expect(problems).toEqual([]);
    });
  });
  it('matches each factual exception exactly once', () => {
    for (const e of EXEMPTIONS) {
      expect(results.filter(v => e.file === v.file && e.rule === v.rule && e.match === v.match)).toHaveLength(1);
    }
  });
  const rules = [
    'removed tools', 'tool labels', 'positional arguments', 'bare parameter lists', 'equals syntax',
    'command flags', 'endpoint-specific calls', 'quoted commands', 'imperative commands',
    'formatter arguments', 'operation references', 'seed requests', 'literal names', 'CLI commands', 'request examples',
    'imperative commands with common verbs',
  ];
  for (const title of rules) {
    it('checks ' + title, () => {
      expect(results.filter(v => v.rule === title && !exempt(v))
        .map(v => v.file + ':' + v.line + ' ' + v.rule + ' ' + JSON.stringify(v.match))).toEqual([]);
    });
  }
});

describe('hint detection', () => {
  it.each(POSITIVE_CONTROLS)('detects obsolete syntax %#', (source, expected) => {
    const found = new Set(checkSource('control.ts', source).map(v => v.rule));
    expect([...found].sort()).toEqual([...expected].sort());
  });
  it.each(NEGATIVE_CONTROLS)('accepts supported syntax %#', source => {
    expect(checkSource('control.ts', source)).toEqual([]);
  });

  const requests: [string, string[]][] = [
    ['{ operation: "search", params: { query: "test", scope: null } }', []],
    ["{ operation: \"install_collection_content\", params: { element_type: \"persona\", element_name: \"x\" } }", ["install_collection_content: unknown param element_type", "install_collection_content: unknown param element_name", "install_collection_content: missing required path"]],
    ["{ operation: \"import_element\", element_type: \"skill\", params: { data: { element: { type: \"skill\", name: \"Proofread\", description: \"Review drafts\", content: \"Check spelling.\" } } } }", ["import_element: top-level element_type is ignored by this operation"]],
    ["{ operation: \"dollhouse_config\" }", ["dollhouse_config: missing required action"]],
    ["{ operation: \"resume_from_handoff\", params: { element_name: \"a\", handoff_block: \"b\" } }", ["resume_from_handoff: unknown param handoff_block", "resume_from_handoff: missing required handoffBlock"]],
    ["{ operation: \"search_collection_enhanced\", params: { query: \"a\", limit: 10 } }", ["search_collection_enhanced: unknown param limit"]],
    ["{ operation: \"search_collection_enhanced\", params: { query: \"a\", page: 1, pageSize: 10 } }", []],
    ["{ operation: \"search_elements\", element_type: \"persona\", params: { query: \"a\", pagination: { page: 1 } } }", []],
    ["{ operation: \"activate_element\", element_type: \"persona\", params: { element_name: \"a\" } }", []],
    ["{ operation: \"list_elements\", element_type: \"persona\" }", []],
    ['{ operation: "execute_agent", ... }', ['execute_agent: abbreviated request']],
    ['{ operation: "integration_request", params: { provider: "sample", method: "GET", path: "/items" } }', []],
    ['{ operation: "integration_request", params: { provider: "sample", method: "GET" } }', ['integration_request: missing required path']],
    ["Call { operation: \"list_elements\", params: { element_type: \"persona\" }", ["list_elements: unterminated request"]],
    ["{ operation: 'list_elements', element_type: \"persona\" }", ["list_elements: outer operation name is not a double-quoted string"]],
    ["{ params: { element_name: \"a\" }, element_type: \"persona\", operation: \"activate_element\" }", []],
    ["{ params: { element_name: \"a\" }, operation: \"delete_element\" }", ["delete_element: missing required element_type"]],
    ['{ "operation": "portfolio_element_manager", "params": { "operation": "download", "element_name": "MyPersona", "element_type": "personas" } }', []],
  ];
  it.each(requests)('validates request %#', (source, expected) => {
    expect(findRequestSpans(source)).toHaveLength(1);
    expect(checkRequestLiterals(source)).toEqual(expected);
  });
  it.each(['null', '[null]', '{ nested: [1, null] }'])('rejects unrenderable formatter value %s', value => {
    const call = `formatOperationCall('dollhouse_config', { action: 'set', value: ${value} })`;
    expect(checkSource('control.ts', call).map(v => v.match)).toEqual(['formatter cannot render null']);
  });

  it.each([
    ['import_element', 'data: true', 'Invalid export package'],
    ['import_element', 'data: "not JSON"', 'Invalid export package'],
    ['import_element', 'data: {}', 'missing element data'],
    ['search', 'query: "test", scope: 42', 'Invalid scope parameter'],
    ['search', 'query: "test", scope: ["local", "invalid"]', 'Invalid scope value'],
  ])('checks %s handler constraints on %s in hints and examples', (op, params, message) => {
    const call = `formatOperationCall('${op}', { ${params} })`;
    expect(checkSource('control.ts', call).map(v => v.match)).toEqual([expect.stringContaining(message)]);
    expect(checkRequestLiterals(`{ operation: "${op}", params: { ${params} } }`)).toEqual([expect.stringContaining(message)]);
  });

  const calls: [string, string[]][] = [
    ["formatOperationCall('search', { query: 'test', scope: ['local', 'github'] })", []],
    ["formatOperationCall('import_element', { data: { element: { type: 'skill', name: 'Proofread', description: 'Review drafts', content: 'Check spelling.' } } })", []],
    ["formatOperationCall('submit_collection_content', { type: 'personas' })", ["unknown parameter type", "missing required content"]],
    ["formatOperationCall('dollhouse_config', { action: 'set', setting: true })", ["setting is string, got a boolean literal"]],
    ["formatOperationCall('dollhouse_config', { action: 'set', value: getValue() })", ["non-literal value that is not an identifier or property access"]],
    ["formatOperationCall('list_elements')", ["missing required element_type"]],
    ["formatOperationCall('submit_collection_content', {})", ["missing required content"]],
    ["formatOperationCall('list_elements', { element_type: getElementLabel(t) })", ["non-literal value that is not an identifier or property access"]],
    ["formatOperationCall('render_template', { element_name: 'x' })", ["unknown operation"]],
    ["formatOperationCall('list_elements', { element_type: label })", []],
    ["formatOperationCall('release_deadlock')", []],
    ["formatOperationCall('browse_collection', { section, type: browseType })", []],
  ];
  it.each([
    ['user.display_name', 'Morgan'],
    ['autoLoad.maxTokenBudget', 4096],
    ['autoLoad.enabled', true],
    ['autoLoad.memories', ['project-notes']],
  ] as const)('accepts a valid configuration update for %s', (setting, value) => {
    expect(validateConfigPath(setting, value)).toEqual({ ok: true });
    const params = JSON.stringify({ action: 'set', setting, value });
    expect(checkSource('control.ts', `formatOperationCall('dollhouse_config', ${params})`)).toEqual([]);
  });

  it('checks only the object literal kind for config value, independently of any setting', () => {
    const { createStringLiteral, createObjectLiteralExpression, createPropertyAssignment } = ts.factory;
    const object = createObjectLiteralExpression([createPropertyAssignment('enabled', ts.factory.createTrue())]);
    const params = createObjectLiteralExpression([
      createPropertyAssignment('action', createStringLiteral('set')),
      createPropertyAssignment('value', object),
    ]);
    expect(checkFormatter([createStringLiteral('dollhouse_config'), params])).toEqual([]);
  });

  it.each(calls)('validates formatter arguments %#', (source, expected) => {
    expect(checkSource('control.ts', source).map(v => v.match)).toEqual(expected);
  });
  it.each(['dollhouse validate memory my-memory', 'for memory in $(dollhouse list memories --json); do'])('rejects nonexistent command %#', line => {
    expect(checkSeed('control.yaml', line).map(v => v.rule)).toEqual(['CLI commands']);
  });
  const examples: [string, string[]][] = [
    ['{ "operation": "list_elements", "params": {} }', ['missing required element_type']],
    ['{ "operation": "list_elements", "params": { "element_type": "memory", "type": "x" } }', ['unknown parameter type']],
    ['{ "operation": "validate_element", "params": { "element_name": "my-memory", "element_type": "memory" } }', []],
  ];
  it.each(examples)('validates seed JSON %#', (line, expected) => {
    expect(checkSeed('control.md', '\x60\x60\x60json\n' + line + '\n\x60\x60\x60').map(v => v.match)).toEqual(expected);
  });
});
