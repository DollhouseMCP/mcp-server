import { matchesPattern } from '../../../utils/patternMatcher.js';
import { normalizeArgumentsUnicode } from '../../../security/validators/normalizeArgumentsUnicode.js';
import { isBatchRequest, parseOperationEnvelope, type OperationInput } from '../types.js';
import { getDollhouseMcpServerNames } from '../../../config/mcpServerNames.js';
import type { ElementGatekeeperPolicy } from '../GatekeeperTypes.js';
import { integrationEndpoint, isIntegrationPolicyOperation } from '../IntegrationManagementOperations.js';
import { getRoute, resolveOperationName } from '../OperationRouter.js';

export const retiredTools: Readonly<Record<string, readonly string[]>> = Object.freeze({
  setup_github_auth: ['setup_github_auth'],
  check_github_auth: ['check_github_auth'],
  clear_github_auth: ['clear_github_auth'],
  configure_oauth: ['configure_oauth'],
  oauth_helper_status: ['oauth_helper_status'],
  get_build_info: ['get_build_info'],
  browse_collection: ['browse_collection'],
  search_collection: ['search_collection'],
  search_collection_enhanced: ['search_collection_enhanced'],
  get_collection_content: ['get_collection_content'],
  install_collection_content: ['install_collection_content'],
  submit_collection_content: ['submit_collection_content'],
  get_collection_cache_health: ['get_collection_cache_health'],
  dollhouse_config: ['dollhouse_config'],
  portfolio_element_manager: ['portfolio_element_manager'],
  list_elements: ['list_elements'],
  activate_element: ['activate_element'],
  get_active_elements: ['get_active_elements'],
  deactivate_element: ['deactivate_element'],
  get_element_details: ['get_element_details', 'get_element'],
  reload_elements: [],
  render_template: ['render'],
  execute_agent: ['execute_agent'],
  create_element: ['create_element'],
  edit_element: ['edit_element'],
  validate_element: ['validate_element'],
  delete_element: ['delete_element'],
  record_agent_step: ['record_execution_step'],
  complete_agent_goal: ['complete_execution'],
  get_agent_state: ['get_execution_state'],
  continue_agent_execution: ['continue_execution'],
  find_similar_elements: ['find_similar_elements'],
  get_element_relationships: ['get_element_relationships'],
  search_by_verb: ['search_by_verb'],
  get_relationship_stats: ['get_relationship_stats'],
  import_persona: ['import_persona'],
  portfolio_status: ['portfolio_status'],
  init_portfolio: ['init_portfolio'],
  portfolio_config: ['portfolio_config'],
  sync_portfolio: ['sync_portfolio'],
  search_portfolio: ['search_portfolio'],
  search_all: ['search_all', 'search'],
  integration_request: ['integration_request'],
  list_operations: ['list_integration_operations'],
  describe_operation: ['describe_integration_operation'],
  ingest_openapi_spec: ['create_integration_spec', 'update_integration_spec', 'create_integration_skill', 'update_integration_skill'],
  regenerate_integration_skill: ['create_integration_skill', 'update_integration_skill'],
});

type Restrictions = ElementGatekeeperPolicy['externalRestrictions'];
const fields = ['denyPatterns', 'confirmPatterns', 'allowPatterns'] as const;

function routeEndpoint(operation: string) {
  const integration = isIntegrationPolicyOperation(operation) || ['list_integration_operations', 'describe_integration_operation'].includes(operation);
  const endpoint = integration ? integrationEndpoint(operation) : getRoute(operation)?.endpoint;
  return endpoint && 'mcp_aql_' + endpoint.toLowerCase();
}

function endpointFor(operation: string) {
  const endpoint = routeEndpoint(operation);
  if (!endpoint) throw new Error('Missing successor route for ' + operation);
  return endpoint;
}

const inventory = Object.entries(retiredTools).map(([name, operations]) => ({
  name, operations, endpoints: [...new Set(operations.map(endpointFor))],
}));

const endpointSuffix = /mcp_aql(?:_read|_create|_update|_delete|_execute)?$/iu;
function serverKey(prefix: string) {
  if (!prefix) return '';
  if (!prefix.startsWith('mcp_') || !prefix.endsWith('_')) return undefined;
  const double = prefix.startsWith('mcp__') && prefix.endsWith('__');
  return (double ? prefix.slice(5, -2) : prefix.slice(4, -1)) || undefined;
}

function serverPrefixes(key: string) {
  return ['mcp__' + key + '__', 'mcp_' + key + '_'];
}

