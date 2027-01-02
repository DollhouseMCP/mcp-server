import { evaluateHostedHookPolicy } from '../../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { describe, expect, it, jest } from '@jest/globals';
import { GatekeeperHandler, type GatekeeperHandlerDeps } from '../../../../src/handlers/mcp-aql/GatekeeperHandler.js';
import { Gatekeeper } from '../../../../src/handlers/mcp-aql/Gatekeeper.js';
import { OperationRegistry } from '../../../../src/handlers/mcp-aql/OperationRegistry.js';
import { RateLimiterFactory } from '../../../../src/utils/RateLimiter.js';
import { classifyTool } from '../../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import type { HandlerRegistry } from '../../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { ContextTracker } from '../../../../src/security/encryption/ContextTracker.js';

function fixture(contextTracker?: ContextTracker) {
  const collect = jest.fn<GatekeeperHandlerDeps['getActiveElements']>().mockResolvedValue([]);
  const report = jest.fn<GatekeeperHandlerDeps['getPolicyReportElements']>().mockResolvedValue({ items: [], failures: [], complete: true });
  const gatekeeper = new Gatekeeper(undefined, { enableAuditLogging: false });
  const enforce = jest.spyOn(gatekeeper, 'enforce');
  const recordConfirmation = jest.spyOn(gatekeeper, 'recordConfirmation');
  const createApproval = jest.spyOn(gatekeeper, 'createCliApprovalRequest');
  const operations = new OperationRegistry();
  const limiter = RateLimiterFactory.createPermissionPromptLimiter();
  const consume = jest.spyOn(limiter, 'consumeToken');
  const handler = new GatekeeperHandler({
    handlers: {} as HandlerRegistry, operations, gatekeeper, executingAgents: new Map(), contextTracker,
    getActiveElements: collect, getPolicyReportElements: report,
    getEndpointForOperation: operation => operations.getRoute(operation)!.endpoint,
    resolvePermissionPromptLimiter: () => limiter,
    resolveCliApprovalLimiter: () => RateLimiterFactory.createCliApprovalLimiter(),
    resolveVerificationRateLimiter: () => ({ isLimited: () => false, recordFailure: () => false }),
    verificationMetrics: { recordAttempt() {}, recordSuccess() {}, recordFailure() {}, recordExpired() {}, recordInvalidFormat() {}, recordRateLimited() {} },
    issueDeadlockReliefChallenge: () => undefined, completeDeadlockRelief: async () => undefined,
    reserveDeadlockReliefRequest: () => undefined, performApprovedDeadlockRelief: async () => undefined,
    buildRateLimitDeny: () => ({ behavior: 'deny' }),
  });
  return { handler, collect, report, gatekeeper, enforce, recordConfirmation, createApproval, consume };
}

const PROMPT = { tool_name: 'Write', input: { file_path: '/tmp/result.txt', content: 'hello' }, agent_identity: 'worker' };
const CONFIRM = { operation: 'create_element', element_type: 'skill' };

