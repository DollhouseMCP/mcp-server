import { restoreMemorySettings, deferMemorySettings, dropMemoryRequestKeys, applyMemoryValues, memoryRequestPatch, overlayMemoryRequest, correctStoredMemory, assertMemoryValues, editedMemoryMirrors } from '../../elements/memories/memoryValues.js';
import { impreciseMemory } from './IPortfolioElementStore.js';
import { storedEnsembleFields } from '../../elements/ensembles/ensembleConfiguration.js';
import { correctMemorySource, faithfulMemorySource, storedMemoryFields } from '../../elements/memories/storedMemoryValues.js';
import { authoredMemoryName, type MemoryPreview, type MemoryManager } from '../../elements/memories/MemoryManager.js';
import { normalizeAuthoredAgentGoals } from '../../elements/agents/agentGoalInput.js';
import { indexMemoryEntries, memoryEntrySavedForm, memorySavedForm, prepareAuthoredMemoryEntry } from '../../elements/memories/memoryEntryAuthoring.js';
import { requestRepresentations } from '../../services/validation/requestTypeFields.js';
import { isDeepStrictEqual } from 'node:util';
import { DefinitionIdentityChangeError } from '../../elements/base/DefinitionIdentityChangeError.js';
import type { ImportDates } from '../../storage/IStorageLayer.js';
import { TenantMemoryOperationProvider } from '../../storage/TenantMemoryOperationProvider.js';
import type { CollectionReport, CollectionFailure } from '../../elements/base/CollectionReport.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { ContextTracker } from '../../security/encryption/ContextTracker.js';
import type { Memory } from '../../elements/memories/Memory.js';
import { foldedNameKey, definitionValidationFields, definitionNameSpelling, resolveNamedCandidate } from '../../storage/ElementNameKeys.js';
import { matchesPortfolioName, portfolioFilenameStem } from '../../utils/portfolioName.js';
import { createHash, randomUUID } from 'node:crypto';
import yaml from 'js-yaml';
import type { IElement } from '../../types/elements/IElement.js';
import type { BaseElementManager, DefinitionIntent } from '../../elements/base/BaseElementManager.js';
import { contentRejectionSource, isContentRejection } from '../../security/contentRejection.js';
import { ConsoleStoreValidationError } from './ConsoleStoreValidation.js';
import { SecureYamlParser } from '../../security/secureYamlParser.js';
import { logger } from '../../utils/logger.js';
import {
  canonicalizePortfolioElementName,
  clonePortfolioElementDetailRecord,
  clonePortfolioElementSummaryRecord,
  CONSOLE_PORTFOLIO_ELEMENT_TYPES,
  PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES,
  portfolioCardFields,
  PortfolioElementAlreadyExistsError,
  PortfolioElementRequestValidationError,
  PortfolioElementVersionConflictError,
  PortfolioElementRenameUnsupportedError,
  PortfolioElementUnreadableError,
  type ConsolePortfolioElementCreateInput,
  type ConsolePortfolioElementDeleteInput,
  type ConsolePortfolioElementDetailRecord,
  type ConsolePortfolioElementSummaryRecord,
  type ConsolePortfolioElementType,
  type ConsolePortfolioElementUpdateInput,
  type ConsolePortfolioListFilters,
  type IPortfolioElementStore,
  type PreparedPortfolioImport,
  validatePortfolioElementDetailRecord,
  validatePortfolioElementTags,
} from './IPortfolioElementStore.js';

type PortfolioElementManager = Pick<BaseElementManager<IElement>,
  | 'definitionPolicyIssues'
  | 'validateDefinitionRequest'
  | 'normalizeDefinitionRequest'
  | 'definitionRequestFields'
  | 'validateCreateRequest'
  | 'validateEditRequest'
  | 'findByName'
  | 'findForUpdate'
  | 'writeOrdinaryDefinitionContent'
  | 'writeDefinitionContent'
  | 'prepareDefinitionImport'
  | 'getFileExtension'
  | 'importElement'
  | 'list'
  | 'listReport'
  | 'summaryReport'
  | 'save'
  | 'delete'
  | 'deleteResolved'
  | 'storageReferenceOf'
  | 'readDefinitionContent'
  | 'parseDefinitionContent'
  | 'exportElement'
  | 'validate'
>;

interface StorageSerializationCapable {
  readonly serializeElement?: (element: IElement) => Promise<string>;
}

export type ManagerBackedPortfolioManagers = Readonly<Record<ConsolePortfolioElementType, PortfolioElementManager>>;

interface ManagerBackedPortfolioIdentity {
  readonly getCurrentUserId: () => string;
  readonly contextTracker?: ContextTracker;
}
export type ManagerBackedPortfolioElementStoreOptions = ManagerBackedPortfolioIdentity & (
  | { readonly managers: ManagerBackedPortfolioManagers; readonly memoryProvider?: never }
  | { readonly managers: Omit<ManagerBackedPortfolioManagers, 'memories'>;
      readonly memoryProvider: TenantMemoryOperationProvider; readonly contextTracker: ContextTracker }
);

export interface PendingConsoleMemoryUpdate {
  readonly status: 'preparing' | 'refused' | 'unknown' | 'committed-publication-failed';
  readonly candidate?: Memory;
  readonly manager: MemoryManager;
  readonly cause?: unknown;
}

export class ManagerBackedPortfolioElementStore implements IPortfolioElementStore {
  private guardedOperations = new Map<string, PendingConsoleMemoryUpdate>();
  private publicationTails = new WeakMap<ConsolePortfolioElementDetailRecord, {
    manager: MemoryManager; candidate: Memory; requestKey: string; targetKey: string; bindingCheck?: () => void;
  }>();
  private operationCheck?: () => void;
  readonly bindForOperation?: (userId: string) => Promise<IPortfolioElementStore>;

  constructor(private readonly options: ManagerBackedPortfolioElementStoreOptions) {
    if (Object.hasOwn(options, 'memoryProvider')) {
      if (!(options.memoryProvider instanceof TenantMemoryOperationProvider)) throw new TypeError('Actual trusted memory provider required');
      options.memoryProvider.assertContextTracker(options.contextTracker);
      // Omit also at runtime: a wider ordinary registry is structurally assignable
      // to the configured input, but cannot leave a cached root memory dependency.
      const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(options.managers);
      delete descriptors.memories;
      this.options = { getCurrentUserId: options.getCurrentUserId, memoryProvider: options.memoryProvider,
        contextTracker: options.contextTracker!, managers: Object.defineProperties(
          {} as Omit<ManagerBackedPortfolioManagers, 'memories'>, descriptors) };
      const provider = options.memoryProvider;
      this.bindForOperation = userId => this.bindConfiguredOperation(userId, provider);
    }
  }

  /** Trusted registrar composition cannot substitute a different provider/store. */
  requireMemoryProvider(provider: TenantMemoryOperationProvider): void {
    if (this.options.memoryProvider !== provider) throw new Error('Console portfolio requires its original memory provider');
  }

  private async bindConfiguredOperation(userId: string, provider: TenantMemoryOperationProvider): Promise<IPortfolioElementStore> {
    // Authenticated identity must match the actual resolver before capture schedules its flight.
    this.assertUserIdentity(userId);
    const capture = provider.capture();
    const operation = await provider.resolve(capture);
    provider.assertOperation(operation);
    this.assertUserIdentity(userId);
    const { memoryProvider: _provider, ...fixed } = this.options;
    const bound = new ManagerBackedPortfolioElementStore({ ...fixed, managers: { ...fixed.managers, memories: operation.manager } });
    bound.operationCheck = () => { provider.assertOperation(operation); bound.assertUserIdentity(userId); };
    bound.guardedOperations = this.guardedOperations;
    bound.publicationTails = this.publicationTails;
    return bound;
  }

  assertOperationBinding(): void {
    if (this.bindForOperation) throw new Error('Bound console memory operation required');
    this.operationCheck?.();
  }

