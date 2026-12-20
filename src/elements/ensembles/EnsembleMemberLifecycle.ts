import {SecurityMonitor} from '../../security/securityMonitor.js';
import {ActivationRecoveryError, assertSnapshotRecovery, inActivationGraph} from '../../handlers/mcp-aql/policies/ActivationRecovery.js';
import {PolicyDefinitionReader} from '../../services/policy/ActivePolicyCollector.js';
import {requireCompletePolicyReport} from '../../services/policy/PolicyReport.js';
import {ElementType} from '../../portfolio/types.js';
import type {ActivationPublication, BaseElementManager} from '../base/BaseElementManager.js';
import type {ElementManagerLookup} from '../ElementManagerLookup.js';
import {Ensemble} from './Ensemble.js';
import type {EnsembleElement, EnsembleActivationResult} from './types.js';
import {ENSEMBLE_HARD_LIMITS} from './constants.js';
import type {EnsembleActivationReceipt, EnsembleMemberReceipt, SessionActivationState} from '../../state/SessionActivationState.js';
import type {ActivationMetricsTracker} from '../../metrics/ActivationMetricsTracker.js';
import {normalizeElementType, toSingularLabel} from '../../utils/elementTypeNormalization.js';
import {ElementMessages} from '../../utils/elementMessages.js';
import {logger} from '../../utils/logger.js';
import {visitSequentially} from '../../utils/visitSequentially.js';

export interface EnsembleLifecycleHost {
  manager: BaseElementManager<Ensemble>;
  refresh(): Promise<void>;
  findForDeactivation(identifier: string): Promise<{element?: Ensemble; lookupFailed?: boolean}>;
  isActive(name: string): boolean;
  activeNames(): IterableIterator<string>;
  publish(name: string): void;
  release(name: string): boolean;
  pressure(): Promise<string[]>;
  metrics: ActivationMetricsTracker;
}
export interface EnsembleActivationOutcome {
  success: boolean; message: string; ensemble?: Ensemble; notices?: string[];
  activation?: EnsembleActivationResult; orchestrationError?: unknown; receipt?: EnsembleActivationReceipt;
}
export interface EnsembleDeactivationOutcome {
  success: boolean; message: string; ensemble?: Ensemble; notices?: string[]; lookupFailed?: boolean; incomplete?: boolean;
}
/** Invocation-local commit order, shared by nested branches (including parallel diamonds). */
interface OwnedActivation {
  manager: BaseElementManager<any>;
  member: EnsembleMemberReceipt;
  lifetime: symbol;
  touchers: Set<ActivationChange>;
}
interface ActivationInvocation {
  changes: ActivationChange[]; activeBefore: Set<string>; owned: Map<string, OwnedActivation>;
}
interface ActivationChange {
  ensemble: Ensemble;
  receipt: EnsembleActivationReceipt;
  prior?: EnsembleActivationReceipt;
  priorChange?: ActivationChange;
  alreadyActive: boolean;
  rolledBack: boolean;
  parent?: ActivationChange;
  invocation: ActivationInvocation;
}

/** Owns session member lists and serialized lifecycle; definitions never retain member instances. */
export class EnsembleMemberLifecycle {
  constructor(private readonly host: EnsembleLifecycleHost,
    private readonly session: () => Pick<SessionActivationState, 'ensembleReceipts' | 'ensembleOperations'>) {}

  getReceipt(reference: string): EnsembleActivationReceipt | undefined { return this.session().ensembleReceipts.get(reference); }
  private commit(receipt: EnsembleActivationReceipt): void { this.session().ensembleReceipts.set(receipt.reference, receipt); }
  dropReceipt(reference: string, expected?: EnsembleActivationReceipt): void {
    const current = this.getReceipt(reference);
    if (expected && current !== expected) return;
    this.session().ensembleReceipts.delete(reference);
  }
  captureReceiptDeletion(reference: string): () => void {
    const receipt = this.getReceipt(reference);
    return () => { if (this.getReceipt(reference) === receipt) this.dropReceipt(reference); };
  }

