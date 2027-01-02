import { collectGatekeeperAuthoringIssues } from '../../services/validation/GenericElementValidator.js';
import { admitRead, checkSerialized, checkDefinition, requestIssuePath } from './definitionAdmission.js';
/**
 * BaseElementManager - Abstract base class for all element managers
 *
 * Provides common CRUD operations for all element types using the
 * Template Method Pattern:
 * - Defines the skeleton of operations in base class
 * - Lets subclasses override specific steps without changing structure
 *
 * Subclasses: PersonaManager, SkillManager, TemplateManager, AgentManager,
 *             MemoryManager, EnsembleManager
 *
 * Orchestrator-only: all method bodies have been extracted into six focused
 * services (ElementCache, ElementEventCoordinator, ElementLoader,
 * ElementPersister, ElementListOperations, ElementResolver). BaseElementManager
 * constructs those services, wires them together via host interfaces, and
 * delegates every public/protected method to the appropriate service.
 *
 * SECURITY:
 * 1. CRITICAL: Uses FileLockManager for atomic read/write operations
 * 2. HIGH: Path validation and sanitization to prevent traversal attacks
 * 3. MEDIUM: Security event logging for audit trail
 * 4. MEDIUM: Input validation and sanitization throughout
 */

import { ElementCreateConflict } from '../../storage/ElementCreateConflict.js';
import {toSingularLabel} from '../../utils/elementTypeNormalization.js';
import { assertActivationRecovery } from '../../handlers/mcp-aql/policies/ActivationRecovery.js';
import { verifyImportReadability } from '../../security/reviewedImportRules.js';
import { constants as osConstants } from 'node:os';
import { contentRejectionIssue, contentRejectionSource, type LoadIssue, markContentRejection } from '../../security/contentRejection.js';
import { authoredDefinitionFields } from '../../services/validation/definitionRequestFields.js';
import { ElementRequestValidationError, withIssuePaths, refusedElementContent } from '../../services/validation/ElementRequestValidationError.js';
import { requestRepresentations } from '../../services/validation/requestTypeFields.js';
import { ValidatorHelpers, type ElementValidationOptions, type ElementValidator } from '../../services/validation/ElementValidator.js';
import { assertDefinitionIdentity } from './DefinitionIdentityChangeError.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { definitionValidationFields, definitionNameSpelling, foldedNameKey, slugNameKey } from '../../storage/ElementNameKeys.js';
import { storageReferenceFromPath } from '../../storage/StorageReference.js';
import { ACTIVE_LIMIT_ENV_VARS, getActiveElementLimitConfig, type ActiveLimitElementType } from '../../config/active-element-limits.js';
import { ValidationError } from '../../security/errors.js';
import { normalizeElementFilename } from '../../utils/filesystem.js';
import { ELEMENT_TYPE_TO_CONTEXT } from '../../security/elementContentContext.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import type { ActivationMetricsTracker } from '../../metrics/ActivationMetricsTracker.js';
import { PendingActivationDeletions, resolvedActivationLocator, type ResolvedActivationTarget, type PendingActivationDeletion } from '../../state/PendingActivationDeletions.js';
import type { PersistedActivation, PersistedActivationIdentity } from '../../state/IActivationStateStore.js';
import {createSessionActivationState, type SessionActivationState} from '../../state/SessionActivationState.js';
import { ActivationSet } from '../../state/ActivationSet.js';
import type { IElementManager } from '../../types/elements/IElementManager.js';
import type { IElement, ElementValidationResult } from '../../types/elements/IElement.js';
import { ElementType } from '../../portfolio/types.js';
import type { PortfolioManager } from '../../portfolio/PortfolioManager.js';
import { logger } from '../../utils/logger.js';
import type { FileLockManager } from '../../security/fileLockManager.js';
import { assertUnsanitizedReference } from '../../security/InputValidator.js';
import type { LRUCache } from '../../cache/LRUCache.js';
import * as path from 'node:path';
import { DefinitionCommittedReadbackError } from './DefinitionCommittedReadbackError.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { SecureYamlParser } from '../../security/secureYamlParser.js';
import { PathValidator } from '../../security/pathValidator.js';
import type { ElementEventDispatcher, ElementEventPayload } from '../../events/ElementEventDispatcher.js';
import type { FileWatchService } from '../../services/FileWatchService.js';
import type { FileOperationsService } from '../../services/FileOperationsService.js';
import type { ValidationRegistry } from '../../services/validation/ValidationRegistry.js';
import {
  type SaveAttemptWitness,
  type IStorageLayer,
  type ImportDates,
  type ElementSaveOptions,
  type ElementPublication,
  type StorageCacheVersion,
  type StorageCollectionOptions,
  type StorageCollectionSnapshot,
  type StorageScanOptions,
  isWritableStorageLayer,
  type StorageReference,
} from '../../storage/IStorageLayer.js';
import type { IStorageLayerFactory } from '../../storage/IStorageLayerFactory.js';
import type { ElementIndexEntry } from '../../storage/types.js';
import {
  getValidatedScanCooldown,
  getValidatedElementCacheTTL,
  getValidatedPathCacheTTL
} from '../../config/performance-constants.js';
import type { CacheMemoryBudget } from '../../cache/CacheMemoryBudget.js';
import type { BackupService } from '../../services/BackupService.js';
import type { SerializationService } from '../../services/SerializationService.js';
import type { MetadataService } from '../../services/MetadataService.js';

// Composed services
import { type CachePublicationLease, ElementCache } from './ElementCache.js';
import { ElementEventCoordinator } from './ElementEventCoordinator.js';
import { ElementLoader, refuseReadFailure, type ReconstructionOptions, type ReaderObserver } from './ElementLoader.js';
import { ElementPersister, type DefinitionSourceFrame } from './ElementPersister.js';
import { ElementListOperations } from './ElementListOperations.js';
import { ElementResolver, type CallerTextKind, type ResolvedDefinition } from './ElementResolver.js';
import { requireCompleteCollection, type CollectionReport } from './CollectionReport.js';
import { acceptsDirectDefinition, callerNamesOf, nameTakenBy, type NameEvidenceSource } from './ElementNameEvidence.js';
import { resolveActiveReferenceReport } from './ActiveReferenceResolver.js';
import { ElementMissingError, ElementReadError, ElementUnreadableError, callerReadFailure, elementReadFailure, isRejectedDefinition } from './ElementReadError.js';
import type { DeletionReport, ElementDeletionTarget } from './ElementDeletion.js';

export const MAX_RETAINED_NOTICE_LINES = 5;

const DEFAULT_ELEMENT_CACHE_TTL_MS = getValidatedElementCacheTTL();
const DEFAULT_PATH_CACHE_TTL_MS = getValidatedPathCacheTTL();

export type BackupServiceProvider = () => BackupService | undefined;

/** A resolved update target; identity is carried unchanged into the save. */
export interface ElementUpdateTarget<T extends IElement> {
  readonly observed: Readonly<{ name: string; id: string }>;
  readonly element: T;
  readonly content?: string;
  readonly modifiedAt?: Date;
  readonly path: string;
  readonly options: ElementSaveOptions;
}

export type DefinitionIntent = 'authoring' | 'replication' | 'stored' | 'import';
type RequestOptions = Omit<ElementValidationOptions, 'storedRestrictions'>;

function definitionValidationOptions(intent: DefinitionIntent = 'authoring') {
  return { storedRestrictions: intent === 'import' || intent === 'stored' || intent === 'replication' };
}

export type ElementDefinitionWrite<T extends IElement> =
  | { readonly kind: 'create'; readonly path?: string; readonly importDates?: ImportDates }
  | { readonly kind: 'replace'; readonly target: ElementUpdateTarget<T> };

export interface BaseElementManagerOptions {
  elementDirOverride?: string;
  eventDispatcher: ElementEventDispatcher;
  elementCacheTTL?: number;
  pathCacheTTL?: number;
  enableFileWatcher?: boolean;
  autoReloadOnExternalChange?: boolean;
  fileWatchService?: FileWatchService;
  memoryBudget?: CacheMemoryBudget;
  backupService?: BackupService;
  backupServiceProvider?: BackupServiceProvider;
  /** Issue #1946: ContextTracker for session-scoped activation state resolution */
  contextTracker?: import('../../security/encryption/ContextTracker.js').ContextTracker;
  /** Issue #1946: Registry for per-session activation state */
  activationRegistry?: import('../../state/SessionActivationState.js').SessionActivationRegistry;
  /**
   * Per-call resolver returning the current user's UUID: the element cache namespace outside a
   * session, and the owner filter when a public listing evicts foreign rows from the per-user
   * cache. Resolves from ContextTracker's session context. Undefined in file-only mode.
   */
  getCurrentUserId?: import('../../database/UserContext.js').UserIdResolver;
  /**
   * Phase 4: Storage-agnostic factory. Creates the correct storage layer
   * for this element type (file-backed or DB-backed) based on the active
   * deployment mode. Injected by DI; callers never import or reference
   * a specific backend.
   *
   */
  storageLayerFactory: IStorageLayerFactory;
  /** Step 4.6: File-mode shared-pool discovery for include_public. */
  publicElementDiscovery?: import('../../collection/shared-pool/PublicElementDiscovery.js').PublicElementDiscovery;
}

/** How fresh an active-reference read must be: enforcement (invalidate and scan) or advisory. */
export type ActiveReferenceFreshness = 'enforcement' | 'advisory';

export interface ActiveReferenceReportOptions<T> {
  assertCurrent?: () => void;
  scanOptions?: StorageScanOptions;
  freshness?: ActiveReferenceFreshness;
  resolve?: (reference: string) => Promise<T | undefined>;
  afterLookup?: (element: T, reference: string) => Promise<void>;
}

/**
 * Standard dependency injection interface for element managers.
 * Replaces positional constructor parameters with a single typed object.
 * Required and optional deps coexist naturally without parameter ordering issues.
 */
export interface ElementManagerDeps {
  portfolioManager: PortfolioManager;
  fileLockManager: FileLockManager;
  fileOperationsService: FileOperationsService;
  validationRegistry: ValidationRegistry;
  serializationService: SerializationService;
  metadataService: MetadataService;
  /** Memory-only policy reference; constructor allocation invokes no policy work. */
  memoryRetentionPolicyService?: { shouldEnforceOnLoad(): boolean; isEnabled(): boolean };
  memoryUpgradeLifecycle?: import('../../lifecycle/MemoryUpgradeLifecycle.js').MemoryUpgradeLifecycle;
  eventDispatcher: ElementEventDispatcher;
  fileWatchService?: FileWatchService;
  memoryBudget?: CacheMemoryBudget;
  backupService?: BackupService;
  backupServiceProvider?: BackupServiceProvider;
  /** Issue #1946: ContextTracker for session-scoped activation state resolution */
  contextTracker?: import('../../security/encryption/ContextTracker.js').ContextTracker;
  /** Issue #1946: Registry for per-session activation state */
  activationRegistry?: import('../../state/SessionActivationState.js').SessionActivationRegistry;
  /** Phase 4: Per-call user UUID resolver. See BaseElementManagerOptions. */
  getCurrentUserId?: import('../../database/UserContext.js').UserIdResolver;
  /** Phase 4: Storage-agnostic factory. See BaseElementManagerOptions. */
  storageLayerFactory: IStorageLayerFactory;
  /** Step 4.6: File-mode shared-pool discovery for include_public. */
  publicElementDiscovery?: import('../../collection/shared-pool/PublicElementDiscovery.js').PublicElementDiscovery;
}

/**
 * Record of an element that failed to load (Issue #708).
 * Stored so callers can distinguish "file not found" from "file invalid".
 */
export interface InvalidElementRecord {
  /** Relative file path within the element directory. */
  filePath: string;
  /** Original diagnostic reason; may contain private definition or storage details. */
  reason: string;
  /** Client-safe reason captured from the typed read failure at load time. */
  clientSafeReason: string;
  /** ISO timestamp of last failed load attempt. */
  failedAt: string;
  /** True only when this definition’s own content was read and rejected. */
  contentRejected: boolean;
  /** Identify the rejected bytes so an external repair supersedes this diagnostic. */
  sourceVersion?: StorageCacheVersion | string;
  loadIssue?: LoadIssue;
}

