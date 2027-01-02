import { getDollhouseMcpServerNames } from '../../../../../src/config/mcpServerNames.js';
import { JSON_SCHEMA, load } from 'js-yaml';
import { env } from '../../../../../src/config/env.js';
import { isAllowlistRecovery } from '../../../../../src/handlers/mcp-aql/policies/RecoveryRequest.js';
import { findRequestSpans } from '../../../../architecture/operation-hints.checks.js';
import { posix } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { decidePermission } from '../../../../../src/handlers/mcp-aql/evaluatePermission.js';
import { assertActivationRecovery, assertSnapshotRecovery } from '../../../../../src/handlers/mcp-aql/policies/ActivationRecovery.js';
import { analyzePatternSyntax, type ActiveElement } from '../../../../../src/handlers/mcp-aql/policies/ElementPolicies.js';
import { classifyTool, evaluateCliToolPolicy, getStaticPolicyData } from '../../../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import type { ElementGatekeeperPolicy } from '../../../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { evaluateHookSessions, type VerifiedHookPolicySession } from '../../../../../src/utils/permissionHookSessions.js';
import { generatePrescriptiveDigest } from '../../../../../src/server/PrescriptiveDigest.js';

const read = 'mcp__dollhousemcp__mcp_aql_read';
const name = 'coordinator';
const type = 'ensemble';
const remove = { operation: 'deactivate_element', element_type: type, params: { element_name: name } };
const summary = { operation: 'get_active_elements' };
const activate = { operation: 'activate_element', element_type: type, params: remove.params };
const helper = posix.join(posix.sep, 'tools', 'reply.sh');
const allowed = ['Read:*', 'Glob:*', 'Grep:*', 'WebFetch:*', 'WebSearch:*', 'Bash:git *', 'Bash:gh *', `Bash:${helper} *`];
type Restrictions = NonNullable<ElementGatekeeperPolicy['externalRestrictions']>;
function source(rules: Partial<Restrictions> = {}): ActiveElement {
  return { type, name, metadata: { name, gatekeeper: {
    allow: ['deactivate_element'], externalRestrictions: { description: 'Coordinator', allowPatterns: allowed, ...rules },
  } } };
}
async function decision(tool: string, input: Record<string, unknown>, elements = [source()]) {
  return (await decidePermission(tool, input, {}, {
    classifyTool, evaluateCliToolPolicy, getActiveElements: async () => elements,
  })).decision;
}

async function withEndpointMode(mode: 'crude' | 'single', run: () => void | Promise<void>): Promise<void> {
  const previous = env.MCP_AQL_ENDPOINT_MODE;
  try {
    env.MCP_AQL_ENDPOINT_MODE = mode;
    await run();
  } finally {
    env.MCP_AQL_ENDPOINT_MODE = previous;
  }
}

it.each(['mcp_aql_create', 'mcp_aql'])('asks for approval for a mirror pull through %s', async endpoint => {
  const tool = 'mcp__dollhousemcp__' + endpoint;
  const policy = source({ allowPatterns: [tool], approvalPolicy: { requireApproval: ['moderate', 'dangerous'] } });
  const input = { operation: 'sync_portfolio', params: { direction: 'pull', mode: 'mirror' } };
  expect(await decision(tool, input, [policy])).toBe('ask');
});