  async summarizeByUser(
    userId: string,
    filters: ConsolePortfolioListFilters = {},
  ): Promise<CollectionReport<ConsolePortfolioElementSummaryRecord>> {
    this.assertAmbientUser(userId);
    const types = filters.type ? [filters.type] : CONSOLE_PORTFOLIO_ELEMENT_TYPES;
    const tag = filters.tag?.toLowerCase();
    // One owner-scoped snapshot per type, including stored refusals, without hydrating elements.
    const reports = await Promise.all(types.map(async type => {
      const report = await this.manager(type).summaryReport({ verifySources: true, includeMemoryEntryCounts: false });
      this.assertAmbientUser(userId);
      const items: ConsolePortfolioElementSummaryRecord[] = [];
      for (const entry of report.items) {
        if (entry.userId !== undefined && entry.userId !== userId) {
          throw new Error('Portfolio index owner does not match authenticated console user');
        }
        const tags = Array.isArray(entry.tags) ? entry.tags.filter(value => typeof value === 'string') : [];
        if (tag && !tags.some(value => value.toLowerCase() === tag)) continue;
        items.push({
          userId, type, name: entry.name, canonicalName: canonicalizePortfolioElementName(entry.name),
          displayName: entry.displayName ?? entry.name, version: 1, updatedAt: new Date(entry.mtimeMs),
          validationStatus: 'unknown', tags, ...portfolioCardFields(entry, type),
        });
      }
      return { ...report, items };
    }));
    this.assertAmbientUser(userId);
    const items = reports.flatMap(report => report.items);
    items.sort((left, right) => left.type.localeCompare(right.type) || left.name.localeCompare(right.name));
    const failures = reports.flatMap(report => report.failures);
    return { items, failures, complete: failures.length === 0 && reports.every(report => report.complete) };
  }

  async listByUser(
    userId: string,
    filters: ConsolePortfolioListFilters = {},
  ): Promise<CollectionReport<ConsolePortfolioElementSummaryRecord>> {
    this.assertAmbientUser(userId);
    const types = filters.type ? [filters.type] : CONSOLE_PORTFOLIO_ELEMENT_TYPES;
    const records: ConsolePortfolioElementSummaryRecord[] = [];
    const failures: CollectionFailure[] = [];
    await visitSequentially(types.values(), async type => {
      const report = await this.manager(type).listReport();
      this.assertOperationBinding();
      // A failed definition has no trustworthy tags; its candidate names cannot prove provider membership.
      failures.push(...report.failures);
      for (const element of report.items) {
        let record: ConsolePortfolioElementSummaryRecord;
        try {
          record = this.toSummary(userId, type, element);
        } catch (error) {
          this.assertOperationBinding();
          record = this.toInvalidSummaryFallback(userId, type, element, error);
        }
        const filterTag = filters.tag;
        if (filterTag && !record.tags.some(tag => tag.toLowerCase() === filterTag.toLowerCase())) {
          continue;
        }
        records.push(record);
      }
    });
    this.assertOperationBinding();
    records.sort((left, right) => left.type.localeCompare(right.type) || left.name.localeCompare(right.name));
    return { items: records.map(clonePortfolioElementSummaryRecord), failures, complete: failures.length === 0 };
  }

