import { visitSequentially } from '../../../utils/visitSequentially.js';
import type { DatabaseInstance } from '../../../database/connection.js';
import { withPolicyReadTransaction, type PolicyReadContext } from '../../../storage/PolicyReadTransaction.js';
import type { ActiveElement } from '../../../handlers/mcp-aql/policies/ElementPolicies.js';
import { classifyTool, evaluateCliToolPolicy } from '../../../handlers/mcp-aql/policies/ToolClassification.js';
import { detectGitHubMutations } from '../../../handlers/mcp-aql/policies/OwnershipPolicy.js';
import { evaluatePermission } from '../../../handlers/mcp-aql/evaluatePermission.js';
import { RateLimiter } from '../../../utils/RateLimiter.js';
import { env } from '../../../config/env.js';
import type { HookEvaluationInput, HookPolicyResult } from '../../../utils/permissionHookSessions.js';
import type { ISessionActivationStateAdapter } from '../activations/SessionActivationStateAdapter.js';
import type { SessionExecutionReader } from '../executions/ExecutionStore.js';
import type { IPortfolioElementStore, ConsolePortfolioElementType } from '../../stores/IPortfolioElementStore.js';
import { canonicalizePortfolioName } from '../../../utils/portfolioName.js';
import { toPolicyElementType } from '../../../services/policy/ActivePolicyCollector.js';
import type { HookBaselineElement } from './HookTypes.js';

export interface HostedHookPolicyReader {
  load(userId: string, sessionId: string, baseline?: HookBaselineElement[], context?: PolicyReadContext): Promise<ActiveElement[]>;
}

/** Uses current tenant records, never dashboard snapshots or a default user's managers. */
export class CanonicalHostedHookPolicyReader implements HostedHookPolicyReader {
  constructor(private readonly options: {
    storageDb?: DatabaseInstance;
    activations: ISessionActivationStateAdapter;
    portfolio: IPortfolioElementStore;
    executions: SessionExecutionReader;
    withContext: <T>(userId: string, sessionId: string, work: () => Promise<T>) => Promise<T>;
    livePolicy?: (userId: string, sessionId: string) => Promise<ActiveElement[] | null>;
  }) {}

  async load(userId: string, sessionId: string, baseline?: HookBaselineElement[], context?: PolicyReadContext): Promise<ActiveElement[]> {
    const read = () => this.options.withContext(userId, sessionId, async () => {
      const live = !baseline && this.options.livePolicy ? await this.options.livePolicy(userId, sessionId) : [];
      if (live === null) throw new Error('Originating live policy connection is unavailable');
      const store = await this.options.portfolio.bindForOperation?.(userId) ?? this.options.portfolio;
      const active = baseline ?? await this.options.activations.list(sessionId, context?.tx);
      const running = baseline ? [] : (await this.options.executions.list(userId, sessionId, context?.tx))
        .filter(e => e.status === 'running' || e.status === 'queued').map(e => ({ type: 'agents' as const, name: e.agent_name }));
      const result = [...live, ...await this.collect(store, userId, [...active, ...running])];
      store.assertOperationBinding?.();
      return result;
    });
    return context && this.options.storageDb
      ? withPolicyReadTransaction(this.options.storageDb, userId, context, read)
      : read();
  }
  private async collect(store: IPortfolioElementStore, userId: string, refs: ArrayLike<{ type: string; name: string }>): Promise<ActiveElement[]> {
    const pending = Array.from(refs, e => ({ ...e, depth: 0 }));
    const seen = new Set<string>(), result: ActiveElement[] = [];
    await visitSequentially(pending.values(), async ref => {
      const singular = toPolicyElementType(ref.type);
      if (!['persona', 'skill', 'agent', 'memory', 'ensemble', 'template'].includes(singular)) throw new Error('Unsupported active policy reference');
      const type = (singular === 'memory' ? 'memories' : singular + 's') as ConsolePortfolioElementType;
      const name = canonicalizePortfolioName(ref.name), key = type + ':' + name;
      if (seen.has(key)) return;
      if (seen.size >= 256 || ref.depth > 8) throw new Error('Policy collection exceeds its bound');
      seen.add(key);
      const element = await store.findByName(userId, type, name);
      if (!element || element.validationStatus === 'invalid') throw new Error('An active policy element is unavailable');
      result.push({ type: singular, name: element.name, metadata: {
        ...element.metadata, name: element.name, policyRevision: element.contentHash ?? element.version,
      } });
      pending.push(...ensembleReferences(singular, element.metadata.elements, ref.depth));
    });
    return result;
  }

}

function ensembleReferences(type: string, members: unknown, depth: number): Array<{ type: string; name: string; depth: number }> {
  if (type !== 'ensemble' || members === undefined) return [];
  if (!Array.isArray(members) || members.length > 256) throw new Error('Invalid ensemble policy members');
  return members.map(member => {
    if (!member || typeof member !== 'object' || typeof member.element_type !== 'string' || typeof member.element_name !== 'string') throw new Error('Invalid ensemble policy reference');
    return { type: member.element_type, name: member.element_name, depth: depth + 1 };
  });
}

/** All command evaluation is in RAM. No GhOwnershipResolver or process execution is constructed. */
export async function evaluateHostedHookPolicy(input: HookEvaluationInput, elements: ActiveElement[]): Promise<HookPolicyResult> {
  const ownershipActive = env.DOLLHOUSE_GITHUB_OWNERSHIP_POLICY !== 'off' || elements.some(e =>
    e.metadata.gatekeeper && (Object.hasOwn(e.metadata.gatekeeper, 'ownershipPolicy') || Object.hasOwn(e.metadata.gatekeeper, 'ownership')));
  const result = await evaluatePermission({ ...input, platform: 'antigravity' }, {
    permissionPromptLimiter: new RateLimiter({ maxRequests: 1, windowMs: 1000 }),
    classifyTool, evaluateCliToolPolicy, getActiveElements: async () => elements,
    ownershipPolicy: { evaluate: async (tool, args) => ownershipActive && detectGitHubMutations(tool, args).length
      ? { behavior: 'confirm', policySource: 'ownership_policy', reason: 'Local git ownership checks require a local Dollhouse server or policy relay; hosted evaluation cannot run gh.' }
      : undefined },
  });
  if (result.decision !== 'allow' && result.decision !== 'deny' && result.decision !== 'ask') return { status: 'outage', code: 'evaluation_failed' };
  return { decision: result.decision, ...(typeof result.reason === 'string' ? { reason: result.reason } : {}) };
}
