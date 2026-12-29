/**
 * permission_prompt × ownership policy (Issue #3153).
 *
 * The non-interactive --permission-prompt-tool path must deny or request
 * human approval for mutations of PRs/issues the agent does not own, and
 * honour an approval that was already granted for the retry.
 */

import { describe, expect, it, jest } from '@jest/globals';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { GatekeeperHandler, type GatekeeperHandlerDeps } from '../../../../src/handlers/mcp-aql/GatekeeperHandler.js';
import { Gatekeeper } from '../../../../src/handlers/mcp-aql/Gatekeeper.js';
import type { OwnershipPolicyEvaluator } from '../../../../src/handlers/mcp-aql/evaluatePermission.js';
import { OperationRegistry } from '../../../../src/handlers/mcp-aql/OperationRegistry.js';
import { RateLimiterFactory } from '../../../../src/utils/RateLimiter.js';
import type { HandlerRegistry } from '../../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { classifyTool } from '../../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import { OwnershipPolicyService } from '../../../../src/handlers/mcp-aql/policies/OwnershipPolicyService.js';
import { OwnershipCache, type OwnershipResolver } from '../../../../src/handlers/mcp-aql/policies/OwnershipLookup.js';
import type { OwnershipDecision } from '../../../../src/handlers/mcp-aql/policies/OwnershipPolicy.js';

function fixture(decision: OwnershipDecision | undefined | Error, policy?: GatekeeperHandlerDeps['ownershipPolicy']) {
  const collect = jest.fn<GatekeeperHandlerDeps['getActiveElements']>().mockResolvedValue([]);
  const gatekeeper = new Gatekeeper(undefined, { enableAuditLogging: false });
  const createApproval = jest.spyOn(gatekeeper, 'createCliApprovalRequest').mockResolvedValue('cli-00000000-0000-4000-8000-000000000000');
  const checkApproval = jest.spyOn(gatekeeper, 'checkCliApprovalForInput');
  const operations = new OperationRegistry();
  const evaluate = jest.fn<OwnershipPolicyEvaluator['evaluate']>(async () => {
    if (decision instanceof Error) throw decision;
    return decision;
  });
  const handler = new GatekeeperHandler({
    handlers: {} as HandlerRegistry, operations, gatekeeper, executingAgents: new Map(),
    getActiveElements: collect, getPolicyReportElements: async () => ({ items: [], failures: [], complete: true }),
    getEndpointForOperation: operation => operations.getRoute(operation)!.endpoint,
    resolvePermissionPromptLimiter: () => RateLimiterFactory.createPermissionPromptLimiter(),
    resolveCliApprovalLimiter: () => RateLimiterFactory.createCliApprovalLimiter(),
    resolveVerificationRateLimiter: () => ({ isLimited: () => false, recordFailure: () => false }),
    verificationMetrics: { recordAttempt() {}, recordSuccess() {}, recordFailure() {}, recordExpired() {}, recordInvalidFormat() {}, recordRateLimited() {} },
    issueDeadlockReliefChallenge: () => undefined, completeDeadlockRelief: async () => undefined,
    reserveDeadlockReliefRequest: () => undefined, performApprovedDeadlockRelief: async () => undefined,
    buildRateLimitDeny: () => ({ behavior: 'deny' }),
    ownershipPolicy: policy ?? { evaluate },
  });
  return { handler, collect, createApproval, checkApproval, evaluate };
}

const MERGE = { tool_name: 'Bash', input: { command: 'gh pr merge 42 --squash' }, agent_identity: 'worker', session_id: 'sess-9', cwd: '/work/repo' };