  async findByName(
    userId: string,
    type: ConsolePortfolioElementType,
    canonicalName: string,
  ): Promise<ConsolePortfolioElementDetailRecord | null> {
    this.assertAmbientUser(userId);
    const guarded = this.guardedManager(type);
    if (guarded) {
      const tenant = guarded.captureGuardedTenant();
      const target = await guarded.findGuardedMemoryForUpdate(canonicalName, tenant);
      this.requireGuardedContext(userId, guarded, tenant);
      const record = target ? clonePortfolioElementDetailRecord(await this.guardedRecord(userId, target, true)) : null;
      this.requireGuardedContext(userId, guarded, tenant);
      return record;
    }
    const element = await this.findElement(type, canonicalName);
    if (!element) return null;
    try {
      return clonePortfolioElementDetailRecord(await this.toRecord(userId, type, element, true));
    } catch (error) {
      this.assertOperationBinding();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async create(input: ConsolePortfolioElementCreateInput): Promise<ConsolePortfolioElementDetailRecord> {
    this.assertAmbientUser(input.userId);
    const manager = this.manager(input.type);
    if (this.guardedManager(input.type)) throw new Error('Guarded console memory CREATE is unavailable');
    const canonicalName = input.displayName ?? input.name;
    if (input.writeIntent === 'replication') assertStoredName(canonicalName);
    if (await this.findElement(input.type, canonicalName)) {
      throw new PortfolioElementAlreadyExistsError();
    }
    if (input.writeIntent === 'replication') input = storedConsoleInput(input);
    let raw = rawContentFromInput(input, input.type);
    const write = {kind: 'create' as const, path: elementPath(manager, input.displayName ?? input.name)};
    if (input.writeIntent !== 'replication') raw = await this.prepareImportCreation(manager, input, write, raw, input.writeIntent);
    let element: IElement;
    this.assertOperationBinding();
    try {
      ({ element } = await manager.writeOrdinaryDefinitionContent(raw, write));
    } catch (error) {
      // Preserve the console's 409 contract when storage detects a collision
      // after the preflight findElement check.
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new PortfolioElementAlreadyExistsError();
      }
      throw error;
    }
    // Re-read the persisted element so the returned record (and its ETag) match
    // what a subsequent GET produces — the persist/reload round-trip can
    // normalize content, so hashing the pre-save in-memory element would yield
    // an ETag the next conditional write rejects with 412.
    const persisted = await this.readBack(input.type, element.metadata.name);
    return clonePortfolioElementDetailRecord(await this.toRecord(input.userId, input.type, persisted));
  }

  private async prepareImportCreation(
    manager: PortfolioElementManager,
    input: ConsolePortfolioElementCreateInput,
    write: Extract<Parameters<PortfolioElementManager['validateDefinitionRequest']>[1], { kind: 'create' }>,
    raw: string, intent: DefinitionIntent = 'authoring', fileImport = false,
  ): Promise<string> {
    if (input.type === 'memories') authoredMemoryName(input.displayName ?? input.name);
    const variants = consoleFields(input, input.type);
    const empty = {metadata: {}, type: input.type} as IElement;
    let request = variants.request;
    if (!input.content) delete request.content;
    if (fileImport && typeof request.name === 'string') {
      request = definitionValidationFields(request, definitionNameSpelling(request.name) ?? request.name);
    }
    await visitSequentially(variants.shadowed.entries(), async ([index, fields]) => {
      await this.validateConsoleFields(manager, empty, fields, intent, consoleFieldPrefix(index));
    });
    await this.validateConsoleFields(manager, empty, request, intent);
    if (!fileImport && input.type === 'memories') raw = applyConsoleMemoryEdit(raw, input);
    await manager.validateDefinitionRequest(raw, write, intent, input.displayName ?? input.name, [], 'metadata.');
    return prepareAuthoredConsoleContent(input.type, prepareConsoleAgentGoals(input.type, raw, input));
  }

  async findImportTarget(userId: string, type: ConsolePortfolioElementType, name: string): Promise<ConsolePortfolioElementDetailRecord | null> {
    this.assertAmbientUser(userId);
    if (this.guardedManager(type)) return this.findByName(userId, type, name);
    const target = await this.manager(type).findForUpdate(name);
    this.assertOperationBinding();
    if (!target || !matchesPortfolioName(target.observed.name, name)) return null;
    return this.toRecord(userId, type, target.element, true, target.content);
  }

  async prepareImport(
    input: ConsolePortfolioElementCreateInput,
    existing: ConsolePortfolioElementDetailRecord | null,
    portable: boolean,
  ): Promise<PreparedPortfolioImport> {
    this.assertAmbientUser(input.userId);
    const manager = this.manager(input.type);
    input = storedConsoleInput(input);
    const guarded = this.guardedManager(input.type);
    assertStoredName(input.displayName ?? input.name);
    if (guarded) return this.prepareGuardedImport(guarded, input, existing);
    if (existing) return this.prepareImportReplacement(manager, input, existing, portable);
    const { importDates } = input;
    if (importDates && !portable) input = { ...input, metadata: { ...input.metadata,
      created: importDates.created.toISOString(), modified: importDates.modified.toISOString() } };
    const raw = rawContentFromInput(portable ? { ...input, importDates: undefined } : input, input.type);
    const write = { kind: 'create' as const, importDates,
      path: elementPath(manager, input.displayName ?? input.name) };
    const validated = await this.prepareImportCreation(manager, input, write, raw, 'import', true);
    return this.preparedImportWrite(manager, write, input, portable, validated, null);
  }

  private async prepareImportReplacement(
    manager: PortfolioElementManager, input: ConsolePortfolioElementCreateInput,
    existing: ConsolePortfolioElementDetailRecord, portable: boolean,
  ): Promise<PreparedPortfolioImport> {
    const target = await manager.findForUpdate(existing.name);
    if (!target) throw new PortfolioElementVersionConflictError();
    const current = await this.toRecord(input.userId, input.type, target.element, false, target.content);
    this.assertExpectedHash(existing.contentHash, current);
    const candidate = { ...input, name: current.name, displayName: current.displayName };
    const write = { kind: 'replace' as const, target };
    const raw = rawContentFromInput(candidate, input.type);
    await this.validateConsoleUpdate(manager, target.element, current, candidate, input.type, 'import');
    const prepared = prepareAuthoredConsoleContent(input.type,
      prepareConsoleAgentGoals(input.type, raw, candidate, current.metadata), current.content);
    const normalized = await manager.normalizeDefinitionRequest(prepared, write, current.name, 'metadata.');
    await this.validateNormalizedConsoleUpdate(manager, target.element, normalized, 'import');
    return this.preparedImportWrite(manager, write, candidate, portable, prepared, current);
  }

  private async preparedImportWrite(
    manager: PortfolioElementManager,
    write: Parameters<PortfolioElementManager['writeDefinitionContent']>[1],
    input: ConsolePortfolioElementCreateInput, portable: boolean, validated: string,
    existing: ConsolePortfolioElementDetailRecord | null,
  ): Promise<PreparedPortfolioImport> {
    // Validate as authored content first. Portable writes preserve source data that
    // ordinary manager serialization projects away. Keep storage identity server-owned.
    const raw = portable ? portableImportSource(input, validated, existing) : validated;
    const prepared = await manager.prepareDefinitionImport(raw, write, portable);
    return {
      storageBytes: prepared.storageBytes,
      publish: async () => {
        this.assertAmbientUser(input.userId);
        const {element, content} = await prepared.publish();
        return this.toRecord(input.userId, input.type, element, false, content);
      },
    };
  }

  private async prepareGuardedImport(
    manager: MemoryManager, input: ConsolePortfolioElementCreateInput, existing: ConsolePortfolioElementDetailRecord | null,
  ): Promise<PreparedPortfolioImport> {
    if (!existing) throw new PortfolioElementRequestValidationError(['Guarded memory creation is unavailable.']);
    const tenant = manager.captureGuardedTenant();
    const target = await manager.findGuardedMemoryForUpdate(existing.canonicalName, tenant);
    this.requireGuardedContext(input.userId, manager, tenant);
    if (!target) throw new PortfolioElementVersionConflictError();
    const update = {
      userId: input.userId, type: input.type, canonicalName: existing.canonicalName,
      expectedVersion: existing.version, expectedContentHash: existing.contentHash,
      metadata: {...input.metadata, name: target.memory.metadata.name, unique_id: target.memory.id},
      content: input.content, tags: input.tags, now: input.now,
    };
    const baseline = await this.guardedRecord(input.userId, target);
    this.assertExpectedHash(existing.contentHash, baseline);
    let admitted: string | undefined;
    const candidate = await this.prepareGuardedConsoleReplacement(manager, target, baseline, update, 'import', {
      attempt: {}, admitted: raw => { admitted = raw; },
    });
    if (admitted === undefined) throw new Error('Missing guarded preview');
    const prepared = {candidate, admitted, locator: target.locator, tenant};
    return {
      storageBytes: Buffer.byteLength(admitted, 'utf8'),
      publish: async () => {
        this.assertAmbientUser(input.userId);
        const record = await this.updateGuardedMemory(update, manager, prepared);
        return record && this.completeUpdatePublication(record, () => Promise.resolve(record));
      },
    };
  }

  /**
   * Read the saved element under its unchanged authored name. Display-name renames are refused;
   * a save that cannot be read back is a typed failure, never the pre-save record.
   */
  private async readBack(type: ConsolePortfolioElementType, savedName: string): Promise<IElement> {
    const persisted = await this.findElement(type, savedName);
    if (!persisted) throw new PortfolioElementUnreadableError(new Error('The saved portfolio element could not be read back'));
    return persisted;
  }

  private async exactUpdateTarget(manager: PortfolioElementManager, input: ConsolePortfolioElementUpdateInput) {
    const selected = await this.findElement(input.type, input.canonicalName);
    if (!selected) return null;
    const reference = manager.storageReferenceOf(selected);
    const target = await manager.findForUpdate(selected.metadata.name).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONTENTCONFLICT') throw new PortfolioElementVersionConflictError();
      throw error;
    });
    if (!target) return null;
    const existing = target.element;
    if (target.path !== reference || existing.metadata.name !== selected.metadata.name) {
      throw new PortfolioElementVersionConflictError();
    }
    return target;
  }

  async update(request: ConsolePortfolioElementUpdateInput): Promise<ConsolePortfolioElementDetailRecord | null> {
    this.assertAmbientUser(request.userId);
    const manager = this.manager(request.type);
    const guarded = this.guardedManager(request.type);
    if (guarded) return this.updateGuardedMemory(request, guarded);
    // Use the same submitted fields for raw validation and the later memory overlay.
    return this.updateOrdinary(manager, request.type === 'memories' ? structuredClone(request) : request);
  }

  private async updateOrdinary(manager: PortfolioElementManager, input: ConsolePortfolioElementUpdateInput): Promise<ConsolePortfolioElementDetailRecord | null> {
    const target = await this.exactUpdateTarget(manager, input);
    if (!target) return null;
    const existing = target.element;
    const existingRecord = await this.toRecord(input.userId, input.type, existing, false, target?.content);
    this.assertExpectedHash(input.expectedContentHash, existingRecord);
    const editedName = input.displayName === undefined ? existing.metadata.name : input.displayName ?? input.canonicalName;
    if (input.writeIntent === 'replication') assertStoredName(editedName);
    if (editedName !== existing.metadata.name) throw new PortfolioElementRenameUnsupportedError();

    const candidateInput = {
      name: existingRecord.name,
      displayName: input.displayName === undefined ? existingRecord.displayName : input.displayName,
      metadata: input.metadata ?? existingRecord.metadata,
      content: contentForEdit(input, existingRecord),
      tags: input.tags ?? existingRecord.tags,
    };
    if (input.writeIntent === 'replication') Object.assign(candidateInput, storedConsoleInput({...candidateInput, type: input.type}));
    let updatedRaw = rawContentFromInput(candidateInput, input.type);
    if (input.writeIntent !== 'replication') {
      await this.validateConsoleUpdate(manager, existing, existingRecord, candidateInput, input.type);
      updatedRaw = applyConsoleMemoryEdit(updatedRaw, input, existingRecord);
      updatedRaw = prepareConsoleAgentGoals(input.type, updatedRaw, candidateInput, existingRecord.metadata);
      updatedRaw = prepareAuthoredConsoleContent(input.type, updatedRaw, existingRecord.content);
      const normalized = await manager.normalizeDefinitionRequest(updatedRaw, {kind: 'replace', target: target!}, undefined, 'metadata.');
      await this.validateNormalizedConsoleUpdate(manager, existing, normalized);
    }
    let updated: IElement;
    this.assertOperationBinding();
    try {
      ({ element: updated } = await manager.writeOrdinaryDefinitionContent(updatedRaw, { kind: 'replace', target: target! }));
    } catch (error) {
      if (error instanceof DefinitionIdentityChangeError) throw new PortfolioElementRenameUnsupportedError();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ECONTENTCONFLICT') throw new PortfolioElementVersionConflictError();
      if (code === 'ENOENT' || code === 'ESTALE') return null;
      throw error;
    }
    // Re-read so the returned record/ETag match a subsequent GET (see create()).
    const persisted = await this.readBack(input.type, updated.metadata.name);
    return clonePortfolioElementDetailRecord(await this.toRecord(input.userId, input.type, persisted));
  }

  async delete(input: ConsolePortfolioElementDeleteInput): Promise<ConsolePortfolioElementDetailRecord | null> {
    this.assertAmbientUser(input.userId);
    const manager = this.manager(input.type);
    if (this.guardedManager(input.type)) throw new Error('Guarded console memory DELETE is unavailable');
    const existing = await this.findElement(input.type, input.canonicalName);
    if (!existing) return null;
    const existingRecord = await this.toRecord(input.userId, input.type, existing);
    this.assertExpectedHash(input.expectedContentHash, existingRecord);
    this.assertOperationBinding();
    // Delete exactly the element whose hash was verified, by its own storage reference; its name
    // is re-checked inside the delete, which refuses rather than remove a different definition.
    await manager.deleteResolved({ kind: 'element', storageIdentity: manager.storageReferenceOf(existing), element: existing,
      requestedReference: existing.metadata.name });
    this.assertOperationBinding();
    return clonePortfolioElementDetailRecord({
      ...existingRecord,
      updatedAt: input.now,
    });
  }

  /** Process-local diagnostic only; does not confer retry or token authority. */
  getPendingGuardedUpdate(userId: string, canonicalName: string): PendingConsoleMemoryUpdate | undefined {
    this.assertAmbientUser(userId);
    const manager = this.guardedManager('memories');
    if (!manager) return undefined;
    return this.guardedOperations.get(this.requestKey(userId, manager.captureGuardedTenant(), canonicalName));
  }

  /** The console service supplies its actual serialization/ETag tail before retirement. */
  async completeUpdatePublication<T>(record: ConsolePortfolioElementDetailRecord, publish: () => Promise<T>): Promise<T> {
    const tail = this.publicationTails.get(record);
    if (!tail) {
      this.assertOperationBinding();
      const result = await publish();
      this.assertOperationBinding();
      return result;
    }
    try {
      this.assertOperationBinding();
      tail.bindingCheck?.();
      const result = await tail.manager.completeGuardedOperation(tail.candidate, async () => {
        tail.bindingCheck?.();
        const published = await publish();
        tail.bindingCheck?.();
        return published;
      });
      // Owning publication was checked before retirement; later delivery is not a new publication attempt.
      this.publicationTails.delete(record);
      return result;
    } catch (cause) {
      throw this.retainGuardedFailure(tail.manager, tail.candidate, true, true, tail.requestKey, tail.targetKey, cause);
    }
  }

  private guardedManager(type: ConsolePortfolioElementType): MemoryManager | undefined {
    const manager = this.manager(type) as PortfolioElementManager & Partial<MemoryManager>;
    return type === 'memories' && manager.isGuardedHeadUpdateEnabled?.() ? manager as MemoryManager : undefined;
  }

  private requestKey(userId: string, tenant: string, name: string): string {
    return JSON.stringify([userId, tenant, 'request', canonicalizePortfolioElementName(name)]);
  }

  private requireGuardedContext(userId: string, manager: MemoryManager, tenant: string): void {
    this.assertAmbientUser(userId);
    if (manager.captureGuardedTenant() !== tenant) throw Object.assign(new Error('Console memory tenant changed'), {code: 'EHEADCONFLICT'});
  }

  private async updateGuardedMemory(input: ConsolePortfolioElementUpdateInput, manager: MemoryManager,
    prepared?: {candidate: Memory; admitted: string; locator: string; tenant: string}): Promise<ConsolePortfolioElementDetailRecord | null> {
    const captured = structuredClone(input);
    const tenant = manager.captureGuardedTenant();
    const requestKey = this.requestKey(captured.userId, tenant, captured.canonicalName);
    if (this.guardedOperations.has(requestKey)) throw new PortfolioElementVersionConflictError('Memory operation is already retained');
    this.guardedOperations.set(requestKey, Object.freeze({status: 'preparing', manager}));
    let targetKey: string | undefined;
    let candidate: Memory | undefined;
    let committed = false;
    let dispatched = false;
    try {
      const target = await manager.findGuardedMemoryForUpdate(captured.canonicalName, tenant);
      this.requireGuardedContext(captured.userId, manager, tenant);
      if (!target) return null;
      const resolvedKey = JSON.stringify([captured.userId, tenant, 'locator', target.locator]);
      if (this.guardedOperations.has(resolvedKey)) throw new PortfolioElementVersionConflictError('Memory target operation is already retained');
      targetKey = resolvedKey;
      this.guardedOperations.set(targetKey, Object.freeze({status: 'preparing', manager}));
      const baseline = await this.guardedRecord(captured.userId, target);
      this.assertExpectedHash(captured.expectedContentHash, baseline);
      if (prepared && (tenant !== prepared.tenant || target.locator !== prepared.locator)) throw new PortfolioElementVersionConflictError();
      candidate = prepared?.candidate ?? await this.prepareGuardedConsoleReplacement(manager, target, baseline, captured);
      const submitted = await this.rawContentFor('memories', candidate);
      if (prepared && submitted !== prepared.admitted) throw new PortfolioElementVersionConflictError();
      const response = clonePortfolioElementDetailRecord(await this.toRecord(captured.userId, 'memories', candidate, false, submitted));
      this.requireGuardedContext(captured.userId, manager, tenant);
      dispatched = true;
      if (manager.saveForGuardedOperation) await manager.saveForGuardedOperation(candidate);
      else await manager.save(candidate);
      committed = true;
      this.requireGuardedContext(captured.userId, manager, tenant);
      if ((manager as Partial<MemoryManager>).completeGuardedOperation) this.publicationTails.set(response, { manager, candidate, requestKey, targetKey, bindingCheck: this.operationCheck });
      return response;
    } catch (cause) {
      throw this.retainGuardedFailure(manager, candidate, dispatched, committed, requestKey, targetKey, cause);
    } finally {
      if (this.guardedOperations.get(requestKey)?.status === 'preparing') {
        this.guardedOperations.delete(requestKey);
        if (targetKey) this.guardedOperations.delete(targetKey);
      }
    }
  }

  private async prepareGuardedConsoleReplacement(
    manager: MemoryManager,
    target: NonNullable<Awaited<ReturnType<MemoryManager['findGuardedMemoryForUpdate']>>>,
    baseline: ConsolePortfolioElementDetailRecord,
    input: ConsolePortfolioElementUpdateInput,
    intent: DefinitionIntent = 'authoring',
    preview?: MemoryPreview,
  ): Promise<Memory> {
    // Scan submitted text before the structural YAML parser can reject or normalize it.
    if (input.writeIntent !== 'replication' && input.content !== undefined) {
      await this.validateConsoleFields(manager, target.memory, changedMemoryContent(manager, baseline.content, input.content, intent, true), intent);
    }
    let replacement = guardedMemoryYaml(input, target.replacementBaseline, baseline, preview !== undefined || input.writeIntent === 'replication');
    if (input.writeIntent !== 'replication') await this.validateConsoleUpdate(manager, target.memory, baseline, {
      name: baseline.name, displayName: input.displayName ?? baseline.displayName,
      metadata: input.metadata ?? baseline.metadata, content: input.content ?? baseline.content,
      tags: input.tags ?? baseline.tags,
    }, 'memories', intent, replacement);
    if (input.writeIntent !== 'replication') replacement = prepareAuthoredConsoleContent('memories', replacement, target.replacementBaseline);
    const candidate = await manager.prepareGuardedMemoryReplacement(target.memory, replacement, preview);
    if (input.writeIntent !== 'replication') await this.validateNormalizedConsoleUpdate(manager, target.memory, manager.definitionRequestFields(candidate), intent);
    validateGuardedMemoryTags(candidate.metadata as unknown as Record<string, unknown>);
    return candidate;
  }

  private async validateConsoleUpdate(
    manager: Pick<PortfolioElementManager, 'validateEditRequest' | 'definitionPolicyIssues'>, existing: IElement,
    before: ConsoleRequestDefinition, after: ConsoleRequestDefinition, type: ConsolePortfolioElementType, intent: DefinitionIntent = 'authoring', configurationContent?: string,
  ): Promise<void> {
    const baseline = consoleFields(before, type, before.content, 'stored-memory');
    const proposal = consoleFields(after, type, configurationContent);
    const beforeVariants = [...baseline.shadowed, baseline.request];
    const afterVariants = [...proposal.shadowed, proposal.request];
    await visitSequentially(afterVariants.entries(), async ([index, fields]) => {
      const changes = consoleChangedFields(manager, beforeVariants[index], fields, type === 'memories', intent);
      await this.validateConsoleFields(manager, existing, changes, intent, index < afterVariants.length - 1 ? consoleFieldPrefix(index) : undefined, { gatekeeperBaseline: beforeVariants[index] });
    });
  }

  private async validateNormalizedConsoleUpdate(manager: Pick<PortfolioElementManager, 'definitionRequestFields' | 'validateEditRequest' | 'definitionPolicyIssues'>, existing: IElement, normalized: Record<string, unknown>, intent: DefinitionIntent = 'authoring'): Promise<void> {
    const baseline = manager.definitionRequestFields(existing);
    await this.validateConsoleFields(manager, existing, consoleChangedFields(manager, baseline, normalized, existing.type === 'memories', intent), intent, undefined, { preparedMemoryEntries: true, gatekeeperBaseline: baseline });
  }

  private async validateConsoleFields(manager: Pick<PortfolioElementManager, 'validateEditRequest'>, existing: IElement, changes: Record<string, unknown>, intent: DefinitionIntent, prefix?: string,
    options: { preparedMemoryEntries?: boolean; gatekeeperBaseline?: Record<string, unknown> } = {}): Promise<void> {
    const validation = await manager.validateEditRequest(existing, changes, {
      namePolicy: 'round-trip', ...options,
      prepareEditFields: existing.type === 'memories' ? deferMemorySettings : undefined,
    }, intent);
    if (!validation.isValid) {
      const issues = validation.issues?.map(issue => ({...issue, path: prefix && issue.path !== prefix ? `${prefix}.${issue.path}` : issue.path}));
      throw new PortfolioElementRequestValidationError(validation.errors, issues);
    }
  }

  /** Preserve genuine commit precedence and original evidence before wrapping a stale refusal. */
  private retainGuardedFailure(manager: MemoryManager, candidate: Memory | undefined, dispatched: boolean,
    committed: boolean, requestKey: string, targetKey: string | undefined, cause: unknown): unknown {
    if (!candidate || !dispatched) return cause;
    const pending = manager.getPendingHeadUpdate(candidate);
    let status: PendingConsoleMemoryUpdate['status'] = 'refused';
    if (committed || pending?.status === 'committed-publication-failed') status = 'committed-publication-failed';
    else if (pending?.status === 'unknown') status = 'unknown';
    const retained = Object.freeze({status, candidate, manager, cause});
    this.guardedOperations.set(requestKey, retained);
    if (targetKey) this.guardedOperations.set(targetKey, retained);
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (manager.getPendingHeadUpdate(candidate)?.status === 'refused' &&
      (code === 'ESTALE' || code === 'EHEADCONFLICT' || code === 'ECONTENTCONFLICT')) return new PortfolioElementVersionConflictError();
    return cause;
  }

  private manager(type: ConsolePortfolioElementType): PortfolioElementManager {
    this.assertOperationBinding();
    const manager = (this.options.managers as Partial<ManagerBackedPortfolioManagers>)[type];
    if (!manager) throw new Error('Console memory manager requires an authentic bound operation');
    return manager;
  }

  private async findElement(type: ConsolePortfolioElementType, canonicalName: string): Promise<IElement | undefined> {
    const normalizedName = canonicalizePortfolioElementName(canonicalName);
    const elements = await this.manager(type).list();
    this.assertOperationBinding();
    const exact = elements.filter(item => canonicalizePortfolioElementName(item.metadata.name) === normalizedName);
    if (exact.length === 1) return exact[0];
    // A lower-cased console identifier can itself be a confusable (Σ → σ → s).
    if (!exact.length && normalizedName === canonicalName && foldedNameKey(canonicalName) !== canonicalName) return undefined;
    const candidates = (exact.length ? exact : elements).map(element => ({
      name: element.metadata.name, reference: '', element,
    }));
    const selection = resolveNamedCandidate(canonicalName, candidates);
    if (selection.competitors.length) throw new PortfolioElementVersionConflictError();
    return selection.selected?.element;
  }

  private assertAmbientUser(userId: string): void {
    this.assertOperationBinding();
    this.assertUserIdentity(userId);
  }

  private assertUserIdentity(userId: string): void {
    const ambientUserId = this.options.getCurrentUserId();
    if (ambientUserId !== userId) {
      throw new Error('Portfolio manager ambient user does not match authenticated console user');
    }
  }

  private assertExpectedHash(
    expectedContentHash: string | undefined,
    record: ConsolePortfolioElementDetailRecord,
  ): void {
    if (expectedContentHash !== undefined && record.contentHash !== expectedContentHash) {
      throw new PortfolioElementVersionConflictError();
    }
  }

  private toSummary(userId: string, type: ConsolePortfolioElementType, element: IElement): ConsolePortfolioElementSummaryRecord {
    const metadata = element.metadata;
    return {
      userId, type, name: metadata.name, canonicalName: canonicalizePortfolioElementName(metadata.name),
      displayName: metadata.name, version: 1, updatedAt: parseUpdatedAt(metadata.modified),
      ...portfolioCardFields(metadata, type),
      validationStatus: this.manager(type).validate(element).valid ? 'valid' : 'invalid',
      tags: Array.isArray(metadata.tags) ? metadata.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    };
  }

  /** Reads and writes compare the same editable document while hashing the captured bytes. */
  private guardedRecord(userId: string, target: NonNullable<Awaited<ReturnType<MemoryManager['findGuardedMemoryForUpdate']>>>,
    classifyUnreadable = false): Promise<ConsolePortfolioElementDetailRecord> {
    return this.toRecord(userId, 'memories', target.memory, classifyUnreadable, target.content, target.replacementBaseline);
  }

  private async toRecord(
    userId: string,
    type: ConsolePortfolioElementType,
    element: IElement,
    classifyUnreadable = false,
    capturedContent?: string,
    capturedMemoryBaseline?: Record<string, unknown>,
  ): Promise<ConsolePortfolioElementDetailRecord> {
    const rawContent = capturedContent ?? await this.manager(type).readDefinitionContent(element);
    this.assertOperationBinding();
    let parsed: ReturnType<typeof parseRawContent>;
    try {
      if (type === 'memories') parsed = parseRawContent(rawContent);
      else {
        const definition = this.manager(type).parseDefinitionContent(rawContent);
        parsed = { metadata: jsonClone(definition.data), content: definition.content.trimStart() };
      }
    } catch (error) {
      if (classifyUnreadable) throw new PortfolioElementUnreadableError(error);
      throw error;
    }
    const validation = this.manager(type).validate(element);
    const metadata = parsed.metadata;
    const name = element.metadata.name;
    const record: ConsolePortfolioElementDetailRecord = {
      userId,
      type,
      name,
      canonicalName: canonicalizePortfolioElementName(name),
      displayName: typeof metadata.name === 'string' ? metadata.name : name,
      version: 1,
      contentHash: this.guardedManager(type) && capturedContent !== undefined
        ? guardedReadHash(capturedContent, parsed.dropped)
        : sha256(stableContentProjection(type, metadata, parsed.content)),
      updatedAt: parseUpdatedAt(element.metadata.modified),
      validationStatus: validation.valid ? 'valid' : 'invalid',
      tags: Array.isArray(metadata.tags) ? metadata.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      metadata,
      storageBytes: Buffer.byteLength(rawContent, 'utf8'),
      content: type === 'memories' && capturedMemoryBaseline && rawContent.trimStart().startsWith('---')
        ? editableGuardedMemoryYaml(capturedMemoryBaseline, metadata) : parsed.content,
    };
    if (type === 'memories' && !faithfulMemorySource(rawContent)) Object.defineProperty(record, impreciseMemory, {value: true});
    validatePortfolioElementDetailRecord(record);
    return record;
  }

  /**
   * Build a degraded summary for an element that could not be parsed/validated
   * during a list. Uses only the already-loaded in-memory metadata (name/tags/
   * modified) — never re-parses or exposes the offending body — and marks the
   * element 'invalid' so the UI can flag it for the user instead of the whole
   * listing failing.
   */
  private toInvalidSummaryFallback(
    userId: string,
    type: ConsolePortfolioElementType,
    element: IElement,
    error: unknown,
  ): ConsolePortfolioElementSummaryRecord {
    const metadata = element.metadata;
    const name = typeof metadata.name === 'string' && metadata.name.length > 0 ? metadata.name : 'unknown';
    const rawTags = (metadata as { readonly tags?: unknown }).tags;
    const tags = Array.isArray(rawTags)
      ? rawTags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    logger.warn(
      '[ManagerBackedPortfolioElementStore] portfolio element failed validation on list; ' +
      'surfacing as invalid instead of failing the listing',
      { type, name, reason: error instanceof Error ? error.message : String(error) },
    );
    return {
      userId,
      type,
      name,
      canonicalName: canonicalizePortfolioElementName(name),
      displayName: name,
      version: 1,
      updatedAt: parseUpdatedAt(typeof metadata.modified === 'string' ? metadata.modified : undefined),
      validationStatus: 'invalid',
      tags,
    };
  }

  private async rawContentFor(type: ConsolePortfolioElementType, element: IElement): Promise<string> {
    const manager = this.manager(type) as PortfolioElementManager & StorageSerializationCapable;
    if (typeof manager.serializeElement === 'function') {
      return manager.serializeElement(element);
    }
    return manager.exportElement(element, managerFormatForType(type));
  }
}