describe('GatekeeperHandler policy acquisition failures', () => {
  it('discloses incomplete dashboard policy reports alongside surviving policies', async () => {
    const f = fixture();
    const failures = [{ type: 'skill', reference: 'broken', reason: 'Definition is unreadable' }];
    f.report.mockResolvedValue({
      items: [{ type: 'skill', name: 'healthy', metadata: {} }], failures, complete: false,
    });
    await expect(f.handler.dispatch('getEffectiveCliPolicies', { reporting_scope: 'dashboard' })).resolves.toMatchObject({
      activeElementCount: 1, complete: false, failures, enforcementReady: false,
      elements: [expect.objectContaining({ name: 'healthy' })],
    });
    expect(f.collect).not.toHaveBeenCalled();
  });
  it('returns a normal deny for permission_prompt when element collection fails', async () => {
    const f = fixture();
    expect(classifyTool(PROMPT.tool_name, PROMPT.input).behavior).toBe('evaluate');
    f.collect.mockRejectedValue(new Error('private storage detail'));
    await expect(f.handler.dispatch('permissionPrompt', PROMPT)).resolves.toMatchObject({
      behavior: 'deny', agent_identity: 'worker', classification: { stage: 'element_policy' },
    });
    expect(f.collect).toHaveBeenCalledTimes(1);
    expect(f.createApproval).not.toHaveBeenCalled();
    expect(f.consume).toHaveBeenCalledTimes(1);
    expect(f.gatekeeper.isPermissionPromptActive).toBe(true);
  });

  it('audits policy collection denial once without leaking the collector error', async () => {
    const f = fixture();
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const error = new Error('private storage detail');
    f.collect.mockRejectedValue(error);
    const response = await f.handler.dispatch('permissionPrompt', PROMPT);
    const denials = audit.mock.calls.filter(([event]) => event.type === 'PERMISSION_PROMPT_DENIED');
    expect(denials).toHaveLength(1);
    expect(denials[0][0]).toEqual({
      type: 'PERMISSION_PROMPT_DENIED', severity: 'MEDIUM',
      source: 'MCPAQLHandler.dispatchGatekeeper.permissionPrompt',
      details: 'Permission denied for Write: policy_collection_failed',
      additionalData: { toolName: 'Write', riskLevel: classifyTool(PROMPT.tool_name, PROMPT.input).riskLevel,
        agentIdentity: 'worker', reason: 'policy_collection_failed' },
    });
    expect(JSON.stringify({ response, denials })).not.toContain(error.message);
    expect(JSON.stringify({ response, denials })).not.toContain(error.stack);
  });

  it('fails closed when an ordinary static allow cannot collect policy', async () => {
    const f = fixture();
    f.collect.mockRejectedValue(new Error('unreachable collector'));
    await expect(f.handler.dispatch('permissionPrompt', { tool_name: 'Read', input: { file_path: '/tmp/result.txt' } }))
      .resolves.toMatchObject({ behavior: 'deny', classification: { stage: 'element_policy' } });
    expect(f.collect).toHaveBeenCalledTimes(1);
  });

  it('refuses confirmation on collection failure without recording approval', async () => {
    const f = fixture();
    const error = new Error('policy storage unavailable');
    f.collect.mockRejectedValue(error);
    await expect(f.handler.dispatch('confirm', CONFIRM)).rejects.toBe(error);
    expect(f.enforce).not.toHaveBeenCalled();
    expect(f.recordConfirmation).not.toHaveBeenCalled();
  });

  it('retains the confirmation sandbox check when collection succeeds', async () => {
    const f = fixture();
    f.collect.mockResolvedValue([{ type: 'skill', name: 'sandbox', metadata: { gatekeeper: { deny: ['confirm_operation'] } } }]);
    await expect(f.handler.dispatch('confirm', CONFIRM)).rejects.toThrow(
      'blocks explicit confirm_operation requests. Existing grants remain valid. Ordinary pending calls still auto-confirm for that dispatch only.',
    );
    expect(f.enforce).not.toHaveBeenCalled();
    expect(f.recordConfirmation).not.toHaveBeenCalled();
  });

  it('retains target policy denial when the sandbox permits confirmations', async () => {
    const f = fixture();
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { gatekeeper: { deny: ['create_element'] } } }]);
    await expect(f.handler.dispatch('confirm', CONFIRM)).rejects.toThrow('denied by policy and cannot be confirmed');
    expect(f.enforce).toHaveBeenCalledWith(expect.objectContaining({ operation: 'create_element', endpoint: 'CREATE',
      elementType: 'skill', activeElements: expect.arrayContaining([expect.objectContaining({ name: 'guard' })]) }), expect.any(OperationRegistry));
    expect(f.recordConfirmation).not.toHaveBeenCalled();
  });

  it('still records a permitted target confirmation', async () => {
    const f = fixture();
    await expect(f.handler.dispatch('confirm', CONFIRM)).resolves.toMatchObject({ confirmed: true });
    expect(f.enforce).toHaveBeenCalledTimes(1);
    expect(f.recordConfirmation).toHaveBeenCalledTimes(1);
  });
});

