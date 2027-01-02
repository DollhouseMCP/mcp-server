import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { logger } from '../../../../src/utils/logger.js';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../../src/config/env.js';
import { Gatekeeper } from '../../../../src/handlers/mcp-aql/Gatekeeper.js';
import { StaticAuditHmacKeyResolver } from '../../../../src/security/auditHmacKey.js';
import type { ActiveElement } from '../../../../src/handlers/mcp-aql/policies/index.js';
import { IntegrationRequestPolicyEnforcer } from '../../../../src/web-console/modules/integrations/IntegrationRequestPolicy.js';

const settings = env as unknown as Record<string, unknown>;
const original = settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL;
const originalName = settings.DOLLHOUSE_MCP_SERVER_NAME;
afterEach(() => {
  settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = original;
  settings.DOLLHOUSE_MCP_SERVER_NAME = originalName;
  jest.restoreAllMocks();
});
const input = { provider: 'gmail', method: 'POST', path: '/messages', body: { text: 'hello' } };
function fixture(elements: ActiveElement[] = [], overrides = true) {
  const gatekeeper = new Gatekeeper(undefined, { allowElementPolicyOverrides: overrides }, undefined, 'migration', new StaticAuditHmacKeyResolver('aa'.repeat(32)));
  const enforcer = new IntegrationRequestPolicyEnforcer({ gatekeeper, getActiveElements: async () => elements });
  return { gatekeeper, enforcer };
}
function guard(field: 'deny' | 'confirm' | 'allow'): ActiveElement {
  return { type: 'skill', name: 'guard', metadata: { name: 'guard', gatekeeper: { [field]: ['integration_request'] } } };
}
function readGuard(): ActiveElement {
  return { type: 'skill', name: 'read-guard', metadata: { name: 'read-guard', gatekeeper: {
    externalRestrictions: { description: 'Confirm reads', confirmPatterns: ['integration_request:read'] },
  } } };
}
function id(value: { approvalRequest?: { requestId: string } }): string {
  if (!value.approvalRequest) throw new Error('Expected approval');
  return value.approvalRequest.requestId;
}
describe('integration request migration policy', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('requires exact single-use approval by default for %s', async method => {
    settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = 'on';
    const { gatekeeper, enforcer } = fixture();
    const request = { ...input, method };
    const first = await enforcer.authorize(request);
    expect(first).toMatchObject({ allowed: false, approvalRequest: { allowedScopes: ['single'] } });
    expect(gatekeeper.getPendingCliApprovals()[0].policySource).toBe('default:integration_write');
    await gatekeeper.approveCliRequest(id(first), 'single');
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: true, approvalContext: { scope: 'single' } });
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: false });
  });
  it('operator opt-out leaves GETs and internal sentinels unchanged but cannot relax element confirm', async () => {
    settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = 'on';
    const { enforcer } = fixture();
    expect(await enforcer.authorize({ ...input, method: 'GET' })).toMatchObject({ allowed: true });
    expect(await enforcer.authorize({ ...input, path: '_internal:/integration/openapi_spec' })).toMatchObject({ allowed: true });
    settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = 'off';
    expect(await enforcer.authorize(input)).toMatchObject({ allowed: true });
    expect(await fixture([guard('confirm')]).enforcer.authorize(input)).toMatchObject({ allowed: false });
  });
  it.each(['deny', 'confirm', 'allow'] as const)('enforces operation %s inside the integration boundary', async field => {
    settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = 'on';
    const { enforcer } = fixture([guard(field)]);
    const decision = await enforcer.authorize(input);
    expect(decision).toMatchObject({ allowed: false, error: { code: field === 'deny' ? 'integration_request_denied_by_policy' : 'integration_request_approval_required' } });
    if (field === 'deny') expect(decision.approvalRequest).toBeUndefined();
  });
  it('honors the operation-policy kill switch without relaxing default approval', async () => {
    settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = 'on';
    const { enforcer } = fixture([guard('deny')], false);
    expect(await enforcer.authorize(input)).toMatchObject({ allowed: false, error: { code: 'integration_request_approval_required' } });
  });
  it('requires one approval for each operation-confirmed read', async () => {
    const { gatekeeper, enforcer } = fixture([guard('confirm')]);
    const request = { ...input, method: 'GET' };
    const first = await enforcer.authorize(request);
    expect(first).toMatchObject({ allowed: false, approvalRequest: { allowedScopes: ['single'] } });
    await gatekeeper.approveCliRequest(id(first), 'single');
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: true });
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: false });
  });
  it('pattern-confirmed reads require single-use approval for every request', async () => {
    const { gatekeeper, enforcer } = fixture([readGuard()]);
    const request = { ...input, method: 'GET' };
    const first = await enforcer.authorize(request);
    expect(first).toMatchObject({ approvalRequest: { allowedScopes: ['single'] } });
    await expect(gatekeeper.approveCliRequest(id(first), 'tool_session')).rejects.toThrow();
    await expect(gatekeeper.approveCliRequest(id(first), 'input_session')).rejects.toThrow();
    await gatekeeper.approveCliRequest(id(first), 'single');
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: true });
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: false });
    expect(await enforcer.authorize({ ...request, provider: 'other' })).toMatchObject({ allowed: false });
    expect(await enforcer.authorize({ ...request, path: '/other' })).toMatchObject({ allowed: false });
  });
  it('rejects pre-existing tool-wide approvals for both GET and remote discovery', async () => {
    const { gatekeeper, enforcer } = fixture([readGuard()]);
    const requestId = await gatekeeper.createCliApprovalRequest({ toolName: 'integration_request', toolInput: {},
      riskLevel: 'safe', riskScore: 0, irreversible: false, denyReason: 'legacy host approval', allowedScopes: ['tool_session'] });
    await gatekeeper.approveCliRequest(requestId, 'tool_session');
    expect(await enforcer.authorize({ ...input, method: 'GET' })).toMatchObject({ allowed: false });
    expect(await enforcer.evaluateDiscovery('gmail')).toBe(false);
  });
  it('records attribution outside the hash and audits the consuming entry point', async () => {
    const { gatekeeper, enforcer } = fixture();
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const first = await enforcer.authorize(input, undefined, { entry_point: 'mcp_aql_execute' });
    const originalRecord = gatekeeper.getPendingCliApprovals()[0];
    expect(originalRecord.entry_point).toBe('mcp_aql_execute');
    const second = await enforcer.authorize(input, undefined, { entry_point: 'mcp_aql' });
    const secondRecord = gatekeeper.getPendingCliApprovals().find(record => record.requestId === id(second));
    expect(secondRecord?.toolInputHash).toBe(originalRecord.toolInputHash);
    expect(secondRecord?.entry_point).toBe('mcp_aql');
    await gatekeeper.approveCliRequest(id(first), 'single');
    expect(await enforcer.authorize(input, undefined, { entry_point: 'promoted_tool' })).toMatchObject({ allowed: true });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ type: 'CLI_APPROVAL_CONSUMED', additionalData: expect.objectContaining({ entry_point: 'promoted_tool' }) }));
  });

  it.each([
    { provider: 'other' }, { method: 'DELETE' }, { path: '/elsewhere' },
    { path: '/messages?q=changed' }, { query: { q: 'changed' } }, { body: { text: 'changed' } },
  ])('rejects request mutation %j without consuming the original approval', async mutation => {
    const { enforcer, gatekeeper } = fixture();
    const first = await enforcer.authorize(input);
    await gatekeeper.approveCliRequest(id(first), 'single');
    expect(await enforcer.authorize({ ...input, ...mutation })).toMatchObject({ allowed: false });
    expect(await enforcer.authorize(input)).toMatchObject({ allowed: true });
  });
  function observeMigrationWarnings() {
    const messages: string[] = [];
    jest.spyOn(logger, 'warn').mockImplementation(message => {
      if (typeof message === 'string' && message.startsWith('Integration policy on ')) messages.push(message);
    });
    return messages;
  }

  const prefixed = 'mcp__DollhouseMCP__integration_request';
  const get = { provider: 'gmail', method: 'GET', path: '/messages' };
  const allowAdvice = 'Removing the last external allow can remove the allowlist';
  const wildcardAdvice = 'Check which servers and tools the wildcard matches';
  const scopeAdvice = 'integration_request:<scope>';
  const hookAdvice = 'See “Check integration changes” in the migration guide';
  const operationAllowAdvice = "The prefixed tool name had no effect in this operation list. Integration requests are allowed by default at the operation level, and an operation allow does not bypass request-level checks or write approval.";
  it.each([
    ['deny', prefixed, "gatekeeper.deny: ['integration_request']"],
    ['confirm', prefixed, "gatekeeper.confirm: ['integration_request']"],
    ['allow', prefixed, operationAllowAdvice],
    ['denyPatterns', prefixed, hookAdvice],
    ['confirmPatterns', prefixed, hookAdvice],
    ['allowPatterns', prefixed, allowAdvice],
    ['deny', prefixed + ':write', scopeAdvice],
    ['denyPatterns', prefixed + ':gmail:POST:/private-path', scopeAdvice],
    ['confirm', prefixed + '*', wildcardAdvice],
    ['allowPatterns', 'mcp__DollhouseMCP__*', wildcardAdvice],
    ['allowPatterns', 'mcp__*', wildcardAdvice],
    ['denyPatterns', 'mcp__Tea?__integration_request', wildcardAdvice],
  ])('explains %s for %s once per version', async (field, pattern, advice) => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'Team';
    const element = guard('deny');
    const external = field.endsWith('Patterns');
    const rule = { [field]: [pattern] };
    element.metadata.gatekeeper = external ? { externalRestrictions: { description: 'Legacy', ...rule } } : rule;
    const before = JSON.stringify(element);
    const messages = observeMigrationWarnings();
    const { enforcer } = fixture([element]);
    await enforcer.authorize(get);
    await enforcer.authorize(get);
    expect(JSON.stringify(element)).toBe(before);
    expect(messages).toHaveLength(1);
    const [text] = messages;
    expect(text).toContain((external ? 'gatekeeper.externalRestrictions.' : 'gatekeeper.') + field);
    expect(text).toContain(advice);
    expect(text).not.toContain('/private-path');
    if (field === 'allow') expect(text).not.toContain('external allow');
    else if (advice.startsWith('gatekeeper.')) expect(text).toContain('had no effect');
    else expect(text).not.toContain("['integration_request']");
    if (field === 'allowPatterns') expect(text).toContain(allowAdvice);
    element.metadata.version = '2';
    await enforcer.authorize(get);
    expect(messages).toHaveLength(2);
  });

  it('ignores other servers and separates identical entries when their alias is configured', async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = undefined;
    const element = guard('deny');
    const deny = ['mcp__Team__integration_request', 'mcp__other__integration_request'];
    element.metadata.gatekeeper = { deny, externalRestrictions: { description: 'Legacy', denyPatterns: deny } };
    const messages = observeMigrationWarnings();
    const { enforcer } = fixture([element]);
    expect(await enforcer.authorize(get)).toMatchObject({ allowed: true });
    expect(messages).toHaveLength(0);
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'Team';
    expect(await enforcer.authorize(get)).toMatchObject({ allowed: true });
    expect(messages).toHaveLength(2);
    expect(messages).toContainEqual(expect.stringContaining("gatekeeper.deny: ['integration_request']"));
    expect(messages).toContainEqual(expect.stringContaining('gatekeeper.externalRestrictions.denyPatterns'));
  });

  it('preserves request-level write denial, allowed reads and unmatched allowlist refusal', async () => {
    settings.DOLLHOUSE_INTEGRATION_WRITE_APPROVAL = 'off';
    const element = guard('deny');
    const rules = { description: 'Scoped', denyPatterns: [prefixed, 'integration_request:write'], allowPatterns: ['integration_request'] };
    element.metadata.gatekeeper = { externalRestrictions: rules };
    const { enforcer } = fixture([element]);
    const denied = { allowed: false, error: { code: 'integration_request_denied_by_policy' } };
    expect(await enforcer.authorize(get)).toMatchObject({ allowed: true });
    expect(await enforcer.authorize(input)).toMatchObject(denied);
    rules.allowPatterns = [prefixed];
    expect(await enforcer.authorize(get)).toMatchObject(denied);
  });

  it('retains exact-input session reuse for ordinary reads and refuses reuse after pattern confirm is activated', async () => {
    const elements: ActiveElement[] = [];
    const { gatekeeper, enforcer } = fixture(elements);
    const request = { provider: 'gmail', method: 'GET', path: '/messages' };
    const requestId = await gatekeeper.createCliApprovalRequest({
      toolName: 'integration_request', toolInput: { ...request, read_write_class: 'read' },
      riskLevel: 'safe', riskScore: 0, irreversible: false, denyReason: 'legacy exact-input read',
    });
    await gatekeeper.approveCliRequest(requestId, 'input_session');
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await enforcer.authorize(request)).toMatchObject({ allowed: true, approvalContext: { requestId, scope: 'input_session' } });
    }
    expect((await enforcer.authorize({ ...request, path: '/other' })).approvalContext).toBeUndefined();
    elements.push(readGuard());
    expect(await enforcer.authorize(request)).toMatchObject({ allowed: false, approvalRequest: { allowedScopes: ['single'] } });
  });

});