/** Editing content is separate from the unchanged raw snapshot ETag projection. */
function editableGuardedMemoryYaml(baseline: Record<string, unknown>, rawMetadata: Readonly<Record<string, unknown>>): string {
  const editable = structuredClone(baseline);
  dropMemoryRequestKeys(editable);
  const persisted = isRecord(rawMetadata.metadata) ? rawMetadata.metadata : rawMetadata;
  if (!Object.hasOwn(persisted, 'unique_id')) {
    // This constructor identity belongs to this GET's working object. An
    // echoed PATCH must retain its own same-read identity when none is persisted.
    const metadata = isRecord(editable.metadata) ? editable.metadata : editable;
    delete metadata.unique_id;
  }
  return yaml.dump(editable, {lineWidth: -1, noRefs: true});
}

function assertStoredName(name: string): void {
  if (definitionNameSpelling(name) === undefined) {
    throw new PortfolioElementRequestValidationError(['Invalid mixed-script definition name']);
  }
}

function parseGuardedMemoryInput(content: string): Record<string, unknown> {
  try {
    return SecureYamlParser.parseRawYaml(content, {
      maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, schema: 'json', contentPolicy: 'structure-only',
    });
  } catch (error) {
    if (contentRejectionSource(error) !== 'malicious_yaml') throw error;
    throw new ConsoleStoreValidationError('Invalid memory YAML');
  }
}