type ActivationReleaseOutcome = 'released' | 'absent' | 'superseded';
export interface MemberReleaseResult {
  outcome: ActivationReleaseOutcome | 'failed';
  success: boolean;
  message: string;
  notices?: string[];
  identity?: PersistedActivationIdentity;
}
export interface ActivationPublication {
  introduced: boolean;
  lifetime: symbol;
  previous: symbol | undefined;
}
export interface ActivationReleaseContext { identity?: PersistedActivationIdentity; name?: string; details?: unknown; }
interface PendingDeactivationFinish { name?: string; identity?: PersistedActivationIdentity; lifetime: symbol; running?: Promise<MemberReleaseResult>; }
export interface MemberActivationFence {
  assertCurrent(): void;
  onPublished?(publication: ActivationPublication): void;
}

/**
 * Abstract base class implementing common element management operations.
 * Subclasses must implement element-specific logic via abstract methods.
 *
 * All method bodies are delegated to composed service objects; this class
 * serves as the wiring layer and preserves the public/protected API that
 * subclasses and callers depend on.
 */
export abstract class BaseElementManager<T extends IElement> implements IElementManager<T> {
  private readonly pendingDeactivationFinishes = new WeakMap<Set<string>, Map<string, PendingDeactivationFinish>>();
  protected portfolioManager: PortfolioManager;
  protected fileLockManager: FileLockManager;
  protected fileOperations: FileOperationsService;
  protected fileWatchService?: FileWatchService;
  /**
   * Phase 4.5 follow-up: `elementDir` used to be a string field
   * captured once at construction from `portfolioManager.getElementDir(type)`.
   * That made HTTP per-user filesystem isolation impossible because the
   * captured value was the SHARED flat path (no session was active at
   * root-container construction time). It's now a dynamic getter that
   * re-queries PortfolioManager on every access — when a session is
   * active PortfolioManager delegates to `PathService.getUserElementDir(type)`
   * which routes through the per-user resolver in per-user layout.
   *
   * Construction captures the initial value into `staticElementDir`
   * as a defensive fallback for the rare paths that construct a
   * manager without a real PortfolioManager (some unit tests).
   */
  private readonly staticElementDir: string;
  protected get elementDir(): string {
    if (this.portfolioManager
        && typeof (this.portfolioManager as { getElementDir?: unknown }).getElementDir === 'function') {
      return (this.portfolioManager as { getElementDir(t: ElementType): string }).getElementDir(this.elementType);
    }
    return this.staticElementDir;
  }

  private readonly replacementNames = new WeakMap<T, string>();

  private async prepareElementForSave(element: T, filePath: string): Promise<void> {
    await this.beforeSave?.(element, filePath);
    const observedName = this.replacementNames.get(element);
    if (observedName !== undefined) element.metadata.name = observedName;
  }

  definitionPolicyIssues(changes: Record<string, unknown>, previous: Record<string, unknown>, intent?: DefinitionIntent) {
    return collectGatekeeperAuthoringIssues(changes, changes.metadata, previous, definitionValidationOptions(intent).storedRestrictions);
  }

  /** Validate a caller's create request before authoring. */
  validateCreateRequest(data: Record<string, unknown>, options?: RequestOptions, intent?: DefinitionIntent): Promise<import('../../services/validation/ElementValidator.js').ValidationResult> {
    return this.validator.validateCreate(data, { ...options, ...definitionValidationOptions(intent) });
  }

  /** Retain each manager's existing completeness rules, then check every authored representation. */
  protected async validateAuthoredCreate(data: Record<string, unknown>, completeness: Record<string, unknown>, intent?: DefinitionIntent) {
    const options = definitionValidationOptions(intent);
    const base = await (options.storedRestrictions ? this.validator.validateCreate(completeness, options) : this.validator.validateCreate(completeness));
    // Collect authored issues too: preparation may have canonicalized alias paths.
    const {metadata, ...top} = data;
    const nested = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
    const results = [base];
    await visitSequentially(requestRepresentations(nested, top).values(), async fields => {
      results.push(await this.validator.validateEdit({metadata: {}}, fields, options));
    });
    const result = ValidatorHelpers.merge(...results);
    if (!result.isValid) {
      // Completeness and authored representations can report the same refusal.
      const issues = [...new Map((result.issues ?? []).map(issue =>
        [JSON.stringify([issue.path, issue.message]), issue])).values()];
      throw new ElementRequestValidationError(issues.map(issue => issue.message), issues);
    }
    return result;
  }

  /** Validate a partial edit and the stored dependencies of touched fields. */
  validateEditRequest(element: T, changes: Record<string, unknown>, options?: RequestOptions, intent?: DefinitionIntent): Promise<import('../../services/validation/ElementValidator.js').ValidationResult> {
    return this.validator.validateEdit(element, changes, { ...options, ...definitionValidationOptions(intent) });
  }

  /** Specialized validator for this element type. */
  protected validator: ElementValidator;

  protected readonly elementType: ElementType;
  protected readonly backupService?: BackupService;
  private readonly backupServiceProvider?: BackupServiceProvider;

  /** Issue #1946: ContextTracker for session-scoped activation state */
  protected readonly contextTracker?: import('../../security/encryption/ContextTracker.js').ContextTracker;
  /** Issue #1946: Registry for per-session activation state */
  protected readonly activationRegistry?: import('../../state/SessionActivationState.js').SessionActivationRegistry;
  /** Phase 4: Per-call user UUID resolver. */
  protected readonly getCurrentUserId?: import('../../database/UserContext.js').UserIdResolver;
  /** Phase 4: Storage-agnostic factory for creating the storage layer. */
  protected readonly storageLayerFactory: IStorageLayerFactory;
  /** Step 4.6: File-mode shared-pool discovery for include_public. */
  protected readonly publicElementDiscovery?: import('../../collection/shared-pool/PublicElementDiscovery.js').PublicElementDiscovery;

  protected readonly storageLayer: IStorageLayer;

  // ── Composed services ────────────────────────────────────────────────────
  private readonly _cache: ElementCache<T>;
  private readonly _events: ElementEventCoordinator<T>;
  private readonly _loader: ElementLoader<T>;
  private readonly _persister: ElementPersister<T>;
  private readonly _listOps: ElementListOperations<T>;
  private readonly _resolver: ElementResolver<T>;

  // Hook declarations — subclasses can declare these to override behaviour.
  // These remain protected. The host adapter objects in the constructor forward
  // calls to them through arrow functions that have access to the protected scope.
  protected afterLoad?(
    element: T,
    filePath: string,
    parsedData?: { data: Record<string, unknown>; content: string },
    options?: { suppressLoadPolicy?: boolean; trial?: boolean },
  ): Promise<void>;
  protected beforeSave?(element: T, filePath: string): Promise<void>;
  protected captureLoadedContent?(element: T, content: string, filePath: string): void;
  protected afterSave?(element: T, filePath: string): Promise<void>;
  /**
   * Post-delete hook. Called AFTER the underlying persistence (disk or DB)
   * has successfully removed the element, but BEFORE the ElementTransactionScope
   * commit callback emits `element:delete:success`.
   *
   * Note: in DB mode the storage layer's own transaction has already committed
   * by the time this hook runs — a throw here CANNOT undo the DB delete, it
   * only triggers the scope's rollback callbacks (which emit an error event).
   * In file mode the unlink is similarly already done. Use this hook for
   * post-persistence work like emitting element-type-specific audit events
   * (e.g. `MEMORY_DELETED`) or clearing sidecar caches — not for anything that
   * assumes the underlying delete can be undone.
   */
  protected afterDelete?(filePath: string, displayName?: string): Promise<void>;
  protected findByIdentifier?(identifier: string): Promise<T | undefined>;
  protected canDelete?(element: T): Promise<{ allowed: boolean; reason?: string }>;
  /**
   * Error hooks — called from the base-class load/save/delete catch blocks
   * before the exception is re-thrown. Subclasses override these to emit
   * element-type-specific audit events WITHOUT having to wrap the entire
   * super-call in their own try/catch (which double-emits the base's
   * element:*:error event). The hook itself must not throw.
   */
  protected onLoadError?(filePath: string, error: unknown): void;
  protected onSaveError?(element: T, filePath: string, error: unknown): void;

  private _activationFallbackWarned = false;
  private readonly pendingActivationDeletions = new PendingActivationDeletions();
  private localActivationState?: SessionActivationState;

