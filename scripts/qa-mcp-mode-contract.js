/**
 * Shared black-box QA contract for the MCP-AQL tool interface. The removed
 * one-tool-per-operation names must be absent and must be refused.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const REMOVED_DISCRETE_TOOLS = Object.freeze([
  'import_persona',
  'list_elements',
  'activate_element',
  'get_active_elements',
  'deactivate_element',
  'get_element_details',
  'reload_elements',
  'render_template',
  'execute_agent',
  'create_element',
  'edit_element',
  'validate_element',
  'delete_element',
  'record_agent_step',
  'complete_agent_goal',
  'get_agent_state',
  'continue_agent_execution',
  'browse_collection',
  'search_collection',
  'search_collection_enhanced',
  'get_collection_content',
  'install_collection_content',
  'submit_collection_content',
  'get_collection_cache_health',
  'portfolio_status',
  'init_portfolio',
  'portfolio_config',
  'sync_portfolio',
  'search_portfolio',
  'search_all',
  'setup_github_auth',
  'check_github_auth',
  'clear_github_auth',
  'configure_oauth',
  'oauth_helper_status',
  'dollhouse_config',
  'portfolio_element_manager',
  'find_similar_elements',
  'get_element_relationships',
  'search_by_verb',
  'get_relationship_stats',
  'get_build_info',
  'integration_request',
  'list_operations',
  'describe_operation',
  'ingest_openapi_spec',
  'regenerate_integration_skill',
]);

export const MCP_AQL_CRUDE_TOOLS = Object.freeze([
  'mcp_aql_create',
  'mcp_aql_read',
  'mcp_aql_update',
  'mcp_aql_delete',
  'mcp_aql_execute',
]);

const REFUSED_CALLS = Object.freeze([
  Object.freeze({ label: 'removed list_elements tool', tool: 'list_elements', arguments: Object.freeze({ element_type: 'persona' }) }),
  Object.freeze({ label: 'removed get_build_info tool', tool: 'get_build_info', arguments: Object.freeze({}) }),
  Object.freeze({ label: 'removed execute_agent tool', tool: 'execute_agent', arguments: Object.freeze({ element_name: 'qa-agent', parameters: Object.freeze({}) }) }),
  Object.freeze({ label: 'removed integration_request tool', tool: 'integration_request', arguments: Object.freeze({ provider: 'qa', method: 'GET', path: '/' }) }),
]);

// These configurations must exit before a client can list any tools.
export const REFUSED_INTERFACE_SETTINGS = Object.freeze([
  Object.freeze({ MCP_INTERFACE_MODE: 'discrete' }),
  Object.freeze({ MCP_AQL_MODE: 'discrete' }),
]);

export function refusedBeforeStartup(code, stdout, stderr) {
  return code === 1 && stdout === '' && stderr.includes('docs/guides/migration-from-legacy-tools.md')
    && !stderr.includes('DOLLHOUSEMCP_READY') && !stderr.includes('Streamable HTTP server listening');
}

export const QA_MODE_CONTRACTS = Object.freeze([
  Object.freeze({
    id: 'mcpaql-crude',
    label: 'MCP-AQL CRUDE endpoints',
    environment: Object.freeze({
      MCP_AQL_ENDPOINT_MODE: 'crude',
    }),
    requiredTools: MCP_AQL_CRUDE_TOOLS,
    forbiddenTools: Object.freeze([...REMOVED_DISCRETE_TOOLS, 'mcp_aql']),
    exactTools: false,
    calls: Object.freeze([
      Object.freeze({
        label: 'read build information',
        tool: 'mcp_aql_read',
        arguments: Object.freeze({ operation: 'get_build_info' }),
      }),
      Object.freeze({
        label: 'introspect operations',
        tool: 'mcp_aql_read',
        arguments: Object.freeze({ operation: 'introspect' }),
      }),
    ]),
    refusals: REFUSED_CALLS,
  }),
  Object.freeze({
    id: 'mcpaql-single',
    label: 'MCP-AQL unified endpoint',
    environment: Object.freeze({
      MCP_AQL_ENDPOINT_MODE: 'single',
    }),
    requiredTools: Object.freeze(['mcp_aql']),
    forbiddenTools: Object.freeze([...REMOVED_DISCRETE_TOOLS, ...MCP_AQL_CRUDE_TOOLS]),
    exactTools: false,
    calls: Object.freeze([
      Object.freeze({
        label: 'read build information',
        tool: 'mcp_aql',
        arguments: Object.freeze({ operation: 'get_build_info' }),
      }),
      Object.freeze({
        label: 'introspect operations',
        tool: 'mcp_aql',
        arguments: Object.freeze({ operation: 'introspect' }),
      }),
    ]),
    refusals: REFUSED_CALLS,
  }),
  Object.freeze({
    id: 'stale-interface-setting',
    label: 'Explicit MCP-AQL remains available',
    environment: Object.freeze({
      MCP_INTERFACE_MODE: 'mcpaql',
      MCP_AQL_MODE: 'invalid',
      MCP_AQL_ENDPOINT_MODE: 'crude',
    }),
    requiredTools: MCP_AQL_CRUDE_TOOLS,
    forbiddenTools: Object.freeze([...REMOVED_DISCRETE_TOOLS, 'mcp_aql']),
    exactTools: true,
    calls: Object.freeze([
      Object.freeze({
        label: 'read build information',
        tool: 'mcp_aql_read',
        arguments: Object.freeze({ operation: 'get_build_info' }),
      }),
    ]),
    refusals: REFUSED_CALLS,
  }),
]);

const PORTFOLIO_ELEMENT_DIRECTORIES = Object.freeze([
  'personas',
  'skills',
  'templates',
  'agents',
  'memories',
  'ensembles',
]);

const SENSITIVE_ENVIRONMENT_OVERRIDES = Object.freeze({
  GITHUB_TOKEN: '',
  GITHUB_TEST_TOKEN: '',
  TEST_GITHUB_TOKEN: '',
  GH_TOKEN: '',
  DOLLHOUSE_DATABASE_URL: '',
  DOLLHOUSE_DATABASE_ADMIN_URL: '',
  DOLLHOUSE_MASTER_ENCRYPTION_KEY: '',
  DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEY: '',
  DOLLHOUSE_WEB_CONSOLE_PROTECTED_CORRELATION_HMAC_KEY: '',
});

const REMOVED_MODE_KEYS = new Set(['MCP_INTERFACE_MODE', 'MCP_AQL_MODE']);

/**
 * Build a string-only child-process environment with QA safety overrides.
 */