function storedConsoleInput<T extends {type: ConsolePortfolioElementType; metadata: Readonly<Record<string, unknown>>; content: string}>(input: T): T {
  if (input.type === 'memories') return projectStoredMemory(input, true);
  if (input.type === 'ensembles') return {...input, metadata: storedEnsembleFields(input.metadata)};
  return input;
}

function contentForEdit(input: ConsolePortfolioElementUpdateInput, stored: ConsolePortfolioElementDetailRecord): string {
  if (input.content !== undefined) return input.content;
  return input.type === 'memories' ? projectStoredMemory(stored).content : stored.content;
}

type MemoryInput = ConsolePortfolioElementUpdateInput | ConsolePortfolioElementCreateInput;

function consoleMemoryPatch(input: MemoryInput, before?: ConsolePortfolioElementDetailRecord) {
  const content = input.content;
  const root = structuredMemoryFields(content);
  const captured = structuredMemoryFields(before?.content);
  return memoryRequestPatch(
    {fields: input.metadata ?? {}, before: before?.metadata, prefix: 'metadata.'},
    {fields: root, before: captured, prefix: 'content.'},
    {fields: isRecord(root.metadata) ? root.metadata : {}, before: isRecord(captured.metadata) ? captured.metadata : {}, prefix: 'content.metadata.'},
  );
}