describe('GatekeeperHandler permission_prompt ownership policy', () => {
  it('keeps validated display context separate from the policy, tool input and denial reason', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'lookup failed', policySource: 'ownership_policy' });
    const context = { session_label: 'release', reason: 'Bearer private-value' };
    const safe = { session_label: 'release', reason: '[REDACTED]' };
    const response = await f.handler.dispatch('permissionPrompt', { ...MERGE, context });
    expect(response).toMatchObject({ behavior: 'deny', approvalRequest: { reason: 'lookup failed', context: safe } });
    expect(f.createApproval).toHaveBeenCalledWith(expect.objectContaining({ toolInput: MERGE.input, context: safe }));
    expect(f.evaluate).toHaveBeenCalledWith('Bash', MERGE.input, { sessionId: 'sess-9', cwd: '/work/repo' });
    expect(JSON.stringify(response)).not.toContain('private-value');
  });

  it('rejects malformed context before evaluating or consuming an approval', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'lookup failed', policySource: 'ownership_policy' });
    const response = await f.handler.dispatch('permissionPrompt', { ...MERGE, context: { scope: 'tool_session' } });
    expect(response).toEqual({ behavior: 'deny', message: 'Invalid approval context' });
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(f.checkApproval).not.toHaveBeenCalled();
    expect(f.createApproval).not.toHaveBeenCalled();
  });

  it('denies a mutation of someone else\'s PR and audits it', async () => {
    const f = fixture({ behavior: 'deny', reason: 'authored by stranger', policySource: 'ownership_policy' });
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    await expect(f.handler.dispatch('permissionPrompt', MERGE)).resolves.toMatchObject({
      behavior: 'deny', message: 'authored by stranger', agent_identity: 'worker',
      classification: { stage: 'ownership_policy' },
    });
    expect(f.evaluate).toHaveBeenCalledWith('Bash', MERGE.input, { sessionId: 'sess-9', cwd: '/work/repo' });
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.createApproval).not.toHaveBeenCalled();
    expect(audit.mock.calls.some(([event]) => event.type === 'PERMISSION_PROMPT_DENIED' && event.additionalData?.policySource === 'ownership_policy')).toBe(true);
    audit.mockRestore();
  });

  it('creates an approval request when confirmation is required', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'lookup failed', policySource: 'ownership_policy' });
    await expect(f.handler.dispatch('permissionPrompt', MERGE)).resolves.toMatchObject({
      behavior: 'deny',
      classification: { stage: 'approval_required' },
      approvalRequest: { toolName: 'Bash', reason: 'lookup failed' },
    });
    expect(f.createApproval).toHaveBeenCalledWith(expect.objectContaining({ policySource: 'ownership_policy', denyReason: 'lookup failed' }));
  });

  it('honours an existing CLI approval on the retry', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'lookup failed', policySource: 'ownership_policy' });
    f.checkApproval.mockResolvedValue({ requestId: 'cli-approved', scope: 'single' } as any);
    await expect(f.handler.dispatch('permissionPrompt', MERGE)).resolves.toMatchObject({
      behavior: 'allow', classification: { stage: 'cli_approval' }, approvalContext: { requestId: 'cli-approved' },
    });
    expect(f.createApproval).not.toHaveBeenCalled();
  });

  it('lets an element deny win over an ownership confirm', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'lookup failed', policySource: 'ownership_policy' });
    f.collect.mockResolvedValue([{
      type: 'persona', name: 'locked',
      metadata: { gatekeeper: { externalRestrictions: { description: 'd', denyPatterns: ['Bash:gh pr merge*'] } } },
    } as any]);
    await expect(f.handler.dispatch('permissionPrompt', MERGE)).resolves.toMatchObject({
      behavior: 'deny', classification: { stage: 'element_policy' },
    });
    expect(f.createApproval).not.toHaveBeenCalled();
  });

  it('falls through to the default allow when the policy allows', async () => {
    const f = fixture({ behavior: 'allow', reason: 'own PR', policySource: 'ownership_policy' });
    await expect(f.handler.dispatch('permissionPrompt', MERGE)).resolves.toMatchObject({ behavior: 'allow', classification: { stage: 'default' } });
  });

  it('fails closed with an approval request when the policy throws', async () => {
    const f = fixture(new Error('gh exploded'));
    await expect(f.handler.dispatch('permissionPrompt', MERGE)).resolves.toMatchObject({
      behavior: 'deny', classification: { stage: 'approval_required' },
    });
    expect(f.createApproval).toHaveBeenCalledWith(expect.objectContaining({ policySource: 'ownership_policy' }));
  });

  it('enforces the policy in the evaluate_permission (hook) path too', async () => {
    const f = fixture({ behavior: 'deny', reason: 'authored by stranger', policySource: 'ownership_policy' });
    await expect(f.handler.dispatch('evaluatePermission', {
      tool_name: 'Bash', input: { command: 'gh pr merge 42' }, platform: 'claude_code', session_id: 'sess-9', cwd: '/work/repo',
    })).resolves.toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'authored by stranger' },
    });
    expect(f.evaluate).toHaveBeenCalledWith('Bash', { command: 'gh pr merge 42' }, { sessionId: 'sess-9', cwd: '/work/repo' });
    expect(f.collect).not.toHaveBeenCalled();
  });

  it('asks in the hook path when the policy requires confirmation', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'lookup failed', policySource: 'ownership_policy' });
    await expect(f.handler.dispatch('evaluatePermission', {
      tool_name: 'Bash', input: { command: 'git push' }, platform: 'claude_code', cwd: '/work/repo',
    })).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'lookup failed' } });
  });

  it('preserves a static read allow when ownership has no intent', async () => {
    const f = fixture(undefined);
    await expect(f.handler.dispatch('permissionPrompt', { tool_name: 'Bash', input: { command: 'gh pr view 42' } }))
      .resolves.toMatchObject({ behavior: 'allow', classification: { stage: 'static_classification' } });
    expect(f.evaluate).toHaveBeenCalledTimes(1);
    expect(f.collect).toHaveBeenCalledTimes(1);
  });

  it.each([
    'gh pr checks 5 && gh pr merge 5 --squash',
    'gh pr view 5; gh pr merge 5',
    'git status && git push origin someone-elses-branch',
  ])('gates statically allowed chained mutations in both entry points: %s', async (command) => {
    const input = { command };
    expect(classifyTool('Bash', input).behavior).toBe('allow');
    const lookup = jest.fn<OwnershipResolver['lookup']>().mockResolvedValue({ status: 'resolved', authorLogin: 'stranger' });
    const policy = new OwnershipPolicyService({
      config: { mode: 'confirm', ownerLogin: 'mickdarling', teammates: [] },
      resolver: { lookup, resolveOwnerLogin: async () => 'mickdarling' },
      cache: new OwnershipCache(),
    });
    const f = fixture(undefined, policy);
    await expect(f.handler.dispatch('permissionPrompt', { ...MERGE, input })).resolves.toMatchObject({
      behavior: 'deny', classification: { stage: 'approval_required' },
    });
    expect(f.createApproval).toHaveBeenCalledWith(expect.objectContaining({ policySource: 'ownership_policy' }));
    await expect(f.handler.dispatch('evaluatePermission', { ...MERGE, input, platform: 'claude_code' }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('reports the same ownership confirmation for a statically allowed command', async () => {
    const f = fixture({ behavior: 'confirm', reason: 'foreign PR', policySource: 'ownership_policy' });
    const tool_input = { command: 'gh pr view 5; gh pr merge 5' };
    await expect(f.handler.dispatch('getEffectiveCliPolicies', { tool_name: 'Bash', tool_input }))
      .resolves.toMatchObject({ evaluation: { finalBehavior: 'confirm', reason: 'foreign PR' } });
    expect(f.checkApproval).not.toHaveBeenCalled();
  });

  it('keeps a static deny final and skips ownership', async () => {
    const f = fixture({ behavior: 'allow', reason: 'own PR', policySource: 'ownership_policy' });
    const input = { command: 'rm -rf /' };
    expect(classifyTool('Bash', input).behavior).toBe('deny');
    await expect(f.handler.dispatch('permissionPrompt', { ...MERGE, input })).resolves.toMatchObject({
      behavior: 'deny', classification: { stage: 'static_classification' },
    });
    expect(f.evaluate).not.toHaveBeenCalled();
  });

  it.each([
    'gh issue edit 23 34 --add-label bug',
    'echo "$(gh pr close 7)"',
    ' '.repeat(4000) + 'gh pr close 7',
  ])('gates bulk, quoted and oversized mutations in both entry points: %s', async (command) => {
    const lookup = jest.fn<OwnershipResolver['lookup']>().mockImplementation(async intent => ({
      status: 'resolved', authorLogin: intent.selector === '23' ? 'mickdarling' : 'stranger',
    }));
    const policy = new OwnershipPolicyService({
      config: { mode: 'confirm', ownerLogin: 'mickdarling', teammates: [] },
      resolver: { lookup, resolveOwnerLogin: async () => 'mickdarling' }, cache: new OwnershipCache(),
    });
    const f = fixture(undefined, policy);
    const input = { command };
    await expect(f.handler.dispatch('permissionPrompt', { ...MERGE, input })).resolves.toMatchObject({
      behavior: 'deny', classification: { stage: 'approval_required' },
    });
    await expect(f.handler.dispatch('evaluatePermission', { ...MERGE, input, platform: 'claude_code' }))
      .resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
  });

});
