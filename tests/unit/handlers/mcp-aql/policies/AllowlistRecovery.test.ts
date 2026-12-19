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
const helper = '/tools/reply.sh';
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

describe('External allowlist recovery (#3527)', () => {
  it('recommends summary-only recovery when the CLI rejects instructions', async () => {
    const elements = [source()];
    expect(await decision(read, summary, elements)).toBe('allow');
    expect(await decision(read, { ...summary, params: { include_instructions: true } }, elements)).toBe('deny');
    const digest = generatePrescriptiveDigest(elements);
    expect(digest).toContain('summary-only');
    expect(digest).toContain('deactivate_element');
    expect(digest).not.toContain('include_instructions');
  });

  it('keeps the instruction hint for a matching union allowlist unless a contributor denies it', () => {
    const elements = [source(), source({ allowPatterns: ['mcp__dollhousemcp__*'] })];
    expect(generatePrescriptiveDigest(elements)).toContain('include_instructions: true');
    const denied = [...elements, source({ denyPatterns: [read] })];
    expect(generatePrescriptiveDigest(denied)).not.toContain('include_instructions');
  });

  it('checks the discrete instruction endpoint independently of the AQL endpoint', () => {
    const elements = [source({ allowPatterns: [read] })];
    expect(generatePrescriptiveDigest(elements, 'discrete')).not.toContain('include_instructions');
    expect(generatePrescriptiveDigest(elements)).toContain('include_instructions: true');
  });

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

  it.each(['mcp_aql_read', 'mcp__other__mcp_aql_read', 'mcp__dollhousemcp__mcp_aql_execute',
    'mcp__dollhousemcp__mcp_aql', 'mcp__dollhousemcp__other__mcp_aql_read', read + '_copy'])(
    'does not grant recovery on %s', async tool => {
      for (const input of [summary, remove, { operation: 'get_effective_cli_policies' }]) {
        expect(await decision(tool, input)).toBe('deny');
      }
    });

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