  constructor(
    elementType: ElementType,
    portfolioManager: PortfolioManager,
    fileLockManager: FileLockManager,
    options: BaseElementManagerOptions,
    fileOperationsService: FileOperationsService,
    validationRegistry: ValidationRegistry
  ) {
    this.elementType = elementType;
    this.portfolioManager = portfolioManager;
    this.fileLockManager = fileLockManager;
    this.fileOperations = fileOperationsService;
    this.fileWatchService = options.fileWatchService;
    this.backupService = options.backupService;
    this.backupServiceProvider = options.backupServiceProvider;
    this.contextTracker = options.contextTracker;
    this.activationRegistry = options.activationRegistry;
    this.getCurrentUserId = options.getCurrentUserId;
    this.storageLayerFactory = options.storageLayerFactory;
    this.publicElementDiscovery = options.publicElementDiscovery;

    this.validator = validationRegistry.getValidator(elementType);

    if (options.elementDirOverride) {
      this.staticElementDir = options.elementDirOverride;
    } else if (typeof (this.portfolioManager as { getElementDir?: unknown }).getElementDir === 'function') {
      this.staticElementDir = (this.portfolioManager as { getElementDir(t: ElementType): string }).getElementDir(elementType);
    } else {
      throw new TypeError(
        `Unable to resolve element directory for ${elementType}. ` +
        'Provide an elementDirOverride when instantiating this manager.'
      );
    }

    this.storageLayer = this.createStorageLayer();

    // ── Host adapter objects ──────────────────────────────────────────────
    // Each service receives a plain object that forwards calls back into `this`.
    // Using adapters instead of passing `this` directly lets the services access
    // protected/abstract methods without requiring those methods to be public on
    // the base class (which would force subclass overrides to widen visibility too).
    //
    // Arrow functions capture `this` at construction time; late binding of abstract
    // methods (parseContent, parseMetadata, createElement, etc.) is preserved because
    // `this` always refers to the concrete subclass instance.

    const cacheHost = {
      resolveAbsolutePath: (fp: string) => this.resolveAbsolutePath(fp),
      get elementDir() { return self.elementDir; },
      getCacheNamespace: () => this.getCacheNamespace(),
      onClear: () => this.clearCacheBookkeeping(),
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this; // NOSONAR — needed for object literal getters where `this` rebinds

    // ── Build ElementCache ────────────────────────────────────────────────
    this._cache = new ElementCache<T>(elementType, cacheHost, {
      elementCacheTTL: options.elementCacheTTL ?? DEFAULT_ELEMENT_CACHE_TTL_MS,
      pathCacheTTL: options.pathCacheTTL ?? DEFAULT_PATH_CACHE_TTL_MS,
      memoryBudget: options.memoryBudget,
    });

    const eventCoordinatorHost = {
      get elementDir() { return self.elementDir; },
      get elementType() { return self.elementType; },
      // The watcher reloads a reference the layer reported, never caller text.
      load: (reference: string) => this.loadStoredReference(reference),
      getElementLabel: () => this.getElementLabel(),
    };

    // ── Build ElementEventCoordinator ────────────────────────────────────
    const enableWatcher = options.enableFileWatcher ?? process.env.DOLLHOUSE_ENABLE_FILE_WATCHER === 'true';
    this._events = new ElementEventCoordinator<T>(
      options.eventDispatcher,
      options.autoReloadOnExternalChange ?? process.env.AUTO_RELOAD_ON_EXTERNAL_CHANGE === 'true',
      eventCoordinatorHost,
      this._cache,
      this.storageLayer,
      enableWatcher ? this.fileWatchService : undefined,
      this.elementDir,
    );

    const loaderHost = {
      get elementType() { return self.elementType; },
      get elementDir() { return self.elementDir; },
      parseStoredContent: (source: string) => this.parseStoredContent(source),
      parseContent: (c: string, observe?: ReaderObserver) => this.parseContent(c, observe),
      migrateMetadataDefaults: (d: Record<string, unknown>, fp: string) => this.migrateMetadataDefaults(d, fp),
      parseMetadata: (d: any, trial?: boolean) => this.parseStoredMetadata(d, trial),
      createElement: (m: T['metadata'], c: string, options?: { quietMemory?: boolean; trial?: boolean }) => this.createElement(m, c, options),
      captureLoadedContent: (el: T, content: string, fp: string) => this.captureLoadedContent?.(el, content, fp),
      afterLoad: (el: T, fp: string, pd?: { data: Record<string, unknown>; content: string }, options?: { suppressLoadPolicy?: boolean; trial?: boolean }) =>
        this.afterLoad ? this.afterLoad(el, fp, pd, options) : Promise.resolve(),
      onLoadError: (fp: string, err: unknown) => this.onLoadError?.(fp, err),
      getElementLabel: () => this.getElementLabel(),
      getElementLabelCapitalized: () => this.getElementLabelCapitalized(),
      normalizeAndValidatePath: (fp: string) => this.normalizeAndValidatePath(fp),
      get constructor() { return self.constructor as { name: string }; },
    };

    // ── Build ElementLoader ───────────────────────────────────────────────
    this._loader = new ElementLoader<T>(
      loaderHost,
      this._cache,
      this._events,
      this.storageLayer,
    );

    const persisterHost = {
      get elementType() { return self.elementType; },
      scanEvicting: () => this._listOps.scanEvicting(),
      serializeElement: (el: T) => this.serializeElement(el),
      validateSerializedContent: (c: string) => this.validateSerializedContent(c),
      beforeSourceSave: (el: T, fp: string) => this.beforeSourceSave(el, fp),
      beforeSave: (el: T, fp: string) => this.prepareElementForSave(el, fp),
      afterSave: (el: T, fp: string) => this.afterSave ? this.afterSave(el, fp) : Promise.resolve(),
      afterDelete: (fp: string, displayName?: string) => this.afterDelete ? this.afterDelete(fp, displayName) : Promise.resolve(),
      // Always dispatch dynamically so tests or subclasses can assign canDelete
      // after construction (e.g. via (manager as any).canDelete = jest.fn(...)).
      canDelete: (el: T) => this.canDelete ? this.canDelete(el) : Promise.resolve({ allowed: true }),
      canDeleteRepair: (identity: string, reason: string, storedName?: string) => this.canDeleteRepair(identity, reason, storedName),
      onSaveError: (el: T, fp: string, err: unknown) => this.onSaveError?.(el, fp, err),
      normalizeReference: (fp: string) => this.normalizeReference(fp),
      validateStoragePath: (ap: string, fp: string) => this.validateStoragePath(ap, fp),
      createBackupBeforeSave: (ap: string, allocation?: ElementSaveOptions['generatedMemoryAllocation']) => this.createBackupBeforeSave(ap, allocation),
      createBackupBeforeDelete: (ap: string, onCommitted?: () => void) => this.createBackupBeforeDelete(ap, onCommitted),
      getElementLabel: () => this.getElementLabel(),
      getElementLabelCapitalized: () => this.getElementLabelCapitalized(),
      getElementFilename: (name: string) => this.getElementFilename(name),
      scanAndEvict: () => this.scanAndEvict(),
      extractNameFromPath: (rp: string) => this.extractNameFromPath(rp),
      normalizeAndValidatePath: (fp: string) => this.normalizeAndValidatePath(fp),
      get constructor() { return self.constructor as { name: string }; },
    };

    // ── Build ElementPersister ────────────────────────────────────────────
    this._persister = new ElementPersister<T>({
      host: persisterHost,
      cache: this._cache,
      events: this._events,
      loader: this._loader,
      fileLockManager: this.fileLockManager,
      fileOperations: this.fileOperations,
      storageLayer: this.storageLayer,
      nameEvidence: this.nameEvidence,
      elementTypeToContext: ELEMENT_TYPE_TO_CONTEXT,
    });

    const listHost = {
      get elementType() { return self.elementType; },
      get elementDir() { return self.elementDir; },
      parseContent: (c: string) => this.parseContent(c),
      migrateMetadataDefaults: (d: Record<string, unknown>, fp: string) => this.migrateMetadataDefaults(d, fp),
      parseMetadata: (d: any) => this.parseMetadata(d),
      createElement: (m: T['metadata'], c: string) => this.createElement(m, c),
      load: (reference: string) => this.loadStoredReference(reference),
      resolveAbsolutePath: (fp: string) => this.resolveAbsolutePath(fp),
      getElementLabelCapitalized: () => this.getElementLabelCapitalized(),
      get constructor() { return self.constructor as { name: string }; },
    };

    // ── Build ElementListOperations ───────────────────────────────────────
    this._listOps = new ElementListOperations<T>(
      listHost,
      this._cache,
      this.storageLayer,
      this.publicElementDiscovery,
      this.getCurrentUserId,
    );

    const resolverHost = {
      loadReference: (reference: string) => this.loadStoredReference(reference),
      fallbackCandidates: (filename: string) => this.fallbackCandidates(filename),
      list: (opts?: { includePublic?: boolean }) => this.list(opts),
      getElementFilename: (n: string) => this.getElementFilename(n),
      getFileExtension: () => this.getFileExtension(),
      validateReference: (reference: string) => this.validateCallerReference(reference),
      classifyCallerText: (text: string) => this.classifyCallerText(text),
      refreshStaleIndex: () => this.scanAndEvict(),
    };

    // ── Build ElementResolver ─────────────────────────────────────────────
    this._resolver = new ElementResolver<T>(
      resolverHost,
      this._cache,
      this.storageLayer,
      this.nameEvidence,
    );
  }

  // ============================================
  // STORAGE LAYER
  // ============================================

  protected createStorageLayer(): IStorageLayer {
    return this.storageLayerFactory.createForElement(this.elementType, {
      elementDir: this.elementDir,
      elementDirResolver: () => this.elementDir,
      fileExtension: this.getFileExtension(),
      scanCooldownMs: getValidatedScanCooldown(),
      retainDirectoryState: dir => this._cache?.hasDirectoryEntries(dir) ?? false,
      onFailedRecordRecovered: reference => {
        this._cache.uncacheByPath(reference);
        this._loader.clearInvalidRecord(reference);
      },
    });
  }

  // ============================================
  // LOAD / SAVE / DELETE / EXISTS / VALIDATE
  // ============================================

  /**
   * Caller entry: load by storage reference or by name, as the caller-text classifier decides.
   */
  async load(filePath: string): Promise<T> {
    if (await this.classifyCallerText(filePath) === 'reference') return this.loadStoredReference(filePath);
    const element = await this.findByName(filePath);
    if (element) return element;
    throw new ElementMissingError(filePath, undefined);
  }

  /**
   * Read one storage reference through the loader, never back through the caller-text entry: a
   * reference that classification or certification already selected is never classified again.
   * Subclasses that observe every definition read (an audit event) override this.
   */
  protected loadStoredReference(reference: string, options?: { optional?: boolean }): Promise<T> {
    this.normalizeReference(reference);
    return this._loader.load(reference, options);
  }

  /**
   * Where a type may store a filename the index does not hold, for the resolver's filename
   * fallback only. Most types keep definitions in one flat directory; memories add sub-folders.
   */
  protected fallbackCandidates(filename: string): Promise<string[]> {
    return Promise.resolve([filename]);
  }

  /**
   * Parse a fresh element definition without post-load hydration or cache
   * mutation. Intended for subclasses that must select an identity before
   * attaching state (for example, AgentManager's recovery reads).
   */
  protected async loadElementDefinition(filePath: string): Promise<T> {
    return this._loader.loadDefinition(filePath);
  }

  /** Complete hydration of exact snapshot bytes; intentionally no read/cache publication. */
  protected hydrateDefinitionFromContent(content: string, relativePath: string, options?: ReconstructionOptions): Promise<T> {
    return this._loader.hydrateDefinitionFromContent(content, relativePath, options);
  }

  async save(element: T, filePath: string, options?: ElementSaveOptions): Promise<void> {
    return this._persister.save(element, filePath, options);
  }

  /** Parser diagnostics may contain excerpts. Only expose policy text and known field labels. */
  private refuseSource(error: unknown, attempt: SaveAttemptWitness): never {
    if (error instanceof ElementRequestValidationError) {
      attempt.refusedBeforeWrite = true;
      throw error;
    }
    const issue = contentRejectionIssue(error);
    if (!issue) throw error;
    attempt.refusedBeforeWrite = true;
    const source = contentRejectionSource(error);
    let message = 'Invalid definition metadata. Check the YAML syntax and field values.';
    if (issue.reason === 'content_too_large') message = 'Definition source exceeds maximum size';
    else if (issue.reason === 'metadata_too_large') message = 'Definition metadata exceeds maximum size';
    else if (issue.path === 'content') message = 'Definition content failed security checks.';
    else if (source === 'malicious_yaml') message = 'Malicious YAML content detected';
    else if (source === 'memory_controls') message = 'Invalid memory source control fields';
    else if (source === 'invalid_yaml_field' && /^[a-z_]+$/u.test(issue.path)) {
      message = "Invalid value for field '" + issue.path + "'";
    }
    const failure = refusedElementContent({...issue, message});
    Object.defineProperty(failure, 'cause', {value: error});
    throw failure;
  }

  private validateSourceFields(content: string): Record<string, unknown> {
    const raw = this._persister.validateSourceContent(content, this.definitionSourceFrame(content));
    this.validateSourceMetadata(raw, true);
    return raw;
  }

  /** A prepared match certifies source validation only. Later save checks belong to the actual write. */
  matchesStoredSource(remote: string, stored: string): boolean {
    if (remote === stored) return true;
    try {
      if (!this.supportsSourcePublication()) return false;
      const prepared = this.prepareStoredSource(remote);
      if (prepared !== stored) return false;
      return this.hasAuthoredSourceName(this.validateSourceFields(prepared));
    } catch {
      // Let the normal write report any refusal with its own attempt witness.
      return false;
    }
  }

  /** Validation serialization is never the source publication payload. */
  protected async validateDefinitionSource(content: string, reference = '', attempt: SaveAttemptWitness = {}): Promise<T> {
    try {
      this.validateSourceFields(content);
    } catch (error) {
      this.refuseSource(error, attempt);
    }
    const element = await this.hydrateForWrite(content, reference, attempt, true);
    checkDefinition(element, attempt);
    const serialized = await this.serializeElement(element);
    checkSerialized(attempt, () => this.validateSerializedContent(serialized));
    return element;
  }

  private async hydrateForWrite(content: string, reference: string, attempt: SaveAttemptWitness, stored = false): Promise<T> {
    try {
      return await this.hydrateDefinitionFromContent(content, reference, {
        stored: stored && this.elementType === ElementType.MEMORY, captureReadSnapshot: false, suppressLoadPolicy: true,
      });
    } catch (error) {
      // Only classify the incoming reconstruction. Storage failures retain their read contract.
      if (!(error instanceof ElementUnreadableError)) throw error;
      const cause = error.cause;
      if (cause instanceof ElementRequestValidationError) return refuseReadFailure(cause, attempt);
      const issue = contentRejectionIssue(cause);
      if (issue && contentRejectionSource(cause) !== 'entry_date') {
        this.refuseSource(error, attempt);
      }
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code && Object.hasOwn(osConstants.errno, code)) throw error;
      return refuseReadFailure(cause, attempt);
    }
  }

  protected definitionSourceFrame(content: string): DefinitionSourceFrame {
    if (content.length > 1024 * 1024) throw markContentRejection(new Error('Definition source exceeds maximum size'), 'content', 'content_too_large');
    return { metadata: SecureYamlParser.safeMatter(content, undefined, {
      contentContext: ELEMENT_TYPE_TO_CONTEXT[this.elementType],
    }).matter, maxSourceLength: 1024 * 1024, maxMetadataLength: SECURITY_LIMITS.MAX_YAML_LENGTH };
  }

  private hasAuthoredSourceName(fields: Record<string, unknown>): boolean {
    const name = this.sourceDefinitionName(fields);
    return typeof name === 'string' && name.trim().length > 0;
  }

  protected sourceDefinitionName(data: Record<string, unknown>): unknown { return data.name; }

  protected supportsSourcePublication(): boolean { return true; }

  /** Parse stored definition bytes using this type's loader format rules. */
  parseDefinitionContent(content: string): { data: Record<string, unknown>; content: string } {
    return this.parseContent(content);
  }

  protected validateSourceMetadata(_raw: Record<string, unknown>, _stored = false): void { /* Type-specific controls. */ }

  /** Preview the exact import projection without making a publication claim. */
  protected prepareStoredSource(content: string): string { return content; }

