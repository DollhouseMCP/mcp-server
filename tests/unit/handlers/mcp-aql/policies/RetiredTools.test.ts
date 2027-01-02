import { getRoute } from '../../../../../src/handlers/mcp-aql/OperationRouter.js';
import { integrationEndpoint } from '../../../../../src/handlers/mcp-aql/IntegrationManagementOperations.js';
import { assertSnapshotRecovery } from '../../../../../src/handlers/mcp-aql/policies/ActivationRecovery.js';
import { SecurityMonitor } from '../../../../../src/security/securityMonitor.js';
import { UnicodeValidator } from '../../../../../src/security/validators/unicodeValidator.js';
import { env } from '../../../../../src/config/env.js';
import { evaluateConnectionHookPolicy } from '../../../../../src/utils/permissionHookEvaluation.js';
import { StaticAuditHmacKeyResolver } from '../../../../../src/security/auditHmacKey.js';
import { expect, it, jest } from '@jest/globals';
import { REMOVED_DISCRETE_TOOLS } from '../../../../../scripts/qa-mcp-mode-contract.js';
import { retiredTools, restrictionSummary } from '../../../../../src/handlers/mcp-aql/policies/RetiredTools.js';
import { evaluateHostedHookPolicy } from '../../../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { decidePermission } from '../../../../../src/handlers/mcp-aql/evaluatePermission.js';
import { classifyTool, evaluateCliToolPolicy } from '../../../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import { getGatekeeperAuthoringIssues, type ActiveElement } from '../../../../../src/handlers/mcp-aql/policies/ElementPolicies.js';
import { MCPAQLHandler, type HandlerRegistry } from '../../../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { UnifiedEndpoint } from '../../../../../src/handlers/mcp-aql/UnifiedEndpoint.js';
import { Gatekeeper } from '../../../../../src/handlers/mcp-aql/Gatekeeper.js';
import type { ElementGatekeeperPolicy } from '../../../../../src/handlers/mcp-aql/GatekeeperTypes.js';

function guard(patterns: Record<string, string[]>, operations: ElementGatekeeperPolicy = {}, name = 'guard'): ActiveElement {
  return { name, type: 'skill', metadata: { name, gatekeeper: { ...operations,
    externalRestrictions: { description: 'Permission migration', ...patterns } } } };
}

function fixture(elements: ActiveElement[]) {
  const gatekeeper = new Gatekeeper(undefined, { enableAuditLogging: false }, undefined, 'migration',
    new StaticAuditHmacKeyResolver('ab'.repeat(32)));
  const enforce = jest.spyOn(gatekeeper, 'enforce');
  const remove = jest.fn(async () => ({ content: [{ type: 'text', text: 'Removed' }] }));
  const list = jest.fn(async () => ({ content: [{ type: 'text', text: 'Skills' }] }));
  const handler = new MCPAQLHandler({ gatekeeper, memoryManager: {},
    elementCRUD: { getActiveElementsForPolicy: async () => elements, listElements: list, deleteElement: remove },
  } as unknown as HandlerRegistry);
  return { handler, enforce, remove, list, gatekeeper };
}

const input = { operation: 'delete_element', params: { element_name: 'sample', element_type: 'skill' } };
const prefix = 'mcp__dollhousemcp__';
const old = prefix + 'delete_element';

async function checkHook(tool: string, elements: ActiveElement[], expected: string) {
  const local = await decidePermission(tool, input, {}, { classifyTool, evaluateCliToolPolicy, getActiveElements: async () => elements });
  expect(local.decision).toBe(expected);
  expect(await evaluateConnectionHookPolicy(fixture(elements).handler, { tool_name: tool, input })).toMatchObject({ decision: expected });
  expect(await evaluateHostedHookPolicy({ tool_name: tool, input }, elements)).toMatchObject({ decision: expected });
  const prompt = await fixture(elements).handler.handleRead({ operation: 'permission_prompt', params: { tool_name: tool, input } });
  if (expected === 'ask') expect(prompt).toMatchObject({ data: { classification: { stage: 'approval_required' } } });
  if (expected === 'deny') expect(prompt).toMatchObject({ data: { classification: { stage: 'element_policy' } } });
  expect(prompt).toMatchObject({ success: true, data: { behavior: expected === 'allow' ? 'allow' : 'deny' } });
}