function configuredKeys() {
  return getDollhouseMcpServerNames().map(alias => alias.toLowerCase());
}

function explicitServer(pattern: string, name: string) {
  if (pattern === name) return name === 'integration_request' ? undefined : '';
  if (!pattern.endsWith(name)) return undefined;
  const prefix = pattern.slice(0, -name.length);
  return serverKey(prefix);
}

function wildcardKey(key: string) {
  return /^[*?]+$/u.test(key);
}

function explicitlyNames(pattern: string, name: string, keys: string[]) {
  const key = explicitServer(pattern, name);
  return key === '' || (key !== undefined && wildcardKey(key)) ||
    keys.some(alias => serverPrefixes(alias).some(prefix => pattern === prefix + name));
}

export function receivedEndpoint(tool: string) {
  const match = endpointSuffix.exec(tool);
  if (!match) return undefined;
  const prefix = tool.slice(0, match.index);
  if (serverKey(prefix.toLowerCase()) === undefined) return undefined;
  return { prefix, endpoint: match[0].toLowerCase() };
}

export function retiredCandidates(tool: string) {
  const received = receivedEndpoint(tool);
  if (!received) return undefined;
  const { prefix, endpoint } = received;
  const rows = inventory.filter(row => row.endpoints.length && (endpoint === 'mcp_aql' || row.endpoints.includes(endpoint)));
  return { endpoint, rows, names: rows.map(row => prefix + row.name) };
}

type Candidates = NonNullable<ReturnType<typeof retiredCandidates>>;

function batchOperations(items: unknown[], endpoint: string) {
  const calls: OperationInput[] = [];
  for (const item of items) {
    const { parsed } = parseOperationEnvelope(item);
    if (!parsed || routeEndpoint(parsed.operation) !== endpoint) return undefined;
    calls.push(parsed);
  }
  return calls.length ? calls : undefined;
}

export function effectiveRequest(input: Record<string, unknown>, endpoint: string) {
  const normalized = normalizeArgumentsUnicode(input);
  if (endpoint !== 'mcp_aql' && isBatchRequest(normalized)) {
    return { operations: batchOperations(normalized.operations, endpoint) };
  }
  const { parsed } = parseOperationEnvelope(normalized);
  if (!parsed) return undefined;
  const routed = routeEndpoint(parsed.operation);
  if (!routed || (endpoint !== 'mcp_aql' && routed !== endpoint)) return undefined;
  if (isBatchRequest(parsed)) return { operations: batchOperations(parsed.operations, routed) };
  // A malformed batch can fall through to single dispatch. Only the risk
  // classifier needs to distinguish that from an unambiguous single read.
  const hasBatchField = Object.hasOwn(normalized as object, 'operations');
  return { operations: [parsed], standalone: parsed, hasBatchField };
}

/** Unknown or rejected envelopes retain every possible successor on the received endpoint. */
export function retiredRequest(candidates: Candidates, input: Record<string, unknown>): {
  names: string[]; standalone?: OperationInput;
} {
  const request = effectiveRequest(input, candidates.endpoint);
  if (!request?.operations) return { names: candidates.names };
  const operations = new Set(request.operations.map(call => resolveOperationName(call.operation)));
  const names = candidates.names.filter((_, index) =>
    candidates.rows[index].operations.some(operation => operations.has(operation)));
  return { names, standalone: request.standalone };
}

// Consume a fixed piece of a possible historical tool name. States are glob
// positions. A star can either consume the next character or match nothing.
function advance(pattern: string, states: Set<number>, text: string) {
  for (const char of text) {
    const next = new Set<number>();
    for (const i of states) {
      if (pattern[i] === '*') {
        states.add(i + 1);
        next.add(i);
      } else if (pattern[i] === '?' || pattern[i] === char) next.add(i + 1);
    }
    states = next;
    if (!states.size) break;
  }
  return states;
}

function matchesGlob(text: string, pattern: string, states = new Set([0])) {
  const ends = advance(pattern, states, text);
  for (const i of ends) if (pattern[i] === '*') ends.add(i + 1);
  return ends.has(pattern.length);
}

function intersectsServer(pattern: string, name: string, separator: string) {
  const starts = advance(pattern, new Set([0]), 'mcp' + separator);
  // An unknown nonempty server can consume any nonempty substring of the
  // pattern, including part of a star that also consumes the separator.
  let first = pattern.length;
  for (const i of starts) first = Math.min(first, pattern[i] === '*' ? i : i + 1);
  const states = new Set<number>();
  for (let j = first; j < pattern.length; j++) states.add(j);
  return matchesGlob(separator + name, pattern, states);
}

