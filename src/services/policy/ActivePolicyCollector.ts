/**
 * ActivePolicyCollector - Collects active elements and ensemble members for policy evaluation.
 *
 * Uses managers and callbacks bound to one handler instance. Snapshot coalescing,
 * session scoping, and operation lifetime checks remain with the caller.
 */

import type { PersonaManager } from '../../persona/PersonaManager.js';
import type { SkillManager } from '../../elements/skills/SkillManager.js';
import type { AgentManager } from '../../elements/agents/AgentManager.js';
import type { EnsembleManager } from '../../elements/ensembles/EnsembleManager.js';
import type { Ensemble } from '../../elements/ensembles/Ensemble.js';
import type { ActiveElement } from '../../handlers/mcp-aql/policies/ElementPolicies.js';
import type { ActiveReferenceFreshness, BaseElementManager } from '../../elements/base/BaseElementManager.js';
import { ElementType } from '../../portfolio/types.js';
import { normalizeElementTypeLenient } from '../../utils/elementTypeNormalization.js';
import { PolicyUnavailableError } from './PolicyUnavailableError.js';
import { requireCompletePolicyReport, type PolicyReport, type PolicyReadFailure } from './PolicyReport.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import { clientReadFailureReason } from '../../elements/base/ElementReadError.js';

export type PolicyElement = {
  type: string;
  name: string;
  metadata: Record<string, unknown>;
  storageIdentity?: string;
};

export type PolicyMemberElement = {
  metadata?: Record<string, unknown>;
  filePath?: string;
  filename?: string;
};

/** Index freshness for one policy read; an advisory read (the coalesced digest) may refresh more cheaply. */
export type PolicyIndexOptions = { freshAfterInFlight?: boolean; freshness?: ActiveReferenceFreshness };
type PolicyMemberCandidate = { type: string; name: string; key: string };

const ACTIVE_POLICY_LOOKUP_CONCURRENCY = 8;

export async function mapPolicyLookups<TInput, TOutput>(
  candidates: readonly TInput[],
  lookup: (candidate: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  const resolved = new Array<TOutput>(candidates.length);
  let nextCandidateIndex = 0;

  const resolveNext = async (): Promise<void> => {
    if (nextCandidateIndex >= candidates.length) return;
    const candidateIndex = nextCandidateIndex++;
    resolved[candidateIndex] = await lookup(candidates[candidateIndex], candidateIndex);
    await resolveNext();
  };

  const workerCount = Math.min(ACTIVE_POLICY_LOOKUP_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => resolveNext()));
  return resolved;
}

export function normalizeLookupValue(value: unknown): string {
  return typeof value === 'string'
    ? value.normalize('NFC').trim()
    : '';
}

export function toPolicyElementType(type: string): string {
  const normalizedType = normalizeLookupValue(type).toLowerCase();
  switch (normalizedType) {
    case 'personas':
      return 'persona';
    case 'skills':
      return 'skill';
    case 'templates':
      return 'template';
    case 'agents':
      return 'agent';
    case 'memories':
      return 'memory';
    case 'ensembles':
      return 'ensemble';
    default:
      return normalizedType;
  }
}

export function policyElementKey(type: string, name: string, storageIdentity?: string): string {
  const normalizedType = toPolicyElementType(normalizeElementTypeLenient(type));
  const identity = normalizeLookupValue(storageIdentity);
  return identity
    ? `${normalizedType}:identity:${identity}`
    : `${normalizedType}:name:${normalizeLookupValue(name)}`;
}

/** Both activation and enforcement must include definition members, even if orchestration skipped them. */
function ensemblePolicyCandidates(ensemble: Ensemble, seen: ReadonlySet<string>): PolicyMemberCandidate[] {
  const candidates: PolicyMemberCandidate[] = [];
  const queued = new Set([policyElementKey('ensemble', ensemble.metadata.name)]);
  const members = ensemble.metadata.elements;
  if (!Array.isArray(members)) return candidates;
  for (const member of members) {
    const type = normalizeElementTypeLenient(member.element_type);
    const name = normalizeLookupValue(member.element_name);
    if (!type || !name) continue;
    const key = policyElementKey(type, name);
    if (seen.has(key) || queued.has(key)) continue;
    queued.add(key);
    candidates.push({ type, name, key });
  }
  return candidates;
}