it.each(['mcp_aql_delete', 'mcp_aql'])('matches the received prefix without guessing aliases on %s', async endpoint => {
  const tool = prefix + endpoint;
  const denied = guard({ denyPatterns: [old] });
  const confirm = guard({ confirmPatterns: [old] });
  const other = guard({ allowPatterns: [tool] }, {}, 'permitted');
  await checkHook(tool, [other], 'allow');
  await checkHook(tool, [denied], 'deny');
  await checkHook(endpoint, [denied], 'allow');
  await checkHook('mcp_dollhousemcp_' + endpoint, [denied], 'allow');
  await checkHook(tool, [confirm], 'ask');
  await checkHook(tool, [guard({ allowPatterns: ['Read'], confirmPatterns: [old] })], 'deny');
  await checkHook(tool, [guard({ allowPatterns: [old] })], 'deny');
  await checkHook(tool, [confirm, other, denied], 'deny');
  await checkHook(tool, [other, confirm], 'ask');
  for (const key of ['mcp__Other__Team__', 'mcp_Studio_A_', '']) {
    await checkHook(key + endpoint, [guard({ denyPatterns: [key + 'delete_element'] })], 'deny');
    await checkHook(key + endpoint, [guard({ confirmPatterns: [key + 'delete_*'] })], 'ask');
  }
});

it('covers the removed inventory and flags essential, recovery and removed exceptions', () => {
  expect(Object.keys(retiredTools).sort()).toEqual([...REMOVED_DISCRETE_TOOLS].sort());
  for (const [name, next] of Object.entries(retiredTools)) {
    const lines = restrictionSummary({ description: 'Old', allowPatterns: [prefix + name] }).join(' ');
    expect(lines).toContain(prefix + name);
    for (const op of next) expect(lines).toContain(op + ' via mcp_aql_');
  }
  const rules = { denyPatterns: ['get_agent_state', 'get_active_elements', 'reload_elements', 'deactivate_element'] };
  const text = restrictionSummary({ description: 'Old', ...rules }).join(' ');
  expect(text).toMatch(/Essential get_execution_state/u);
  expect(text).toContain('without a successor');
  expect(restrictionSummary({ description: 'Guard', confirmPatterns: [prefix + 'delete_*'] }).join(' '))
    .toContain('delete_element via mcp_aql_delete');
  expect(text).toContain('standalone removal');
  expect(text).toContain('Essential active summaries');
  const read = prefix + 'mcp_aql_read';
  for (const operation of ['get_execution_state', 'get_active_elements', 'deactivate_element']) {
    expect(classifyTool(read, { operation }).gatekeeperEssential ||
      evaluateCliToolPolicy(read, { operation }, [guard(rules)]).behavior === 'evaluate').toBe(true);
  }
  expect(evaluateCliToolPolicy(prefix + 'mcp_aql_read', { operation: 'list_elements' }, [guard(rules)]).behavior).toBe('evaluate');
});

it.each(['mcp_aql_delete', 'mcp_aql'])('keeps per-operation enforcement independent at %s', async endpoint => {
  const run = async (policies: ActiveElement[]) => {
    const { handler, remove, enforce } = fixture(policies);
    const result = endpoint === 'mcp_aql' ? await new UnifiedEndpoint(handler).handle(input) : await handler.handleDelete(input);
    expect(enforce).toHaveBeenCalledWith(expect.objectContaining({ operation: 'delete_element', endpoint: 'DELETE' }), expect.anything());
    return { result, remove, decision: enforce.mock.results[0].value };
  };
  const allow = guard({ denyPatterns: [old] }, { allow: ['delete_element'] });
  await checkHook(prefix + endpoint, [allow], 'deny');
  const permitted = await run([allow]);
  expect(permitted.result).toMatchObject({ success: true });
  expect(permitted.remove).toHaveBeenCalledTimes(1);
  const denied = await run([allow, guard({}, { deny: ['delete_element'] }, 'block')]);
  expect(denied.result).toMatchObject({ success: false });
  expect(denied.remove).not.toHaveBeenCalled();
  const migration = guard({ allowPatterns: endpoint === 'mcp_aql' ? [prefix + endpoint]
    : [prefix + 'mcp_aql_read', prefix + 'mcp_aql_update'] },
  { deny: ['delete_element', 'activate_element', 'dollhouse_config'], confirm: ['edit_element'] });
  const { handler, list } = fixture([migration]);
  const read = { operation: 'list_elements', params: { element_type: 'skill' } };
  const response = endpoint === 'mcp_aql' ? await new UnifiedEndpoint(handler).handle(read) : await handler.handleRead(read);
  expect(response).toMatchObject({ success: true });
  expect(list).toHaveBeenCalledTimes(1);
  const blocked = await run([migration]);
  expect(blocked.result).toMatchObject({ success: false });
  expect(blocked.remove).not.toHaveBeenCalled();
  const approval = await run([guard({}, { confirm: ['delete_element'] })]);
  expect(approval.decision).toMatchObject({ confirmationPending: true });
});