  async prepareDefinitionImport(content: string, write: ElementDefinitionWrite<T>, portable: boolean) {
    content = this.prepareStoredSource(content);
    const attempt = {};
    const reference = write.kind === 'replace' ? write.target.path : write.path ?? '';
    if (portable) {
      await this.validatePortableDefinition(content, write, attempt);
      if (this.supportsSourcePublication() && this.hasAuthoredSourceName(this.parseContent(content).data)) {
        return {
          storageBytes: Buffer.byteLength(content, 'utf8'),
          publish: async () => ({element: await this.writePreparedSource(content, write, {}), content}),
        };
      }
    }
    const element = await this.prepareOrdinaryDefinition(content, write, attempt, true);
    checkDefinition(element, attempt);
    if (!portable) this.assignAuthoringIdentity(element, write);
    const serialized = await this.previewObjectContent(element, write, reference, attempt, !portable);
    return {
      storageBytes: Buffer.byteLength(serialized, 'utf8'),
      publish: async () => {
        if (this.elementType === ElementType.MEMORY) {
          await this.writeGuardedDefinition(element, write,
            (filePath, options) => this.saveDefinitionSource(element, filePath, serialized, options));
          return {element, content: serialized};
        }
        if (portable) {
          let submitted = '';
          await this.writeGuardedDefinition(element, write, (filePath, options) => this.save(element, filePath, {
            ...options, onPublished: written => { submitted = written.content; },
          }));
          return {element, content: submitted};
        }
        const publication = await this.saveAuthoredDefinition(element, write, true);
        return {element, content: publication.content};
      },
    };
  }

  async validatePortableDefinition(content: string, write: ElementDefinitionWrite<T>, attempt: SaveAttemptWitness = {}): Promise<void> {
    const reference = write.kind === 'replace' ? write.target.path : write.path ?? '';
    try {
      const element = await this.validateDefinitionSource(content, reference, attempt);
      if (this.supportsSourcePublication() && this.hasAuthoredSourceName(this.parseContent(content).data)) {
        await this.verifyImportRead(content, reference || this.getElementFilename(element.metadata.name), attempt);
      }
    } catch (error) {
      this.refuseSource(error, attempt);
    }
  }

  async estimateOrdinaryDefinitionBytes(content: string, write: ElementDefinitionWrite<T>): Promise<number> {
    return (await this.prepareDefinitionImport(content, write, false)).storageBytes;
  }

  protected prepareDefinitionFields(_element: T): void { /* No derived fields by default. */ }

  private async previewObjectContent(element: T, write: ElementDefinitionWrite<T>, reference: string,
    attempt: SaveAttemptWitness, authored: boolean): Promise<string> {
    if (authored && write.kind === 'replace') this.replacementNames.set(element, write.target.observed.name);
    try {
      const path = reference || this.getElementFilename(element.metadata.name);
      const serialized = await this.validatedSerialization(element, path, '', true, attempt);
      await this.verifyImportRead(serialized, path, attempt);
      return serialized;
    } finally { this.replacementNames.delete(element); }
  }

  private async verifyImportRead(content: string, reference: string, attempt: SaveAttemptWitness): Promise<void> {
    await admitRead(this, content, reference, attempt, this.elementType === ElementType.MEMORY);
    return verifyImportReadability(() => this.hydrateDefinitionFromContent(content, reference, {
      stored: this.elementType === ElementType.MEMORY, captureReadSnapshot: false, suppressLoadPolicy: true,
    }));
  }

  /** Preserve accepted source bytes under the same create/replace guards as ordinary writes. */
  async writeDefinitionContent(content: string, write: ElementDefinitionWrite<T>, saveAttempt: SaveAttemptWitness = {}): Promise<T> {
    try {
      content = this.prepareStoredSource(content);
    } catch (error) {
      this.refuseSource(error, saveAttempt);
    }
    return this.writePreparedSource(content, write, saveAttempt);
  }

  private async writePreparedSource(content: string, write: ElementDefinitionWrite<T>, saveAttempt: SaveAttemptWitness): Promise<T> {
    const reference = write.kind === 'replace' ? write.target.path : write.path ?? '';
    const element = await this.validateDefinitionSource(content, reference, saveAttempt);
    if (!this.supportsSourcePublication() || !this.hasAuthoredSourceName(this.parseContent(content).data)) {
      // Replication normalization must not acquire authoring identity rules.
      const normalized = await this.prepareOrdinaryDefinition(content, write, saveAttempt, true);
      await this.writeGuardedDefinition(normalized, write, (filePath, options) => this.save(normalized, filePath, {...options, saveAttempt}));
      return normalized;
    }
    const locator = await this.writeGuardedDefinition(element, write,
      (filePath, options) => this.saveDefinitionSource(element, filePath, content, {...options, saveAttempt}));
    try {
      const returned = await this.hydrateDefinitionFromContent(content, locator, {stored: this.elementType === ElementType.MEMORY, suppressLoadPolicy: true});
      return Object.assign(returned, { filePath: locator, filename: path.basename(locator) });
    } catch (cause) { throw new DefinitionCommittedReadbackError(locator, cause); }
  }

  /** Console definitions retain ordinary hooks and serialized publication. */
  async writeOrdinaryDefinitionContent(content: string, write: ElementDefinitionWrite<T>): Promise<Readonly<{ element: T; publication: ElementPublication }>> {
    const element = await this.prepareOrdinaryDefinition(content, write);
    const publication = await this.saveAuthoredDefinition(element, write);
    return Object.freeze({ element, publication });
  }

  private async prepareOrdinaryDefinition(content: string, write: ElementDefinitionWrite<T>, attempt: SaveAttemptWitness = {}, stored = false): Promise<T> {
    const reference = write.kind === 'replace' ? write.target.path : write.path ?? '';
    if (this.elementType === ElementType.MEMORY || this.elementType === ElementType.ENSEMBLE) {
      try { this.validateSourceMetadata(this.parseContent(content).data, stored); }
      catch (error) { this.refuseSource(error, attempt); }
    }
    const element = await this.hydrateForWrite(content, reference, attempt, stored);
    if (!this.hasAuthoredSourceName(this.parseContent(content).data)) {
      if (write.kind === 'replace') element.metadata.name = write.target.observed.name;
      else if (write.path) element.metadata.name = this.extractNameFromPath(write.path);
    }
    return element;
  }

  /** Only stored definitions can supply a previously folded spelling. */
  private importedFields(fields: Record<string, unknown>): Record<string, unknown> {
    if (typeof fields.name !== 'string') return fields;
    const name = definitionNameSpelling(fields.name);
    if (name === undefined) {
      const message = 'Mixed script name cannot be restored to a single-script spelling';
      throw new ElementRequestValidationError([message], [{path: 'name', message}]);
    }
    return definitionValidationFields(fields, name);
  }

  protected storedRequestFields(fields: Record<string, unknown>): Record<string, unknown> {
    return fields;
  }

  /** New-content writers share raw request checks and save-normalized name certification. */
  async validateDefinitionRequest(content: string, write: ElementDefinitionWrite<T>, intent: DefinitionIntent = 'authoring',
    requestedName?: string, shadowedFields: Record<string, unknown>[] = [], fieldPrefix = ''): Promise<void> {
    const options = definitionValidationOptions(intent);
    if (intent === 'replication') {
      const parsed = this.parseDefinitionContent(content);
      this.importedFields(parsed.data);
      if (requestedName) this.importedFields({name: requestedName});
      return;
    }
    const checkFields = async (fields: Record<string, unknown>) => {
      const validation = await this.validator.validateEdit({metadata: {}}, this.importedFields(
        intent === 'stored' ? this.storedRequestFields(fields) : fields), {namePolicy: 'round-trip', ...options});
      if (!validation.isValid) throw new ElementRequestValidationError(validation.errors, validation.issues);
    };
    // Preserve field paths for decoded import data before its YAML rendering
    // can be refused as a whole document.
    await visitSequentially(shadowedFields.values(), checkFields);
    const representations = authoredDefinitionFields(content, this.elementType === ElementType.MEMORY, ELEMENT_TYPE_TO_CONTEXT[this.elementType]);
    await visitSequentially(representations.values(), checkFields);
    const name = requestedName ?? (typeof representations[0].name === 'string' ? representations[0].name : undefined);
    // Preserve the spelling checked at the request boundary while certifying
    // that hydration changes only the expected Unicode folding.
    const folded = name && UnicodeValidator.foldLetters(name);
    const normalized = await this.normalizeDefinitionRequest(content, write, folded, fieldPrefix, intent === 'stored');
    if (name && folded !== name) normalized.name = name;
    const validation = await this.validateCreateRequest(this.importedFields(normalized), {namePolicy: 'round-trip', preparedMemoryEntries: true}, intent);
    if (!validation.isValid) throw new ElementRequestValidationError(validation.errors, validation.issues);
  }

  /** Judge the writer's normalized metadata without publishing the candidate. */
  async validatePreparedRequest(element: T, reference = '', fieldPrefix = ''): Promise<void> {
    const attempt = {};
    try {
      const serialized = await this.validatedSerialization(element, reference, fieldPrefix, true, attempt);
      await admitRead(this, serialized, reference, attempt);
    } catch (error) {
      if (!fieldPrefix || !(error instanceof ElementRequestValidationError)) throw error;
      throw withIssuePaths(error, error.issues.map(issue => ({
        ...issue, path: requestIssuePath(issue.path, fieldPrefix),
      })));
    }
  }

  assertDefinitionReadable(content: string, reference: string, attempt: SaveAttemptWitness = {}, stored = false): Promise<void> {
    return this._loader.assertDefinitionReadable(content, reference, attempt, stored);
  }

  private async validatedSerialization(element: T, reference: string, fieldPrefix: string, publication = false, attempt: SaveAttemptWitness = {}): Promise<string> {
    checkDefinition(element, attempt);
    if (publication) {
      this.prepareDefinitionFields(element);
      await this.prepareElementForSave(element, reference);
    }
    else await this.beforeSave?.(element, reference);
    checkDefinition(element, attempt);
    const serialized = await this.serializeElement(element);
    try {
      this.validateSerializedContent(serialized);
      return serialized;
    } catch (error) {
      const issue = contentRejectionIssue(error);
      if (!issue) throw error;
      attempt.refusedBeforeWrite = true;
      const path = requestIssuePath(issue.path, fieldPrefix);
      throw refusedElementContent({...issue, path});
    }
  }

  /** Project a detached authoring candidate through the same hydration used by writes. */
  async normalizeDefinitionRequest(content: string, write: ElementDefinitionWrite<T>, requestedName?: string, fieldPrefix = '', stored = false): Promise<Record<string, unknown>> {
    let element: T;
    try {
      element = await this.prepareOrdinaryDefinition(content, write, {}, stored);
      await this.validatedSerialization(element, write.kind === 'create' ? write.path ?? '' : write.target.path, fieldPrefix);
    }
    catch (cause) {
      if (cause instanceof ElementRequestValidationError) {
        if (fieldPrefix || this.elementType !== ElementType.MEMORY) throw cause;
        throw withIssuePaths(cause, cause.issues.map(issue => ({
          ...issue, path: issue.validationCode ? issue.path.replace(/^metadata\./u, '') : issue.path,
        })));
      }
      const issue = contentRejectionIssue(cause);
      if (!issue) throw cause;
      throw refusedElementContent({...issue, path: issue.path === 'name' ? issue.path : `${fieldPrefix}${issue.path}`});
    }
    if (requestedName !== undefined && element.metadata.name !== requestedName) {
      throw new ElementRequestValidationError(['The requested name changes when loaded.'], [{path: 'name', message: 'The requested name changes when loaded.', reason: 'name_changes_on_load', loadedName: element.metadata.name}]);
    }
    return this.definitionRequestFields(element);
  }

  /** Request view of the actual candidate; loader-applied clears represent absent fields. */
  definitionRequestFields(element: T): Record<string, unknown> {
    const body = element as T & {content?: unknown; instructions?: unknown};
    const fields: Record<string, unknown> = {...element.metadata, content: body.content, instructions: body.instructions};
    for (const field of ['content', 'instructions']) {
      if (typeof fields[field] === 'string' && fields[field].trim().length === 0) delete fields[field];
    }
    for (const field of ['description', 'triggers', 'gatekeeper']) {
      if (fields[field] === null || fields[field] === undefined || fields[field] === '') delete fields[field];
    }
    return fields;
  }

  /** Replace a fresh edited object using the identity and snapshot captured by findForUpdate. */
  async replaceEditedElement(element: T, target: ElementUpdateTarget<T>): Promise<void> {
    await this.saveAuthoredDefinition(element, { kind: 'replace', target });
  }

  /** Authoring owns identity; replication never enters this path. */
  private assignAuthoringIdentity(element: T, write: ElementDefinitionWrite<T>): void {
    if (write.kind === 'replace') {
      element.id = write.target.observed.id;
    } else {
      if (!element.generateNewId) throw new Error('Authoring creation requires an element identity generator');
      element.id = element.generateNewId();
    }
    element.metadata.unique_id = element.id;
  }

