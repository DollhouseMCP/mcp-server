import type { HookApprovalGrant } from './HookApprovalGrant.js';
import type { ActiveElement } from '../../../handlers/mcp-aql/policies/ElementPolicies.js';
import { integrityWarning, type ModelIntegrity } from '../../../utils/modelIntegrity.js';
import { randomUUID } from 'node:crypto';
import type { HookCredential, HookStore, HookDecisionAudit } from './HookTypes.js';
import type { IRuntimeSessionControlStore, RuntimeSessionPresence } from '../../services/runtime/IRuntimeSessionControlStore.js';
import { verifiedHookHost } from '../../../utils/localPermissionHookSessions.js';
import { evaluateHookSessions, selectHookSessions, type HookEvaluationInput, type HookPolicyResult, type VerifiedHookPolicySession } from '../../../utils/permissionHookSessions.js';
import { formatPermissionResponse } from '../../../handlers/mcp-aql/evaluatePermission.js';
import { redactToolInput, type AuditHmacResolver } from '../../../security/toolRedaction.js';
import { evaluateHostedHookPolicy, type HostedHookPolicyReader } from './HostedHookPolicy.js';
import type { HostedHookApprovals } from './HostedHookApprovals.js';
import type { HookRateLimiter } from './HookRateLimiter.js';

const NATIVE_ASK_HOSTS = new Set(['claude_code', 'vscode', 'cursor', 'antigravity', 'custom']);
type Outcome = { status: number; body: Record<string, unknown> };
interface EvaluationState {
  sessions: string[];
  approvalsRequired: boolean;
  grants: HookApprovalGrant[];
  snapshots: Map<string, ActiveElement[]>;
  report?: ModelIntegrity;
}

export class HostedHookService {
  constructor(readonly options: {
    store: HookStore; runtime: IRuntimeSessionControlStore; policy: HostedHookPolicyReader;
    approvals: HostedHookApprovals; limiter: HookRateLimiter; auditHmac: AuditHmacResolver;
  }) {}

  async evaluate(c: HookCredential, input: HookEvaluationInput, native: boolean, report?: ModelIntegrity): Promise<Outcome> {
    const state: EvaluationState = { sessions: [], approvalsRequired: false, grants: [], snapshots: new Map(), report };
    let auditHash: string;
    try { auditHash = (await redactToolInput(input.tool_name, input.input, this.options.auditHmac)).hash; }
    catch { return outage('evaluation_unavailable'); }
    let result: HookPolicyResult, code: HookDecisionAudit['reasonCode'];
    try {
      if (!await this.options.limiter.consume(c)) {
        result = { status: 'outage', code: 'rate_limited' }; code = 'rate_limited';
      } else {
        result = await this.evaluateBinding(c, input, state);
        code = decisionReasonCode(result, state.approvalsRequired);
      }
    } catch { result = { status: 'outage', code: 'evaluation_failed' }; code = 'evaluation_unavailable'; }
    const saved = await this.persistDecision(c, input, auditHash, state, result, code);
    if (!saved) return outage('evaluation_unavailable');
    result = saved.result; code = saved.code;
    if ('status' in result) return outage(code, code === 'rate_limited' ? 429 : 503);
    const response = { ...formatPermissionResponse(result.decision, c.hostPlatform, input.input, result.reason), ...integrityWarning(report) };
    return { status: 200, body: native ? response : { ...response, _dollhouseHook: { version: 1, installationId: c.installationId } } };
  }

  private async persistDecision(c: HookCredential, input: HookEvaluationInput, auditHash: string,
    state: EvaluationState, result: HookPolicyResult, code: HookDecisionAudit['reasonCode']) {
    let audit: HookDecisionAudit = { id: randomUUID(), userId: c.userId, credentialId: c.id, installationId: c.installationId,
      toolName: input.tool_name, inputHash: auditHash, decision: 'decision' in result ? result.decision : 'outage',
      reasonCode: code, sessionIds: state.sessions, createdAt: new Date(),
      ...(state.report ? { model_integrity: state.report } : {}) };
    try {
      if ('decision' in result && result.decision === 'allow' && state.grants.length) {
        // The allowing audit and ALL grant receipts commit together. An audit
        // failure cannot burn approvals without authorizing the call.
        const check = { snapshots: state.snapshots, reader: this.options.policy };
        if (await this.options.store.claimApprovals(c, state.grants, check, audit)) return { result, code };
        result = { status: 'outage', code: 'session_unavailable' }; code = 'session_unavailable';
        audit = { ...audit, decision: 'outage', reasonCode: code };
      }
      await this.options.store.audit(audit);
      return { result, code };
    } catch { return null; }
  }