it('carries matching server globs but keeps third-party names writable', async () => {
  for (const pattern of ['mcp__*__delete_*', 'delete_*', 'mcp__other*agent_state', 'mcp__team*reload_elements',
    'mcp__github__delete_element', 'mcp_other_delete_element', 'mcp__doll*__delete_element']) {
    const element = guard({ denyPatterns: [pattern] });
    expect(getGatekeeperAuthoringIssues(element.metadata, element.metadata)).toEqual([]);
    expect(restrictionSummary(element.metadata.gatekeeper?.externalRestrictions).join(' ')).toContain(pattern);
    await checkHook(prefix + 'mcp_aql_delete', [element], ['mcp__*__delete_*', 'mcp__doll*__delete_element'].includes(pattern) ? 'deny' : 'allow');
  }
  const custom = 'mcp__custom__mcp_aql_delete';
  await checkHook(custom, [guard({ denyPatterns: ['mcp_custom_delete_element'] })], 'allow');
  await checkHook(custom, [guard({ denyPatterns: ['mcp___custom___delete_element'] })], 'allow');
  const live = guard({ denyPatterns: ['integration_request'] });
  expect(getGatekeeperAuthoringIssues(live.metadata, live.metadata)).toEqual([]);
  expect(restrictionSummary(live.metadata.gatekeeper?.externalRestrictions)).toEqual([]);
  await checkHook(prefix + 'mcp_aql', [live], 'allow');
  for (const pattern of ['mcp__*__delete_element', old, 'delete_element']) {
    const element = guard({ denyPatterns: [pattern] });
    expect(getGatekeeperAuthoringIssues(element.metadata, element.metadata)).toHaveLength(1);
    await checkHook(prefix + 'mcp_aql_delete', [element], pattern === 'delete_element' ? 'allow' : 'deny');
  }
});

it.each(['mcp_aql_read', 'mcp_aql'])('preserves essential and standalone recovery on %s', endpoint => {
  for (const key of ['mcp_dollhousemcp_', 'mcp__other__', 'mcp_team_']) {
    const policies = [guard({ denyPatterns: [key + 'list_elements', key + 'get_active_elements'] })];
    const check = (request: Record<string, unknown>) => evaluateCliToolPolicy(key + endpoint, request, policies).behavior;
    for (const operation of ['get_execution_state', 'get_active_elements', 'deactivate_element']) {
      expect(check({ operation })).toBe('evaluate');
      expect(check({ operation, server_name: 'other', elementType: 'skill' })).toBe('evaluate');
    }
    expect(check({ operation: 'list_elements' })).toBe('deny');
    expect(check({ operation: 'get_active_elements', params: { include_instructions: true } })).toBe('deny');
    expect(check({ operation: 'deactivate_element', operations: [{ operation: 'list_elements' }] })).toBe('deny');
  }
});

it('does not reuse a grant when a different element confirms the endpoint', async () => {
  const tool = prefix + 'mcp_aql_read';
  const literal = (name: string) => guard({ confirmPatterns: [tool] }, {}, name);
  const elements = [literal('a')];
  const { handler, gatekeeper } = fixture(elements);
  const prompt = () => handler.handleRead({ operation: 'permission_prompt', params: {
    tool_name: tool, input: { operation: 'list_elements' },
  } });
  const first = await prompt();
  if (!('data' in first)) throw new Error('Expected a single approval request');
  const { requestId } = (first.data as { approvalRequest: { requestId: string } }).approvalRequest;
  await gatekeeper.approveCliRequest(requestId, 'single');
  elements.splice(0, 1, guard({ confirmPatterns: [prefix + 'list_elements'] }, {}, 'a'), literal('z'));
  expect(await prompt()).toMatchObject({ data: { behavior: 'deny', classification: { stage: 'approval_required' } } });
});