export interface ActivePolicyCollectorDeps {
  personaManager: Pick<PersonaManager, 'getActivePersonas' | 'resolveActivePersonas' | 'getActiveReferenceReport'>;
  skillManager: Pick<SkillManager, 'getActiveSkills' | 'getActiveReferenceReport'>;
  agentManager: Pick<AgentManager, 'getActiveAgents' | 'getActivationIdentity' | 'getActiveReferenceReport'>;
  ensembleManager: Pick<EnsembleManager, 'getActiveEnsembles' | 'getActiveReferenceReport'>;
  getManagerForType: (type: string) => BaseElementManager<any> | undefined;
  ensureInitialized: () => Promise<void>;
}

export type ActivePolicyCollectorFactory = (deps: ActivePolicyCollectorDeps) => ActivePolicyCollector;

export const createActivePolicyCollector: ActivePolicyCollectorFactory = deps => new ActivePolicyCollector(deps);

/** Collect policies using the managers bound to one handler instance. */
export class ActivePolicyCollector {
  constructor(private readonly deps: ActivePolicyCollectorDeps) {}

  async collectActiveElementsForReport(indexOptions: PolicyIndexOptions = {}): Promise<PolicyReport<PolicyElement>> {
    const items: PolicyElement[] = [];
    const failures: PolicyReadFailure[] = [];
    try {
      await this.deps.ensureInitialized();
    } catch (cause) {
      return { items, failures: [{ type: 'collection', reason: this.failureReason(cause) }], complete: false };
    }
    const types = [ElementType.PERSONA, ElementType.SKILL, ElementType.AGENT, ElementType.ENSEMBLE];
    const seen = new Set<string>();
    let complete = true;
    await visitSequentially(types.values(), async type => {
      try {
        if (type === ElementType.ENSEMBLE) {
          const report = await this.collectEnsemblePolicies(indexOptions, seen);
          this.appendResolvedPolicyMembers(report.items, items, seen);
          failures.push(...report.failures);
          complete &&= report.complete;
          return;
        }
        const manager = this.activeManager(type);
        if (!manager) throw new PolicyUnavailableError('Policy manager is unavailable');
        const report = await manager.getActiveReferenceReport({ scanOptions: indexOptions, freshness: indexOptions.freshness });
        complete &&= report.complete;
        failures.push(...report.failures.map(failure => ({ type, reference: failure.reference, reason: failure.error.message })));
        for (const element of report.items) {
          let storageIdentity: string | undefined;
          if (type === ElementType.PERSONA) storageIdentity = element.filename;
          if (type === ElementType.AGENT) storageIdentity = this.deps.agentManager.getActivationIdentity(element)?.value;
          items.push({ type: toPolicyElementType(type), name: element.metadata.name, metadata: element.metadata, storageIdentity });
          seen.add(policyElementKey(type, element.metadata.name, storageIdentity));
        }
      } catch (cause) {
        complete = false;
        failures.push({ type, reason: this.failureReason(cause) });
      }
    });
    return { items, failures, complete };
  }

  private failureReason(cause: unknown): string { return clientReadFailureReason(cause); }

  private async collectEnsemblePolicies(indexOptions: PolicyIndexOptions, seen: Set<string>): Promise<PolicyReport<PolicyElement>> {
    const staged = new Map<Ensemble, PolicyReport<PolicyElement>>();
    const reader = this.createDefinitionReader(indexOptions);
    const active = await this.deps.ensembleManager.getActiveReferenceReport({ scanOptions: indexOptions, freshness: indexOptions.freshness,
      afterLookup: async (ensemble, reference) => {
        // Definition members are bounded to this visit; activation membership stays live across awaits.
        staged.set(ensemble, await reader.readEnsemble(ensemble, reference, seen));
      },
    });
    const items: PolicyElement[] = [];
    const failures: PolicyReadFailure[] = active.failures.map(failure => ({ type: ElementType.ENSEMBLE,
      reference: failure.reference, reason: failure.error.message }));
    const memberItems: PolicyElement[] = [];
    let complete = active.complete;
    for (const ensemble of active.items) {
      const report = staged.get(ensemble);
      if (!report) throw new PolicyUnavailableError('Ensemble member report is unavailable');
      complete &&= report.complete;
      const [parent, ...members] = report.items;
      items.push(parent);
      memberItems.push(...members);
      failures.push(...report.failures);
    }
    items.push(...memberItems);
    return { items, failures, complete };
  }