function structuredMemoryFields(content?: string): Record<string, unknown> {
  const document = content && safeYamlLoad(content);
  return isRecord(document) && (Array.isArray(document.entries) || isRecord(document.metadata)) ? document : {};
}

function applyConsoleMemoryEdit(source: string, input: MemoryInput, before?: ConsolePortfolioElementDetailRecord): string {
  if (input.type !== 'memories') return source;
  const document = safeYamlLoad(source);
  if (!isRecord(document) || !isRecord(document.metadata)) throw new ConsoleStoreValidationError('Invalid memory YAML');
  const patch = consoleMemoryPatch(input, before);
  if (before && (input.content === undefined || input.content === before.content)) {
    const fields = Object.fromEntries(Object.entries(input.metadata ?? {}).filter(([key]) =>
      !MEMORY_NON_CONFIG_KEYS.has(key) && !['name', 'tags', 'instructions'].includes(key)));
    Object.assign(document.metadata, fields);
  }
  if (before) restoreMemorySettings(document.metadata, before.metadata);
  overlayMemoryRequest(document.metadata, patch);
  if (isRecord(document.extensions)) document.extensions = editedMemoryMirrors(document.extensions, patch);
  return yaml.dump(document, {lineWidth: -1, noRefs: true});
}

function guardedConfiguration(body: Record<string, unknown>): Record<string, unknown> {
  return isRecord(body.metadata) ? body.metadata :
    Object.fromEntries(Object.entries(pickMemoryConfig(body)).filter(([key]) => key !== 'instructions'));
}

function guardedMemorySettings(input: ConsolePortfolioElementUpdateInput, before: ConsolePortfolioElementDetailRecord,
  originalMetadata: Record<string, unknown>, body: Record<string, unknown>, stored: boolean) {
  const config = guardedConfiguration(body);
  const requestMetadata = Object.fromEntries(Object.entries(input.metadata ?? {}).filter(([key]) => key !== 'tags'));
  const metadata: Record<string, unknown> = {...originalMetadata, ...config, ...requestMetadata, modified: input.now.toISOString()};
  const patch = stored ? {...config, ...requestMetadata} : consoleMemoryPatch(input, before);
  if (stored) {
    assertMemoryValues(patch);
    applyMemoryValues(metadata, patch);
  } else {
    restoreMemorySettings(metadata, originalMetadata);
    overlayMemoryRequest(metadata, patch);
  }
  return {metadata, patch};
}

function guardedMemoryYaml(input: ConsolePortfolioElementUpdateInput, baseline: Record<string, unknown>, before: ConsolePortfolioElementDetailRecord, stored: boolean): string {
  if (!isRecord(baseline) || !Array.isArray(baseline.entries)) throw new Error('Incomplete memory baseline');
  const originalMetadata = guardedConfiguration(baseline);
  if (input.displayName != null && input.displayName !== originalMetadata.name) throw new PortfolioElementRenameUnsupportedError();
  const result = structuredClone(baseline);
  dropMemoryRequestKeys(result);
  let body: Record<string, unknown> = {};
  if (input.content !== undefined) {
    const parsed = parseGuardedMemoryInput(input.content);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) throw new Error('Guarded replacement requires structured memory entries');
    body = parsed;
    result.entries = structuredClone(parsed.entries);
    if (parsed.extensions !== undefined) result.extensions = structuredClone(parsed.extensions);
    if (parsed.instructions !== undefined) result.instructions = parsed.instructions;
  }
  const {metadata, patch} = guardedMemorySettings(input, before, originalMetadata, body, stored);
  if (isRecord(result.extensions)) result.extensions = editedMemoryMirrors(result.extensions, patch);
  if (metadata.name !== originalMetadata.name) throw new PortfolioElementRenameUnsupportedError();
  if (metadata.unique_id !== originalMetadata.unique_id) throw new Error('Guarded memory identity change is unavailable');
  if (input.tags !== undefined) metadata.tags = [...input.tags];
  validateGuardedMemoryTags(metadata);
  result.metadata = metadata;
  return yaml.dump(result, {lineWidth: -1, noRefs: true});
}