it('keeps the risk approval source ahead of migrated confirmations', async () => {
  const risk: ActiveElement = { type: 'skill', name: 'risk', metadata: { name: 'risk', gatekeeper: {
    externalRestrictions: { description: 'Risk', approvalPolicy: { requireApproval: ['moderate', 'dangerous'] } },
  } } };
  const elements = [guard({ confirmPatterns: [old] }), risk];
  expect(await decidePermission(prefix + 'mcp_aql_delete', input, {}, {
    classifyTool, evaluateCliToolPolicy, getActiveElements: async () => elements,
  })).toMatchObject({ decision: 'ask', policySource: 'skill:risk' });
});

it('includes retired rule guidance in the active policy report', async () => {
  const { handler } = fixture([guard({ denyPatterns: [old] })]);
  expect(await handler.handleRead({ operation: 'get_effective_cli_policies' })).toMatchObject({
    data: { elements: [{ guidance: [expect.stringContaining(old)] }] },
  });
});

it.each(['mcp_aql_read', 'mcp_aql'])('uses the effective operation and exact prefix despite misleading labels on %s', endpoint => {
  const policies = [guard({ denyPatterns: [prefix + 'list_elements', prefix + 'get_active_elements'] })];
  const check = (request: Record<string, unknown>) => evaluateCliToolPolicy(prefix + endpoint, request, policies).behavior;
  const args = { element_type: 'skill', element_name: 'S' };
  for (const request of [
    { tool: 'deactivate_element', args },
    { operation: 'deactivate_element', params: args, operations: null },
    { tool: 'get_execution_state', args: {} },
    { tool: 'get_active_elements', args: { element_type: 'skill' } },
    { tool_name: 'Read', input: {} },
  ]) expect(check(request)).toBe('evaluate');
  const invalid = { operation: 'deactivate_element', element_type: 'not-a-type' };
  expect(check(invalid)).toBe('deny');
  expect(check({ ...invalid, tool: 'list_elements', args: { element_type: 'skill' } })).toBe('deny');
  expect(check({ operation: 'list_elements' })).toBe('deny');
  expect(check({ tool: 'get_active_elements', args: { include_instructions: true } })).toBe('deny');
});

it('recognizes a configured leading underscore in the Gemini spelling', () => {
  const settings = env as unknown as Record<string, unknown>;
  const original = settings.DOLLHOUSE_MCP_SERVER_NAME;
  try {
    settings.DOLLHOUSE_MCP_SERVER_NAME = '_team';
    for (const name of ['list_elements', 'get_agent_state', 'reload_elements']) {
      const element = guard({ denyPatterns: ['mcp__team_' + name] });
      expect(getGatekeeperAuthoringIssues(element.metadata, element.metadata)).toHaveLength(1);
      expect(restrictionSummary(element.metadata.gatekeeper?.externalRestrictions).join(' ')).toContain(name + (name === 'reload_elements' ? ' was removed' : ' →'));
      if (name === 'list_elements') {
        expect(evaluateCliToolPolicy('mcp__team_mcp_aql_read', { operation: name }, [element]).behavior).toBe('deny');
      }
    }
    expectShortNotice('mcp__team_unrelated*');
    const third = guard({ denyPatterns: ['mcp__someone_list_elements'] });
    expect(getGatekeeperAuthoringIssues(third.metadata, third.metadata)).toEqual([]);
  } finally {
    settings.DOLLHOUSE_MCP_SERVER_NAME = original;
  }
});

function expectShortNotice(rule: string) {
  const lines = restrictionSummary({ description: 'Guard', denyPatterns: [rule] });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('may match retired per-tool names');
  expect(lines[0].length).toBeLessThan(200);
}

it('keeps possible intersections brief and names only actual replacements for configured rules', () => {
  const notices = (rule: string) => restrictionSummary({ description: 'Guard', denyPatterns: [rule] });
  for (const pattern of ['mcp__github__*', 'mcp__*', '*', 'mcp_my_x*_delete_element',
    'mcp_dev_z?ne_list_elements', 'mcp_my_team*agent_state', 'mcp_dollhousemcp_x*_list_elements',
    'mcp_dollhousemcp_unrelated*', 'mcp_other_team_mcp_aql_execute*']) {
    expectShortNotice(pattern);
  }
  for (const name of ['reload_elements', 'get_agent_state']) {
    const pattern = 'mcp__my_mcp_aql__' + name;
    expectShortNotice(pattern);
    const element = guard({ denyPatterns: [pattern] });
    expect(getGatekeeperAuthoringIssues(element.metadata, element.metadata)).toEqual([]);
  }
  for (const rule of [old, prefix + 'delete_*']) {
    expect(notices(rule)[0]).toContain('delete_element via mcp_aql_delete');
    expect(notices(rule)[0]).not.toContain('list_elements');
  }
  const github = 'mcp__github__create_*';
  expectShortNotice(github);
  const element = guard({ denyPatterns: [github] });
  expect(getGatekeeperAuthoringIssues(element.metadata, element.metadata)).toEqual([]);
  const create = { operation: 'create_element' };
  const endpoint = prefix + 'mcp_aql_create';
  expect(evaluateCliToolPolicy(endpoint, create, [element]).behavior).toBe('evaluate');
  expect(evaluateCliToolPolicy(endpoint, create, [guard({ denyPatterns: [prefix + 'create_*'] })]).behavior).toBe('deny');
  expect(notices('mcp__github__create_issue*')).toEqual([]);
  expect(notices(prefix + 'mcp_aql_execute*')).toEqual([]);
  expect(notices(prefix + 'unrelated*')).toEqual([]);
});