  activate(identifier: string, lookup: ElementManagerLookup): Promise<EnsembleActivationOutcome> {
    return inActivationGraph(() => this.activateNested(identifier, lookup, []));
  }
  deactivate(identifier: string, lookup: ElementManagerLookup): Promise<EnsembleDeactivationOutcome> {
    return this.deactivateNested(identifier, lookup, new Set());
  }
  private async activateNested(identifier: string, lookup: ElementManagerLookup,
    ancestry: readonly string[], parent?: ActivationChange, signal?: AbortSignal): Promise<EnsembleActivationOutcome> {
    const manager = this.host.manager;
    if (!parent) await this.host.refresh();
    const notices = parent ? [] : await this.host.pressure();
    const candidate = await manager.findByName(identifier);
    if (!candidate) return {success: false, message: ElementMessages.notFound(ElementType.ENSEMBLE, identifier)};
    const reference = manager.storageReferenceOf(candidate);
    if (ancestry.includes(reference)) {
      logger.warn('Ensemble activation cycle', {references: [...ancestry, reference]});
      const names = [candidate.metadata.name];
      for (let entry = parent; entry; entry = entry.parent) names.unshift(entry.ensemble.metadata.name);
      throw new Error(`Ensemble activation cycle: ${names.join(' -> ')}`);
    }
    if (ancestry.length > ENSEMBLE_HARD_LIMITS.MAX_NESTING_DEPTH) throw new Error(`Ensemble nesting depth cannot exceed ${ENSEMBLE_HARD_LIMITS.MAX_NESTING_DEPTH}`);
    return this.session().ensembleOperations.run(reference, ancestry.at(-1), async () => {
      if (signal?.aborted) throw new Error('Ensemble activation cancelled');
      const ensemble = await manager.findByName(identifier);
      if (!ensemble || manager.storageReferenceOf(ensemble) !== reference) {
        return {success: false, message: ElementMessages.notFound(ElementType.ENSEMBLE, identifier)};
      }
      await this.assertEnsembleRecovery(ensemble, lookup);
      if (signal?.aborted) throw new Error('Ensemble activation cancelled');
      const receipts = this.session().ensembleReceipts;
      const alreadyActive = this.host.isActive(ensemble.metadata.name);
      const stored = receipts.get(reference);
      const prior = alreadyActive ? stored : undefined;
      const receipt = {reference, name: ensemble.metadata.name, members: new Map(prior?.members)};
      const invocation = parent?.invocation ?? {changes: [], activeBefore: new Set(this.host.activeNames()), owned: new Map<string, OwnedActivation>()};
      const change: ActivationChange = {ensemble, receipt, prior, priorChange: invocation.changes.find(c => c.receipt === prior), alreadyActive, rolledBack: false, parent, invocation};
      this.commit(receipt);
      invocation.changes.push(change);
      try {
        const instances = new Set<string>();
        const activation = await ensemble.runActivation((member, cancellation, assertCurrent) => this.activateMember(
          member, lookup, change, [...ancestry, reference], instances, notices, {signal: cancellation, assertCurrent}), ancestry.length, signal);
        // Even failed definition members can contribute policy to an active ensemble.
        const refusal = activation.elementResults.find(item => item.error instanceof ActivationRecoveryError);
        if (refusal) throw refusal.error;
        await ensemble.activate();
        if (signal?.aborted) throw new Error('Ensemble activation cancelled');
        if (this.getReceipt(reference) !== receipt) throw new Error('Ensemble was deleted during activation');
        this.host.publish(ensemble.metadata.name);
        manager.recordPendingActivation(ensemble);
        SecurityMonitor.logSecurityEvent({type: 'ELEMENT_CREATED', severity: 'LOW', source: 'EnsembleManager.activateEnsemble', details: `Ensemble activated: ${ensemble.metadata.name}`});
        return {success: true, message: [ElementMessages.activated(ElementType.ENSEMBLE, ensemble.metadata.name), ...notices].join('\n'),
          ensemble, receipt, activation, notices};
      } catch (orchestrationError) {
        await this.rollback(change, notices);
        if (orchestrationError instanceof ActivationRecoveryError) throw orchestrationError;
        return {success: false, message: 'Ensemble orchestration failed', ensemble, receipt, orchestrationError, notices};
      }
    }, signal);
  }

  private async activateMember(member: EnsembleElement, lookup: ElementManagerLookup, change: ActivationChange,
    ancestry: readonly string[], instances: Set<string>, notices: string[], {signal, assertCurrent}: {signal: AbortSignal; assertCurrent(): void}): Promise<void> {
    const type = normalizeElementType(member.element_type);
    if (!type) throw new Error(`No manager available for element type "${member.element_type}"`);
    const manager = lookup.managerFor(type);
    if (type === ElementType.ENSEMBLE) {
      const result = await this.activateNested(member.element_name, lookup, ancestry, change, signal);
      notices.push(...result.notices ?? []);
      assertCurrent();
      if (!result.ensemble) throw await this.missingMember(type, member.element_name, manager);
      this.recordNestedResult(change, result, manager);
      if (result.activation && !result.activation.success) notices.push(`Ensemble '${result.ensemble.metadata.name}' activated with member failures: ${result.activation.elementResults.filter(item => !item.success).map(item => item.error?.message ?? item.elementName).join('; ')}`);
      return;
    }
    const element = await manager.resolveForEnsemble(member.element_name);
    if (!element) throw await this.missingMember(type, member.element_name, manager);
    assertCurrent();
    const identity = this.identity(type, element, manager);
    const key = this.key(identity);
    if (instances.has(key)) return;
    this.record(change.receipt, identity); // Include writes made before a refusal or exception.
    const result = await manager.activateForEnsemble(element, {assertCurrent, onPublished: publication => this.recordPublication(change, manager, identity, publication)});
    notices.push(...result.notices ?? []);
    if (!result.success) throw new Error(result.message);
    instances.add(key);
  }