  private async evaluateBinding(c: HookCredential, input: HookEvaluationInput,
    state: EvaluationState): Promise<HookPolicyResult> {
    const present = await this.presence(c);
    const verified: VerifiedHookPolicySession[] = present.map(p => ({
      id: p.sessionId, hostPlatform: c.hostPlatform, connectionId: presenceKey(p),
      isActive: async () => {
        const now = await this.options.runtime.findPresence(p.sessionId);
        return Boolean(now && matches(c, now) && presenceKey(now) === presenceKey(p));
      },
      evaluate: () => this.evaluateSession(c, p.sessionId, input, state),
    }));
    const selected = selectHookSessions({ installationId: c.installationId, hostPlatform: c.hostPlatform,
      scope: c.scope, bindingMode: c.bindingMode, ...(c.pinnedSessionId ? { pinnedSessionId: c.pinnedSessionId } : {}) }, verified);
    if (!selected) return this.evaluateBaseline(c, input, present);
    state.sessions.push(...selected.map(s => s.id));
    const result = await evaluateHookSessions(selected, input);
    if (!c.pinnedSessionId && (!('decision' in result) || result.decision !== 'deny')) {
      const current = await this.presence(c);
      if (membership(current) !== membership(present)) return { status: 'outage', code: 'session_unavailable' };
    }
    return result;
  }

  private async evaluateSession(c: HookCredential, sessionId: string, input: HookEvaluationInput,
    state: EvaluationState): Promise<HookPolicyResult> {
    const policy = structuredClone(await this.options.policy.load(c.userId, sessionId));
    state.snapshots.set(sessionId, policy);
    const result = await evaluateHostedHookPolicy(input, policy);
    if (!('decision' in result) || result.decision !== 'ask' || NATIVE_ASK_HOSTS.has(c.hostPlatform)) return result;
    const approval = await this.options.approvals.prepare(c, sessionId, input, policy);
    if (approval.allowed && approval.grant) { state.grants.push(approval.grant); return { decision: 'allow' }; }
    state.approvalsRequired = true;
    return { decision: 'ask', reason: (result.reason ? result.reason + ' ' : '') + 'Approve request ' + approval.approvalId + ' in Console Sessions (' + sessionId + '), then retry the same tool call. No tool call has run.' };
  }

  private async evaluateBaseline(c: HookCredential, input: HookEvaluationInput, present: RuntimeSessionPresence[]): Promise<HookPolicyResult> {
    if (c.pinnedSessionId || present.length || c.zeroSessionPolicy !== 'baseline') return { status: 'outage', code: 'session_unavailable' };
    const policy = await this.options.policy.load(c.userId, 'hook-baseline:' + c.installationId, c.baselineElements);
    const result = await evaluateHostedHookPolicy(input, policy);
    return (await this.presence(c)).length ? { status: 'outage', code: 'session_unavailable' } : result;
  }

  async presence(c: Pick<HookCredential, 'userId' | 'hostPlatform'>): Promise<RuntimeSessionPresence[]> {
    const all = await this.options.runtime.listPresenceByUser(c.userId, { limit: 500 });
    // Never truncate the union silently when the tenant's inventory is full.
    if (all.length >= 500) throw new Error('Verified session inventory exceeds its bound');
    return all.filter(p => matches(c, p));
  }
}
function matches(c: Pick<HookCredential, 'userId' | 'hostPlatform'>, p: RuntimeSessionPresence): boolean {
  return p.userId === c.userId && p.transport === 'streamable-http' && p.status === 'active' &&
    p.closedAt === null && p.leaseUntil.getTime() > Date.now() && verifiedHookHost(p.clientInfo?.name) === c.hostPlatform;
}
function presenceKey(p: RuntimeSessionPresence): string { return p.sessionId + ':' + p.replicaId + ':' + p.startedAt.toISOString(); }
function membership(p: RuntimeSessionPresence[]): string { return p.map(presenceKey).sort((a, b) => a.localeCompare(b)).join(','); }
export function outage(code = 'session_unavailable', status = 503): Outcome {
  return { status, body: { status: 'outage', code, reason: 'Hosted hook evaluation is unavailable; no permission was granted.' } };
}

function decisionReasonCode(result: HookPolicyResult, approvalsRequired: boolean): HookDecisionAudit['reasonCode'] {
  if ('status' in result) return 'session_unavailable';
  return approvalsRequired && result.decision === 'ask' ? 'approval_required' : 'policy';
}
