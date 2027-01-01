import { visitSequentially } from '../../../utils/visitSequentially.js';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { DatabaseInstance } from '../../../database/connection.js';
import type { DrizzleTx } from '../../../database/db-utils.js';
import { elements } from '../../../database/schema/elements.js';
import { withElementRead, withPolicyReadTransaction, type PolicyReadContext } from '../../../storage/PolicyReadTransaction.js';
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

export type HookElementRevisions = ReadonlyMap<string, { id: string; storageRevision: string }>;

export interface HookPolicyReadContext extends PolicyReadContext {
  readonly revisions: HookElementRevisions;
}

/** Both reads use the same owner, type and name. Keep bigint precision in canonical JSON. */
export async function readHookElementRevisions(
  tx: DrizzleTx, userId: string, names: string[], lock = false,
): Promise<HookElementRevisions> {
  if (!names.length) return new Map();
  const query = tx.select({ id: elements.id, type: elements.elementType, name: elements.name,
    storageRevision: elements.storageRevision }).from(elements)
    .where(and(eq(elements.userId, userId), inArray(elements.name, names))).orderBy(asc(elements.id));
  const rows = await (lock ? query.for('share') : query);
  return new Map(rows.map(row => [toPolicyElementType(row.type) + ':' + row.name,
    { id: row.id, storageRevision: row.storageRevision.toString() }]));
}

export interface HostedHookPolicyReader {
  load(userId: string, sessionId: string, baseline?: HookBaselineElement[], context?: HookPolicyReadContext): Promise<ActiveElement[]>;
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

  async load(userId: string, sessionId: string, baseline?: HookBaselineElement[], context?: HookPolicyReadContext): Promise<ActiveElement[]> {
    const read = () => this.options.withContext(userId, sessionId, async () => {
      const live = !baseline && this.options.livePolicy ? await this.options.livePolicy(userId, sessionId) : [];
      if (live === null) throw new Error('Originating live policy connection is unavailable');
      const store = await this.options.portfolio.bindForOperation?.(userId) ?? this.options.portfolio;
      const active = baseline ?? await this.options.activations.list(sessionId, context?.tx);
      const running = baseline ? [] : (await this.options.executions.list(userId, sessionId, context?.tx))
        .filter(e => e.status === 'running' || e.status === 'queued').map(e => ({ type: 'agents' as const, name: e.agent_name }));
      const result = [...live, ...await this.collect(store, userId, [...active, ...running])];
      const db = this.options.storageDb;
      if (db && result.length) {
        const revisions = context?.revisions ?? await withElementRead(db, userId, tx =>
          readHookElementRevisions(tx, userId, [...new Set(result.map(element => element.name))]));
        for (const [index, element] of result.entries()) {
          const storage = revisions.get(toPolicyElementType(element.type) + ':' + element.name);
          // The live collector can also supply shared definitions. Console
          // activations and running agents must resolve to an owned row.
          if (!storage && index >= live.length) throw new Error('An active policy revision is unavailable');
          if (storage) result[index] = { ...element, metadata: { ...element.metadata, policyStorage: storage } };
        }
      }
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
        ...element.metadata, name: element.name,
        // A version can advance even if the effective rules or content are unchanged.
        policyRevision: element.contentHash === undefined
          ? element.version : { version: element.version, contentHash: element.contentHash },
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
