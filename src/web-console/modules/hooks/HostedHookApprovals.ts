import { GatekeeperSession } from '../../../handlers/mcp-aql/GatekeeperSession.js';
import type { IConfirmationStore } from '../../../state/IConfirmationStore.js';
import { redactToolInput, type AuditHmacResolver } from '../../../security/toolRedaction.js';
import type { ActiveElement } from '../../../handlers/mcp-aql/policies/ElementPolicies.js';
import type { HookEvaluationInput } from '../../../utils/permissionHookSessions.js';
import type { HookCredential, HookStore } from './HookTypes.js';

/** Console's existing ApprovalModule decides these ordinary session approvals. */
export class HostedHookApprovals {
  constructor(private readonly options: {
    store: HookStore;
    auditHmac: AuditHmacResolver;
    confirmationStore: (userId: string, sessionId: string) => IConfirmationStore;
  }) {}

  async checkOrRequest(c: HookCredential, sessionId: string, input: HookEvaluationInput, policy: ActiveElement[]): Promise<{ allowed: boolean; approvalId?: string }> {
    // Installation, credential revision, session and current policy participate
    // in the exact-input proof. Another installation or changed policy cannot
    // spend this approval, even with an identical command.
    const policyHashes = await Promise.all(policy.map(async element =>
      (await redactToolInput('HookPolicy', { element }, this.options.auditHmac)).hash));
    const bound = { ...input.input, __hookBinding: { installationId: c.installationId, version: c.version, sessionId,
      policy: policyHashes.sort() } };
    const confirmation = metadataOnlyStore(this.options.confirmationStore(c.userId, sessionId));
    const session = new GatekeeperSession(undefined, 100, 100, confirmation, sessionId, this.options.auditHmac);
    await session.initialize();
    const approved = await session.checkCliApprovalForInput(input.tool_name, bound, { allowToolSession: false, allowInputSession: false });
    if (approved) {
      await confirmation.persist();
      if (await this.options.store.claimApproval(c.userId, c.id, approved.requestId)) return { allowed: true };
    }
    const hash = (await redactToolInput(input.tool_name, bound, this.options.auditHmac)).hash;
    const pending = session.getAllCliApprovals().find(r => r.toolName === input.tool_name && r.toolInputHash === hash &&
      !r.consumed && !r.approvedAt && !r.deniedAt && !r.expiredAt && !r.cancelledAt && Date.parse(r.requestedAt) + (r.ttlMs ?? 300000) > Date.now());
    if (pending) return { allowed: false, approvalId: pending.requestId };
    const approvalId = await session.createCliApprovalRequest({ toolName: input.tool_name, toolInput: bound,
      riskLevel: 'high', riskScore: 100, irreversible: false, allowedScopes: ['single'],
      denyReason: 'Hosted hook confirmation required. Review the original call in your client, then approve this exact request and retry.',
      policySource: 'hosted_hook', ttlMs: 300000 }, true);
    await confirmation.persist();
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