/** Keep absence distinct from a present malformed effective tag value. */
function validateGuardedMemoryTags(metadata: Readonly<Record<string, unknown>>): void {
  validatePortfolioElementTags(Object.hasOwn(metadata, 'tags') ? metadata.tags : []);
}

interface ConsoleRequestDefinition {
  readonly name: string;
  readonly displayName: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
  readonly tags: readonly string[];
}

// Both the effective request and shadowed fields must use the same interpretation.
function consoleFields(input: ConsoleRequestDefinition, type: ConsolePortfolioElementType, configurationContent = input.content,
  mode: 'stored-memory' | 'proposed' = 'proposed') {
  const shadowed = [shadowedMetadata(input.metadata)];
  let fields = { ...input.metadata };
  if (type === 'memories') {
    const parsed = safeYamlLoad(configurationContent, mode);
    const root = isRecord(parsed) ? parsed : {};
    const {metadata, ...rest} = root;
    const nested = isRecord(metadata) ? metadata : {};
    shadowed.push(shadowedMetadata(rest), shadowedMetadata(nested));
    fields = {...fields, ...root, ...nested};
  }
  const request = requestRepresentations(fields, {name: input.displayName ?? input.name, content: input.content, tags: [...input.tags]})[0];
  return {request, shadowed};
}

function consoleFieldPrefix(index: number): string {
  return ['metadata', 'content', 'content.metadata'][index];
}

function shadowedMetadata(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  // Name ownership remains the existing effective console projection.
  const {name: _name, ...rest} = fields;
  return rest;
}

/** Metadata is replaced by the console: explicit undefined keeps removals in the diff. */
function changedRequestFields(before: Record<string, unknown>, after: Record<string, unknown>, memoryEntries = false): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (memoryEntries ? memorySavedForm(before[key]) === memorySavedForm(after[key]) : isDeepStrictEqual(before[key], after[key])) continue;
    if (memoryEntries && key === 'entries' && Array.isArray(after[key])) {
      changes[key] = changedMemoryEntries(before[key], after[key]);
    } else {
      changes[key] = isRecord(before[key]) && isRecord(after[key])
        ? changedRequestFields(before[key], after[key], memoryEntries) : after[key];
    }
  }
  return changes;
}

function changedMemoryEntries(before: unknown, after: unknown[]): unknown[] {
  const previous = new Map<string, unknown[]>();
  for (const entry of Array.isArray(before) ? before : []) {
    if (isRecord(entry) && typeof entry.id === 'string') {
      previous.set(entry.id, [...(previous.get(entry.id) ?? []), entry]);
    }
  }
  // This is a validation-only projection: retain submitted positions while skipping
  // unchanged entries, so every issue still points into the caller's original array.
  return after.map(entry => isRecord(entry) && typeof entry.id === 'string'
    && previous.get(entry.id)?.some(old => isRecord(old) && memoryEntrySavedForm(old) === memoryEntrySavedForm(entry))
    ? undefined : entry);
}

/** Console goal defaults apply only to authored parameter changes, never echoed stored fields. */
function prepareConsoleAgentGoals(type: ConsolePortfolioElementType, raw: string,
  input: Parameters<typeof rawContentFromInput>[0], stored: Readonly<Record<string, unknown>> = {}): string {
  if (type !== 'agents') return raw;
  return rawContentFromInput({...input, metadata: normalizeAuthoredAgentGoals({...input.metadata}, {...stored})}, type);
}

/** Raw authoring validation must finish before assigning manager-owned trust state. */
function prepareAuthoredConsoleContent(type: ConsolePortfolioElementType, content: string, baseline?: unknown): string {
  if (type !== 'memories') return content;
  const parsed = SecureYamlParser.parseRawYaml(content, {
    maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, schema: 'json', contentPolicy: 'structure-only',
  });
  // Use the same stored definition as the console diff, including entries hidden by load policy.
  const previous = typeof baseline === 'string' ? safeYamlLoad(baseline, 'stored-memory') : baseline;
  const stored = isRecord(previous) && Array.isArray(previous.entries) ? previous.entries.filter(isRecord) : [];
  const storedIndex = indexMemoryEntries(stored);
  if (Array.isArray(parsed.entries)) parsed.entries = parsed.entries.map(entry =>
    isRecord(entry) ? prepareAuthoredMemoryEntry(entry, storedIndex) : entry);
  return yaml.dump(parsed, {lineWidth: -1, noRefs: true});
}

/** Structure-only parsing preserves raw scalar text; only retained entry identities can be skipped. */
function changedMemoryContent(manager: Pick<PortfolioElementManager, 'definitionPolicyIssues'>, before: unknown, after: string, intent: DefinitionIntent, guarded = false): Record<string, unknown> {
  const previous = typeof before === 'string' ? safeYamlLoad(before, 'stored-memory') : undefined;
  const next = safeYamlLoad(after, guarded ? 'guarded' : 'proposed');
  if (!isRecord(next) || !Array.isArray(next.entries)) return {content: after};
  const changes = changedRequestFields(isRecord(previous) ? previous : {}, next, true);
  const policyIssues = manager.definitionPolicyIssues(changes, isRecord(previous) ? previous : {}, intent);
  if (policyIssues.length) throw new PortfolioElementRequestValidationError(policyIssues.map(issue => issue.message),
    policyIssues.map(issue => ({...issue, path: `content.${issue.path}`})));
  // Every entry string belongs to the memory validator. A YAML dump escapes invisible
  // characters, so scanning its text cannot enforce the raw entry policy.
  const {entries, ...otherChanges} = changes;
  return {content: yaml.dump(otherChanges, {lineWidth: -1, noRefs: true}), ...(entries === undefined ? {} : {entries})};
}

function consoleChangedFields(manager: Pick<PortfolioElementManager, 'definitionPolicyIssues'>, before: Record<string, unknown>, after: Record<string, unknown>, memory: boolean, intent: DefinitionIntent): Record<string, unknown> {
  const changes = changedRequestFields(before, after, memory);
  if (memory && typeof changes.content === 'string') {
    return {...changes, ...changedMemoryContent(manager, before.content, changes.content, intent)};
  }
  return changes;
}

function rawContentFromInput(input: {
  readonly name: string;
  readonly displayName: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
  readonly tags: readonly string[];
}, type: ConsolePortfolioElementType): string {
  // Memories are pure YAML (entries + config), NOT markdown-with-frontmatter.
  // Wrapping them in `---` frontmatter (as the other types use) buries the
  // entries in the body where MemoryManager never parses them, so emit a single
  // pure-YAML document instead.
  if (type === 'memories') return memoryYamlFromInput(input);
  const metadata = {
    ...input.metadata,
    name: input.displayName ?? input.name,
    tags: [...input.tags],
  };
  return `---\n${yaml.dump(metadata, { lineWidth: -1, noRefs: true })}---\n\n${input.content}`;
}

function portableImportSource(
  input: ConsolePortfolioElementCreateInput, validated: string,
  existing: ConsolePortfolioElementDetailRecord | null,
): string {
  const uniqueId = existing?.metadata.unique_id ?? randomUUID();
  if (input.type === 'memories') {
    const doc = SecureYamlParser.parseRawYaml(validated, {
      maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, schema: 'json', contentPolicy: 'structure-only',
    });
    const metadata = isRecord(doc.metadata) ? doc.metadata : {};
    if (input.metadata.type === 'memory') metadata.type = 'memory';
    return yaml.dump({ ...doc, metadata: { ...metadata, unique_id: uniqueId } }, { lineWidth: -1, noRefs: true });
  }
  return rawContentFromInput({ ...input, metadata: { ...input.metadata, unique_id: uniqueId } }, input.type);
}

const MEMORY_NON_CONFIG_KEYS = new Set(['entries', 'metadata', 'stats', 'extensions', 'type']);

/**
 * Build the pure-YAML document MemoryManager.importElement expects from a console
 * create/update request. Accepts either structured memory YAML in `content`
 * (a top-level `entries:` array, or a nested `metadata:`/`entries:` document) or
 * a plain-text body, which becomes a single memory entry. Request identity
 * (name/tags) and any config-only metadata fields are folded into the document.
 */