describe('Effective tool policy across entry points', () => {
  const read = { tool_name: 'Read', input: { file_path: 'notes.txt' } };
  it.each([
    { rules: { denyPatterns: ['Read'] }, effective: 'deny', stage: 'element_policy', hook: 'deny' },
    { rules: { confirmPatterns: ['Grep'], allowPatterns: ['Glob'] }, effective: 'deny', stage: 'element_policy', hook: 'deny' },
    { rules: { confirmPatterns: ['Read'], allowPatterns: ['Glob'] }, effective: 'deny', stage: 'element_policy', hook: 'deny' },
    { rules: { confirmPatterns: ['Read'], allowPatterns: ['Read'] }, effective: 'confirm', stage: 'approval_required', hook: 'ask' },
    { rules: { confirmPatterns: ['Read'] }, effective: 'confirm', stage: 'approval_required', hook: 'ask' },
    { rules: {}, effective: 'allow', stage: 'static_classification', hook: 'allow' },
  ])('applies $effective to a static read', async ({ rules, effective, stage, hook }) => {
    const f = fixture();
    f.createApproval.mockResolvedValue('cli-read');
    const lookup = jest.spyOn(f.gatekeeper, 'checkCliApprovalForInput');
    const elements = [{ type: 'skill', name: 'review', metadata: { name: 'review',
      gatekeeper: { externalRestrictions: { description: 'read guard', ...rules } } } }];
    f.collect.mockResolvedValue(elements);
    await expect(f.handler.dispatch('getEffectiveCliPolicies', { tool_name: read.tool_name, tool_input: read.input }))
      .resolves.toMatchObject({ evaluation: { staticClassification: { behavior: 'allow' }, finalBehavior: effective,
        denialKind: effective === 'deny' ? 'hard' : undefined } });
    await expect(evaluateHostedHookPolicy(read, elements)).resolves.toMatchObject({ decision: hook });
    await expect(f.handler.dispatch('evaluatePermission', { ...read, platform: 'antigravity' }))
      .resolves.toMatchObject({ decision: hook });
    expect(f.createApproval).not.toHaveBeenCalled();
    const prompt = await f.handler.dispatch('permissionPrompt', read);
    expect(prompt).toMatchObject({
      behavior: effective === 'allow' ? 'allow' : 'deny', classification: { stage },
    });
    if (effective === 'deny') expect(prompt).toHaveProperty('denialKind', 'hard');
    else expect(prompt).not.toHaveProperty('denialKind');
    expect(f.createApproval).toHaveBeenCalledTimes(effective === 'confirm' ? 1 : 0);
    expect(lookup).toHaveBeenCalledTimes(effective === 'confirm' ? 1 : 0);
  });

  it('binds a risk approval to the same policy sources in either order', async () => {
    const f = fixture();
    f.createApproval.mockResolvedValue('cli-risk');
    const elements = ['second', 'first'].map(name => ({ type: 'skill', name, metadata: { name,
      gatekeeper: { externalRestrictions: { description: name, approvalPolicy: { requireApproval: ['moderate' as const] } } },
    } }));
    for (const order of [elements, [...elements].reverse()]) {
      f.collect.mockResolvedValue(order);
      await f.handler.dispatch('permissionPrompt', PROMPT);
    }
    expect(f.createApproval.mock.calls.map(([request]) => request.policySource))
      .toEqual(['skill:first, skill:second', 'skill:first, skill:second']);
  });

  it('exempts only the server recovery endpoint from a matching restriction', async () => {
    const f = fixture();
    const input = { operation: 'release_deadlock' };
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { name: 'guard',
      gatekeeper: { externalRestrictions: { description: 'locked', denyPatterns: ['mcp__*'] } } } }]);
    const prompt = (tool_name: string) => f.handler.dispatch('permissionPrompt', { tool_name, input });
    await expect(prompt('mcp__DollhouseMCP__mcp_aql_create')).resolves.toMatchObject({ behavior: 'allow' });
    expect(f.collect).not.toHaveBeenCalled();
    await expect(prompt('mcp__other__mcp_aql_create')).resolves.toMatchObject({ behavior: 'deny' });
    expect(f.collect).toHaveBeenCalledTimes(1);
  });
});

describe('Approval-required denial text by transport', () => {
  const edit = { tool_name: 'Edit', input: { file_path: 'src/index.ts', old_string: 'a', new_string: 'b' } };
  const policy = [{ type: 'persona', name: 'reviewer', metadata: { name: 'reviewer',
    gatekeeper: { externalRestrictions: { description: 'review edits', approvalPolicy: { requireApproval: ['moderate' as const] } } } } }];
  const stdioText = 'Requires human approval. Request ID: cli-text. This denial grants no permission. To ask the user, call { operation: "approve_cli_permission", params: { request_id: "cli-text" } }: it opens a local approval dialog, and the tool stays blocked unless the user approves there.';
  const relayText = 'Requires human approval. Request ID: cli-text. This denial grants no permission. Do not approve it yourself: an approval may be relayed with { operation: "approve_cli_permission", params: { request_id: "cli-text" } } only after the operator has explicitly approved this request.';

  it.each([
    ['stdio', stdioText],
    ['http', relayText],
    [undefined, relayText],
  ] as const)('states the %s denial and grants nothing', async (transport, expected) => {
    const tracker = new ContextTracker();
    const f = fixture(tracker);
    f.collect.mockResolvedValue(policy);
    f.createApproval.mockResolvedValue('cli-text');
    const prompt = () => f.handler.dispatch('permissionPrompt', edit);
    const response = transport === undefined ? await prompt() : await tracker.runAsync({
      type: 'test', timestamp: Date.now(), session: {
        userId: 'local-user', sessionId: `approval-${transport}`, tenantId: null, transport, createdAt: Date.now(), roles: ['admin'],
      },
    }, prompt);
    expect(response).toMatchObject({
      behavior: 'deny', message: expected,
      classification: { stage: 'approval_required' }, approvalRequest: { requestId: 'cli-text', toolName: 'Edit' },
    });
    expect((response as { message: string }).message).not.toContain('scope');
    expect(f.createApproval).toHaveBeenCalledTimes(1);
    await expect(f.gatekeeper.checkCliApprovalForInput('Edit', edit.input)).resolves.toBeFalsy();
  });
});