it.each(['mcp_aql_read', 'mcp_aql'])('matches normalized successor operations on the received prefix at %s', endpoint => {
  const policies = [guard({ denyPatterns: [prefix + 'list_elements', prefix + 'get_active_elements'] })];
  const check = (request: Record<string, unknown>) => evaluateCliToolPolicy(prefix + endpoint, request, policies).behavior;
  const params = { element_type: 'skill', element_name: 'S' };
  const removal = { operation: 'deactivate_\u200belement', params };
  expect(check(removal)).toBe('evaluate');
  expect(removal.operation).toBe('deactivate_\u200belement');
  expect(check({ 'oper\u200bation': 'deactivate_element', params })).toBe('evaluate');
  expect(check({ operation: 'list_\u200belements', params })).toBe('deny');
  expect(check({ ...removal, 'oper\u200bations': [{ operation: 'list_elements' }] })).toBe('deny');
  expect(check({ operation: 'get_active_elements', params: { 'include_\u200binstructions': true } })).toBe('deny');
});

it('leaves Unicode security events to dispatch when previewing an operation', () => {
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => undefined);
  try {
    const operation = 'deactivate_\u202eelement';
    const decision = evaluateCliToolPolicy(prefix + 'mcp_aql_read', { operation, params: { element_name: 'S', element_type: 'skill' } },
      [guard({ denyPatterns: [prefix + 'deactivate_element'] }, {}, 'S')]);
    expect(decision.behavior).toBe('evaluate');
    const override = expect.objectContaining({ type: 'UNICODE_DIRECTION_OVERRIDE' });
    expect(events).not.toHaveBeenCalledWith(override);
    expect(UnicodeValidator.normalize(operation).normalizedContent).toBe('deactivate_element');
    expect(events).toHaveBeenCalledWith(override);
  } finally {
    events.mockRestore();
  }
});

it('has no retired names starting with an underscore', () => {
  expect(Object.keys(retiredTools).filter(name => name.startsWith('_'))).toEqual([]);
});

it.each(['mcp__team___reload_elements', 'mcp__team___get_agent_state', 'mcp__x___delete*'])(
  'warns without refusing an unconfigured trailing underscore in %s', pattern => {
    const original = env.DOLLHOUSE_MCP_SERVER_NAME;
    const settings = env as unknown as Record<string, unknown>;
    try {
      settings.DOLLHOUSE_MCP_SERVER_NAME = undefined;
      expectShortNotice(pattern);
      const element = guard({ denyPatterns: [pattern] });
      expect(getGatekeeperAuthoringIssues(element.metadata, element.metadata)).toEqual([]);
    } finally {
      settings.DOLLHOUSE_MCP_SERVER_NAME = original;
    }
  });

it.each(['team', 'team_'])('retains specific guidance at an underscore boundary for %s', key => {
  const settings = env as unknown as Record<string, unknown>;
  const original = settings.DOLLHOUSE_MCP_SERVER_NAME;
  try {
    settings.DOLLHOUSE_MCP_SERVER_NAME = key;
    const notices = (tool: string) => restrictionSummary({ description: 'Guard', denyPatterns: ['mcp__team___' + tool] });
    expect(notices('get_agent_state')[0]).toContain('get_execution_state via mcp_aql_read');
    expect(notices('reload_elements')[0]).toContain('without a successor');
    expect(notices('delete*')[0]).toContain('delete_element via mcp_aql_delete');
    expect(notices('mcp_aql_execute*')).toEqual([]);
    expect(notices('unrelated*')).toEqual([]);
  } finally {
    settings.DOLLHOUSE_MCP_SERVER_NAME = original;
  }
});