function memoryYamlFromInput(input: {
  readonly importDates?: ImportDates;
  readonly name: string;
  readonly displayName: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
  readonly tags: readonly string[];
}): string {
  const body = input.content.trim();
  const parsed = body ? safeYamlLoad(body) : undefined;
  const structured = isRecord(parsed) && (Array.isArray(parsed.entries) || isRecord(parsed.metadata));

  // MemoryManager only loads entries that carry id + content + timestamp
  // (Memory.isValidEntry); normalize so callers needn't hand-write entry ids.
  const entries = resolveRawMemoryEntries(parsed, structured, body).map(normalizeMemoryEntry);

  const config: Record<string, unknown> = { ...resolveMemoryConfigFromContent(parsed, structured) };
  for (const [key, value] of Object.entries(input.metadata)) {
    if (MEMORY_NON_CONFIG_KEYS.has(key) || key === 'name' || key === 'tags') continue;
    if (config[key] === undefined) config[key] = value;
  }
  if (input.importDates) {
    config.created = input.importDates.created.toISOString();
    config.modified = input.importDates.modified.toISOString();
  }
  config.name = input.displayName ?? input.name;
  if (input.tags.length) config.tags = [...input.tags];

  const { instructions, ...metadata } = config;
  return yaml.dump({ metadata, entries, ...memoryRootFieldsFromContent(parsed, instructions) },
    { lineWidth: -1, noRefs: true });
}

// Root definition fields belong beside entries, even when content nests its metadata.
function memoryRootFieldsFromContent(parsed: unknown, fallbackInstructions: unknown): Record<string, unknown> {
  const root = isRecord(parsed) ? parsed : {};
  const instructions = Object.hasOwn(root, 'instructions') ? root.instructions : fallbackInstructions;
  return {
    ...(typeof instructions === 'string' ? { instructions } : {}),
    ...(root.extensions === undefined ? {} : { extensions: root.extensions }),
  };
}

// Entries come from either a parsed structured doc (`entries:` array) or a
// plain-text body folded into a single entry. Kept as a helper so the builder
// stays flat (and below the cognitive-complexity budget).
function resolveRawMemoryEntries(parsed: unknown, structured: boolean, body: string): unknown[] {
  if (!structured) return body ? [{ content: body }] : [];
  return isRecord(parsed) && Array.isArray(parsed.entries) ? parsed.entries : [];
}

// Config-only metadata carried inside structured content: an explicit
// `metadata:` block wins, otherwise everything that isn't an entry/identity key.
function resolveMemoryConfigFromContent(parsed: unknown, structured: boolean): Record<string, unknown> {
  if (!structured || !isRecord(parsed)) return {};
  return isRecord(parsed.metadata) ? { ...parsed.metadata } : pickMemoryConfig(parsed);
}

function pickMemoryConfig(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !MEMORY_NON_CONFIG_KEYS.has(key)));
}

function normalizeMemoryEntry(entry: unknown): Record<string, unknown> {
  const e: Record<string, unknown> = isRecord(entry) ? { ...entry } : { content: coerceEntryContent(entry) };
  if (typeof e.id !== 'string' || e.id.length === 0) e.id = `mem_${randomUUID()}`;
  if (typeof e.content !== 'string') e.content = coerceEntryContent(e.content);
  if (e.timestamp === undefined) e.timestamp = new Date().toISOString();
  return e;
}

// Coerce arbitrary entry content to a string: objects serialize to JSON (not
// the useless "[object Object]"), primitives via String(); null/undefined → ''.
function coerceEntryContent(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value.toString();
  }
  // objects/arrays — serialize to JSON rather than the useless "[object Object]".
  return JSON.stringify(value);
}

/** Apply stored configuration rules without manufacturing entries or changing prose. */
export function projectStoredMemory<T extends {metadata: Readonly<Record<string, unknown>>; content: string}>(input: T, validate = false, compare = false): T {
  const metadata = structuredClone(input.metadata);
  correctStoredMemory(metadata);
  if (validate) assertMemoryValues(storedMemoryFields(metadata));
  const data = input.content.trim() && safeYamlLoad(input.content, 'stored-memory');
  if (!isRecord(data) || !(Array.isArray(data.entries) || isRecord(data.metadata))) return {...input, metadata};
  const changed = correctMemorySource(data);
  if (validate) assertMemoryValues(storedMemoryFields(data));
  const content = changed || compare ? yaml.dump(data, {lineWidth: -1, noRefs: true}) : input.content;
  return {...input, metadata, content};
}

function safeYamlLoad(value: string, mode: 'stored-memory' | 'proposed' | 'guarded' = 'proposed'): unknown {
  try {
    return SecureYamlParser.parseRawYaml(value, {
      maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES,
      schema: 'json',
      contentPolicy: mode === 'stored-memory' ? mode : 'structure-only',
    });
  } catch (error) {
    // A refused mapping is still a structured request. Reinterpreting it as
    // prose would publish the serialized YAML as a single memory entry.
    if (!isContentRejection(error)) throw error;
    const rejected = SecureYamlParser.rejectedMappingPath(error);
    if (rejected) {
      if (mode === 'guarded' && !rejected.entry) throw new ConsoleStoreValidationError('Invalid memory YAML');
      const message = 'Unsafe memory YAML';
      throw new PortfolioElementRequestValidationError([message], [{path: rejected.path, message, reason: 'security_content_rejected'}]);
    }
    return undefined;
  }
}

function parseRawContent(rawContent: string): { readonly dropped?: boolean; readonly metadata: Readonly<Record<string, unknown>>; readonly content: string } {
  if (rawContent.trimStart().startsWith('---')) {
    const parsed = SecureYamlParser.parse(rawContent, {storedMemory: true, contentContext: 'memory',
      maxContentSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, maxYamlSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES});
    const metadata = jsonClone(parsed.data);
    const dropped = dropMemoryRequestKeys(metadata);
    const content = parsed.content.trimStart();
    const body = safeYamlLoad(content, 'stored-memory');
    if (isRecord(body) && (Array.isArray(body.entries) || isRecord(body.metadata)) && dropMemoryRequestKeys(body)) {
      return {metadata, content: yaml.dump(body, {lineWidth: -1, noRefs: true}), dropped: true};
    }
    return {metadata, content, dropped};
  }
  const record = SecureYamlParser.parseRawYaml(rawContent, {
    maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, schema: 'json', contentPolicy: 'stored-memory',
  });
  const dropped = dropMemoryRequestKeys(record);
  const metadata = isRecord(record.metadata) ? record.metadata
    : Object.fromEntries(Object.entries(pickMemoryConfig(record)).filter(([key]) => key !== 'instructions'));
  return { metadata: jsonClone(metadata), content: flatMemoryYaml(record, metadata), dropped };
}

function flatMemoryYaml(
  record: Readonly<Record<string, unknown>>,
  metadata: Readonly<Record<string, unknown>>,
): string {
  const flat: Record<string, unknown> = { ...metadata };
  if (Array.isArray(record.entries)) flat.entries = record.entries;
  if (typeof record.instructions === 'string') flat.instructions = record.instructions;
  if (record.extensions !== undefined) flat.extensions = record.extensions;
  return yaml.dump(flat, { lineWidth: -1, noRefs: true });
}

function managerFormatForType(type: ConsolePortfolioElementType): 'yaml' | 'markdown' {
  return type === 'memories' ? 'yaml' : 'markdown';
}

function elementPath(manager: PortfolioElementManager, name: string): string {
  const canonicalName = name.trim().replace(/\.md$|\.ya?ml$/iu, '');
  return `${filenameStem(canonicalName)}${manager.getFileExtension()}`;
}

const filenameStem = portfolioFilenameStem;

function parseUpdatedAt(value: string | undefined): Date {
  if (!value) return new Date(0);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp) : new Date(0);
}

function jsonClone(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return structuredClone(value) as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableContentProjection(
  type: ConsolePortfolioElementType,
  metadata: Readonly<Record<string, unknown>>,
  content: string,
): string {
  return JSON.stringify({
    type,
    metadata: stableJson(metadata),
    content,
  });
}

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'modified')
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stableJson(entry)]),
  );
}

// Invalidate a legacy raw token only when the user's returned projection changed.
function guardedReadHash(content: string, dropped = false): string {
  return sha256(dropped ? 'memory-projection\0' + content : content);
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