  private async saveAuthoredDefinition(element: T, write: ElementDefinitionWrite<T>, prepared = false): Promise<ElementPublication> {
    checkDefinition(element);
    if (!prepared) this.assignAuthoringIdentity(element, write);
    let publication: ElementPublication | undefined;
    if (write.kind === 'replace') this.replacementNames.set(element, write.target.observed.name);
    try {
      await this.writeGuardedDefinition(element, write, (filePath, options) => this.save(element, filePath, {
        ...options, onPublished: written => { publication = written; },
      }));
    } finally { this.replacementNames.delete(element); }
    if (!publication) throw new Error('Authoring save completed without a publication receipt');
    return publication;
  }

  private async writeGuardedDefinition<R>(element: T, write: ElementDefinitionWrite<T>,
    publish: (filePath: string, options?: ElementSaveOptions) => Promise<R>): Promise<R> {
    if (write.kind === 'create') {
      return this.withNewElementClaim(element.metadata.name, () => publish(write.path ?? this.getElementFilename(element.metadata.name), {
        exclusive: true, importDates: write.importDates,
      }));
    }
    const { target } = write;
    assertDefinitionIdentity(target.observed.name, element.metadata.name);
    if (!target.options.expectedFileSnapshot && !target.options.expectedIdentity) {
      throw new Error('Definition replacement requires an observed storage snapshot');
    }
    return publish(target.path, target.options);
  }

  protected async saveDefinitionSource(element: T, filePath: string, content: string, options?: ElementSaveOptions): Promise<string> {
    return this._persister.saveSource(element, filePath, content, options);
  }

  protected beforeSourceSave(_element: T, _filePath: string): Promise<void> { return Promise.resolve(); }

  /** Check the name under lock before constructing a candidate or emitting creation events. */
  protected async saveNewElement<R>(name: string, create: (options: ElementSaveOptions) => Promise<R>): Promise<R> {
    try {
      return await this.withNewElementClaim(name, () => create({ exclusive: true }));
    } catch (error) {
      if (error instanceof ElementCreateConflict) {
        error.message = this.duplicateNameRefusal(name, error.storedName);
      }
      throw error;
    }
  }

  private async withNewElementClaim<R>(name: string, publish: () => Promise<R>): Promise<R> {
    const keys = [...new Set([foldedNameKey(name), slugNameKey(name)])]
      .sort((left, right) => {
        if (left < right) return -1;
        return left > right ? 1 : 0;
      }).map(key => JSON.stringify([this.elementDir, this.getCacheNamespace(), this.elementType, key]));
    const withKeys = (index: number, operation: () => Promise<R>): Promise<R> => index === keys.length
      ? operation() : this.fileLockManager.withNameLock(keys[index], () => withKeys(index + 1, operation));
    return withKeys(0, async () => {
      const occupant = await this.nameTakenBy(name);
      if (occupant !== undefined) {
        throw new ElementCreateConflict(`Element '${occupant}' already exists`, occupant);
      }
      return publish();
    });
  }