  private recordNestedResult(change: ActivationChange, result: EnsembleActivationOutcome, manager: BaseElementManager<any>): void {
    if (result.orchestrationError) throw result.orchestrationError;
    if (result.receipt) this.record(change.receipt, this.identity(ElementType.ENSEMBLE, result.ensemble!, manager, result.receipt));
  }

  private recordPublication(change: ActivationChange, manager: BaseElementManager<any>, member: EnsembleMemberReceipt, publication: ActivationPublication): void {
    const key = JSON.stringify([member.type, member.activationReference]);
    const owned = change.invocation.owned.get(key);
    if (publication.introduced) {
      change.invocation.owned.set(key, {manager, member, lifetime: publication.lifetime, touchers: new Set([change])});
    } else if (owned && publication.previous === owned.lifetime) {
      change.invocation.owned.set(key, {...owned, member, lifetime: publication.lifetime, touchers: new Set([...owned.touchers, change])});
    }
  }

  /** Retire ownership before awaiting; the base alone retains any failed finisher. */
  private async cleanupOwned(change: ActivationChange, notices: string[]): Promise<void> {
    await visitSequentially(change.invocation.owned.keys(), async key => {
      const owned = change.invocation.owned.get(key);
      if (!owned || [...owned.touchers].some(toucher => !toucher.rolledBack)) return;
      change.invocation.owned.delete(key);
      const result = await owned.manager.deactivateByActivationKey(owned.member.activationReference!, owned.lifetime);
      notices.push(...result.notices ?? []);
      if (result.outcome === 'failed') notices.push(result.message);
    });
  }