describe('External allowlist recovery (#3527)', () => {
  it.each(['crude', 'single'] as const)('checks the registered recovery tool in %s mode', mode =>
    withEndpointMode(mode, () => {
      const tools = (tool: string) => getDollhouseMcpServerNames().map(server => `mcp__${server}__${tool}`);
      const registered = tools(mode === 'single' ? 'mcp_aql' : 'mcp_aql_read');
      const other = tools(mode === 'single' ? 'mcp_aql_read' : 'mcp_aql');
      const unrestricted = generatePrescriptiveDigest([{ type, name }]);
      expect(unrestricted).toContain('include_instructions: true');
      expect(generatePrescriptiveDigest([source({ allowPatterns: registered })])).toBe(unrestricted);
      const restricted = generatePrescriptiveDigest([source({ allowPatterns: other })]);
      expect(restricted).not.toContain('include_instructions');
      expect(restricted).toContain(mode === 'single' ? 'On mcp_aql send' : 'On mcp_aql_read send');
      expect(generatePrescriptiveDigest([source({ allowPatterns: [...registered, ...other], denyPatterns: registered })])).toBe(restricted);
    }));

  it.each(['crude', 'single'] as const)('shows both active names and endpoint-specific recovery in %s', mode =>
    withEndpointMode(mode, async () => {
      const ensemble = 'e'.repeat(40);
      const persona = 'p'.repeat(20);
      const elements = [{ ...source(), name: ensemble }, { type, name: 'b'.repeat(40) }, { type: 'persona', name: persona }];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest).toContain('ensemble: ' + ensemble);
      expect(digest).toContain('persona: ' + persona);
      expect(digest.length).toBeLessThanOrEqual(330);
      expect(digest).not.toContain('include_instructions');
      const spans = findRequestSpans(digest.replace('<type>', type).replace('<name>', name));
      expect(spans.map(span => span.operation)).toEqual(['get_active_elements', 'deactivate_element']);
      expect(spans.map(span => load(span.text, { schema: JSON_SCHEMA }))).toEqual([
        summary, { operation: 'deactivate_element', params: { element_type: type, element_name: name } },
      ]);
      const tool = mode === 'single' ? 'mcp__dollhousemcp__mcp_aql' : read;
      expect(await decision(tool, { ...summary, params: { include_instructions: true } })).toBe('deny');
      for (const span of spans) {
        const input = load(span.text, { schema: JSON_SCHEMA }) as Record<string, unknown>;
        expect(isAllowlistRecovery(tool, input, [source()])).toBe(true);
        expect(await decision(tool, input)).toBe('allow');
      }
    }));

  it.each(['crude', 'single'] as const)('limits recovery to the registered tool and exact requests in %s', mode =>
    withEndpointMode(mode, async () => {
      const single = 'mcp__dollhousemcp__mcp_aql';
      const tool = mode === 'single' ? single : read;
      expect(await decision(tool, summary)).toBe('allow');
      expect(await decision(tool, { ...summary, params: { include_instructions: false } })).toBe('allow');
      expect(await decision(tool, remove)).toBe('allow');
      for (const operation of ['get_permission_authority', 'get_effective_cli_policies']) {
        expect(await decision(tool, { operation })).toBe(mode === 'single' ? 'deny' : 'allow');
      }
      for (const input of [
        activate, { operation: 'list_elements' }, { ...summary, params: { include_instructions: true } },
        { ...summary, params: { expand_members: true } }, { ...summary, operations: [summary] },
        { operations: [remove] }, { ...remove, operations: [remove] }, { ...remove, force: true },
        { ...remove, params: { element_name: name, session_id: 'elsewhere' } },
        { ...remove, params: { element_name: 'unrelated' } },
      ]) expect(await decision(tool, input)).toBe('deny');
      const denied = source({ denyPatterns: [tool] });
      // Summary is essential before the CLI rules. Removal is not.
      expect(await decision(tool, summary, [denied])).toBe('allow');
      expect(await decision(tool, remove, [denied])).toBe('deny');
      expect(await decision(tool, remove, [source({ confirmPatterns: [tool] })])).toBe('ask');
      expect(() => assertActivationRecovery(type, source().metadata)).not.toThrow();
      expect(() => assertActivationRecovery(type, denied.metadata)).toThrow('deactivate_element');
      const inactive = mode === 'single' ? read : single;
      expect(() => assertActivationRecovery(type, source({ denyPatterns: [inactive] }).metadata)).not.toThrow();
    }));

  it.each(['crude', 'single'] as const)('checks the direct ensemble owner and member on %s', mode =>
    withEndpointMode(mode, async () => {
      const tool = mode === 'single' ? 'mcp__dollhousemcp__mcp_aql' : read;
      const guard = source({ denyPatterns: ['mcp__dollhousemcp__deactivate_element'] });
      const member = { type: 'skill', name: 'member', metadata: { ...guard.metadata, name: 'member' } };
      const owner = { type, name, metadata: { name, elements: [{ element_type: 'skills', element_name: member.name }] } };
      const elements = [owner, member];
      expect(() => assertSnapshotRecovery(owner, elements)).not.toThrow();
      expect(await decision(tool, remove, elements)).toBe('allow');
      expect(await decision(tool, { ...remove, element_type: member.type, params: { element_name: member.name } }, elements)).toBe('allow');
      expect(await decision(tool, { ...remove, params: { element_name: 'unrelated' } }, elements)).toBe('deny');
      const denied = [owner, { ...member, metadata: { ...source({ denyPatterns: [tool] }).metadata, name: 'member' } }];
      expect(await decision(tool, remove, denied)).toBe('deny');
      expect(() => assertSnapshotRecovery(owner, denied)).toThrow('deactivate_element');
    }));

  it('checks restrictions outside the preview and keeps both recovery requests visible', () =>
    withEndpointMode('crude', () => {
      const preview = Array.from({ length: 5 }, () => ({ type, name: 'long-name'.repeat(10) }));
      const digest = generatePrescriptiveDigest([...preview, source()]);
      expect(digest).toContain('ensemble: long-name');
      expect(digest).toContain('get_active_elements');
      expect(digest).toContain('deactivate_element');
      expect(digest).not.toContain('include_instructions');
      expect(digest.length).toBeLessThanOrEqual(330);
    }));

  it('keeps the instruction hint for a matching union allowlist unless a contributor denies it', () =>
    withEndpointMode('crude', () => {
      const elements = [source(), source({ allowPatterns: ['mcp__dollhousemcp__*'] })];
      expect(generatePrescriptiveDigest(elements)).toContain('include_instructions: true');
      const denied = [...elements, source({ denyPatterns: [read] })];
      expect(generatePrescriptiveDigest(denied)).not.toContain('include_instructions');
    }));

  it('recommends instruction recovery when the READ endpoint is allowed', () =>
    withEndpointMode('crude', () => {
      const elements = [source({ allowPatterns: [read] })];
      expect(generatePrescriptiveDigest(elements)).toContain('include_instructions: true');
    }));

  it.each([
    ['Read', 'file_path', 'src/index.ts'], ['Glob', 'pattern', '*.ts'], ['Grep', 'pattern', 'needle'],
    ['WebFetch', 'url', 'https://example.org/'], ['WebSearch', 'query', 'topic'],
  ])('matches bare and qualified %s in every rule list', async (tool, key, value) => {
    const input = { [key]: value };
    const pattern = `${tool}:${value}`;
    expect(analyzePatternSyntax([tool], 'allowPatterns')).toEqual([]);
    expect(await decision(tool, input)).toBe('allow');
    expect(await decision(tool, {})).toBe('allow');
    for (const rule of [tool, pattern, `${tool}:*`]) {
      expect(await decision(tool, input, [source({ allowPatterns: [rule] })])).toBe('allow');
      expect(await decision(tool, input, [source({ confirmPatterns: [rule] })])).toBe('ask');
      expect(await decision(tool, input, [source({ denyPatterns: [rule] })])).toBe('deny');
    }
    expect(await decision(tool, { [key]: 'elsewhere' }, [source({ allowPatterns: [pattern] })])).toBe('deny');
    expect(await decision(tool, input, [source({ confirmPatterns: [tool] }), source({ denyPatterns: [pattern] })])).toBe('deny');
  });

  it.each(['ReadMore', 'TaskList', 'Write', 'Agent', 'mcp__other__Read', 'WebExecute', 'NotebookEdit'])(
    'does not authorize %s', async tool => {
      expect(await decision(tool, { file_path: 'src/index.ts' })).toBe('deny');
      expect(await decision(tool, {}, [source({ allowPatterns: [`${tool}:*`] })])).toBe('deny');
    });

  it('retains #3479 across activation and checks the exact session target', async () => {
    expect(await decision('WebSearch', { query: 'Read' }, [source({ allowPatterns: ['*Read'] })])).toBe('deny');
    expect(await decision('Read', {}, [])).toBe('allow');
    expect(await decision('Read', {}, [source({ allowPatterns: ['Grep'] })])).toBe('deny');
    expect(await decision(read, remove)).toBe('allow');
    expect(await decision(read, { operation: remove.operation, params: { element_type: type, element_name: name } })).toBe('allow');
    expect(await decision(read, remove, [{ ...source(), name: 'peer' }])).toBe('deny');
    expect(await decision(read, remove, [{ ...source(), type: 'persona' }])).toBe('deny');
    expect(await decision(read, remove, [{ ...source(), executionIdentity: { kind: 'file', value: 'task.md' } }])).toBe('deny');
    expect(await decision(read, remove, [{ ...source(), name: 'peer' }, source({ allowPatterns: [] })])).toBe('deny');
    expect(getStaticPolicyData().gatekeeper_essential_operations).not.toContain(remove.operation);
  });

  it('requires a matching member policy in the same snapshot to recover a parent ensemble', async () => {
    const member = { ...source(), type: 'skill', name: 'member' };
    const parent = { type, name, metadata: { name, elements: [{ element_type: 'skills', element_name: member.name }] } };
    expect(await decision(read, remove, [parent, member])).toBe('allow');
    expect(await decision(read, { ...remove, operations: [remove, activate] }, [parent, member])).toBe('deny');
    expect(await decision(read, remove, [parent, { ...member, type: 'persona' }])).toBe('deny');
    expect(await decision(read, remove, [parent, { ...member, name: 'unrelated' }])).toBe('deny');
    expect(await decision(read, remove, [member])).toBe('deny');
  });

  it('checks owner removal against a second member even when only the first supplies an allowlist', () => {
    const member = { ...source(), type: 'skill', name: 'member' };
    const guard = { type: 'skill', name: 'guard', metadata: {
      name: 'guard', gatekeeper: { scopeRestrictions: { allowedTypes: ['skill'] } },
    } };
    const elements = [member, guard].map(item => ({ element_type: item.type, element_name: item.name }));
    const parent = { type, name, metadata: { name, elements } };
    expect(() => assertActivationRecovery(guard.type, guard.metadata)).not.toThrow();
    expect(() => assertSnapshotRecovery(parent, [parent, member, guard])).toThrow('deactivate_element');
  });

  it('keeps deny, confirmation, risk approval and ownership checks in force', async () => {
    for (const gatekeeper of [{ deny: [remove.operation] }, { scopeRestrictions: { blockedTypes: [type] } }]) {
      const guard = { type: 'skill', name: 'guard', metadata: { name: 'guard', gatekeeper } };
      expect(await decision(read, remove, [source(), guard])).toBe('deny');
    }
    expect(await decision(read, remove, [source({ denyPatterns: ['mcp__*'] })])).toBe('deny');
    expect(await decision(read, remove, [source({ confirmPatterns: [read] })])).toBe('ask');
    expect(await decision(read, remove, [source({ approvalPolicy: { requireApproval: ['moderate'] } })])).toBe('ask');
    for (const behavior of ['deny', 'confirm'] as const) {
      const outcome = await decidePermission(read, remove, {}, {
        classifyTool, evaluateCliToolPolicy, getActiveElements: async () => [source()],
        ownershipPolicy: { evaluate: async () => ({ behavior, reason: 'ownership', policySource: 'ownership_policy' }) },
      });
      expect(outcome.decision).toBe(behavior === 'deny' ? 'deny' : 'ask');
    }
  });

  it('keeps other verified sessions authoritative', async () => {
    const session = (id: string): VerifiedHookPolicySession => ({
      id, hostPlatform: 'antigravity', connectionId: id, isActive: async () => true,
      evaluate: async input => ({ decision: await decision(input.tool_name, input.input, [{ ...source(), name: id }]) }),
    });
    const input = { tool_name: read, input: remove };
    expect(await evaluateHookSessions([session(name)], input)).toEqual({ decision: 'allow' });
    expect(await evaluateHookSessions([session(name), session('peer')], input)).toEqual({ decision: 'deny' });
  });

  it.each([
    summary, { ...summary, element_type: type, params: { include_instructions: false } },
    { operation: 'get_effective_cli_policies', params: {} }, { operation: 'get_permission_authority' },
  ])('admits minimal inspection %j', async input => {
    expect(await decision(read, input)).toBe('allow');
    expect(await decision('mcp__DollhouseMCP__mcp_aql_read', input)).toBe('allow');
  });

  it.each(['mcp_aql', 'mcp__other__mcp_aql', 'mcp__dollhousemcp__mcp_aql_execute',
    'mcp__dollhousemcp__mcp_aql_copy'])('does not grant recovery on %s in single mode', tool =>
    withEndpointMode('single', async () => {
      for (const input of [summary, remove, { operation: 'get_effective_cli_policies' }]) {
        expect(await decision(tool, input)).toBe('deny');
      }
    }));

  it.each(['mcp_aql_read', 'mcp__other__mcp_aql_read', 'mcp__dollhousemcp__mcp_aql_execute',
    'mcp__dollhousemcp__mcp_aql', 'mcp__dollhousemcp__other__mcp_aql_read', read + '_copy'])(
    'does not grant recovery on %s', tool => withEndpointMode('crude', async () => {
      for (const input of [summary, remove, { operation: 'get_effective_cli_policies' }]) {
        expect(await decision(tool, input)).toBe('deny');
      }
    }));

  it.each([
    {}, activate, { operation: 'get_element_details' }, { operation: 'list_elements' },
    { operations: [summary] }, { operations: [remove, activate] }, { ...summary, operations: [activate] },
    { ...remove, operations: [] }, { ...remove, operations: null }, { ...remove, tool: 'activate_element' },
    { operation: 'introspect', operations: [activate] }, { ...summary, params: { include_instructions: true } },
    { ...summary, params: { include_instructions: 'false' } }, { ...summary, params: { expand_members: true } },
    { ...summary, params: [] }, { ...summary, params: null }, { ...summary, params: { operations: [activate] } },
    { ...summary, element_type: 'constructor' }, { ...summary, include_instructions: true },
    { ...summary, params: Object.create({ include_instructions: true }) },
    { ...remove, params: Object.create({ element_name: name }) },
    { operation: 'get_effective_cli_policies', params: { reporting_scope: 'dashboard' } },
    { operation: 'get_permission_authority', params: { session_id: 'peer' } },
    { ...remove, params: {} }, { ...remove, params: { element_name: 'peer' } },
    { ...remove, params: { element_name: name, element_type: 'skill' } }, { ...remove, elementType: type },
    { ...remove, params: { ...remove.params, session_id: 'peer' } }, { ...remove, params: { ...remove.params, force: true } },
    { operation: remove.operation, params: remove.params }, { ...remove, element_type: 'invalid' },
  ])('does not exempt %j', async input => {
    expect(classifyTool(read, input).gatekeeperEssential).toBeUndefined();
    expect(await decision(read, input)).toBe('deny');
  });

  it('checks recovery before activation without granting the READ transport', () => {
    expect(() => assertActivationRecovery(type, source().metadata)).not.toThrow();
    expect(() => assertActivationRecovery(type, source({ confirmPatterns: [read] }).metadata)).not.toThrow();
    expect(() => assertActivationRecovery(type, source({ denyPatterns: ['mcp__*'] }).metadata)).toThrow('deactivate_element');
    for (const operation of ['deactivate_element', 'get_active_elements']) {
      expect(() => assertActivationRecovery(type, { name, gatekeeper: { deny: [operation] } })).toThrow(operation);
    }
    for (const scopeRestrictions of [{ allowedTypes: ['skill'] }, { blockedTypes: [type] }]) {
      expect(() => assertActivationRecovery(type, { name, gatekeeper: { scopeRestrictions } })).toThrow('deactivate_element');
    }
  });

  it.each([
    'git status', `${helper} --say "ready"`, `${helper} --say 'first\nsecond'`,
    `${helper} --say "first\r\nsecond"`, 'gh issue view 3527 --template "first\nsecond"',
  ])('admits a single allowed command %j', async command => {
    expect(await decision('Bash', { command })).toBe('allow');
  });

  it.each(['pwd', 'osascript draft.scpt', 'git status\nother', 'git status\r\nother',
    'git status; rm -rf /fixture', 'git status && sudo other', 'git status\rother',
    `${helper} --say "first\nsecond" || other`, `${helper} --say "first\nsecond"\nother`,
    `${helper} --say "${'a'.repeat(1000)}"\nother`, 'git status # "\nother"',
    'git status "$(other)\ntext"', 'git status `other` "first\nsecond"',
  ])('refuses unauthorized or chained command %j', async command => {
    expect(await decision('Bash', { command })).toBe('deny');
    if (command.includes('\n')) {
      expect(evaluateCliToolPolicy('Bash', { command }, [source({ allowPatterns: ['Bash'] })]).behavior).toBe('deny');
    }
  });

  it('preserves deny and confirm checks across quoted line breaks', async () => {
    const input = { command: `${helper} --say "first\nprivate"` };
    expect(await decision('Bash', input, [source({ denyPatterns: ['Bash:*private*'] })])).toBe('deny');
    expect(await decision('Bash', input, [source({ confirmPatterns: ['Bash:*private*'] })])).toBe('ask');
    expect(classifyTool('Bash', { command: 'sudo echo "first\nsecond"' }).behavior).toBe('deny');
    expect(classifyTool('Bash', { command: 'git status "first\nsecond"' }).behavior).toBe('evaluate');
  });
});