// Only a literal double-underscore prefix fixes the end of the server key.
function literalServer(pattern: string) {
  if (!pattern.startsWith('mcp__')) return undefined;
  const end = pattern.indexOf('__', 5);
  if (end <= 5) return undefined;
  const key = pattern.slice(5, end);
  if (/[*?]/u.test(key)) return undefined;
  // No retired name begins with an underscore. A longer run can include the end of the key.
  let start = end + 2;
  while (pattern[start] === '_') start++;
  return { key, extendedKey: key + pattern.slice(end + 2, start), tool: pattern.slice(start) };
}

function affected(pattern: string, keys: string[]) {
  const exact = inventory.filter(row => explicitlyNames(pattern, row.name, keys));
  if (exact.length) return { explicit: true, rows: exact };

  const server = literalServer(pattern);
  if (server) {
    if (server.tool.startsWith('mcp_aql')) return undefined;
    const matches = inventory.filter(row => matchesGlob(row.name, server.tool));
    if (!matches.length) return undefined;
    const known = keys.includes(server.key) || keys.includes(server.extendedKey);
    return { explicit: false, rows: known ? matches : [] };
  }

  const intersects = inventory.some(({ name }) => matchesGlob(name, pattern)
    || intersectsServer(pattern, name, '__') || intersectsServer(pattern, name, '_'));
  return intersects ? { explicit: false, rows: [] } : undefined;
}

function replacement(row: typeof inventory[number], host: boolean) {
  if (!row.operations.length) return row.name + ' was removed without a successor. This rule cannot protect it. Remove this rule and review list_elements and get_element.';
  const next = row.operations.map(op => op + ' via ' + endpointFor(op)).join(', ');
  const advice = row.name + ' → ' + next + ' (single endpoint mcp_aql).';
  if (host) return advice;
  if (row.name === 'get_agent_state') return advice + ' Essential get_execution_state bypasses hook restrictions. This rule cannot protect it.';
  if (row.name === 'get_active_elements') return advice + ' Essential active summaries bypass hook restrictions. This rule cannot protect them.';
  if (row.name === 'deactivate_element') return advice + ' A carried rule cannot prevent standalone removal of its own element or its activating ensemble.';
  return advice;
}

function rulePatterns(restrictions: Restrictions, field: typeof fields[number]): string[] {
  const values = restrictions?.[field];
  return Array.isArray(values) ? values.filter(value => typeof value === 'string') : [];
}

export function storedPolicyGuidance(metadata: unknown) {
  return restrictionSummary((metadata as { gatekeeper?: ElementGatekeeperPolicy } | undefined)?.gatekeeper?.externalRestrictions);
}

function ruleAdvice(pattern: string, allow: boolean, host: boolean, explicit: boolean, rows: typeof inventory) {
  if (host) return explicit
    ? 'This host rule no longer matches anything and must be rewritten.'
    : 'Rewrite the host rule for retired names. Other wildcard matches may still apply.';
  if (allow) return 'No allow is transferred. Review every operation before allowing an endpoint.';
  const action = 'The hook checks the old name with the exact server prefix received for each operation.';
  const matches = (prefix: string) => rows.some(row => matchesPattern(prefix + row.name, pattern));
  const keys = configuredKeys();
  if (keys.some(key => matches('mcp__' + key + '__'))) return action;
  const bare = matches('');
  const single = keys.some(key => matches('mcp_' + key + '_'));
  if (bare === single) return action;
  return action + (single ? ' This applies only when the client uses single underscores.'
    : ' This applies only when the client calls tools without a server prefix.');
}

export function retiredNotices(restrictions: Restrictions, host = false) {
  return fields.flatMap(field => rulePatterns(restrictions, field).flatMap(pattern => {
    const lower = pattern.toLowerCase();
    if (lower === 'integration_request') return [];
    const notice = affected(lower, configuredKeys());
    if (!notice) return [];
    const { explicit, rows } = notice;
    if (!rows.length) {
      return [{ field, explicit: false, message: field + ' "' + pattern +
        '" may match retired per-tool names if this server is a DollhouseMCP instance. Those names no longer exist.' }];
    }
    const action = ruleAdvice(lower, field === 'allowPatterns', host, explicit, rows);
    return [{ field, explicit,
      message: field + ' "' + pattern + '" matches retired tools. ' + action + ' ' + rows.map(row => replacement(row, host)).join(' ') }];
  }));
}

export function restrictionSummary(restrictions: Restrictions) {
  return retiredNotices(restrictions).map(notice => notice.message);
}