  private async rollback(change: ActivationChange, notices: string[]): Promise<void> {
    const committed = change.invocation.changes.filter(candidate => this.descendsFrom(candidate, change)).reverse();
    for (const entry of committed) entry.rolledBack = true;
    await this.cleanupOwned(change, notices);
    await visitSequentially(committed.values(), async entry => {
      try {
        if (entry === change) await this.undo(entry, notices);
        else await this.session().ensembleOperations.run(entry.receipt.reference, change.receipt.reference,
          () => this.undo(entry, notices));
      } catch (error) {
        notices.push(`Failed to roll back ensemble '${entry.receipt.name}': ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  private descendsFrom(candidate: ActivationChange, root: ActivationChange): boolean {
    for (let entry: ActivationChange | undefined = candidate; entry; entry = entry.parent) {
      if (entry === root) return true;
    }
    return false;
  }

  private async undo(change: ActivationChange, notices: string[]): Promise<void> {
    if (this.getReceipt(change.receipt.reference) !== change.receipt) return;
    const previous = this.survivingPrior(change);
    if (previous.prior) this.commit(previous.prior);
    else this.dropReceipt(change.receipt.reference);
    if (previous.alreadyActive) {
      await change.ensemble.activate();
      if (change.invocation.activeBefore.has(change.ensemble.metadata.name)) {
        notices.push(`Existing activation for ensemble '${change.ensemble.metadata.name}' remains active.`);
      }
    } else await this.retire(change.ensemble, change.receipt.reference);
  }

  /** Skip prior publications from branches that have already rolled back. */
  private survivingPrior(change: ActivationChange): ActivationChange {
    let previous = change;
    while (previous.priorChange?.rolledBack) previous = previous.priorChange;
    return previous;
  }

  private identity(type: ElementType, element: import('../../types/elements/IElement.js').IElement,
    manager: BaseElementManager<any>, nested?: EnsembleActivationReceipt): EnsembleMemberReceipt {
    return {type, name: element.metadata.name, reference: manager.activationReferenceOf(element),
      activationReference: manager.activationKeyOf(element), ...(nested ? {nested} : {})};
  }
  private key(member: EnsembleMemberReceipt): string { return JSON.stringify([member.type, member.reference]); }
  private record(receipt: EnsembleActivationReceipt, member: EnsembleMemberReceipt): void { receipt.members.set(this.key(member), member); }
  private async missingMember(type: ElementType, name: string, manager: BaseElementManager<any>): Promise<Error> {
    const available = (await manager.list()).map(item => item.metadata.name).join(', ');
    return new Error(`${toSingularLabel(type)} '${name}' not found. Available ${type}: ${available || '(none)'}`);
  }

  private async deactivateNested(identifier: string, lookup: ElementManagerLookup, visited: Set<string>,
    recorded?: EnsembleActivationReceipt, parent?: string): Promise<EnsembleDeactivationOutcome> {
    const {element: ensemble, lookupFailed} = await this.host.findForDeactivation(identifier);
    const initial = this.findReceipt(identifier, ensemble) ?? recorded;
    const reference = initial?.reference ?? (ensemble ? this.host.manager.storageReferenceOf(ensemble) : identifier);
    if (visited.has(reference)) return {success: true, message: 'Ensemble cleanup already visited'};
    return this.session().ensembleOperations.run(reference, parent, async () => {
      const receipts = this.session().ensembleReceipts;
      if (recorded && receipts.has(reference) && receipts.get(reference) !== recorded) {
        return {success: true, message: 'Newer nested activation remains active', notices: []};
      }
      visited.add(reference);
      const receipt = this.findReceipt(identifier, ensemble) ?? recorded;
      const notices: string[] = [];
      let incomplete = false;
      if (receipt || (ensemble && this.host.isActive(ensemble.metadata.name))) {
        if (!receipt) notices.push(`No activation receipt for ensemble '${ensemble!.metadata.name}'; cleaning up its current definition's members.`);
        incomplete = await this.cleanup(receipt, ensemble, lookup, visited, notices);
        this.dropReceipt(reference);
      }
      if (ensemble) {
        await this.retire(ensemble, identifier);
        SecurityMonitor.logSecurityEvent({type: 'ELEMENT_CREATED', severity: 'LOW', source: 'EnsembleManager.deactivateEnsemble', details: `Ensemble deactivated: ${ensemble.metadata.name}`});
      }
      else if (receipt) { this.host.release(receipt.name); this.host.metrics.forget('ensemble', receipt.name); }
      else return this.releaseMissingEnsemble(identifier, lookupFailed);
      return {success: true, incomplete, ensemble, notices, message: [ensemble ? ElementMessages.deactivated(ElementType.ENSEMBLE, ensemble.metadata.name)
        : `Ensemble '${receipt!.name}' deactivated using its activation receipt`, ...notices].join('\n')};
    });
  }
  private releaseMissingEnsemble(identifier: string, lookupFailed?: boolean): EnsembleDeactivationOutcome {
    const released = this.host.manager.releaseActivationReference(identifier);
    if (released.released) {
      this.host.metrics.forget('ensemble', identifier);
      return {success: true, message: released.message!};
    }
    return {success: false, lookupFailed, message: lookupFailed
      ? `${JSON.stringify(identifier)} could not be loaded (storage or definition error)`
      : ElementMessages.notFound(ElementType.ENSEMBLE, identifier)};
  }

  private findReceipt(identifier: string, ensemble?: Ensemble): EnsembleActivationReceipt | undefined {
    const receipts = this.session().ensembleReceipts;
    return ensemble ? receipts.get(this.host.manager.storageReferenceOf(ensemble))
      : [...receipts.values()].find(item => item.reference === identifier || item.name === identifier);
  }
  private async retire(ensemble: Ensemble, identifier: string): Promise<void> {
    if (this.host.release(ensemble.metadata.name)) {
      this.host.metrics.forget('ensemble', ensemble.metadata.name);
      if (identifier !== ensemble.metadata.name) this.host.metrics.forget('ensemble', identifier);
    }
    await ensemble.deactivate();
  }
  private async cleanup(receipt: EnsembleActivationReceipt | undefined, ensemble: Ensemble | undefined,
    lookup: ElementManagerLookup, visited: Set<string>, notices: string[]): Promise<boolean> {
    const members: EnsembleMemberReceipt[] = receipt ? [...receipt.members.values()] : (ensemble?.metadata.elements ?? []).flatMap(member => {
      const type = normalizeElementType(member.element_type);
      return type ? [{type, name: member.element_name, reference: member.element_name}] : [];
    });
    let incomplete = false;
    await visitSequentially(members.values(), async member => {
      try {
        const manager = lookup.managerFor(member.type);
        let key = member.activationReference ?? member.name;
        if (!receipt) {
          const element = await manager.resolveForEnsemble(member.name);
          if (element) key = manager.activationKeyOf(element);
        }
        const parent = receipt?.reference ?? (ensemble ? this.host.manager.storageReferenceOf(ensemble) : undefined);
        const result = member.type === ElementType.ENSEMBLE
          ? await this.deactivateNested(member.reference, lookup, visited, member.nested,
            parent)
          : await manager.deactivateByActivationKey(key);
        notices.push(...result.notices ?? []);
        if ('outcome' in result) {
          if (result.outcome === 'failed') { notices.push(result.message); incomplete = true; }
        } else if (result.incomplete) incomplete = true;
        else if (!result.success && result.lookupFailed) { notices.push(result.message); incomplete = true; }
      } catch (error) {
        incomplete = true;
        notices.push(`Failed to deactivate ${toSingularLabel(member.type)} '${member.name}': ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    return incomplete;
  }

  private async assertEnsembleRecovery(ensemble: Ensemble, lookup: ElementManagerLookup): Promise<void> {
    // Both entry points refresh before resolving the owner. A second refresh
    // for a nested member can evict that instance on database backends.
    const reader = new PolicyDefinitionReader(type => {
      const normalized = normalizeElementType(type);
      return normalized ? lookup.managerFor(normalized) : undefined;
    }, {freshAfterInFlight: true}, {refreshedEnsembles: this.host.manager});
    const name = ensemble.metadata.name;
    const snapshot = requireCompletePolicyReport(await reader.readEnsemble(ensemble, name));
    assertSnapshotRecovery({type: 'ensemble', name}, snapshot);
  }

  async restore(identifier: string, lookup: ElementManagerLookup): Promise<{success: boolean}> {
    await this.host.refresh();
    const ensemble = await this.host.manager.findByName(identifier);
    if (!ensemble) return {success: false};
    await this.assertEnsembleRecovery(ensemble, lookup);
    this.host.publish(ensemble.metadata.name);
    await ensemble.activate();
    return {success: true};
  }
  async rebuild(lookup: ElementManagerLookup): Promise<void> {
    const rebuilt = new Map<string, EnsembleActivationReceipt | undefined>();
    await visitSequentially(this.host.activeNames(), async name => {
      try {
        const ensemble = await this.host.manager.findByName(name);
        if (ensemble) await this.rebuildReceipt(ensemble, lookup, [], rebuilt);
      } catch (error) { logger.warn(`Could not rebuild activation receipt for ensemble '${name}'`, error); }
    });
  }
  private async rebuildReceipt(ensemble: Ensemble, lookup: ElementManagerLookup, ancestry: readonly string[],
    rebuilt: Map<string, EnsembleActivationReceipt | undefined>): Promise<EnsembleActivationReceipt | undefined> {
    const reference = this.host.manager.storageReferenceOf(ensemble);
    if (ancestry.includes(reference) || ancestry.length > ENSEMBLE_HARD_LIMITS.MAX_NESTING_DEPTH) return undefined;
    if (rebuilt.has(reference)) {
      const previous = rebuilt.get(reference);
      if (!previous) throw new Error(`Receipt rebuild previously failed for ensemble '${ensemble.metadata.name}'`);
      return previous;
    }
    const receipt = {reference, name: ensemble.metadata.name, members: new Map<string, EnsembleMemberReceipt>()};
    try {
      await visitSequentially(ensemble.metadata.elements.values(), async member => {
        try {
          const type = normalizeElementType(member.element_type);
          if (!type) return;
          const manager = lookup.managerFor(type);
          const element = await manager.resolveForEnsemble(member.element_name);
          if (!element || !manager.isActivationKeyActive(manager.activationKeyOf(element))) return;
          const nested = type === ElementType.ENSEMBLE ? await this.rebuildReceipt(element as Ensemble, lookup, [...ancestry, reference], rebuilt) : undefined;
          if (type !== ElementType.ENSEMBLE || nested) this.record(receipt, this.identity(type, element, manager, nested));
        } catch (error) {
          logger.warn(`Could not rebuild member '${member.element_name}' of ensemble '${ensemble.metadata.name}'`, error);
          throw error;
        }
      });
    } catch (error) {
      // Memoize failure for this rebuild pass; another root must not link a partial receipt.
      rebuilt.set(reference, undefined);
      throw error;
    }
    rebuilt.set(reference, receipt);
    if (!this.getReceipt(reference) && this.host.isActive(ensemble.metadata.name)) this.commit(receipt);
    return receipt;
  }
}