it('only normalizes the request when a retired restriction matches', () => {
  const preview = jest.spyOn(UnicodeValidator, 'previewNormalizedText');
  try {
    const check = (patterns: Record<string, string[]>) =>
      evaluateCliToolPolicy(prefix + 'mcp_aql_delete', input, [guard(patterns)]).behavior;
    expect(check({ denyPatterns: ['list_elements'], confirmPatterns: ['Read'] })).toBe('evaluate');
    expect(preview).not.toHaveBeenCalled();
    expect(check({ confirmPatterns: [old] })).toBe('confirm');
    expect(preview).toHaveBeenCalledWith(input.operation);
    preview.mockClear();
    expect(check({ denyPatterns: [old] })).toBe('deny');
    expect(preview).toHaveBeenCalledWith(input.operation);
  } finally {
    preview.mockRestore();
  }
});

const unrelated: Record<string, string> = {
  CREATE: 'beetlejuice_beetlejuice_beetlejuice', READ: 'query_elements', UPDATE: 'upgrade_element', DELETE: 'clear', EXECUTE: 'abort_execution',
};
const hosts = [prefix, 'mcp_dollhousemcp_', ''];
const fields = ['denyPatterns', 'confirmPatterns'] as const;
const renderBehavior = (tool: string, operation: string, policies: ActiveElement[]) =>
  evaluateCliToolPolicy(tool, { operation, params: operation === 'get_active_elements'
    ? { include_instructions: true } : {} }, policies).behavior;

function compareSuccessor(name: string, operation: string, host: string) {
  const endpoint = getRoute(operation)?.endpoint ?? integrationEndpoint(operation);
  const glob = name.slice(0, -1) + '*';
  for (const pattern of [host + name, 'mcp__*__' + glob, 'mcp__doll*__' + name, 'mcp_doll*_' + name, glob]) {
    for (const field of fields) {
      const policies = [guard({ [field]: [pattern] })];
      const previous = evaluateCliToolPolicy(host + name, {}, policies).behavior;
      for (const tool of [host + 'mcp_aql_' + endpoint.toLowerCase(), host + 'mcp_aql']) {
        expect(renderBehavior(tool, operation, policies)).toBe(previous);
        expect(renderBehavior(tool, unrelated[endpoint], policies)).toBe('evaluate');
      }
    }
  }
}

const ordinarySuccessors = Object.entries(retiredTools).filter(([name]) => !['reload_elements', 'get_agent_state'].includes(name));
it.each(ordinarySuccessors)('matches old hook decisions per successor of %s', (name, successors) => {
  for (const operation of successors) for (const host of hosts) compareSuccessor(name, operation, host);
});

it.each(hosts)('flags reload without a successor and preserves essential state and summaries for %s', host => {
  for (const field of fields) {
    for (const [oldName, operation] of [['reload_elements', 'list_elements'], ['get_agent_state', 'get_execution_state'],
      ['get_active_elements', 'get_active_elements']]) {
      const policy = guard({ [field]: [host + oldName] });
      expect(evaluateCliToolPolicy(host + oldName, {}, [policy]).behavior).not.toBe('evaluate');
      for (const endpoint of ['mcp_aql_read', 'mcp_aql']) {
        expect(evaluateCliToolPolicy(host + endpoint, { operation }, [policy]).behavior).toBe('evaluate');
      }
    }
  }
});