export function buildQaChildEnvironment(modeEnvironment, directoryEnvironment) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !REMOVED_MODE_KEYS.has(key)),
  );

  return {
    ...inherited,
    ...SENSITIVE_ENVIRONMENT_OVERRIDES,
    NODE_ENV: 'test',
    TEST_MODE: 'true',
    DOLLHOUSE_TRANSPORT: 'stdio',
    DOLLHOUSE_STORAGE_BACKEND: 'file',
    DOLLHOUSE_AUTH_STORAGE_BACKEND: 'filesystem',
    DOLLHOUSE_ACTIVATION_PERSISTENCE: 'false',
    DOLLHOUSE_SHARED_POOL_ENABLED: 'false',
    DOLLHOUSE_WEB_CONSOLE: 'false',
    DOLLHOUSE_HTTP_WEB_CONSOLE: 'false',
    DOLLHOUSE_PERMISSION_SERVER: 'false',
    ...directoryEnvironment,
    ...modeEnvironment,
  };
}

/**
 * Create a disposable filesystem layout so QA never reads or writes a user's
 * real DollhouseMCP portfolio, credentials, cache, state, or logs.
 */
export async function createIsolatedQaEnvironment(contract, runnerName) {
  const root = await mkdtemp(path.join(os.tmpdir(), `dollhouse-${runnerName}-${contract.id}-`));
  const directories = {
    home: path.join(root, 'home'),
    portfolio: path.join(root, 'portfolio'),
    cache: path.join(root, 'cache'),
    state: path.join(root, 'state'),
    run: path.join(root, 'run'),
    logs: path.join(root, 'logs'),
    shared: path.join(root, 'shared'),
    provenance: path.join(root, 'provenance'),
  };

  await Promise.all([
    ...Object.values(directories).map((directory) => mkdir(directory, { recursive: true })),
    ...PORTFOLIO_ELEMENT_DIRECTORIES.map((directory) =>
      mkdir(path.join(directories.portfolio, directory), { recursive: true })),
  ]);

  const directoryEnvironment = {
    DOLLHOUSE_HOME_DIR: directories.home,
    DOLLHOUSE_PORTFOLIO_DIR: directories.portfolio,
    DOLLHOUSE_CACHE_DIR: directories.cache,
    DOLLHOUSE_STATE_DIR: directories.state,
    DOLLHOUSE_RUN_DIR: directories.run,
    DOLLHOUSE_LOG_DIR: directories.logs,
    DOLLHOUSE_SHARED_POOL_DIR: directories.shared,
    DOLLHOUSE_SHARED_PROVENANCE_DIR: directories.provenance,
    DOLLHOUSE_SESSION_ID: `qa-${runnerName}-${contract.id}`,
  };

  return {
    root,
    environment: buildQaChildEnvironment(contract.environment, directoryEnvironment),
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

/**
 * Validate the advertised tool surface without making the total-count check
 * brittle when optional integration tools are added.
 */
export function validateToolSurface(contract, tools) {
  if (!Array.isArray(tools)) {
    return { success: false, names: [], errors: ['tools/list did not return a tools array'] };
  }

  const names = tools.map((tool) => tool?.name).filter((name) => typeof name === 'string');
  const nameSet = new Set(names);
  const errors = [];
  const duplicateNames = names.filter((name, index) => names.indexOf(name) !== index);
  const missingTools = contract.requiredTools.filter((name) => !nameSet.has(name));
  const forbiddenTools = contract.forbiddenTools.filter((name) => nameSet.has(name));
  const malformedTools = tools.filter((tool) =>
    typeof tool?.name !== 'string' || tool?.inputSchema?.type !== 'object');

  if (duplicateNames.length > 0) {
    errors.push(`duplicate tool names: ${[...new Set(duplicateNames)].join(', ')}`);
  }
  if (missingTools.length > 0) {
    errors.push(`missing required tools: ${missingTools.join(', ')}`);
  }
  if (forbiddenTools.length > 0) {
    errors.push(`tools from the wrong interface mode are present: ${forbiddenTools.join(', ')}`);
  }
  if (malformedTools.length > 0) {
    errors.push(`${malformedTools.length} tool definition(s) lack a name or object input schema`);
  }
  if (contract.exactTools) {
    const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
    const required = [...contract.requiredTools].sort((a, b) => a.localeCompare(b));
    if (sortedNames.join('\n') !== required.join('\n')) {
      errors.push(`tools/list returned ${sortedNames.join(', ')}; expected exactly ${required.join(', ')}`);
    }
  }

  return { success: errors.length === 0, names, errors };
}

function parseJsonTextContent(result) {
  const textContent = result.content?.find((entry) =>
    entry?.type === 'text' && typeof entry.text === 'string');
  if (!textContent) return null;
  try {
    return JSON.parse(textContent.text);
  } catch {
    return null;
  }
}

/**
 * Treat transport-level errors and MCP-AQL operation failures as failures.
 */
export function validateToolCallResult(result) {
  if (!result || typeof result !== 'object') {
    return { success: false, error: 'tools/call returned no result object' };
  }
  if (result.isError === true) {
    return { success: false, error: 'tools/call returned isError=true' };
  }
  if (!Array.isArray(result.content) || result.content.length === 0) {
    return { success: false, error: 'tools/call returned no content' };
  }

  const parsed = parseJsonTextContent(result);
  if (parsed?.success === false) {
    return { success: false, error: parsed.error || 'operation returned success=false' };
  }
  if (parsed?.ok === false) {
    return { success: false, error: parsed.error?.message || parsed.error || 'operation returned ok=false' };
  }
  if (parsed?.data?.isError === true) {
    return { success: false, error: parsed.data.error || 'operation data returned isError=true' };
  }

  return { success: true, error: null };
}

export async function withTimeout(promise, timeoutMs, label) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

const escapeRegExp = (value) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

export function refusalMessagePattern(tool) {
  return new RegExp(`^(?:MCP error -32601: )+Unknown tool: ${escapeRegExp(tool)}$`, 'u');
}

export function inspectorRefusalLinePattern(tool) {
  return new RegExp(`^Failed to call tool ${escapeRegExp(tool)}: (?:MCP error -32601: )+Unknown tool: ${escapeRegExp(tool)}$`, 'u');
}

/**
 * outcome is one of:
 *   { kind: 'resolved', result }                                   SDK call returned
 *   { kind: 'rejected', error }                                    SDK call threw
 *   { kind: 'process', exitCode, signal, timedOut, stdout, stderr } Inspector process finished
 *   { kind: 'launch-error', error }                                Inspector could not start
 */
export function validateExpectedRefusal(call, outcome) {
  if (outcome.kind === 'rejected') {
    const { code, message } = outcome.error ?? {};
    if (code === -32601 && typeof message === 'string' && refusalMessagePattern(call.tool).test(message)) return { success: true, error: null };
    return { success: false, error: `expected -32601 Unknown tool: ${call.tool}; got ${code}: ${message}` };
  }
  if (outcome.kind === 'process') {
    if (outcome.timedOut) return { success: false, error: 'Inspector timed out' };
    if (outcome.signal !== null) return { success: false, error: `Inspector killed by ${outcome.signal}` };
    if (outcome.exitCode !== 1) return { success: false, error: `Inspector exit code ${outcome.exitCode}, expected 1` };
    const lines = outcome.stderr.split(/\r?\n/u);
    const pattern = inspectorRefusalLinePattern(call.tool);
    const matching = lines.filter((line) => pattern.test(line));
    const failureLines = lines.filter((line) => line.startsWith('Failed to call tool '));
    if (matching.length === 1 && failureLines.length === 1) return { success: true, error: null };
    return { success: false, error: `expected exactly one refusal line for ${call.tool}; found ${matching.length} matching of ${failureLines.length}` };
  }
  if (outcome.kind === 'resolved') return { success: false, error: `${call.tool} was not refused` };
  return { success: false, error: `launcher failed: ${outcome.error?.message ?? outcome.error}` };
}

/**
 * Visit each item in order, starting the next visit only after the previous
 * one settles. A rejection stops the walk and rejects the returned promise.
 * Recursion keeps the visits sequential without an await inside a loop.
 */
export function forEachSequentially(items, visit) {
  const visitFrom = async (index) => {
    if (index >= items.length) return;
    await visit(items[index]);
    await visitFrom(index + 1);
  };
  return visitFrom(0);
}

export function timestampForFilename(date = new Date()) {
  return date.toISOString().replaceAll(/[:.]/g, '-');
}