  /** Resolve once so an update cannot silently insert or retarget a replacement row. */
  async findForUpdate(name: string): Promise<ElementUpdateTarget<T> | undefined> {
    const target = await this._persister.resolveUpdateTarget(name);
    if (!target) return undefined;
    try {
      const element = await this._loader.hydrateDefinitionFromContent(target.content, target.path, { stored: true, suppressLoadPolicy: true });
      // A target read outside the index is accepted by the same rule as a direct load by name.
      return element && acceptsDirectDefinition(name, target.path, element.metadata.name, n => this.getElementFilename(n),
        callerNamesOf(this.storageLayer, name)) ? Object.freeze({ element, ...target, observed: Object.freeze({ name: element.metadata.name, id: element.id }) }) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async delete(filePath: string, onCommitted?: () => void): Promise<void> {
    await this.deleteResolved(await this.resolveDeletionTarget(filePath), onCommitted);
  }

  /**
   * Caller entry: the caller-text classifier refuses path syntax first; an exact storage reference
   * then fails on its own syntax here, bare; a name resolves through the index like every name
   * lookup, and its own caller refusal passes unwrapped. Every storage failure is classified.
   */
  async resolveDeletionTarget(identifier: string): Promise<ElementDeletionTarget<T>> {
    await this.classifyCallerText(identifier);
    const reference = await this.classifiedRead(identifier, () => this.storageLayer.resolveReference(identifier));
    if (reference.kind === 'identity') this.normalizeReference(reference.storageIdentity);
    return this.classifiedRead(identifier, () => this.resolveDeletionReference(identifier, reference));
  }

  private async classifiedRead<R>(identifier: string, read: () => Promise<R>): Promise<R> {
    try {
      return await read();
    } catch (cause) {
      throw callerReadFailure(cause, identifier);
    }
  }

  private async resolveDeletionReference(identifier: string, reference: StorageReference): Promise<ElementDeletionTarget<T>> {
    if (reference.kind === 'identity') {
      const { relativePath } = await this.normalizeAndValidatePath(reference.storageIdentity);
      try {
        const element = await this.loadElementDefinition(relativePath);
        return { kind: 'element', storageIdentity: relativePath, element, requestedReference: reference.requested };
      } catch (cause) {
        if (this.storageLayer.isExactStorageReference(identifier, this.getFileExtension()) &&
          isRejectedDefinition(cause)) {
          return { kind: 'repair', storageIdentity: relativePath, reason: cause.message, repair: 'rejected-definition' };
        }
        throw cause;
      }
    }
    const element = await this.findByName(reference.name);
    if (!element) throw new ElementMissingError(identifier, undefined);
    return { kind: 'element', storageIdentity: this.storageReferenceOf(element), element, requestedReference: identifier };
  }

  async deleteResolved(target: ElementDeletionTarget<T>, onCommitted?: () => void): Promise<DeletionReport> {
    // A target carries the caller's text it was resolved from; that text meets the shared classifier here too.
    if (target.kind === 'element' && target.requestedReference !== undefined) await this.classifyCallerText(target.requestedReference);
    await this._persister.deleteResolved(target, () => {
      try {
        const setKey = this.activationSetKey;
        if (setKey) {
          const active = this.resolveActivationSet(setKey);
          const name = target.kind === 'element' ? target.element.metadata.name : target.storageIdentity;
          this.pendingDeactivationFinishes.get(active)?.delete(this.deletedActivationKey(target.storageIdentity, name));
        }
      } finally { onCommitted?.(); }
    });
    return { storageIdentity: target.storageIdentity, notices: target.kind === 'repair'
      ? [`Definition could not be read: ${target.reason}. Removed by storage reference '${target.storageIdentity}'.`] : [] };
  }

  protected canDeleteRepair(_storageIdentity: string, _reason: string, _storedName?: string): Promise<{ allowed: boolean; reason?: string }> {
    return Promise.resolve(this.canDelete
      ? { allowed: false, reason: 'This element requires definition-based deletion validation.' }
      : { allowed: true });
  }

  /**
   * The one create availability check, on both backends (ElementNameEvidence.nameTakenBy): the
   * stored name of the definition the requested name selects by any tier ('my skill' beside
   * 'My-Skill'), undefined when free, and indeterminate (refused, typed) when a failed definition
   * could hold it or several definitions tie. An unrelated unreadable sibling never blocks a create.
   * The evidence is fresh: the collection is refreshed through the storage contract first (one id
   * query on the database, the membership check on files), so a name another process stored since
   * the index was built is still refused.
   */
  protected nameTakenBy(name: string): Promise<string | undefined> {
    return this.classifiedRead(name, async () => {
      await this._listOps.refreshCollection();
      return nameTakenBy(this.nameEvidence, name);
    });
  }

  private duplicateNameRefusal(name: string, existing?: string): string {
    const label = this.getElementLabel();
    const article = /^[aeiou]/iu.test(label) ? 'An' : 'A';
    const stored = existing === undefined || existing === name ? '' : ` (stored as "${existing}")`;
    return `${article} ${label} named "${name}" already exists${stored}`;
  }

  /** Caller entry: a storage reference is probed; a name is certified like every name lookup. */
  async exists(filePath: string): Promise<boolean> {
    if (await this.classifyCallerText(filePath) !== 'reference' && !isWritableStorageLayer(this.storageLayer)) {
      return (await this.findByName(filePath)) !== undefined;
    }
    return this._persister.exists(filePath);
  }

  validatePath(filePath: string): boolean {
    return this._persister.validatePath(filePath);
  }

  validate(element: T): ElementValidationResult {
    return element.validate();
  }

  // ============================================
  // LIST / FIND
  // ============================================

  async list(options?: { includePublic?: boolean }): Promise<T[]> {
    return requireCompleteCollection(await this.listReport(options));
  }

  listReport(options?: { includePublic?: boolean }): Promise<CollectionReport<T>> {
    return this.readCollectionReport(options);
  }

  /** Project the same per-type presentation as collection reads onto one resolved definition. */
  async projectForDisplay(element: T): Promise<void> {
    await this.decorateListed([element]);
  }

  /** Per-type presentation shared by complete lists and partial report survivors. */
  protected decorateListed(_items: T[]): Promise<void> {
    return Promise.resolve();
  }

  protected async readCollectionReport(options?: { includePublic?: boolean }, select?: (entry: ElementIndexEntry) => boolean): Promise<CollectionReport<T>> {
    const report = await this._listOps.listReport(options, select);
    await this.decorateListed(report.items);
    return report;
  }

  protected async resolveActiveReferences(options: ActiveReferenceReportOptions<T> = {}): Promise<T[]> {
    return requireCompleteCollection(await this.getActiveReferenceReport(options));
  }

  /**
   * The active references as current definitions. Enforcement (the default) invalidates and scans,
   * evicting every changed definition on files and every known row on the database, so a cached
   * instance is never served past an edit. An advisory read (a display or the coalesced digest)
   * uses the cheaper collection refresh.
   */
  async getActiveReferenceReport(options: ActiveReferenceReportOptions<T> = {}): Promise<CollectionReport<T>> {
    const type = this.activationSetKey;
    if (!type) throw new ElementUnreadableError('Element type does not support activation');
    return resolveActiveReferenceReport({
      ...options,
      references: this.resolveActivationSet(type),
      scan: () => this.refreshForFreshness(options.freshness, options.scanOptions),
      resolve: options.resolve ?? (reference => this.findActiveReference(reference)),
      afterLookup: options.afterLookup ?? (element => this.afterActiveReferenceLookup(element)),
    });
  }

  /**
   * The one refresh a policy or active-reference read takes: enforcement (the default) invalidates
   * and scans, evicting every changed definition; an advisory read takes the cheaper collection
   * refresh, which evicts only what it reports changed.
   */
  refreshForFreshness(freshness: ActiveReferenceFreshness = 'enforcement', scanOptions?: StorageScanOptions): Promise<void> {
    return freshness === 'advisory' ? this._listOps.refreshCollection(scanOptions) : this.scanAndEvict(scanOptions);
  }

  protected findActiveReference(reference: string): Promise<T | undefined> { return this.findByName(reference, { refreshed: true }); }
  protected afterActiveReferenceLookup(_element: T): Promise<void> { return Promise.resolve(); }

  async listSummaries(options?: { includePublic?: boolean }): Promise<ElementIndexEntry[]> {
    return requireCompleteCollection(await this.summaryReport({ ...options, verifySources: true }));
  }

  /** Fresh metadata survivors and failures without loading definitions or presentation hooks. */
  summaryReport(options?: StorageCollectionOptions): Promise<CollectionReport<ElementIndexEntry>> {
    return this._listOps.summaryReport(options, options?.verifySources ? this.getInvalidElements() : []);
  }

  async find(predicate: (element: T) => boolean): Promise<T | undefined> {
    return this._resolver.find(predicate);
  }

  async findMany(predicate: (element: T) => boolean): Promise<T[]> {
    return this._resolver.findMany(predicate);
  }

  /**
   * `refreshed` is for a caller that refreshed this collection in the same call (an active-reference
   * read after its scan, a policy member lookup after its refresh): a miss is answered from that
   * refresh, never from an older observation.
   */
  async findByName(identifier: string, options: { refreshed?: boolean } = {}): Promise<T | undefined> {
    return this._resolver.findByName(identifier, options);
  }

  /** Read a policy from the refreshed index without publishing or replacing a live member instance. */
  async findPolicySnapshot(identifier: string): Promise<T | undefined> {
    const resolved = await this._resolver.resolveDefinition(identifier, ref => this._loader.loadElementSnapshot(ref), { refreshed: true });
    return resolved?.definition;
  }

  /** The shared name resolution with its storage reference, for a type that needs its own load (fresh or cached). */
  protected resolveDefinition(identifier: string, load?: (reference: string) => Promise<T>): Promise<ResolvedDefinition<T> | undefined> {
    return this._resolver.resolveDefinition(identifier, load);
  }

  /** Load an exact storage reference by the loader's one cached-instance rule (ElementLoader.loadByReference). */
  protected loadByStorageReference(reference: string): Promise<T> {
    return this._loader.loadByReference(reference, ref => this.loadStoredReference(ref));
  }

  /**
   * Resolve an element by its backend-owned durable key. File-backed managers
   * accept indexed relative paths with the manager's file extension, refusing
   * other strings; database-backed managers refuse non-UUID keys. Unlike
   * findByName(), this never interprets the key as display text.
   */
  async findByStorageIdentity(identity: string): Promise<T | undefined> {
    if (typeof identity !== 'string' || identity.trim() === '') return undefined;
    const normalizedIdentity = identity.trim();
    // The one caller-text classifier decides: only a storage reference is looked up here. A name
    // (path syntax a stored name certifies included) is the caller's name lookup to make; unheld
    // path syntax is refused by the type's path policy.
    if (await this.classifyCallerText(normalizedIdentity) !== 'reference') return undefined;
    // The loader's one rule for a lookup by storage reference (IStorageLayer.cachedInstanceCurrency).
    try {
      return await this.loadByStorageReference(normalizedIdentity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw elementReadFailure(error, normalizedIdentity);
    }
  }

  // ============================================
  // INVALID ELEMENT TRACKING (Issue #708)
  // ============================================

  getInvalidElements(): InvalidElementRecord[] {
    return this._loader.getInvalidElements();
  }

  getInvalidElement(name: string): InvalidElementRecord | undefined {
    return this._loader.getInvalidElement(name);
  }

  // ============================================
  // ELEMENT TYPE
  // ============================================

  getElementType(): ElementType {
    return this.elementType;
  }

  // ============================================
  // EVENT PAYLOAD / DISPATCHER (protected surface for subclasses)
  // ============================================

  /**
   * Provides access to the event dispatcher for subclasses that need to emit custom events.
   *
   * BaseElementManager handles standard lifecycle events (load, save, delete) automatically.
   * Subclasses should use this getter only when they need to emit additional domain-specific
   * events that are not part of the standard CRUD lifecycle.
   *
   * @example
   * // PersonaManager emits activation/deactivation events
   * this.dispatcher.emit('element:activate', this.createEventPayload({...}));
   *
   * @returns The ElementEventDispatcher instance used by this manager
   */
  protected get dispatcher(): ElementEventDispatcher {
    return this._events.eventDispatcher;
  }

  /**
   * Creates a standardized event payload for element lifecycle events.
   *
   * Available to subclasses for consistent event payload structure when emitting
   * custom events via the dispatcher getter.
   */
  protected createEventPayload(params: {
    correlationId: string;
    filePath?: string;
    element?: T;
    error?: unknown;
  }): ElementEventPayload {
    return this._events.createEventPayload(params);
  }

  // ============================================
  // CACHE HELPERS (protected surface for subclasses)
  // ============================================

  protected withCachePublication<R>(operation: (lease: CachePublicationLease) => R): R {
    return this._cache.withDirectoryPin(operation);
  }

  protected assertPublicationLease(lease: CachePublicationLease): void {
    this._cache.assertPublicationLease(lease);
  }

  /**
   * The manager's name-evidence source: the index, and the one evicting collection read, so a
   * snapshot read for certification never leaves a changed instance cached.
   */
  protected readonly nameEvidence: NameEvidenceSource = {
    readIndexedPath: (names, options) => this.storageLayer.readIndexedPath(names, options),
    callerNames: text => callerNamesOf(this.storageLayer, text),
    readCollection: options => this._listOps.readCollectionEvicting(options),
  };

  /** The manager's one collection read: what the snapshot saw change is evicted. */
  protected readCollectionEvicting(options?: { includePublic?: boolean }): Promise<StorageCollectionSnapshot> {
    return this._listOps.readCollectionEvicting(options);
  }

  protected cacheElement(element: T, filePath: string, lease: CachePublicationLease, version?: StorageCacheVersion): void {
    this._cache.cacheElement(element, filePath, lease, version);
  }

  protected uncacheByPath(filePath: string): void {
    this._cache.uncacheByPath(filePath);
  }

  protected getCachedElementsForCurrentNamespace(): T[] {
    return this._cache.getScopedValues();
  }

  /**
   * Resolve the cached instance backing a storage identity (relative file path
   * in file mode, row UUID in database mode). Storage identity is the only key
   * that distinguishes elements sharing a display name, so callers that must
   * address a specific live instance use this rather than a name lookup.
   */
  protected getCachedElementByStorageIdentity(identity: string): T | undefined {
    return this._cache.getCachedByPath(identity);
  }

  /**
   * Record an access on a cached element by ID. Exposes ElementCache.touchById
   * so subclasses doing name- or filename-based iteration (which can't go
   * through `get(id)`) can keep the LRU ordering and hit metrics honest.
   */
  protected touchCachedElement(id: string): T | undefined {
    return this._cache.touchById(id);
  }

  protected getCacheStats(): { elementCount: number; pathMappings: number } {
    return this._cache.getCacheStats();
  }

  /** Resolve inside the caller request; outside it the default namespace is system. */
  protected getScopedCacheKey(key: string): string {
    return this._cache.key(key);
  }

  protected getCacheNamespace(): string {
    if (this.contextTracker) {
      const session = this.contextTracker.getSessionContext();
      if (session?.userId) {
        return session.userId;
      }
    }
    if (this.getCurrentUserId) {
      try {
        return this.getCurrentUserId();
      } catch {
        // Fall through to the process-local namespace for startup and tests outside a session.
      }
    }
    return 'system';
  }

  protected clearCacheBookkeeping(): void {
    this._loader.clear();
  }

  clearCache(): void {
    this._cache.clear();
    this.storageLayer.clear();
  }

  public getMetricsCaches(): Array<{ name: string; instance: LRUCache<unknown> }> {
    return this._cache.getMetricsCaches();
  }

  // ============================================
  // SCAN / EVICT (protected for subclasses like EnsembleManager)
  // ============================================

  /**
   * Force a fresh disk scan and evict any modified/removed entries from the
   * in-memory LRU cache. Call before findByName() when freshness is critical
   * (e.g. on ensemble activation) to pick up external file changes that
   * occurred since the last scan, even if the scan cooldown is still active.
   *
   * Unlike list(), this does not load all elements — it only evicts stale ones.
   * Fixes #1895 (ensemble activation serving stale cached element list).
   */
  protected async scanAndEvict(options?: StorageScanOptions): Promise<void> {
    return this._listOps.scanAndEvict(options);
  }

  // ============================================
  // LOAD ERROR SUPPRESSION
  // ============================================

  /**
   * Returns true if the most recent load() failure for this path was suppressed
   * because it was a repeat of an already-logged error.
   * Subclasses can use this to avoid duplicate security event logging.
   */
  protected isLoadErrorSuppressed(filePath: string): boolean {
    return this._loader.isLoadErrorSuppressed(filePath);
  }

  // ============================================
  // BACKUP HOOKS (overridable by subclasses)
  // ============================================

  /**
   * Create a backup before overwriting an existing file.
   * Subclasses can override to no-op (e.g. MemoryManager has its own backup system).
   */
  protected async createBackupBeforeSave(absolutePath: string, _allocation?: ElementSaveOptions['generatedMemoryAllocation']): Promise<void> {
    const backupService = this.resolveBackupService();
    if (!backupService) return;
    await backupService.backupBeforeSave(absolutePath, this.elementType);
  }

  /**
   * Create a backup before deleting a file (moves file to backup dir).
   * Returns true if the original file was moved (caller should skip deleteFile).
   * Subclasses can override to no-op (e.g. MemoryManager has its own backup system).
   */
  protected async createBackupBeforeDelete(absolutePath: string, onCommitted?: () => void): Promise<boolean> {
    const backupService = this.resolveBackupService();
    if (!backupService) return false;
    const result = await backupService.backupBeforeDelete(absolutePath, this.elementType, onCommitted);
    return !!result.movedOriginal;
  }

  /**
   * Resolve the BackupService for the active execution context.
   * HTTP sessions provide a per-user BackupService through SessionContainer;
   * stdio/background/test contexts fall back to the constructor-injected root.
   */
  protected resolveBackupService(): BackupService | undefined {
    return this.backupServiceProvider?.() ?? this.backupService;
  }

  // ============================================
  // SERIALIZED CONTENT VALIDATION
  // ============================================

  /**
   * Validate serialized element content before writing to disk.
   * Fix #908: Mirrors the read-path validation from SecureYamlParser.parse()
   * to ensure write → read symmetry. Content that fails this check would also
   * fail to load, so rejecting it on write prevents permanently broken elements.
   *
   * Dispatched via ElementPersisterHost so MemoryManager's override is honored.
   */
  protected validateSerializedContent(content: string): void {
    this._persister.defaultValidateSerializedContent(content);
  }

  // ============================================
  // SESSION ACTIVATION STATE (Issue #1946)
  // ============================================

  /**
   * Resolve the current session's activation Set for the given element type key.
   * Sets and receipt state use the same registry session or manager-local fallback.
   */
  protected resolveSessionState(): SessionActivationState {
    if (!this.activationRegistry) {
      if (!this._activationFallbackWarned && process.env.NODE_ENV !== 'test') {
        this._activationFallbackWarned = true;
        logger.warn(`[${this.constructor.name}] SessionActivationRegistry not injected — using local fallback state.`);
      }
      this.localActivationState ??= createSessionActivationState('manager-local');
      return this.localActivationState;
    }
    const sessionId = this.contextTracker?.getSessionContext()?.sessionId ?? this.activationRegistry.getDefaultSessionId();
    return this.activationRegistry.getOrCreate(sessionId);
  }

  protected resolveActivationSet(setKey: 'personas' | 'skills' | 'agents' | 'memories' | 'ensembles'): ActivationSet {
    return this.resolveSessionState()[setKey];
  }

  /** Failed reads must not prevent explicit deactivation of an exact live reference. */
  protected async findForDeactivation(identifier: string): Promise<{ element?: T; lookupFailed: boolean }> {
    const candidate = identifier.trim();
    if (!this.resolveActivationSet(this.activationSetKey!).has(identifier) &&
        (!candidate || candidate === '.' || identifier.includes('\0') || path.isAbsolute(candidate) ||
        path.win32.isAbsolute(candidate) || candidate.split(/[\\/]/).includes('..'))) {
      throw new ValidationError('Invalid deactivation identifier');
    }
    try { return { element: await this.findByName(identifier), lookupFailed: false }; } catch (error) {
      logger.warn('[Activation] Deactivation lookup failed', { error: error instanceof Error ? error.name : typeof error });
      return { lookupFailed: true };
    }
  }

  /** Report pressure before collecting notices, preserving each manager's event source. */
  protected async reportActivationPressure(
    type: ActiveLimitElementType, source: string, collectNotices: () => Promise<string[]>, alreadyScanned = false,
  ): Promise<string[]> {
    const { max, cleanupThreshold } = getActiveElementLimitConfig(type);
    const active = this.resolveActivationSet(type);
    if (active.size < cleanupThreshold) return [];
    if (!alreadyScanned) await this.scanAndEvict();
    const notices: string[] = [];
    if (active.size >= max) {
      const notice = `Active ${type} limit reached (${max}). ` +
        `Consider deactivating unused ${type} or setting ${ACTIVE_LIMIT_ENV_VARS[type]} to a higher value.`;
      notices.push(notice);
      logger.warn(notice);
      SecurityMonitor.logSecurityEvent({
        type: 'ELEMENT_CREATED', severity: 'MEDIUM', source,
        details: `Active ${type} limit reached: ${active.size}/${max}`,
      });
    }
    return [...notices, ...await collectNotices()];
  }

  /** Bound response text while tracking every retained reference in the current session. */
  protected async retainedReferenceNotices(
    label: string, exists: (key: string) => Promise<boolean>, tracker: ActivationMetricsTracker, consequence?: string,
  ): Promise<string[]> {
    const setKey = this.activationSetKey;
    if (!setKey) return [];
    const notices: string[] = [];
    let retained = 0;
    const active = this.resolveActivationSet(setKey);
    await visitSequentially(active[Symbol.iterator](), async reference => {
      let lookupFailed = false;
      try {
        if (await exists(reference)) return;
      } catch (error) {
        lookupFailed = true;
        logger.debug('[Activation] Reference lookup failed', { label, error: error instanceof Error ? error.name : typeof error });
      }
      if (!active.has(reference)) return;
      const notice = tracker.retain(label, reference, lookupFailed ? consequence : undefined);
      retained++;
      if (notices.length < MAX_RETAINED_NOTICE_LINES) notices.push(notice);
    });
    if (retained > notices.length) notices.push(`…and ${retained - notices.length} more retained ${label} references`);
    return notices;
  }

  /** Activation-set key for this manager's type; templates are never activated. */
  private get activationSetKey(): Exclude<ElementType, ElementType.TEMPLATE> | undefined {
    const type = this.elementType;
    return type === ElementType.TEMPLATE ? undefined : type;
  }

  /** Polymorphic member lifecycle used by ensemble orchestration. */
  resolveForEnsemble(identifier: string): Promise<T | undefined> { return this.findByName(identifier); }
  activationKeyOf(element: T): string { return element.metadata.name; }
  activationReferenceOf(element: T): string { return this.storageReferenceOf(element); }
  isActivationKeyActive(key: string): boolean {
    return this.activationSetKey !== undefined && this.resolveActivationSet(this.activationSetKey).has(key);
  }
  /** Check assertCurrent after preflight, before mutating the element, and before publishing live state.
   * Do not undo advisory status on a shared definition when cancellation fires: other sessions
   * may own it. Durable session effects belong after live-key publication. */
  activateForEnsemble(_element: T, _fence: MemberActivationFence): Promise<{success: boolean; message: string; notices?: string[]}> {
    throw new Error(`Ensemble activation is unsupported for ${this.elementType}`);
  }
  /** All activation paths share the fence, preparation and synchronous publication order. */
  protected async activateResolved(element: T, fence: Partial<MemberActivationFence> = {},
    preflight?: () => boolean | void | Promise<boolean | void>, afterPublished?: (publication: ActivationPublication) => void): Promise<boolean> {
    assertActivationRecovery(toSingularLabel(this.elementType), element.metadata);
    if (await preflight?.() === false) return false;
    fence.assertCurrent?.();
    await this.prepareElementActivation(element);
    fence.assertCurrent?.();
    if (this.activationSetKey === undefined) return true;
    const key = this.activationKeyOf(element);
    const publication = this.publishActivation(key, fence.onPublished);
    if (publication) afterPublished?.(publication);
    this.recordPendingActivation(element, undefined, {liveKey: key});
    return true;
  }

  protected prepareElementActivation(element: T): void | Promise<void> { return element.activate?.(); }

  async deactivateByActivationKey(key: string, expected?: symbol): Promise<MemberReleaseResult> {
    try { return await this.releaseThenFinish(key, undefined, undefined, expected); }
    catch (error) {
      const label = toSingularLabel(this.elementType);
      let state = 'deactivation did not complete';
      let name = key;
      try {
        const active = this.activationSetKey ? this.resolveActivationSet(this.activationSetKey) : undefined;
        const pending = active && this.pendingDeactivationFinishes.get(active)?.get(key);
        if (pending) { state = 'was released but its deactivation did not complete'; name = pending.name ?? key; }
        else if (active?.has(key)) state = 'is still active';
      } catch (diagnosticError) {
        logger.debug('Could not inspect activation state after deactivation failure', {diagnosticError});
      }
      return {outcome: 'failed', success: false, message: `${label.charAt(0).toUpperCase() + label.slice(1)} '${name}' ${state}: ${error instanceof Error ? error.message : String(error)}.`};
    }
  }

  /** One release/finisher transaction for direct and ensemble cleanup. */
  protected releaseThenFinish(key: string, element: T | undefined, finish: () => void): MemberReleaseResult;
  protected releaseThenFinish(key: string, element?: T, finish?: undefined, expected?: symbol): Promise<MemberReleaseResult>;
  protected releaseThenFinish(key: string, element: T | undefined = undefined, finish?: () => void, expected?: symbol): MemberReleaseResult | Promise<MemberReleaseResult> {
    const setKey = this.activationSetKey;
    if (setKey === undefined) return this.finishWithoutActivationSet(key, element, finish, expected);
    const active = this.resolveActivationSet(setKey);
    const pending = this.pendingDeactivationFinishes.get(active) ?? new Map<string, PendingDeactivationFinish>();
    this.pendingDeactivationFinishes.set(active, pending);
    const lifetime = active.lifetimeOf(key);
    const context = this.beforeActivationRelease(key);
    const release = this.deleteActivationReference(key, expected);
    const outcome = release.outcome ?? (release.released ? 'released' : 'absent');
    if (release.released) {
      const attempt = {lifetime: lifetime!, identity: context.identity, name: context.name ?? element?.metadata.name ?? key};
      pending.set(key, attempt);
    }
    this.afterActivationReleased(key, release, context, expected);
    const attempt = pending.get(key);
    const eligible = outcome !== 'superseded' && attempt && (expected === undefined || attempt.lifetime === expected);
    if (!eligible) {
      const result = this.memberReleaseResult(key, outcome);
      return finish ? result : Promise.resolve(result);
    }
    element ??= this.cachedActivationElement(key);
    attempt.name = element?.metadata.name ?? attempt.name;
    return this.finishReleasedActivation(key, element, active, pending, attempt, finish);
  }

  private finishWithoutActivationSet(key: string, element: T | undefined, finish?: () => void,
    expected?: symbol): MemberReleaseResult | Promise<MemberReleaseResult> {
    element ??= this.cachedActivationElement(key);
    const eligible = expected === undefined && element;
    const result = this.memberReleaseResult(key, eligible ? 'released' : 'absent');
    if (finish) {
      if (eligible) finish();
      return result;
    }
    return Promise.resolve(eligible ? this.finishDeactivation(key, element) : undefined).then(() => result);
  }

  private finishReleasedActivation(key: string, element: T | undefined, active: ActivationSet,
    pending: Map<string, PendingDeactivationFinish>, attempt: PendingDeactivationFinish, finish?: () => void): MemberReleaseResult | Promise<MemberReleaseResult> {
    if (attempt.running) return finish ? {...this.memberReleaseResult(key, 'released'), identity: attempt.identity} : attempt.running;
    const isCurrent = () => pending.get(key) === attempt && active.lifetimeOf(key) === undefined;
    const complete = () => {
      let outcome: ActivationReleaseOutcome = 'released';
      if (!isCurrent()) outcome = active.has(key) ? 'superseded' : 'absent';
      const result = {...this.memberReleaseResult(key, outcome), identity: attempt.identity};
      if (pending.get(key) === attempt) pending.delete(key);
      return result;
    };
    if (finish) {
      if (isCurrent()) finish();
      return complete();
    }
    // Start cleanup without an added microtask. Finishers check again after any deferred work.
    const running = Promise.resolve(this.finishDeactivation(key, element, isCurrent)).then(complete);
    attempt.running = running;
    return running.finally(() => { if (attempt.running === running) attempt.running = undefined; });
  }

  private memberReleaseResult(key: string, outcome: ActivationReleaseOutcome): MemberReleaseResult {
    const action = outcome === 'released' ? 'Deactivated' : 'No active';
    const message = outcome === 'superseded'
      ? `${this.elementType} '${key}' left active: re-activated after this ensemble published it`
      : `${action} ${this.elementType} reference: ${JSON.stringify(key)}`;
    return {outcome, success: outcome === 'released', message,
      ...(outcome === 'superseded' ? {notices: [message]} : {})};
  }

  /** Publish and attribute ownership synchronously, before any post-publication hook can throw. */
  protected publishActivation(key: string, onPublished?: (publication: ActivationPublication) => void): ActivationPublication | undefined {
    const setKey = this.activationSetKey;
    if (setKey === undefined) return;
    const active = this.resolveActivationSet(setKey);
    const previous = active.lifetimeOf(key);
    active.add(key);
    this.pendingDeactivationFinishes.get(active)?.delete(key);
    const publication = {introduced: previous === undefined, previous, lifetime: active.lifetimeOf(key)!};
    onPublished?.(publication);
    return publication;
  }

  private cachedActivationElement(key: string): T | undefined {
    return this.getCachedElementsForCurrentNamespace().find(item => this.activationKeyOf(item) === key);
  }

  protected finishDeactivation(key: string, element: T | undefined = this.cachedActivationElement(key), isCurrent: () => boolean = () => true): void | Promise<void> {
    if (isCurrent()) return this.finishElementDeactivation(key, element, isCurrent);
  }

  protected finishElementDeactivation(key: string, element?: T, isCurrent: () => boolean = () => true): void | Promise<void> {
    if (!isCurrent()) return;
    const finished = this.deactivateElement(element);
    const after = () => { if (isCurrent()) this.afterElementDeactivated(key, element); };
    if (finished) return finished.then(after);
    after();
  }

  protected deactivateElement(element?: T): void | Promise<void> { return element?.deactivate?.(); }
  protected afterElementDeactivated(_key: string, _element?: T): void { /* Type-specific effects. */ }

  /** Release only an exact live key; recovery must never read its definition. */
  releaseActivationReference(key: string): { released: boolean; outcome?: ActivationReleaseOutcome; identity?: PersistedActivationIdentity; message?: string } {
    const context = this.beforeActivationRelease(key);
    const result = this.deleteActivationReference(key);
    return this.afterActivationReleased(key, result, context);
  }

  protected beforeActivationRelease(_key: string): ActivationReleaseContext { return {}; }
  protected afterActivationReleased(_key: string, result: ReturnType<BaseElementManager<T>['releaseActivationReference']>,
    _context: ActivationReleaseContext, _expected?: symbol): ReturnType<BaseElementManager<T>['releaseActivationReference']> {
    return result;
  }

  private deleteActivationReference(key: string, expected?: symbol): {released: boolean; outcome: ActivationReleaseOutcome} {
    const setKey = this.activationSetKey;
    if (setKey === undefined) return {released: false, outcome: 'absent'};
    const active = this.resolveActivationSet(setKey);
    let outcome: ActivationReleaseOutcome;
    if (expected === undefined) outcome = active.delete(key) ? 'released' : 'absent';
    else outcome = active.deleteIfCurrent(key, expected);
    return {released: outcome === 'released', outcome};
  }

  beginActivationDeletion(locator: string): PendingActivationDeletion | undefined {
    const setKey = this.activationSetKey;
    if (!setKey) return undefined;
    return this.pendingActivationDeletions.begin(this.resolveActivationSet(setKey), locator);
  }

  hasPendingActivationDeletions(sessionId: string): boolean {
    const setKey = this.activationSetKey;
    if (!setKey) return false;
    const active = this.activationRegistry?.get(sessionId)?.[setKey];
    return active !== undefined && this.pendingActivationDeletions.hasPendingDeletions(active);
  }

  recordPendingActivation(
    target: ResolvedActivationTarget, record?: PersistedActivation,
    scope?: { sessionId?: string; liveKey?: string },
  ): void {
    const setKey = this.activationSetKey;
    if (!setKey) return;
    const locator = resolvedActivationLocator(target);
    const active = scope?.sessionId === undefined
      ? this.resolveActivationSet(setKey)
      : this.activationRegistry?.get(scope.sessionId)?.[setKey];
    if (locator && active) this.pendingActivationDeletions.register(
      active, locator, scope?.liveKey ?? this.deletedActivationKey(locator, target.metadata.name), record,
    );
  }

  protected deletedActivationKey(_locator: string, name: string): string {
    return name;
  }

  /** Capture the caller's live entry at commit; clear only that lifetime. */
  prepareDeletedActivation(locator: string, name: string): (() => boolean) | undefined {
    const setKey = this.activationSetKey;
    if (!setKey) return undefined;
    const active = this.resolveActivationSet(setKey);
    const key = this.deletedActivationKey(locator, name);
    const clear = active.captureDeletion(key);
    const pending = this.pendingDeactivationFinishes.get(active)?.get(key);
    return () => {
      if (!clear()) return false;
      if (this.pendingDeactivationFinishes.get(active)?.get(key) === pending) this.pendingDeactivationFinishes.get(active)?.delete(key);
      return true;
    };
  }

  // ============================================
  // PATH UTILITIES (stay on base class — consumed by host interfaces)
  // ============================================

  /**
   * Resolves a file path to its absolute form for cache consistency.
   * Ensures consistent path handling across relative/absolute paths.
   */
  protected resolveAbsolutePath(filePath: string): string {
    return path.isAbsolute(filePath)
      ? path.normalize(filePath)
      : path.normalize(path.join(this.elementDir, filePath));
  }

  /**
   * Normalize and sanitize a reference and validate its syntax without touching storage: the
   * part of the policy a caller can get wrong (empty, absolute, traversal, containment, filename).
   * Public entry points run it on caller input so the validator's own error surfaces directly.
   */
  protected normalizeReference(filePath: string): { relativePath: string; absolutePath: string } {
    // In database mode, the "path" is a UUID — skip filesystem normalization
    // and validation. The UUID is used directly as the key for readContent().
    if (isWritableStorageLayer(this.storageLayer)) {
      return { relativePath: filePath, absolutePath: filePath };
    }

    if (!filePath || filePath.trim().length === 0 || filePath === '.' || filePath === path.sep) {
      throw new ValidationError(`Invalid ${this.getElementLabel()} path: empty path is not allowed`);
    }

    if (path.isAbsolute(filePath)) {
      throw new ValidationError(`Absolute ${this.getElementLabel()} paths are not allowed`);
    }

    try {
      assertUnsanitizedReference(filePath);
    } catch (error) {
      throw this.pathRejection(error);
    }
    const normalizedRelative = path.normalize(filePath);
    const absolutePath = path.join(this.elementDir, normalizedRelative);
    try {
      PathValidator.validateElementReference(absolutePath, this.elementDir);
    } catch (error) {
      throw this.pathRejection(error);
    }
    return { relativePath: storageReferenceFromPath(normalizedRelative), absolutePath };
  }

  /**
   * The full storage policy: reference syntax plus the stored target (a symlink must stay inside
   * the element directory). The loader, the persister and the file scan apply the same policy.
   */
  protected async normalizeAndValidatePath(filePath: string): Promise<{ relativePath: string; absolutePath: string }> {
    const paths = this.normalizeReference(filePath);
    if (!isWritableStorageLayer(this.storageLayer)) await this.validateStoragePath(paths.absolutePath, filePath);
    return paths;
  }

  private async validateStoragePath(absolutePath: string, filePath: string): Promise<void> {
    try {
      await PathValidator.validateElementPathOnly(absolutePath, this.elementDir);
    } catch (error) {
      throw callerReadFailure(this.pathRejection(error), filePath);
    }
  }

  /**
   * The caller-syntax check for a reference that is about to be used as a path: the type's own
   * path policy, refused before any read. Subclasses with their own policy override it.
   */
  protected validateCallerReference(reference: string): Promise<void> {
    this.normalizeReference(reference);
    return Promise.resolve();
  }

  /**
   * The one caller-text classifier, on both backends and at every caller entry (findByName, load,
   * exists, delete). Text in the storage layer's own canonical reference form (a typed relative
   * filename on the file backend, a row id on the database) is a reference; one with a separator
   * still meets the type's path policy. Other path-shaped text (a separator, or path syntax: a '..'
   * segment, an absolute path, a drive letter, percent-encoding, NUL) is a name-only lookup that
   * selects by exact or case-folded name, never by slug, and is never turned into a filename. Path
   * syntax that no stored name holds meets the type's own path policy (its own message) and is
   * otherwise refused. Everything else is a name.
   */
  protected async classifyCallerText(text: string): Promise<CallerTextKind> {
    const extension = this.getFileExtension();
    const shaped = PathValidator.isPathShaped(text);
    if (this.storageLayer.isExactStorageReference(text, extension)) {
      if (shaped) await this.applyPathPolicy(text, extension);
      return 'reference';
    }
    if (PathValidator.isPathSyntax(text, extension)) {
      const held = await this.storedNameHolds(text).catch(error => {
        // Discovery may have found this exact reference while reporting its rejected content.
        if (error instanceof ElementReadError && error.kind !== 'absent'
          && this.storageLayer.isExactStorageReference(text, extension)) return false;
        throw error;
      });
      // The evidence read indexed the layer, so it is asked again: text it holds ('save-50%25.md') is
      // a reference on the first call, whether or not anything had filled the index before. It leaves
      // by the warm branch's own exit, path policy included.
      if (this.storageLayer.isExactStorageReference(text, extension)) {
        if (shaped) await this.applyPathPolicy(text, extension);
        return 'reference';
      }
      if (!held) {
        await this.applyPathPolicy(text, extension);
        throw new ValidationError(`Invalid ${this.getElementLabel()} reference: elements are addressed by name or storage reference, not by path`);
      }
    }
    return shaped ? 'name-only' : 'name';
  }

  /**
   * Whether a stored name certifies this exact or case-folded text. Only a certified absence is
   * "no"; an indeterminate or unreadable index propagates, so a stored name is never refused as a
   * path merely because the evidence was incomplete.
   */
  private async storedNameHolds(text: string): Promise<boolean> {
    return await nameTakenBy(this.nameEvidence, text) !== undefined;
  }

  /** Path-shaped text meets the type's own path policy first, so its refusal carries the type's message. */
  private async applyPathPolicy(text: string, extension: string): Promise<void> {
    try {
      await this.validateCallerReference(text.endsWith(extension) ? text : `${text}${extension}`);
    } catch (error) {
      if (error instanceof ValidationError) throw error;
    }
  }

  protected pathRejection(error: unknown): unknown {
    // Storage state is not a caller syntax refusal. Preserve its original code and cause.
    if (typeof (error as NodeJS.ErrnoException | null)?.code === 'string') return error;
    return new ValidationError(`Invalid ${this.getElementLabel()} path: ${error instanceof Error ? error.message : 'Invalid path'}`);
  }

  /**
   * Extract the element name from a relative file path.
   * Strips directory prefix and file extension (e.g., "my-skill.md" → "my-skill").
   * In database mode, the relativePath may already be a UUID — returned as-is.
   */
  protected extractNameFromPath(relativePath: string): string {
    return path.basename(relativePath, this.getFileExtension());
  }

  // ============================================
  // FILENAME NORMALIZATION METHODS
  // ============================================

  /**
   * Normalize a name to kebab-case for consistent filename formatting.
   *
   * Transformations applied (in order):
   * 1. Insert hyphens between camelCase boundaries (MyName -> My-Name)
   * 2. Replace spaces and underscores with hyphens
   * 3. Convert to lowercase
   * 4. Strip invalid characters (keep only a-z, 0-9, -)
   * 5. Collapse multiple consecutive hyphens
   * 6. Trim leading/trailing hyphens
   *
   * @example
   * normalizeFilename("CRUDV-Agent-Delta") // "crudv-agent-delta"
   * normalizeFilename("Creative Writer")   // "creative-writer"
   * normalizeFilename("CamelCaseName")     // "camel-case-name"
   * normalizeFilename("my_skill_name")     // "my-skill-name"
   * normalizeFilename("Special@Chars!")    // "special-chars"
   * normalizeFilename("--leading-and-trailing--") // "leading-and-trailing"
   */
  protected normalizeFilename(name: string): string {
    return normalizeElementFilename(name);
  }

  /**
   * Get the standardized filename for an element.
   *
   * Normalizes the element name and appends the file extension.
   *
   * @example
   * getElementFilename("Code Review")         // → "code-review.md"
   * getElementFilename("Debug Detective")     // → "debug-detective.md"
   * getElementFilename("BugReport")           // → "bug-report.md"
   */
  protected getElementFilename(name: string): string {
    const normalizedName = this.normalizeFilename(name);
    const extension = this.getFileExtension();
    return `${normalizedName}${extension}`;
  }

  // ============================================
  // METADATA MIGRATION / CONTENT PARSING
  // ============================================

  /** Read-only compatibility view. Authored definitions do not pass through this hook. */
  protected parseStoredContent(source: string): { data: Record<string, unknown>; content: string } {
    return this.parseContent(source);
  }

  /**
   * Parse raw file content into structured data + body content.
   *
   * Default: SecureYamlParser.safeMatter() for markdown with YAML frontmatter.
   * Subclasses override for different formats (e.g., MemoryManager for pure YAML).
   */
  protected parseContent(content: string, _observe?: ReaderObserver): { data: Record<string, unknown>; content: string } {
    const contentContext = ELEMENT_TYPE_TO_CONTEXT[this.elementType];
    const parsed = SecureYamlParser.safeMatter(content, undefined, { contentContext });
    return { data: parsed.data as Record<string, unknown>, content: parsed.content };
  }

  /**
   * Issue #695: Pre-fill missing metadata fields with sensible defaults
   * before parseMetadata() runs. Mutates `data` in place.
   */
  protected migrateMetadataDefaults(data: Record<string, unknown>, filePath: string): void {
    const migrated: string[] = [];

    if (!data.type) {
      data.type = this.elementType;
      migrated.push('type');
    }

    if (!data.name) {
      const basename = path.basename(filePath, this.getFileExtension());
      data.name = basename;
      migrated.push('name');
    }

    if (!data.version) {
      data.version = '1.0.0';
      migrated.push('version');
    }

    if (!data.author) {
      data.author = 'unknown';
      migrated.push('author');
    }

    if (migrated.length > 0) {
      logger.warn(
        `[TolerantReader] ${this.getElementLabelCapitalized()} "${filePath}": ` +
        `defaulted missing fields: ${migrated.join(', ')}`
      );
    }
  }

  // ============================================
  // ELEMENT LABEL HELPERS
  // ============================================

  /**
   * Returns the singular human-readable label for this element type (e.g., "skill", "persona").
   * Must return the singular form — not the plural ElementType value.
   */
  protected abstract getElementLabel(): string;

  /**
   * Returns a capitalized version of the element label.
   */
  protected getElementLabelCapitalized(): string {
    const label = this.getElementLabel();
    return label.charAt(0).toUpperCase() + label.slice(1);
  }

  // ============================================
  // DISPOSE
  // ============================================

  public async dispose(): Promise<void> {
    this._cache.dispose();
    this._events.dispose();
    this.storageLayer.clear();
    await this.storageLayer.dispose?.();
    logger.debug(`${this.getElementLabelCapitalized()}Manager disposed and caches cleared`);
  }

  // ============================================
  // DEPRECATED HELPERS
  // ============================================

  /**
   * @deprecated Use ElementValidator via ValidationRegistry instead.
   * Will be removed in next major version.
   */
  async validateMetadata(metadata: any, _strict?: boolean): Promise<import('../../utils/validation/FieldValidator.js').ValidationError[]> {
    const result = await this.validator.validateMetadata(metadata);
    return result.errors.map(e => ({ field: 'general', message: e }));
  }

  // ============================================
  // ABSTRACT METHODS - Subclasses must implement
  // ============================================

  /**
   * Parse and validate metadata from frontmatter.
   * Subclasses implement element-specific validation logic.
   */
  protected abstract parseMetadata(data: any): Promise<T['metadata']>;

  protected parseStoredMetadata(data: Record<string, unknown>, _trial?: boolean): Promise<T['metadata']> {
    return this.parseMetadata(data);
  }

  /**
   * Create an element instance from metadata and content.
   * Subclasses implement element-specific construction.
   */
  protected abstract createElement(metadata: T['metadata'], content: string, options?: { quietMemory?: boolean; trial?: boolean }): T;

  /**
   * Serialize an element to file content.
   * Subclasses can customize serialization format.
   */
  protected abstract serializeElement(element: T): Promise<string>;

  /**
   * Get the file extension for this element type.
   * Most elements use .md, but subclasses can override.
   */
  abstract getFileExtension(): string;

  /**
   * Import an element from external format.
   * Subclasses implement format-specific import logic.
   */
  abstract importElement(data: string, format?: 'json' | 'yaml' | 'markdown'): Promise<T>;

  /**
   * Export an element to external format.
   * Subclasses implement format-specific export logic.
   */
  abstract exportElement(element: T, format?: 'json' | 'yaml' | 'markdown'): Promise<string>;

  /** Read stored bytes by the identity already attached to this element; never select again by name. */
  async readDefinitionContent(element: T): Promise<string> {
    const reference = this.storageReferenceOf(element);
    return this.classifiedRead(reference, () => this.storageLayer.readContent(reference));
  }

  /**
   * The storage reference the cache attached when this element was resolved: a relative path on
   * the file backend (date folders included), a row id on the database. The one identity
   * extraction for deletion; an element without one cannot be addressed.
   */
  storageReferenceOf(element: T): string {
    // The cache attaches the full relative reference; a basename would mis-address a date-folder memory.
    const reference = (element as T & { filePath?: string }).filePath;
    if (!reference) throw new ElementUnreadableError('Resolved element has no storage identity');
    return reference;
  }
}