it.each(['mcp_aql_read', 'mcp_aql'])('protects other removals and batches but permits self and owner removal at %s', endpoint => {
  const tool = prefix + endpoint;
  for (const field of fields) {
    const member = guard({ [field]: [prefix + 'deactivate_element'] });
    const owner: ActiveElement = { type: 'ensemble', name: 'group', metadata: { name: 'group',
      elements: [{ element_name: 'guard', element_type: 'skill' }] } };
    const outer: ActiveElement = { type: 'ensemble', name: 'outer', metadata: { name: 'outer',
      elements: [{ element_name: 'group', element_type: 'ensembles' }] } };
    const unrelated: ActiveElement = { type: 'ensemble', name: 'unrelated', metadata: { name: 'unrelated',
      elements: [{ element_name: 'unrelated', element_type: 'ensemble' }] } };
    const nested = Array.from({ length: 5 }, (_, i) => ({ type: 'ensemble', name: 'level-' + (i + 3),
      metadata: { name: 'level-' + (i + 3), elements: [{ element_type: 'ensemble', element_name: i ? 'level-' + (i + 2) : 'outer' }] } }));
    const elements = [member, owner, outer, unrelated, ...nested];
    const removal = (name: string, type = 'skill') => ({ operation: 'deactivate_element', params: { element_type: type, element_name: name } });
    const check = (request: Record<string, unknown>) => evaluateCliToolPolicy(tool, request, elements).behavior;
    const expected = field === 'denyPatterns' ? 'deny' : 'confirm';
    expect(check(removal('other'))).toBe(expected);
    expect(check(removal('guard'))).toBe('evaluate');
    expect(check(removal('group', 'ensemble'))).toBe('evaluate');
    expect(check(removal('outer', 'ensemble'))).toBe('evaluate');
    expect(check(removal('level-7', 'ensemble'))).toBe('evaluate');
    expect(check(removal('unrelated', 'ensemble'))).toBe(expected);
    expect(check({ operation: 'list_elements' })).toBe('evaluate');
    expect(check({ operation: 'list_elements', operations: [removal('guard')] })).toBe(expected);
    expect(check({ operation: 'unknown_operation' })).toBe(expected);
    expect(check({ operation: 'list_elements', operations: [{ operation: 'query_elements' }] })).toBe('evaluate');
    expect(check({ operation: 'list_elements', operations: [{ operation: 'unknown_operation' }] })).toBe(expected);
    expect(check({ operations: [{}] })).toBe(expected);
    expect(check({ operation: 'list_elements', operations: [{}] })).toBe('evaluate');
    if (endpoint === 'mcp_aql_read') expect(check({ operation: 'create_element' })).toBe(expected);
    expect(() => assertSnapshotRecovery({ type: 'skill', name: 'other' }, elements)).not.toThrow();
  }
  const status = [guard({ confirmPatterns: ['*_status'] })];
  expect(renderBehavior(tool, 'portfolio_status', status)).toBe('confirm');
  expect(renderBehavior(tool, 'list_elements', status)).toBe('evaluate');
});

it.each(['mcp_aql_delete', 'mcp_aql'])('keeps the strictest decision and original approval source at %s', async endpoint => {
  const tool = prefix + endpoint;
  const literalAsk = guard({ confirmPatterns: [tool] }, {}, 'literal');
  const risk: ActiveElement = { type: 'skill', name: 'risk', metadata: { name: 'risk', gatekeeper: {
    externalRestrictions: { description: 'Risk', approvalPolicy: { requireApproval: ['moderate', 'dangerous'] } },
  } } };
  const deny = guard({ denyPatterns: [old] }, {}, 'carried');
  const confirm = guard({ confirmPatterns: [old] }, {}, 'carried');
  const rows = [
    [deny, literalAsk, 'deny', 'skill:carried'],
    [deny, risk, 'deny', 'skill:carried'],
    [deny, guard({ allowPatterns: [tool] }), 'deny', 'skill:carried'],
    [confirm, literalAsk, 'ask', 'skill:literal'],
    [confirm, risk, 'ask', 'skill:risk'],
    [confirm, guard({ allowPatterns: ['Read'] }), 'deny', undefined],
    [confirm, guard({ denyPatterns: [tool] }), 'deny', undefined],
  ] as const;
  for (const [carried, existing, decision, source] of rows) {
    const outcome = await decidePermission(tool, input, {}, {
      classifyTool, evaluateCliToolPolicy, getActiveElements: async () => [carried, existing],
    });
    expect(outcome.decision).toBe(decision);
    expect(outcome.policySource).toBe(source);
    if (source === 'skill:carried') expect(outcome.reason).toContain('carried');
    if (!source) expect(outcome.reason).toContain('guard');
  }
});

it('explains which client spelling can trigger a stored rule', () => {
  const notices = restrictionSummary({ description: 'Guard', denyPatterns: ['delete_element', 'mcp_dollhousemcp_delete_element'] });
  expect(notices[0]).toContain('without a server prefix');
  expect(notices[1]).toContain('single underscores');
});

it.each(['mcp_*_delete_element', 'mcp_dollhousemcp_delete_element'])('describes exactly the client spellings matched by %s', pattern => {
  const policies = [guard({ denyPatterns: [pattern] })];
  const [notice] = restrictionSummary({ description: 'Guard', denyPatterns: [pattern] });
  const singleOnly = pattern === 'mcp_dollhousemcp_delete_element';
  expect(notice.includes('only when the client uses single underscores')).toBe(singleOnly);
  for (const endpoint of ['mcp_aql', 'mcp_aql_delete']) {
    expect(evaluateCliToolPolicy(prefix + endpoint, input, policies).behavior).toBe(singleOnly ? 'evaluate' : 'deny');
    expect(evaluateCliToolPolicy('mcp_dollhousemcp_' + endpoint, input, policies).behavior).toBe('deny');
  }
});