  private activeManager(type: ElementType): Pick<BaseElementManager<any>, 'getActiveReferenceReport'> | undefined {
    switch (type) {
      case ElementType.PERSONA: return this.deps.personaManager;
      case ElementType.SKILL: return this.deps.skillManager;
      case ElementType.AGENT: return this.deps.agentManager;
      case ElementType.ENSEMBLE: return this.deps.ensembleManager;
      default: return undefined;
    }
  }

  async collectActiveElementsForPolicy(indexOptions: PolicyIndexOptions = {}): Promise<PolicyElement[]> {
    return requireCompletePolicyReport(await this.collectActiveElementsForReport(indexOptions));
  }

  private appendResolvedPolicyMembers(
    resolvedMembers: Array<PolicyElement | undefined>,
    result: PolicyElement[],
    seen: Set<string>,
  ): void {
    for (const resolved of resolvedMembers) {
      if (!resolved) continue;
      const key = policyElementKey(resolved.type, resolved.name);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(resolved);
    }
  }

  createDefinitionReader(indexOptions: PolicyIndexOptions): PolicyDefinitionReader {
    return new PolicyDefinitionReader(this.deps.getManagerForType, indexOptions);
  }
}

/** Share index refreshes and definition lookups only within one policy snapshot. */
export class PolicyDefinitionReader {
  private readonly indexedManagers = new Map<string, Promise<BaseElementManager<any>>>();
  private readonly memberLookups = new Map<string, Promise<ActiveElement | undefined>>();

  constructor(
    private readonly getManagerForType: ActivePolicyCollectorDeps['getManagerForType'],
    private readonly indexOptions: PolicyIndexOptions,
    private readonly preflight?: { refreshedEnsembles?: BaseElementManager<Ensemble> },
  ) {}

  async readEnsemble(ensemble: Ensemble, reference: string, seen: ReadonlySet<string> = new Set()): Promise<PolicyReport<ActiveElement>> {
    const owner: ActiveElement = {
      type: 'ensemble', name: ensemble.metadata.name, metadata: { ...ensemble.metadata },
    };
    const failures: PolicyReadFailure[] = [];
    const members = await mapPolicyLookups(ensemblePolicyCandidates(ensemble, seen), async candidate => {
      try {
        return await this.findPolicyMember(candidate);
      } catch (cause) {
        failures.push({ type: ElementType.ENSEMBLE, reference,
          reason: `Member ${JSON.stringify(candidate.name)}: ${clientReadFailureReason(cause)}` });
        return undefined;
      }
    });
    return { items: [owner, ...members.filter(member => member !== undefined)], failures, complete: failures.length === 0 };
  }

  private findPolicyMember(candidate: PolicyMemberCandidate): Promise<ActiveElement | undefined> {
    const existing = this.memberLookups.get(candidate.key);
    if (existing) return existing;

    const lookup = this.indexedManager(candidate.type).then(async manager => {
      const member = this.preflight
        ? await manager.findPolicySnapshot(candidate.name)
        : await manager.findByName(candidate.name, { refreshed: true });
      // A certified absence contributes no policy. A failed lookup makes the snapshot incomplete.
      if (!member?.metadata?.gatekeeper) return undefined;
      return { type: toPolicyElementType(candidate.type), name: candidate.name, metadata: member.metadata };
    });
    this.memberLookups.set(candidate.key, lookup);
    return lookup;
  }

  indexedManager(type: string): Promise<BaseElementManager<any>> {
    const normalizedType = normalizeElementTypeLenient(type);
    if (normalizedType === ElementType.ENSEMBLE && this.preflight?.refreshedEnsembles) {
      return Promise.resolve(this.preflight.refreshedEnsembles);
    }
    const existing = this.indexedManagers.get(normalizedType);
    if (existing) return existing;

    const indexed = Promise.resolve().then(async () => {
      const manager = this.managerFor(normalizedType);
      await manager.refreshForFreshness(this.indexOptions.freshness, this.indexOptions);
      return manager;
    });
    this.indexedManagers.set(normalizedType, indexed);
    return indexed;
  }

  /**
   * The throwing manager lookup (as ElementManagerLookup): a member of an unknown element type is a
   * typed failure that leaves the report incomplete, never an absent member.
   */
  private managerFor(type: string): BaseElementManager<any> {
    const manager = this.getManagerForType(type);
    if (!manager) throw new PolicyUnavailableError(`No element manager is registered for type ${JSON.stringify(type)}`);
    return manager;
  }
}
