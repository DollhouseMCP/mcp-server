import { usableHookApproval, type HookApprovalGrant } from './HookApprovalGrant.js';
import { GatekeeperSession, type ApprovalNotifier } from '../../../handlers/mcp-aql/GatekeeperSession.js';
import type { IConfirmationStore } from '../../../state/IConfirmationStore.js';
import { redactToolInput, type AuditHmacResolver } from '../../../security/toolRedaction.js';
import type { ActiveElement } from '../../../handlers/mcp-aql/policies/ElementPolicies.js';
import type { HookEvaluationInput } from '../../../utils/permissionHookSessions.js';
import type { HookCredential } from './HookTypes.js';

/** Console's existing ApprovalModule decides these ordinary session approvals. */
export class HostedHookApprovals {
  constructor(private readonly options: {
    auditHmac: AuditHmacResolver;
    onApprovalCreated?: ApprovalNotifier;
    confirmationStore: (userId: string, sessionId: string) => IConfirmationStore;
  }) {}

  async prepare(c: HookCredential, sessionId: string, input: HookEvaluationInput, policy: ActiveElement[]): Promise<{ allowed: boolean; approvalId?: string; grant?: HookApprovalGrant }> {
    // Installation, credential revision, session and current policy participate
    // in the exact-input proof. Another installation or changed policy cannot
    // spend this approval, even with an identical command.
    const policyHashes = await Promise.all(policy.map(async element =>
      (await redactToolInput('HookPolicy', { element }, this.options.auditHmac)).hash));
    policyHashes.sort((a, b) => a.localeCompare(b));
    const bound = { ...input.input, __hookBinding: { credentialId: c.id, installationId: c.installationId, version: c.version, sessionId,
      policy: policyHashes } };
    const confirmation = metadataOnlyStore(this.options.confirmationStore(c.userId, sessionId));
    const session = new GatekeeperSession(undefined, 100, 100, confirmation, sessionId, this.options.auditHmac,
      this.options.onApprovalCreated?.(c.userId));
    await session.initialize();
    const hash = (await redactToolInput(input.tool_name, bound, this.options.auditHmac)).hash;
    const approved = await session.checkCliApprovalForInput(input.tool_name, bound, {
      allowToolSession: false, allowInputSession: false, consume: false,
    });
    if (approved && usableHookApproval(approved, hash)) return { allowed: true, grant: { sessionId, approvalId: approved.requestId, inputHash: hash } };
    const pending = session.getAllCliApprovals().find(r => r.toolName === input.tool_name && r.toolInputHash === hash &&
      !r.consumed && !r.approvedAt && !r.deniedAt && !r.expiredAt && !r.cancelledAt && Date.parse(r.requestedAt) + (r.ttlMs ?? 300000) > Date.now());
    if (pending) return { allowed: false, approvalId: pending.requestId };
    const approvalId = await session.createCliApprovalRequest({ toolName: input.tool_name, toolInput: bound,
      context: input.context,
      riskLevel: 'high', riskScore: 100, irreversible: false, allowedScopes: ['single'],
      denyReason: 'Hosted hook confirmation required. Review the original call in your client, then approve this exact request and retry.',
      policySource: 'hosted_hook', ttlMs: 300000, persistBeforeReturning: true }, true);
    return { allowed: false, approvalId };
  }
}

/** The shared redactor's display digest can contain ordinary strings. Hosted
 * persistence deliberately narrows that further, even if raw audit retention
 * was enabled for unrelated MCP tools by the operator. */
function metadataOnlyStore(store: IConfirmationStore): IConfirmationStore {
  return new Proxy(store, { get(target, property) {
    if (property === 'saveCliApproval' || property === 'saveCliSessionApproval') {
      return (key: string, record: Parameters<IConfirmationStore['saveCliApproval']>[1]) => target[property](key, {
        ...record, toolInputDigest: { input_hash: record.toolInputHash }, toolInputDetail: undefined,
      });
    }
    const value: unknown = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}