const configReads = [
  ...['get', 'export', 'wizard'].map(action => ({ operation: 'dollhouse_config', params: { action } })),
  { operation: 'portfolio_config', params: {} },
  { operation: 'oauth_helper_status', params: { verbose: true } },
];

const configWrites = [
  ...['set', 'delete', 'reset', 'import', 'unknown'].map(action => ({ operation: 'dollhouse_config', params: { action } })),
  { operation: 'dollhouse_config', params: {} },
  ...[{ auto_submit: false }, { auto_submit: true }, { auto_sync: false }, { default_visibility: 'public' },
    { repository_name: 'repo' }, { unknown: true }].map(params => ({ operation: 'portfolio_config', params })),
  { operation: 'check_github_auth', params: {} },
];

it.each(['mcp_aql_read', 'mcp_aql'])('asks for configuration changes only under an approval policy at %s', async endpoint => {
  const tool = prefix + endpoint;
  const approval: ActiveElement = { type: 'skill', name: 'risk', metadata: { name: 'risk', gatekeeper: {
    externalRestrictions: { description: 'Risk', approvalPolicy: { requireApproval: ['moderate', 'dangerous'] } },
  } } };
  const decide = async (request: Record<string, unknown>, elements: ActiveElement[]) => (await decidePermission(tool, request, {}, {
    classifyTool, evaluateCliToolPolicy, getActiveElements: async () => elements,
  })).decision;
  const batch = (...operations: unknown[]) => ({ operation: 'list_elements', operations });
  const cases = [
    ...configReads.map(call => ({ call, expected: 'allow' })),
    ...configWrites.map(call => ({ call, expected: 'ask' })),
  ];
  await Promise.all(cases.map(async ({ call, expected }) => {
    const legacy = { tool: call.operation, args: call.params };
    const mixed = batch(configReads[0], call, configReads[1]);
    for (const request of [call, legacy, mixed]) {
      expect(await decide(request, [approval])).toBe(expected);
      expect(await decide(request, [])).toBe('allow');
    }
  }));
  expect(await decide({ operation: 'dollhouse_config', params: { 'act\u200bion': 'g\u200bet' } }, [approval])).toBe('allow');
  expect(await decide({ operation: 'portfolio_config', params: { 'auto_su\u200bbmit': false } }, [approval])).toBe('ask');
  expect(await decide(batch(...configReads), [approval])).toBe('allow');
  expect(await decide(batch(...configWrites), [approval])).toBe('ask');
});

it.each(['mcp_aql_execute', 'mcp_aql'])('keeps integration operations moderate in a valid batch at %s', endpoint => {
  const request = (method: string) => ({ operation: 'integration_request', params: { provider: 'example', path: '/items', method } });
  const classify = (...operations: unknown[]) => classifyTool(prefix + endpoint, { operation: 'execute_agent', operations }).riskLevel;
  expect(classify(request('GET'))).toBe('moderate');
  expect(classify(request('GET'), { operation: 'execute_agent' })).toBe('moderate');
  expect(classify({ operation: 'execute_agent' }, request('POST'), request('GET'))).toBe('moderate');
});

it.each(['mcp_aql_read', 'mcp_aql'])('keeps the operation union for oversized batches on %s', async endpoint => {
  const { handler } = fixture([]);
  const operations = [...Array.from({ length: 50 }, () => ({ operation: 'list_elements' })), { operation: 'get_build_info' }];
  const batch = { operation: 'list_elements', operations };
  const check = (name: string) => evaluateCliToolPolicy(prefix + endpoint, batch, [guard({ denyPatterns: [prefix + name] })]);
  expect(check('list_elements').behavior).toBe('deny');
  expect(check('get_build_info').behavior).toBe('deny');
  expect(check('browse_collection').behavior).toBe('evaluate');
  const result = endpoint === 'mcp_aql' ? await new UnifiedEndpoint(handler).handle(batch) : await handler.handleRead(batch);
  expect(result).toMatchObject({ success: false, results: [], error: expect.stringContaining('exceeds maximum of 50') });
});
