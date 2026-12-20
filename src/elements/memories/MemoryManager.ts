import { admitRead, checkSerialized, checkDefinition, checkMemory } from '../base/definitionAdmission.js';
import { MemoryDefinitionReader } from './MemoryDefinitionReader.js';
import { ElementRequestValidationError } from '../../services/validation/ElementRequestValidationError.js';
import { notifyElementPublished } from '../base/notifyElementPublished.js';
import type { DefinitionSourceFrame } from '../base/ElementPersister.js';
import { storageReferenceFromPath } from '../../storage/StorageReference.js';
/**
 * MemoryManager - Implementation of IElementManager for Memory elements
 * Handles CRUD operations and lifecycle management for memories implementing IElement
 * 
 * FIXES IMPLEMENTED:
 * 1. CRITICAL: Fixed race conditions in file operations by using FileLockManager for atomic reads/writes
 * 2. HIGH: Fixed unvalidated YAML parsing vulnerability by using SecureYamlParser
 * 3. MEDIUM: All user inputs are now validated and sanitized
 * 4. MEDIUM: Audit logging added for security operations
 * 5. MEDIUM: Path validation prevents directory traversal attacks
 */

import { visitSequentially } from '../../utils/visitSequentially.js';
import type { DeletionReport, ElementDeletionTarget } from '../base/ElementDeletion.js';
import type { CachePublicationLease } from '../base/ElementCache.js';
import { assertHydratedMemoryReadFidelity } from '../../storage/MemoryHydrationReadFidelity.js';
import { matchesPortfolioName } from '../../utils/portfolioName.js';
import type { MemoryEntry, MemoryMetadata, MemoryAppendSnapshot } from './Memory.js';
import { Memory } from './Memory.js';
import type { MemoryHeadUpdateAdapter, MemoryUpdateCandidate, PendingMemoryUpdate } from '../../storage/MemoryHeadUpdateAdapter.js';
import type { ElementValidationResult } from '../../types/elements/IElement.js';
import { ElementType } from '../../portfolio/types.js';
import { toSingularLabel } from '../../utils/elementTypeNormalization.js';
import { BaseElementManager, type DefinitionIntent, type MemberActivationFence, type ActivationPublication, type ElementManagerDeps, type ElementUpdateTarget } from '../base/BaseElementManager.js';
import {
  STORAGE_LAYER_CONFIG
} from '../../config/performance-constants.js';
import { isWritableStorageLayer, type ElementSaveOptions, type SaveAttemptWitness, type StorageCollectionOptions, type UnindexedEntry } from '../../storage/IStorageLayer.js';
import { ELEMENT_FILE_EXTENSIONS, acceptedExtensions, canonicalElementName } from '../../storage/ElementNameKeys.js';
import { markContentRejection } from '../../security/contentRejection.js';
import { callerNamesOf, certifyNamedCandidate } from '../base/ElementNameEvidence.js';
import { PackageResourceLocator } from '../../paths/PackageResourceLocator.js';

const _packageLocator = new PackageResourceLocator();
// DatabaseMemoryStorageLayer is loaded dynamically via the DI-injected
// createDatabaseStorageLayer factory. Type reference retained for the
// override's return-type annotation if needed in future.
import { isAbsentPathError } from '../../services/FileOperationsService.js';
import { sanitizeStorageError } from '../../storage/StorageScanError.js';
import { collectionReportNotice, collectionSurvivors, requireCompleteCollection, type CollectionReport } from '../base/CollectionReport.js';
import { ElementIndeterminateError, ElementMissingError, ElementReadError, callerReadFailure, elementReadFailure, isRejectedDefinition } from '../base/ElementReadError.js';
import { ValidationError } from '../../security/errors.js';
import { BoundedDiagnosticMap } from '../../utils/BoundedDiagnosticMap.js';
import type { ElementIndexEntry } from '../../storage/types.js';
import { LRUCache } from '../../cache/LRUCache.js';
import { SecurityMonitor, type SecurityEvent } from '../../security/securityMonitor.js';
import { logger } from '../../utils/logger.js';
import { SecureYamlParser, hasFrontmatterFraming, matchFrontmatterFrame } from '../../security/secureYamlParser.js';
import { MEMORY_CONSTANTS, MEMORY_SECURITY_EVENTS, SEED_MEMORY_FILENAME } from './constants.js';
import { prepareStoredMemory } from './storedMemoryValues.js';
import { dropMemoryRequestKeys, memoryRequestPatch, overlayMemoryRequest, applyMemoryValues, assertMemoryValues, checkMemoryMirrors, correctStoredMemory, memoryMirrorsForWrite } from './memoryValues.js';
import { validateMemoryControlFields } from './memoryYamlValidation.js';
import { MemoryType } from './types.js';
import type { SerializationService } from '../../services/SerializationService.js';
import type { MetadataService } from '../../services/MetadataService.js';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as crypto from 'node:crypto';
import { MemoryDrainRefusedError, MemoryWriteOutcomeError, type MemoryWriteOutcome } from '../../lifecycle/MemoryUpgradeLifecycle.js';
import { ElementMessages } from '../../utils/elementMessages.js';
import { getGatekeeperAuthoringErrors } from '../../handlers/mcp-aql/policies/ElementPolicies.js';

// Issue #83: Centralized active element limits (configurable via env vars)
import { getActiveElementLimitConfig } from '../../config/active-element-limits.js';


/** A read failure that proves the definition is absent (nothing to back up or repair). */
function isProvenAbsence(error: unknown): boolean {
  return error instanceof ElementMissingError;
}

/**
 * Issue #39: Check if a memory name contains backup patterns (corrupted name)
 * This can happen when backup file metadata leaks into the canonical file
 *
 * Pattern: name.backup-YYYY-MM-DD-HH-mm-ss-SSS or name.backup-...-vN
 *
 * @param name - The memory name to check
 * @returns true if the name contains backup patterns indicating corruption
 */
function isCorruptedBackupName(name: string): boolean {
  // Check for .backup- timestamp pattern in the name
  return /\.backup-\d{4}-\d{2}-\d{2}/.test(name);
}

/**
 * Issue #39: Extract the original name from a corrupted backup name
 *
 * Examples:
 * - "dollhousemcp-baseline-knowledge.backup-2025-11-14-22-40-57-303"
 *   -> "dollhousemcp-baseline-knowledge"
 * - "my-memory.backup-2025-01-01-00-00-00-000-v2"
 *   -> "my-memory"
 *
 * @param corruptedName - The corrupted name containing backup pattern
 * @returns The original name with backup suffix removed
 */
function extractOriginalName(corruptedName: string): string {
  // Remove .backup-YYYY-MM-DD-HH-mm-ss-SSS and any -vN suffix
  return corruptedName.replace(/\.backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-\d{3}(-v\d+)?$/, '');
}

function legacySaveName(name: string): string | undefined {
  return isCorruptedBackupName(name) ? extractOriginalName(name) : undefined;
}

export function authoredMemoryName(raw: string): string {
  let name = canonicalElementName(raw);
  for (let repaired = legacySaveName(name); repaired !== undefined && repaired !== name; repaired = legacySaveName(name)) {
    name = canonicalElementName(repaired);
  }
  if (!name) {
    const message = 'Memory name cannot be empty after normalization.';
    throw new ElementRequestValidationError([message], [{path: 'name', message}]);
  }
  return name;
}

export interface MemoryPreview {
  attempt?: SaveAttemptWitness;
  admitted?: (content: string) => void;
}

// Internal interface for parsed YAML structure
interface ParsedMemoryData {
  data: Record<string, any>;
  content: string;
}

interface BackupCleanupResult {
  scanned: number;
  deleted: number;
  errors: number;
  deletedFiles: string[];
  keptFiles: string[];
  errorDetails: Array<{ file: string; error: string }>;
}

type GuardedMemoryRead = Readonly<{memory: Memory; content: string; locator: string; definition?: ParsedMemoryData}>;
type MemoryFormat = 'json' | 'yaml' | 'markdown';
type MemoryWritePhase = 'not-started' | 'started' | 'known-committed';
interface MemoryWriteAttempt {
  allocation?: {failed: boolean};
  phase: MemoryWritePhase;
  saveAttempt?: SaveAttemptWitness;
}

export class MemoryManager extends BaseElementManager<Memory> {
  /**
   * Phase 4.5 follow-up: `memoriesDir` is a delegated getter to
   * `this.elementDir` (the dynamic getter on BaseElementManager added
   * for per-user filesystem isolation). Capturing this once at
   * construction time was the original intent — but now the underlying
   * `elementDir` resolves per-call to the current session's per-user
   * dir, so this getter must re-resolve too. Otherwise the captured
   * value is the flat root (no session active at root-container
   * construction) while every other consumer of `elementDir` sees the
   * per-user dir, splitting reads from writes across two filesystem
   * subtrees.
   */
  private get memoriesDir(): string {
    return this.elementDir;
  }
  // Phase 2: Bounded content hash index replaces unbounded Map
  private readonly contentHashIndex = new LRUCache<string>({
    name: 'memory:contentHash',
    maxSize: 5000,
    maxMemoryMB: 5,
    ttlMs: 0,
  });
  private readonly contentHashByPath = new LRUCache<string>({
    name: 'memory:contentHashReverse',
    maxSize: 5000,
    maxMemoryMB: 5,
    ttlMs: 0,
  });
  private readonly serializationService: SerializationService;
  private readonly reader: MemoryDefinitionReader;
  private readonly metadataService: MetadataService;
  /** Issue #1948: Retention policy service ref, passed to Memory instances at construction. */
  private _retentionPolicyService?: { shouldEnforceOnLoad(): boolean; isEnabled(): boolean };

  private readonly upgradeSaveOperations = new Set<Promise<void>>();
  private readonly upgradeLoadedSnapshots = new WeakMap<Memory, { path: string; sha256: string; owner: string; root: string }>();
  private readonly loadedMarkdownBodyIds = new WeakMap<Memory, string>();
  // Evidence never changes source/public serialization. Only console preparation
  // grants an override to its candidate and the private persistence copy.
  private readonly consoleRawNames = new WeakMap<Memory, string>();
  private readonly consoleSerializationNames = new WeakMap<Memory, string>();

  private readonly deferredGuardedPublications = new WeakSet<Memory>();
  private readonly memoryUpgrade?: import('../../lifecycle/MemoryUpgradeLifecycle.js').MemoryUpgradeLifecycle;

  constructor(deps: ElementManagerDeps, private readonly guardedUpdateAdapter?: MemoryHeadUpdateAdapter) {
    super(
      ElementType.MEMORY,
      deps.portfolioManager,
      deps.fileLockManager,
      {
        eventDispatcher: deps.eventDispatcher,
        fileWatchService: deps.fileWatchService,
        memoryBudget: deps.memoryBudget,
        backupService: deps.backupService,
        backupServiceProvider: deps.backupServiceProvider,
        contextTracker: deps.contextTracker,
        activationRegistry: deps.activationRegistry,
        storageLayerFactory: deps.storageLayerFactory,
        getCurrentUserId: deps.getCurrentUserId,
        publicElementDiscovery: deps.publicElementDiscovery,
      },
      deps.fileOperationsService,
      deps.validationRegistry,
    );
    // Phase 4.5 follow-up: `memoriesDir` is now a getter that delegates to
    // `this.elementDir`, so no construction-time capture is needed. See the
    // getter declaration above for the rationale.
    this.memoryUpgrade = deps.memoryUpgradeLifecycle;
    this.memoryUpgrade?.registerOwner(this);
    this.metadataService = deps.metadataService;
    this.reader = new MemoryDefinitionReader(deps, {
      manager: this, retention: () => this._retentionPolicyService, bodyIds: this.loadedMarkdownBodyIds,
    });
    this.serializationService = deps.serializationService;
    this._retentionPolicyService = deps.memoryRetentionPolicyService;
  }

  /** Issue #1948: Set retention policy service (called by Container after registration). */
  setRetentionPolicyService(service: { shouldEnforceOnLoad(): boolean; isEnabled(): boolean }): void {
    this._retentionPolicyService = service;
  }

  override activateForEnsemble(element: Memory, fence: MemberActivationFence) { return this.activateResolvedMemory(element, fence.assertCurrent, fence.onPublished); }

  protected override afterElementDeactivated(key: string, memory?: Memory): void {
    logger.info(`Memory deactivated: ${memory?.metadata.name ?? key}`);
  }

  /** Issue #1946: Per-session activation state via base class helper. */
  private getActivationSet(): Set<string> {
    return this.resolveActivationSet('memories');
  }

  // createStorageLayer() override REMOVED — the injected IStorageLayerFactory
  // handles memories (FileStorageLayerFactory creates MemoryStorageLayer;
  // DatabaseStorageLayerFactory creates DatabaseMemoryStorageLayer). The
  // factory receives memory-specific config (indexDebounceMs, fileFilter)
  // at construction time from DI.

  protected override getElementLabel(): string {
    return 'memory';
  }

  // Only generated memory destinations use the dated user backup policy.
  protected override async createBackupBeforeSave(target: string, allocation?: ElementSaveOptions['generatedMemoryAllocation']): Promise<void> {
    if (allocation) await this.moveToUserBackup(target);
  }
  protected override createBackupBeforeDelete(): Promise<boolean> { return Promise.resolve(false); }

  /**
   * Override clearCache to also clear memory-specific caches.
   * Phase 2: Removed unbounded memoryCache and dateFoldersCache.
   */
  override clearCache(): void {
    super.clearCache();
    this.contentHashIndex.clear();
    this.contentHashByPath.clear();
  }

  /**
   * Override dispose to flush MemoryStorageLayer _index.json and clear caches.
   * Prevents resource leaks and "Jest did not exit" warnings in tests.
   */
  override async dispose(): Promise<void> {
    if (this.hasRetainedMemoryWork()) throw new MemoryDrainRefusedError();
    this.memoryUpgrade?.releaseOwner(this);
    // Shared shutdown preserves pending index writes before releasing storage resources.
    await super.dispose();
    this.contentHashIndex.clear();
    this.contentHashByPath.clear();
  }

  /**
   * Resolve memory file path across different storage locations
   * Searches in this order: system/, adapters/, date folders, root (legacy)
   * Extracted method to reduce cognitive complexity (PR #7)
   * @private
   */
  private async resolveMemoryPath(filePath: string): Promise<string> {
    // Check if it's a relative path (no date folder)
    if (!filePath.includes(path.sep) || !/^\d{4}-\d{2}-\d{2}/.test(filePath)) {
      // Search in system/ folder first
      const systemPath = path.join(this.memoriesDir, 'system', filePath);
      if (await this.fileOperations.exists(systemPath)) {
        return systemPath;
      }

      // Then check adapters/ folder
      const adapterPath = path.join(this.memoriesDir, 'adapters', filePath);
      if (await this.fileOperations.exists(adapterPath)) {
        return adapterPath;
      }

      // Then search in date folders
      const dateFolders = await this.getDateFolders();
      for (const dateFolder of dateFolders) {
        const testPath = path.join(this.memoriesDir, dateFolder, filePath);
        if (await this.fileOperations.exists(testPath)) {
          return testPath;
        }
      }

      // Fall back to root directory for backward compatibility during transition
      return await this.validateAndResolvePath(filePath);
    } else {
      return await this.validateAndResolvePath(filePath);
    }
  }

  /**
   * Load a memory element by name or storage reference.
   *
   * A reference the storage layer has a record of is read exactly, so its failure surfaces as
   * that failure. Only a bare filename the layer has no record of is searched in system/,
   * adapters/ and the date folders. Entries and instructions are loaded via the afterLoad hook
   * from the parsed YAML stashed on the element during load.
   */
  override async load(filePath: string): Promise<Memory> {
    try {
      return await this.loadResolvedMemory(filePath);
    } catch (cause) {
      throw callerReadFailure(cause, filePath);
    }
  }

  /**
   * A stored reference the index or certification selected: read through the guarded snapshot in
   * guarded mode (as load() reads it), otherwise through the shared loader. Never re-classified.
   */
  protected override loadStoredReference(reference: string, options?: { optional?: boolean }): Promise<Memory> {
    // A stored reference is read exactly as given, in both modes; it is never re-resolved to
    // another folder (a root 'dup.yaml' is never read as 'system/dup.yaml').
    return this.guardedUpdateAdapter ? this.loadGuardedMemory(reference, 'stored') : super.loadStoredReference(reference, options);
  }

  /**
   * The memory type's places for a bare filename the index does not hold, in the memory search
   * order: system/, adapters/, the date folders (most recent first), then the root. The shared resolver
   * reads them only in its filename fallback, and accepts one only by its own name.
   */
  protected override async fallbackCandidates(filename: string): Promise<string[]> {
    if (isWritableStorageLayer(this.storageLayer) || filename.includes('/')) return [filename];
    const dated = (await this.getDateFolders()).map(folder => `${folder}/${filename}`);
    return [`system/${filename}`, `adapters/${filename}`, ...dated, filename];
  }

  private async loadResolvedMemory(filePath: string): Promise<Memory> {
    if (this.guardedUpdateAdapter) return this.loadGuardedMemory(filePath);
    // The shared caller-text classifier decides: a name loads by name; path syntax is refused there.
    if (await this.classifyCallerText(filePath) !== 'reference') return super.load(filePath);
    // In DB mode the reference is a row id — pass through as-is.
    if (isWritableStorageLayer(this.storageLayer)) return this.loadStoredReference(filePath);
    // A reference the layer has any record of (indexed, failed or awaiting a recheck) is read
    // exactly: 'notes.yaml' is the root file for load, as for findByStorageIdentity, exists and
    // delete, and a failed root surfaces as its failure. Only a cold index is filled first.
    let held = this.storageLayer.holdsReference(filePath);
    if (held === undefined) {
      await this.readCollectionEvicting();
      held = this.storageLayer.holdsReference(filePath);
    }
    if (held === undefined) {
      throw new ElementIndeterminateError('Element identity could not be determined', {
        failures: [{ reference: filePath, reason: 'The memory index could not be read' }],
      });
    }
    if (held) return this.loadStoredReference(filePath);
    // Only a bare filename the layer has no record of is searched in system/, adapters/ and the
    // date folders. MEMORY_LOAD_FAILED is emitted via the onLoadError hook (base class calls it
    // from its catch block). We do NOT wrap this in try/catch here — doing so
    // would double-emit alongside base's element:load:error event.
    // Entries/instructions are loaded in afterLoad() from the already-parsed YAML.
    const fullPath = await this.resolveMemoryPath(filePath);
    return this.loadStoredReference(storageReferenceFromPath(path.relative(this.memoriesDir, fullPath)));
  }

  /**
   * Emit MEMORY_LOAD_FAILED on non-ENOENT load failures. Called by the base
   * class's catch block once per distinct error (base already dedupes repeats),
   * so there is no risk of flooding the SecurityMonitor ring buffer.
   */
  protected override onLoadError(filePath: string, error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return; // Missing file — not an audit event
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_LOAD_FAILED,
      severity: 'MEDIUM',
      source: 'MemoryManager.onLoadError',
      details: `Failed to load memory from ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  /**
   * Parse raw file content for memory elements.
   *
   * Memories are pure YAML (no frontmatter delimiters), so they use
   * SerializationService.parseFrontmatter() which auto-detects the format
   * and applies JSON schema to preserve booleans (autoLoad) and numbers (priority).
   *
   * This is the INPUT counterpart to serializeElement() (OUTPUT).
   */
  protected override prepareStoredSource(content: string): string {
    return prepareStoredMemory(content);
  }

  protected override sourceDefinitionName(data: Record<string, unknown>): unknown {
    const metadata = data.metadata && typeof data.metadata === 'object' ? data.metadata as Record<string, unknown> : data;
    return metadata.name;
  }

  protected override storedRequestFields(fields: Record<string, unknown>): Record<string, unknown> {
    const stored = structuredClone(fields);
    correctStoredMemory(stored);
    return stored;
  }

  protected override validateSourceMetadata(raw: Record<string, unknown>, stored = false): void {
    if (stored) correctStoredMemory(raw);
    assertMemoryValues((raw.metadata ?? raw) as object);
    if (!validateMemoryControlFields(raw)) throw markContentRejection(new Error('Invalid memory source control fields'), 'metadata', {sourceReason: 'memory_controls'});
  }

  protected override definitionSourceFrame(content: string): DefinitionSourceFrame {
    return { metadata: hasFrontmatterFraming(content) ? matchFrontmatterFrame(content)?.frontmatter ?? '' : content,
      maxSourceLength: MEMORY_CONSTANTS.MAX_YAML_SIZE, maxMetadataLength: MEMORY_CONSTANTS.MAX_YAML_SIZE };
  }

  protected override parseStoredContent(source: string): ParsedMemoryData {
    return this.reader.parseStoredContent(source);
  }

  protected override parseContent(content: string): ParsedMemoryData {
    return this.reader.parseContent(content);
  }

  protected override migrateMetadataDefaults(data: Record<string, unknown>, filePath: string): void {
    this.reader.migrateMetadataDefaults(data, filePath);
  }

  protected override afterLoad(memory: Memory, reference: string, parsed?: ParsedMemoryData,
    options?: { suppressLoadPolicy?: boolean }): Promise<void> {
    return this.reader.afterLoad(memory, reference, parsed, options);
  }

  /**
   * Move existing memory file to user backup directory
   * Issue #49: Prevents duplicate files by backing up instead of versioning
   */
  private async moveToUserBackup(existingPath: string, preserve = false): Promise<string> {
    const date = new Date();
    const dateFolder = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const backupDir = path.join(this.memoriesDir, 'backups', 'user', dateFolder);
    await this.fileOperations.createDirectory(backupDir);

    const filename = path.basename(existingPath);
    const timestamp = date.toISOString().replaceAll(/[:.]/g, '-');
    const backupName = filename.replace('.yaml', `.backup-${timestamp}.yaml`);

    if (preserve) {
      const copy = await this.copySeedBackup(existingPath, backupDir, backupName);
      await this.pruneBackupsForMemory(backupDir, filename, copy);
      return storageReferenceFromPath(path.relative(this.memoriesDir, path.join(backupDir, copy)));
    }
    await this.fileOperations.renameFile(existingPath, path.join(backupDir, backupName));
    logger.info(`[MemoryManager] Issue #49: Moved existing file to backup: ${backupName}`);

    // Issue #654: Prune excess backups for this memory in this date folder
    await this.pruneBackupsForMemory(backupDir, filename);
    return storageReferenceFromPath(path.relative(this.memoriesDir, path.join(backupDir, backupName)));
  }

  private async copySeedBackup(source: string, directory: string, name: string): Promise<string> {
    let candidate = name;
    for (;;) {
      const destination = path.join(directory, candidate);
      try {
        await this.fileOperations.copyFile(source, destination, { exclusive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const { name: stem, ext } = path.parse(name);
        candidate = `${stem}-${crypto.randomUUID()}${ext}`;
        continue;
      }
      await this.verifySeedBackup(source, destination);
      return candidate;
    }
  }

  private async verifySeedBackup(source: string, destination: string): Promise<void> {
    try {
      const original = await fs.readFile(source);
      const copy = await fs.readFile(destination);
      if (!original.equals(copy)) throw new Error('Seed backup verification failed');
    } catch (error) {
      await this.fileOperations.deleteFile(destination).catch(cleanupError => {
        logger.warn('Failed to remove unverified seed backup', {destination, cleanupError});
      });
      throw error;
    }
  }

  /**
   * Prune excess backups for a specific memory in a date folder.
   * Keeps only the N most recent backups (by timestamp in filename).
   * Issue #654: Prevents unbounded backup growth (was 197k+ files).
   */
  private async pruneBackupsForMemory(backupDir: string, memoryFilename: string, protectedName?: string): Promise<void> {
    const maxBackups = Math.max(0, STORAGE_LAYER_CONFIG.MAX_BACKUPS_PER_MEMORY - (protectedName ? 1 : 0));
    const baseName = memoryFilename.replace('.yaml', '');

    try {
      const allFiles = await this.fileOperations.listDirectory(backupDir);
      // Find all backups for this specific memory
      const memoryBackups = allFiles
        .filter(f => f !== protectedName && f.startsWith(`${baseName}.backup-`) && f.endsWith('.yaml'))
        .sort((a, b) => a.localeCompare(b)); // Lexicographic sort = chronological for ISO timestamps

      if (memoryBackups.length <= maxBackups) return;

      // Delete oldest backups (keep the last N)
      const toDelete = memoryBackups.slice(0, memoryBackups.length - maxBackups);
      await visitSequentially(toDelete.values(), async (file) => {
        try {
          await this.fileOperations.deleteFile(
            path.join(backupDir, file),
            ElementType.MEMORY,
            { source: 'MemoryManager.pruneBackupsForMemory' }
          );
        } catch (error) {
          logger.debug(`[MemoryManager] Failed to prune backup ${file}:`, error);
        }
      });

      if (toDelete.length > 0) {
        logger.info(`[MemoryManager] Issue #654: Pruned ${toDelete.length} excess backups for ${baseName} (kept ${maxBackups})`);
      }
    } catch (error) {
      // Non-fatal — backup pruning is best-effort
      logger.debug(`[MemoryManager] Backup pruning failed for ${backupDir}:`, error);
    }
  }

  /**
   * Generate path for memory storage based on memory type
   * Routes memories to appropriate folders:
   * - SYSTEM: system/
   * - ADAPTER: adapters/
   * - USER: YYYY-MM-DD/ (date-based folders)
   * @param element Memory element to save
   * @param memoryType Type of memory (defaults to USER)
   * @returns Full path to memory file
   */
  private generateMemoryPath(element: Memory, memoryType?: MemoryType): string {
    const type = memoryType || MemoryType.USER;
    let targetDir: string;

    // Route to appropriate folder based on memory type
    switch (type) {
      case MemoryType.SYSTEM:
        targetDir = path.join(this.memoriesDir, 'system');
        break;
      case MemoryType.ADAPTER:
        targetDir = path.join(this.memoriesDir, 'adapters');
        break;
      case MemoryType.USER:
      default: {
        // User memories go in date-based folders (existing behavior)
        const date = new Date();
        const dateFolder = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        targetDir = path.join(this.memoriesDir, dateFolder);
        break;
      }
    }

    return path.join(targetDir, `${this.normalizeFilename(element.metadata.name || 'memory')}.yaml`);
  }

  /**
   * Determine memory type from file path
   * @param filePath Relative path within memories directory
   * @returns Memory type based on path
   */
  private getMemoryTypeFromPath(filePath: string): MemoryType {
    if (filePath.startsWith('system/') || filePath.startsWith('system\\')) {
      return MemoryType.SYSTEM;
    }
    if (filePath.startsWith('adapters/') || filePath.startsWith('adapters\\')) {
      return MemoryType.ADAPTER;
    }
    return MemoryType.USER;
  }

  /**
   * Ensure all required folder structure exists
   * Creates system/, backups/system/, backups/user/, adapters/ folders
   */
  private async ensureFolderStructure(): Promise<void> {
    const folders = [
      path.join(this.memoriesDir, 'system'),
      path.join(this.memoriesDir, 'backups', 'system'),
      path.join(this.memoriesDir, 'backups', 'user'),
      path.join(this.memoriesDir, 'adapters')
    ];

    await visitSequentially(folders.values(), async (folder) => {
      await this.fileOperations.createDirectory(folder);
    });
  }

  /**
   * Calculate SHA-256 hash of memory content for deduplication
   * Implements Issue #994 - Content-based deduplication
   */
  private calculateContentHash(element: Memory): string {
    const content = JSON.stringify({
      metadata: element.metadata,
      entries: JSON.parse(element.serialize()).entries
    });
    return crypto.createHash('sha256').update(content).digest('hex');
  }

  private memoryHashKey(rawKey: string): string {
    return `${this.getCacheNamespace()}:${rawKey}`;
  }

  /**
   * Get all date folders in memories directory.
   * Phase 2: Removed local cache — MemoryStorageLayer scan cooldown handles the hot path.
   * This method is now only used by resolveMemoryPath() as a fallback.
   * @returns Array of date folder names
   */
  private async getDateFolders(): Promise<string[]> {
    try {
      const entries = await this.fileOperations.listDirectory(this.memoriesDir);
      return entries
        .filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name))
        .sort((a, b) => a.localeCompare(b))
        .reverse(); // Most recent first
    } catch (error) {
      if (isAbsentPathError(error)) {
        return [];
      }
      throw sanitizeStorageError(error, this.memoriesDir, this.memoriesDir, 'memories directory');
    }
  }

  /**
   * Save a memory to file
   * SECURITY FIX #1: Uses FileLockManager.atomicWriteFile() for atomic operations
   * @param element Memory element to save
   * @param filePath Optional custom file path, defaults to type-based path
   * @returns Promise that resolves when save is complete
   * @throws {Error} When memory validation fails before saving
   * @throws {Error} When path validation fails or file system errors occur
   * @throws {Error} When atomic write operation fails
   */
  protected override supportsSourcePublication(): boolean { return !this.isGuardedHeadUpdateEnabled(); }

  protected override async saveDefinitionSource(element: Memory, filePath: string, content: string,
    options?: ElementSaveOptions): Promise<string> {
    if (this.guardedUpdateAdapter) throw new Error('Raw memory definition writes require ordinary storage');
    let locator = '';
    const source = { content, publish: async (resolvedPath: string, attemptOptions?: ElementSaveOptions) => {
      locator = await super.saveDefinitionSource(element, resolvedPath, content, attemptOptions);
    } };
    const operation = this.saveAfterUpgradePreflight(element, filePath, options, false, undefined, source);
    this.upgradeSaveOperations.add(operation);
    try { await operation; return locator; }
    finally { this.upgradeSaveOperations.delete(operation); }
  }

  override save(element: Memory, filePath?: string, options?: ElementSaveOptions): Promise<void> {
    if (!this.memoryUpgrade) return this.saveMemoryKnown(element, filePath, options);
    const operation = this.saveAfterUpgradePreflight(element, filePath, options);
    this.upgradeSaveOperations.add(operation);
    void operation.then(() => this.upgradeSaveOperations.delete(operation), () => this.upgradeSaveOperations.delete(operation));
    return operation;
  }

  /** Persist a quiet, not-yet-acknowledged append without accepting a proven prewrite refusal.
   * Unknown/committed outcomes retain the same ordinary lifecycle obligations. */
  saveUnacknowledgedAppend(candidate: Memory, source: Memory): Promise<void> {
    if (!this.memoryUpgrade || this.guardedUpdateAdapter) return Promise.reject(new MemoryDrainRefusedError('Unacknowledged append requires the ordinary upgrade path'));
    const path = source.getFilePath();
    if (!path) return Promise.reject(new MemoryWriteOutcomeError('refused-before-write', new Error('Original append storage path unavailable')));
    candidate.setFilePath(path);
    const owner = this.captureUpgradeOwner();
    const root = this.memoriesDir;
    const sourceName = source.metadata.name;
    const database = isWritableStorageLayer(this.storageLayer);
    const options = database ? { expectedIdentity: { id: path, name: sourceName } } : undefined;
    const sourceState = source.captureAppendState().fingerprint;
    const verifyUnacknowledgedSource = () => {
      if (database && candidate.metadata.name !== sourceName) {
        throw new MemoryWriteOutcomeError('refused-before-write', new Error('Database append cannot relocate a renamed memory; repair and reload through an identity-preserving operation first'));
      }
      if (this.captureUpgradeOwner() !== owner || this.memoriesDir !== root ||
        source.captureAppendState().fingerprint !== sourceState) {
        throw new MemoryWriteOutcomeError('refused-before-write', new Error('Original append state or ownership changed before persistence'));
      }
    };
    const loaded = this.upgradeLoadedSnapshots.get(source);
    if (loaded) this.upgradeLoadedSnapshots.set(candidate, loaded);
    const operation = this.saveAfterUpgradePreflight(candidate, undefined, options, true, verifyUnacknowledgedSource).catch(cause => {
      if (cause instanceof MemoryWriteOutcomeError) throw cause;
      // All persistence-body failures are classified inside runWrite below;
      // this branch is an unstarted preflight/authority refusal.
      throw new MemoryWriteOutcomeError('refused-before-write', cause);
    });
    this.upgradeSaveOperations.add(operation);
    void operation.then(() => this.upgradeSaveOperations.delete(operation), () => this.upgradeSaveOperations.delete(operation));
    return operation;
  }

  /** Publish only known persisted state and transfer its refreshed read authority. */
  publishUnacknowledgedAppend(candidate: Memory, source: Memory, before: MemoryAppendSnapshot, entry: MemoryEntry): boolean {
    if (!this.memoryUpgrade || this.guardedUpdateAdapter) throw new MemoryDrainRefusedError();
    const savedLocator = candidate.getFilePath();
    const sourceLocator = source.getFilePath();
    if (!this.sameAppendStorageLocator(savedLocator, sourceLocator)) {
      throw new MemoryWriteOutcomeError('known-committed', new Error('Saved append locator changed; retain the original and persisted candidate for explicit reconciliation'));
    }
    const previousName = source.metadata.name;
    if (!source.commitAppendCandidate(before, candidate, entry, true)) return false;
    if (previousName !== candidate.metadata.name) this.recordLegacyNameRepair(previousName, candidate.metadata.name);
    const saved = this.upgradeLoadedSnapshots.get(candidate);
    if (saved) this.upgradeLoadedSnapshots.set(source, saved);
    return true;
  }

  private sameAppendStorageLocator(saved: string | undefined, source: string | undefined): boolean {
    if (saved === undefined || source === undefined) return false;
    if (isWritableStorageLayer(this.storageLayer)) return saved === source;
    // New file references are portable, but a retained source may still carry a path alias (such as ./).
    // Compare file locations without rewriting that source; database identities above remain exact.
    return path.normalize(saved) === path.normalize(source);
  }

  private async saveAfterUpgradePreflight(element: Memory, filePath?: string, options?: ElementSaveOptions,
    unacknowledgedAppend = false, verifyUnacknowledgedSource?: () => void,
    source?: { readonly content: string; readonly publish: (resolvedPath: string, options?: ElementSaveOptions) => Promise<void> }): Promise<void> {
    const attempt: MemoryWriteAttempt = { phase: 'not-started' };
    // A fresh witness belongs to this write attempt, never to caller-supplied evidence.
    const caller = options?.saveAttempt;
    const witness: SaveAttemptWitness = {};
    attempt.saveAttempt = witness;
    options = { ...options, saveAttempt: witness };
    if (caller) {
      let refused: true | undefined;
      Object.defineProperty(witness, 'refusedBeforeWrite', {
        get: () => refused,
        set: () => { refused = true; caller.refusedBeforeWrite = true; },
      });
    }
    const write = () => this.saveMemoryKnown(element, filePath, options, attempt, verifyUnacknowledgedSource, source);
    if (!this.memoryUpgrade) return write();
    // Quiet candidates still normalize; the repair audit waits for live publication.
    if (!this.guardedUpdateAdapter && !source) this.repairLegacySaveName(element, witness, !unacknowledgedAppend);
    // A definite pure validation refusal is not a started/unknown write.
    this.validateSaveValues(element, options?.saveAttempt);
    // Capture owner/root before the preflight await.
    const owner = this.captureUpgradeOwner();
    const root = this.memoriesDir;
    // Preview the locator without moving path errors outside the tracked write.
    // A second repair or an intervening persisted path can change the final destination.
    const reference = filePath || element.getFilePath() || await this.resolveMemorySavePath(element);
    await this.assertPersistable(element, reference, {source: source?.content, attempt: witness});
    if (this.captureUpgradeOwner() !== owner || this.memoriesDir !== root) throw new MemoryDrainRefusedError('Memory preflight ownership changed');
    const target = JSON.stringify([isWritableStorageLayer(this.storageLayer) ? 'database' : 'file', owner, root,
      filePath ?? element.getFilePath() ?? element.metadata.name]);
    const candidate = source?.content ?? element.serialize();
    return this.memoryUpgrade.runTarget(this.upgradeTargetKey(), async () => {
      if (this.captureUpgradeOwner() !== owner || this.memoriesDir !== root) throw new MemoryDrainRefusedError('Memory write ownership changed');
      const loaded = this.upgradeLoadedSnapshots.get(element);
      if (!this.guardedUpdateAdapter && loaded) {
        if (loaded.owner !== owner || loaded.root !== root) throw new MemoryDrainRefusedError('Memory snapshot ownership changed');
        const current = await this.readUpgradeContent(loaded.path);
        if (crypto.createHash('sha256').update(current).digest('hex') !== loaded.sha256) {
          throw Object.assign(new MemoryDrainRefusedError('Memory changed since this candidate was read; retain it without replay'), { code: 'ECONTENTCONFLICT' });
        }
      }
      return this.memoryUpgrade!.runWrite(async () => {
        try {
          await write();
          if (!this.guardedUpdateAdapter && loaded) {
            // afterSave records the actual persisted locator, including explicit relocation.
            const savedLocator = element.getFilePath();
            if (savedLocator === undefined) throw new MemoryDrainRefusedError('Persisted memory locator unavailable; retain it without replay');
            this.upgradeLoadedSnapshots.set(element, {
              ...loaded, path: savedLocator,
              sha256: crypto.createHash('sha256').update(await this.readUpgradeContent(savedLocator)).digest('hex'),
            });
          }
        } catch (cause) {
          if (this.guardedUpdateAdapter) throw cause;
          if (attempt.saveAttempt?.refusedBeforeWrite && !unacknowledgedAppend) throw cause;
          let outcome: 'refused-before-write' | 'unknown' | 'known-committed' = 'unknown';
          if (attempt.phase === 'not-started' || attempt.allocation?.failed || attempt.saveAttempt?.refusedBeforeWrite) outcome = 'refused-before-write';
          else if (attempt.phase === 'known-committed') outcome = 'known-committed';
          throw new MemoryWriteOutcomeError(outcome, cause);
        }
      }, { owner: this, target, scope: this.upgradeTargetKey(), candidate, candidateDigest: crypto.createHash('sha256').update(candidate).digest('hex') }, this.upgradeWriteFailureClassifier(element, attempt, unacknowledgedAppend));
    });
  }

  private upgradeWriteFailureClassifier(element: Memory, attempt: MemoryWriteAttempt,
    unacknowledgedAppend: boolean): ((error: unknown) => MemoryWriteOutcome | undefined) | undefined {
    if (this.guardedUpdateAdapter) return () => {
      const pending = this.guardedUpdateAdapter!.getPendingUpdate(element);
      if (pending?.status === 'refused' || (!pending && attempt.phase === 'not-started')) return undefined;
      if (pending?.status === 'committed-publication-failed') return 'known-committed';
      return 'unknown';
    };
    if (unacknowledgedAppend) return error => {
      if (!(error instanceof MemoryWriteOutcomeError)) return 'unknown';
      if (error.outcome === 'refused-before-write') return undefined;
      return error.outcome;
    };
    return error => {
      if (attempt.saveAttempt?.refusedBeforeWrite) return undefined;
      return error instanceof MemoryWriteOutcomeError ? error.outcome : 'unknown';
    };
  }

  private async readUpgradeContent(filePath: string): Promise<string> {
    const reference = isWritableStorageLayer(this.storageLayer) ? filePath
      : storageReferenceFromPath(path.relative(this.memoriesDir, await this.validateAndResolvePath(filePath)));
    try {
      return await this.storageLayer.readContent(reference);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | null)?.code === 'ENOENT') throw new ElementMissingError(reference, cause);
      throw elementReadFailure(cause, reference);
    }
  }

  private captureUpgradeOwner(): string {
    // Database writes still require the authenticated storage owner. File
    // startup/background work follows BaseElementManager's existing namespace
    // fallback, matching PortfolioManager's flat-directory contract.
    return isWritableStorageLayer(this.storageLayer)
      ? this.getCurrentUserId!() : this.getCacheNamespace();
  }

  private upgradeTargetKey(): string {
    // Every writer of the same flat file root shares one fence, even when
    // request users differ. Database roots remain tenant scoped.
    return JSON.stringify(isWritableStorageLayer(this.storageLayer)
      ? ['database', this.captureUpgradeOwner(), this.memoriesDir]
      : ['file', this.memoriesDir]);
  }

  protected override captureLoadedContent(memory: Memory, content: string, filePath: string): void {
    if (content.length > MEMORY_CONSTANTS.MAX_YAML_SIZE) memory.markOversizedLegacyReadOnly();
    if (!this.memoryUpgrade || this.guardedUpdateAdapter) return;
    this.upgradeLoadedSnapshots.set(memory, { path: filePath,
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      owner: this.captureUpgradeOwner(), root: this.memoriesDir });
  }

  /** Fresh legacy read inside the process fence; never adopts/qualifies a guarded head. */
  async runFreshMemoryMutation<T>(name: string, mutate: (memory: Memory) => Promise<T>): Promise<T> {
    if (!this.memoryUpgrade) throw new Error('Memory upgrade lifecycle unavailable');
    if (this.guardedUpdateAdapter) throw new Error('Guarded mutations require their existing head contract');
    const target = this.upgradeTargetKey();
    return this.memoryUpgrade.runTarget(target, async () => {
      // The layer follows this manager's directory; every locator is offered and the shared
      // selector chooses, so a duplicate name is ambiguity here exactly as on every other read.
      const { summaries, failures } = await this.readFreshInventory();
      if (this.upgradeTargetKey() !== target) throw new MemoryDrainRefusedError('Memory owner changed during lookup');
      const selected = this.certifyFreshMutationTarget(name, summaries, failures);
      if (selected && !selected.reference) throw new MemoryDrainRefusedError('Memory target is ambiguous or has no persisted path');
      if (!selected) throw new Error(`${ElementMessages.notFound(ElementType.MEMORY, name)}. ${ElementMessages.listAvailable(ElementType.MEMORY)}`);
      const path = selected.reference;
      const content = await this.readUpgradeContent(path);
      const memory = await this.hydrateDefinitionFromContent(content, path, { stored: true, suppressLoadPolicy: true });
      memory.setFilePath(path);
      if (this.upgradeTargetKey() !== target) throw new MemoryDrainRefusedError('Memory owner changed during hydration');
      // The index keeps a memory's stored (raw) name; hydration carries its canonical form.
      if (memory.metadata.name !== canonicalElementName(selected.name)) throw new MemoryDrainRefusedError('Memory name changed during hydration');
      return mutate(memory);
    });
  }

  /** Shared certification, with the mutation API's existing ambiguity error. */
  private certifyFreshMutationTarget(name: string, summaries: readonly ElementIndexEntry[], failures: ReadonlyMap<string, UnindexedEntry>) {
    try {
      return certifyNamedCandidate(name, summaries.map(summary => ({ reference: summary.filePath, name: summary.name })), true, failures, callerNamesOf(this.storageLayer, name)).selected;
    } catch (error) {
      if (error instanceof ElementIndeterminateError && error.ambiguous) {
        throw new MemoryDrainRefusedError('Memory target is ambiguous or has no persisted path');
      }
      throw error;
    }
  }

  /** The fresh inventory with every unreadable file as evidence (the storage contract's typed snapshot). */
  private async readFreshInventory(): Promise<{ summaries: readonly ElementIndexEntry[]; failures: ReadonlyMap<string, UnindexedEntry> }> {
    const { entries, unindexed } = await this.storageLayer.readFreshCollection({ preserveDuplicates: true });
    return { summaries: entries, failures: unindexed };
  }

  hasRetainedMemoryWork(): boolean {
    return this.upgradeSaveOperations.size > 0 || (this.memoryUpgrade?.hasRetainedWrites(this) ?? false);
  }

  flushPendingSaves(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const step = (): void => {
        try {
          // Include preflight/FIFO work and any saves arriving during this batch.
          if (this.upgradeSaveOperations.size) {
            void Promise.allSettled(this.upgradeSaveOperations).then(step, reject);
            return;
          }
          // Only the originating handler can reconcile a failed publication.
          if (this.hasRetainedMemoryWork()) throw new MemoryDrainRefusedError();
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      step();
    });
  }

  /** Existing legacy repair must precede the frozen retry target and payload. */
  private repairLegacySaveName(element: Memory, attempt: SaveAttemptWitness = {}, emitAudit = true): void {
    // Issue #39: Auto-repair corrupted backup names before saving
    const memoryName = element.metadata.name;
    const originalName = legacySaveName(memoryName);
    if (originalName !== undefined) {
      checkDefinition(element, attempt);
      logger.warn(
        `[MemoryManager] Issue #39: Detected corrupted backup name '${memoryName}', ` +
        `auto-repairing to '${originalName}'`
      );
      element.assignName(originalName);

      if (emitAudit) this.recordLegacyNameRepair(memoryName, originalName);
    }
  }

  private recordLegacyNameRepair(memoryName: string, originalName: string): void {
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_SAVED,
      severity: 'MEDIUM',
      source: 'MemoryManager.save',
      details: `Issue #39: Auto-repaired corrupted backup name: '${memoryName}' -> '${originalName}'`,
    });
  }

  private validateSaveValues(element: Memory, attempt: SaveAttemptWitness = {}): void {
    checkMemory(element, attempt);
  }

  private async saveMemoryKnown(element: Memory, filePath?: string, options?: ElementSaveOptions,
    attempt?: MemoryWriteAttempt, verifyUnacknowledgedSource?: () => void,
    source?: { readonly content: string; readonly publish: (resolvedPath: string, options?: ElementSaveOptions) => Promise<void> }): Promise<void> {
    if (this.guardedUpdateAdapter) {
      await this.saveGuardedMemory(element, filePath, options, attempt);
      if (attempt) attempt.phase = 'known-committed';
      return;
    }
    if (!source) this.repairLegacySaveName(element, options?.saveAttempt);

    this.validateSaveValues(element, options?.saveAttempt);

    // Deduplication telemetry: emit MEMORY_DUPLICATE_DETECTED if this element's
    // content hash matches a previously saved memory (informational — does not block).
    const contentHash = this.calculateContentHash(element);
    const namespacedContentHash = this.memoryHashKey(contentHash);
    const existingIndexKey = this.contentHashIndex.get(namespacedContentHash);
    if (existingIndexKey) {
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.MEMORY_DUPLICATE_DETECTED,
        severity: 'LOW',
        source: 'MemoryManager.save',
        details: `Duplicate content detected. Existing: ${existingIndexKey}`,
      });
    }

    // Resolve the target file path using memory-specific precedence:
    // 1) explicit filePath argument
    // 2) existing persisted path on the element
    // 3) newly generated date/type-based path for first-time saves
    // Keeping #2 ahead of #3 prevents loaded memories from being copied into a new
    // date folder on each save (Issue #699).
    const allocation = this.generatesDestination(element, filePath) ? { failed: false } : undefined;
    if (attempt) attempt.allocation = allocation;
    if (allocation || options?.generatedMemoryAllocation) options = { ...options, generatedMemoryAllocation: allocation };
    const resolvedRelativePath = await this.resolveMemorySavePath(element, filePath);

    // Delegate to base class — gains: file lock, transaction, events, DB/file branching.
    // Validation: our validateSerializedContent override handles memory-specific checks
    // (size enforcement, YAML bomb detection, gatekeeper policies for pure YAML).
    // Serialization: our serializeElement override handles memory-specific YAML structure.
    // MEMORY_SAVE_FAILED is emitted via the onSaveError hook (base class calls it
    // from its transaction rollback). No try/catch wrapper here — that would
    // double-emit alongside base's element:save:error event.
    verifyUnacknowledgedSource?.();
    if (attempt) attempt.phase = 'started';
    if (source) await source.publish(resolvedRelativePath, options);
    else await super.save(element, resolvedRelativePath, options);
    if (attempt) attempt.phase = 'known-committed';
  }

  /** 'public' resolves caller text through the memory folders; 'stored' and 'mutation' read the reference exactly. */
  private async loadGuardedMemory(filePath: string, mode: 'public' | 'mutation' | 'stored' = 'public'): Promise<Memory> {
    return (await this.readGuardedMemory(filePath, mode)).memory;
  }

  private readGuardedMemory(filePath: string, mode: 'public' | 'mutation' | 'stored'): Promise<GuardedMemoryRead>;
  private readGuardedMemory(filePath: string, mode: 'lookup', context: Readonly<{tenant: string; root: string}>): Promise<GuardedMemoryRead | undefined>;
  private async readGuardedMemory(filePath: string, mode: 'public' | 'mutation' | 'stored' | 'lookup',
    context?: Readonly<{tenant: string; root: string}>): Promise<GuardedMemoryRead | undefined> {
    const adapter = this.guardedUpdateAdapter!;
    const tenant = context?.tenant ?? adapter.captureTenant();
    const contextRoot = context?.root ?? this.memoriesDir;
    const tenantRoot = isWritableStorageLayer(this.storageLayer) ? contextRoot : await this.resolveGuardedRoot(contextRoot);
    this.requireGuardedContext(tenant, contextRoot);
    let locator = filePath;
    if (!isWritableStorageLayer(this.storageLayer)) {
      const fullPath = mode !== 'public'
        ? await this.validateAndResolvePath(filePath)
        : await this.resolveMemoryPath(filePath);
      if (!fullPath) throw new Error(`Could not resolve memory path: ${filePath}`);
      locator = storageReferenceFromPath(path.relative(contextRoot, fullPath));
    }
    const snapshot = await this.readGuardedSnapshot(locator, tenant, contextRoot, tenantRoot, mode === 'lookup');
    if (!snapshot) return undefined;
    let definition: ParsedMemoryData | undefined;
    const memory = await this.hydrateDefinitionFromContent(snapshot.content, locator, {
      stored: true, suppressLoadPolicy: true,
      captureDefinition: mode === 'lookup' ? parsed => { definition = structuredClone(parsed); } : undefined,
    });
    memory.setFilePath(locator);
    if (definition) {
      const metadata = (definition.data.metadata ?? definition.data) as Record<string, unknown>;
      const rawName = metadata?.name;
      if (typeof rawName !== 'string' || !rawName) throw new Error('Invalid persisted memory name');
      this.consoleRawNames.set(memory, rawName);
    }
    this.requireGuardedContext(tenant, contextRoot);
    adapter.bindLoaded(memory, snapshot, memory.metadata.name, contextRoot);
    // The caller receives a mutable working copy, not a durable cache entry.
    return Object.freeze({ memory, content: snapshot.content, locator, definition });
  }

  /** Root availability is infrastructure evidence, never proof that a definition is absent. */
  private async resolveGuardedRoot(contextRoot: string): Promise<string> {
    try { return await fs.realpath(contextRoot); }
    catch (cause) { throw elementReadFailure(cause, '.'); }
  }

  /** Only the requested head's read boundary may establish absence. */
  private async readGuardedSnapshot(locator: string, tenant: string, contextRoot: string,
    tenantRoot: string, allowMissing: boolean): Promise<Awaited<ReturnType<MemoryHeadUpdateAdapter['readBoundSnapshot']>> | undefined> {
    try { return await this.guardedUpdateAdapter!.readBoundSnapshot(locator, tenant, tenantRoot); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw cause;
      this.requireGuardedContext(tenant, contextRoot);
      // A vanished tenant root is infrastructure failure, even if it vanished during the snapshot read.
      if (!isWritableStorageLayer(this.storageLayer)) await this.resolveGuardedRoot(contextRoot);
      this.requireGuardedContext(tenant, contextRoot);
      if (allowMissing) return undefined;
      throw new ElementMissingError(locator, cause);
    }
  }

  /** Internal captured-byte comparison; never loads storage, binds a token or publishes a cache. */
  async assertGuardedReadFidelity(content: string, locator: string, logicalName: string, stored = false): Promise<void> {
    const raw = SecureYamlParser.parseRawYaml(content, {
      maxSize: MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE, contentPolicy: 'structure-only', numericPolicy: stored ? 'stored-memory-fidelity' : 'read-fidelity',
    });
    if (!validateMemoryControlFields(raw)) throw new Error('Invalid memory control fields');
    if (stored) correctStoredMemory(raw);
    else assertMemoryValues((raw.metadata ?? raw) as object);
    const decoded = await this.parseMetadata(structuredClone(raw));
    if (!stored) checkMemoryMirrors(raw.extensions, decoded);
    const memory = await this.hydrateDefinitionFromContent(content, locator,
      { stored, suppressLoadPolicy: true, quietMemory: true });
    if (memory.metadata.name !== logicalName) throw new Error('Memory read owner name mismatch');
    assertHydratedMemoryReadFidelity(raw, memory, decoded.retentionDays);
  }

  isGuardedHeadUpdateEnabled(): boolean { return this.guardedUpdateAdapter !== undefined; }

  override async findForUpdate(name: string): Promise<ElementUpdateTarget<Memory> | undefined> {
    if (this.guardedUpdateAdapter) throw new Error('Memory updates require the memory head contract');
    return super.findForUpdate(name);
  }

  /** Capture the effective backend owner independently from the transport session identity. */
  captureGuardedTenant(): string {
    if (!this.guardedUpdateAdapter) throw new Error('Guarded memory updates are disabled');
    return this.guardedUpdateAdapter.captureTenant();
  }

  /** Names are discovery hints only; hydrate a new working object from its own snapshot. */
  async loadGuardedMemoryByName(name: string, expectedUserId: string): Promise<Memory> {
    const adapter = this.guardedUpdateAdapter;
    if (!adapter) throw new Error('Guarded memory updates are disabled');
    const tenant = adapter.captureTenant();
    const contextRoot = this.memoriesDir;
    if (tenant !== expectedUserId) throw Object.assign(new Error('Memory request tenant mismatch'), { code: 'EHEADCONFLICT' });
    const summaries = await this.storageLayer.listSummaries({ includePublic: false, preserveDuplicates: true, freshMetadata: true });
    this.requireGuardedContext(tenant, contextRoot);
    const matches = summaries.filter(summary => summary.name.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase());
    if (matches.length !== 1 || matches[0].name !== name || !matches[0].filePath) {
      throw Object.assign(new Error('Memory name must resolve to one exact owned target'), { code: 'EHEADCONFLICT' });
    }
    const memory = await this.loadGuardedMemory(matches[0].filePath, 'mutation');
    this.requireGuardedContext(tenant, contextRoot);
    if (memory.metadata.name !== name) throw Object.assign(new Error('Memory target name changed during lookup'), { code: 'EHEADCONFLICT' });
    return memory;
  }

  /** Fresh console spelling resolution; cached/list bytes never acquire authority. */
  async findGuardedMemoryForUpdate(name: string, expectedUserId: string): Promise<Readonly<{memory: Memory; content: string; locator: string; replacementBaseline: Record<string, unknown>}> | undefined> {
    const tenant = this.captureGuardedTenant();
    const contextRoot = this.memoriesDir;
    if (tenant !== expectedUserId) throw Object.assign(new Error('Memory request tenant mismatch'), {code: 'EHEADCONFLICT'});
    const summaries = await this.storageLayer.listSummaries({includePublic: false, preserveDuplicates: true, freshMetadata: true});
    this.requireGuardedContext(tenant, contextRoot);
    const matches = summaries.filter(summary => {
      if (matchesPortfolioName(summary.name, name)) return true;
      const normalized = this.normalizeMemoryName(summary.name, 'skip-invalid');
      return normalized !== undefined && matchesPortfolioName(normalized, name);
    });
    if (!matches.length) return undefined;
    if (matches.length !== 1 || !matches[0].filePath) throw Object.assign(new Error('Ambiguous memory name'), {code: 'EHEADCONFLICT'});
    const observed = await this.readGuardedMemory(matches[0].filePath, 'lookup', {tenant, root: contextRoot});
    this.requireGuardedContext(tenant, contextRoot);
    if (!observed) return undefined;
    const expectedName = isWritableStorageLayer(this.storageLayer) ? matches[0].name : this.normalizeMemoryName(matches[0].name);
    if (observed.memory.metadata.name !== expectedName ||
      (!isWritableStorageLayer(this.storageLayer) && this.consoleRawNames.get(observed.memory) !== matches[0].name)) {
      throw Object.assign(new Error('Memory name changed during lookup'), {code: 'EHEADCONFLICT'});
    }
    const definition = observed.definition!;
    const parsed = definition.data;
    const metadata = parsed.metadata && typeof parsed.metadata === 'object' ? parsed.metadata as Record<string, unknown> : parsed;
    if (metadata.unique_id !== undefined) {
      if (typeof metadata.unique_id !== 'string' || !metadata.unique_id) throw new Error('Invalid persisted memory identity');
      observed.memory.id = metadata.unique_id;
      (observed.memory.metadata as MemoryMetadata & {unique_id?: string}).unique_id = metadata.unique_id;
    } else {
      // Legacy serialization persists this object's constructor identity on
      // its first save. Keep preparation and response on that same identity.
      metadata.unique_id = observed.memory.id;
      (observed.memory.metadata as MemoryMetadata & {unique_id?: string}).unique_id = observed.memory.id;
    }
    const replacementBaseline = this.guardedReplacementBaseline(observed.memory, observed.content, definition);
    return Object.freeze({memory: observed.memory, content: observed.content, locator: observed.locator, replacementBaseline});
  }

  private guardedReplacementBaseline(memory: Memory, raw: string,
    definition: {data: Record<string, unknown>; content: string}): Record<string, unknown> {
    const baseline = structuredClone(definition.data);
    if (!this.serializationService.hasFrontmatter(raw)) return baseline;
    if (!Object.hasOwn(baseline, 'entries')) baseline.entries = [];
    // Preserve malformed fields for UPDATE validation without changing GET.
    if (!Array.isArray(baseline.entries)) return baseline;
    if (definition.content.trim()) {
      // afterLoad appended this body entry to the same-read working object.
      // Keep raw persisted entries so replacement validation still refuses
      // malformed/duplicate entries rather than silently dropping them.
      const bodyId = this.loadedMarkdownBodyIds.get(memory);
      const serialized = JSON.parse(memory.serialize()) as {entries: MemoryEntry[]};
      const bodyEntry = serialized.entries.find(entry => entry.id === bodyId);
      if (bodyEntry?.source !== 'file') {
        throw new Error('Missing hydrated memory markdown body');
      }
      baseline.entries.push(bodyEntry);
    }
    return baseline;
  }

  /** Derive before parsing/validation awaits; never bind an imported replacement. */
  async prepareGuardedMemoryReplacement(source: Memory, content: string, preview?: MemoryPreview): Promise<Memory> {
    const attempt = preview?.attempt ?? {};
    const candidate = this.deriveGuardedMutation(source);
    const parsed = SecureYamlParser.parseRawYaml(content, {
      maxSize: MEMORY_CONSTANTS.MAX_YAML_SIZE, schema: 'json', contentPolicy: 'structure-only',
    });
    if (!validateMemoryControlFields(parsed)) throw new Error('Invalid replacement control fields');
    const metadata = parsed.metadata as MemoryMetadata & {unique_id?: unknown};
    const rawName = this.consoleRawNames.get(source) ?? source.metadata.name;
    if (metadata?.name !== rawName ||
      metadata.unique_id !== (source.metadata as MemoryMetadata & {unique_id?: unknown}).unique_id ||
      !Array.isArray(parsed.entries)) throw new Error('Replacement must preserve memory identity and complete entries');
    // Validate the authored policy before load-time sanitization can discard it.
    checkSerialized(attempt, () => this.validateSerializedContent(content));
    // Use established loader values only for present normalized fields, keeping
    // absent fields, raw aliases and unrelated metadata unchanged.
    const configured = await this.parseMetadata({metadata});
    const replacementMetadata = {...metadata, name: source.metadata.name, storageBackend: configured.storageBackend,
      privacyLevel: configured.privacyLevel, retentionDays: configured.retentionDays,
      ...(Object.hasOwn(metadata, 'description') ? {description: configured.description} : {}),
      ...(Object.hasOwn(metadata, 'tags') ? {tags: configured.tags} : {}),
      ...(Object.hasOwn(metadata, 'triggers') ? {triggers: configured.triggers} : {}),
      ...(Object.hasOwn(metadata, 'gatekeeper') ? {gatekeeper: configured.gatekeeper} : {})};
    candidate.applyPersistenceReplacement(replacementMetadata, parsed.entries, parsed.extensions, parsed.instructions, attempt);
    await this.assertPersistable(candidate, source.getFilePath(), {attempt, admitted: preview?.admitted, rawName: this.consoleRawNames.has(source) ? rawName : undefined});
    if (this.consoleRawNames.has(source)) this.consoleSerializationNames.set(candidate, rawName);
    return candidate;
  }

  /** Capture candidate and original authority synchronously, before mutation/validation awaits. */
  deriveGuardedMutation(source: Memory): Memory {
    const adapter = this.guardedUpdateAdapter;
    if (!adapter) throw new Error('Guarded memory updates are disabled');
    const tenant = adapter.captureTenant();
    const candidate = source.createPersistenceCandidate();
    const locator = source.getFilePath();
    adapter.deriveBinding(source, candidate, tenant, locator, source.metadata.name, this.memoriesDir);
    if (locator) candidate.setFilePath(locator);
    return candidate;
  }

  /** Diagnostic pending state, not retry or replacement authority. */
  getPendingHeadUpdate(memory: Memory): PendingMemoryUpdate | undefined {
    return this.guardedUpdateAdapter?.getPendingUpdate(memory);
  }

  /** Internal larger-operation seam: save without claiming the caller's publication tail. */
  async saveForGuardedOperation(memory: Memory): Promise<void> {
    if (this.deferredGuardedPublications.has(memory)) throw new Error('Guarded publication is already in progress');
    this.deferredGuardedPublications.add(memory);
    try { await this.save(memory); }
    finally { this.deferredGuardedPublications.delete(memory); }
  }

  /** Actual caller tail, not a flag or restored receipt, establishes completion. */
  async completeGuardedOperation<T>(memory: Memory, publish: () => Promise<T>): Promise<T> {
    if (!this.guardedUpdateAdapter) return publish();
    return await this.guardedUpdateAdapter.completePublication(memory, publish);
  }

  private async saveGuardedMemory(element: Memory, filePath?: string, options?: ElementSaveOptions,
    attempt?: MemoryWriteAttempt): Promise<void> {
    return this.withCachePublication(lease => this.saveGuardedMemoryAndCache(element, lease, filePath, options, attempt));
  }

  private async saveGuardedMemoryAndCache(element: Memory, lease: CachePublicationLease, filePath?: string,
    options?: ElementSaveOptions, attempt?: MemoryWriteAttempt): Promise<void> {
    this.assertPublicationLease(lease);
    const adapter = this.guardedUpdateAdapter!;
    const tenant = adapter.captureTenant();
    if (options?.expectedIdentity !== undefined || options?.expectedStorageRevision !== undefined || options?.expectedFileSnapshot !== undefined) throw new Error('Caller preconditions are unsupported by the dormant memory adapter');
    if (options?.exclusive || isCorruptedBackupName(element.metadata.name)) throw new Error('Dormant memory adapter supports unchanged-name UPDATE only');
    const contextRoot = this.memoriesDir;
    const locator = filePath ?? element.getFilePath();
    const witness = options?.saveAttempt ?? {};
    checkDefinition(element, witness);
    const original = adapter.beginUpdate(element, tenant, locator, element.metadata.name, contextRoot);
    let candidate: MemoryUpdateCandidate | undefined;
    let committed = false;
    try {
      // Snapshot current state without replaying load-time quarantine or retention.
      const detached = element.createPersistenceCandidate();
      const rawName = this.consoleSerializationNames.get(element);
      if (rawName !== undefined) this.consoleSerializationNames.set(detached, rawName);
      checkMemory(detached, witness);
      const content = await this.serializeElement(detached);
      candidate = { content, name: detached.metadata.name, metadata: {
        author: detached.metadata.author ?? '', version: detached.metadata.version ?? '1.0.0',
        description: detached.metadata.description ?? '', tags: [...(detached.metadata.tags ?? [])],
        visibility: (detached.metadata as MemoryMetadata & { visibility?: string }).visibility,
      } };
      checkSerialized(witness, () => this.validateSerializedContent(content));
      await admitRead(this, content, locator ?? original.locator, witness);
      this.requireGuardedContext(tenant, contextRoot);
      this.assertPublicationLease(lease);
      if (attempt) attempt.phase = 'started';
      const outcome = await adapter.write(element, tenant, candidate);
      if (outcome.status !== 'committed') throw outcome.cause;
      committed = true;
      if ('cause' in outcome) throw outcome.cause;
      const publish = async () => {
        // A concurrent caller mutation never becomes the committed cache snapshot.
        const publication = detached.createRuntimePublication();
        publication.setFilePath(locator!);
        this.requireGuardedContext(tenant, contextRoot);
        adapter.bindPublication(publication, element);
        if (!isWritableStorageLayer(this.storageLayer)) {
          await this.storageLayer.notifySaved(locator!, path.join(contextRoot, locator!));
          this.requireGuardedContext(tenant, contextRoot);
        }
        // The guarded write cannot report its own version, so the publication is cached unversioned:
        // the layer never vouches for it, and the next load reads the file again.
        this.cacheElement(publication, locator!, lease);
        await this.afterSave(publication, locator!);
      };
      if (this.deferredGuardedPublications.has(element)) await publish();
      else await adapter.completePublication(element, publish);
      notifyElementPublished(options, { content, locator: outcome.token.locator });
    } catch (cause) {
      adapter.recordFailure(element, candidate, original, cause, committed);
      if (adapter.getPendingUpdate(element)?.status === 'refused') {
        this.auditRefusedSave(element, locator!, cause);
      }
      throw cause;
    } finally {
      adapter.finishUpdate(element);
    }
  }

  private auditRefusedSave(element: Memory, locator: string, cause: unknown): void {
    try {
      this.onSaveError(element, locator, cause);
    } catch {
      try {
        logger.warn('Memory save failure audit hook threw; original refusal preserved');
      } catch {
        // Both audit and warning delivery are best effort; preserve the refusal.
      }
    }
  }

  private requireGuardedContext(tenant: string, contextRoot: string): void {
    this.guardedUpdateAdapter!.requireTenant(tenant);
    if (this.memoriesDir !== contextRoot) throw Object.assign(new Error('Memory portfolio root changed during operation'), { code: 'EHEADCONFLICT' });
  }

  /**
   * Emit MEMORY_SAVE_FAILED when the base class's save transaction rolls back.
   * Base handles the structured element:save:error event already; this is the
   * memory-specific SecurityMonitor audit entry preserved from pre-refactor.
   */
  protected override onSaveError(element: Memory, _filePath: string, error: unknown): void {
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_SAVE_FAILED,
      severity: 'HIGH',
      source: 'MemoryManager.onSaveError',
      details: `Failed to save memory '${element.metadata.name}': ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  /**
   * Resolve the target save path for a memory element.
   * Returns a relative path within memoriesDir suitable for super.save().
   */
  private generatesDestination(element: Memory, filePath?: string): boolean {
    return !filePath && !element.getFilePath() && !isWritableStorageLayer(this.storageLayer);
  }

  private async resolveMemorySavePath(element: Memory, filePath?: string): Promise<string> {
    // DB mode: the storage layer is indexed by UUID, not filesystem path.
    // Pass UUIDs (or the element's persisted UUID) straight through without
    // running them through validateAndResolvePath — that helper enforces the
    // `.yaml` extension and fails for UUIDs, which would silently break save.
    if (isWritableStorageLayer(this.storageLayer)) {
      if (filePath) return filePath;
      const existingFilePath = element.getFilePath();
      if (existingFilePath) return existingFilePath;
      // First-time save in DB mode — the storage layer doesn't need a path;
      // name is the logical identifier and will be used to upsert by
      // (user_id, element_type, name). Return the element name as-is.
      return element.metadata.name;
    }

    if (filePath) {
      // Explicit path provided — validate and convert to relative
      const fullPath = await this.validateAndResolvePath(filePath);
      return storageReferenceFromPath(path.relative(this.memoriesDir, fullPath));
    }

    const existingFilePath = element.getFilePath();
    if (existingFilePath) {
      // Existing persisted path — validate and convert to relative
      const fullPath = await this.validateAndResolvePath(existingFilePath);
      return storageReferenceFromPath(path.relative(this.memoriesDir, fullPath));
    }

    // First-time save — generate a new date/type-based path
    const memoryMeta = element.metadata as MemoryMetadata;
    const memoryType = memoryMeta.memoryType || MemoryType.USER;
    const fullPath = this.generateMemoryPath(element, memoryType);
    return storageReferenceFromPath(path.relative(this.memoriesDir, fullPath));
  }

  /**
   * Issue #2329: Serialize and run the full save-path validation without writing to disk.
   * Lets callers reject a mutation immediately (e.g. addEntry) when the memory can no
   * longer be persisted, instead of the failure surfacing only in a deferred save
   * where it cannot be reported back to the caller.
   */
  async assertPersistable(element: Memory, reference?: string,
    options?: MemoryPreview & {source?: string; rawName?: string; previewRepair?: boolean}): Promise<void> {
    const attempt = options?.attempt ?? {};
    checkDefinition(element, attempt);
    const repaired = options?.previewRepair ? legacySaveName(element.metadata.name) : undefined;
    if (repaired !== undefined) {
      element = element.createPersistenceCandidate();
      element.assignName(repaired);
    }
    const yamlContent = await this.serializeElement(element);
    checkSerialized(attempt, () => this.validateSerializedContent(yamlContent));
    const prospective = options?.rawName === undefined ? options?.source ?? yamlContent : this.serializeMemoryDefinition(element, options.rawName);
    await admitRead(this, prospective, reference ?? await this.resolveMemorySavePath(element), attempt, options?.source !== undefined);
    options?.admitted?.(prospective);
  }

  /**
   * Issue #2329 (Codex P1s, PR #2337): resolve a context-independent probe
   * token for later deletion checks. MUST be called while the owning session's
   * context is still live: `memoriesDir` is a dynamic getter that routes to the
   * per-user portfolio only when a session context is active, so a path
   * resolved at probe time (e.g. during dispose/cleanup) could point at the
   * wrong portfolio and produce a false "deleted" verdict.
   *
   * Returns the element UUID in DB mode, the absolute file path in file mode,
   * or null for a memory that was never persisted.
   */
  getMemoryProbeToken(element: Memory): string | null {
    const persistedPath = element.getFilePath();
    if (!persistedPath) return null;
    if (isWritableStorageLayer(this.storageLayer)) return persistedPath;
    return path.join(this.memoriesDir, persistedPath);
  }

  /**
   * Issue #2329 (Codex P1, PR #2337): positive deletion check for failure-ledger
   * retries. Returns true ONLY when the storage layer confirms absence (ENOENT);
   * transient lookup failures THROW so callers can fail closed — retry the save —
   * instead of dropping the last in-RAM copy of unpersisted entries. This is
   * deliberately not find(): find() swallows storage errors into an empty list,
   * which conflates "deleted" with "lookup failed".
   *
   * A null token means the memory was never persisted and returns false — the
   * retry IS its first persist.
   */
  async isMemoryDeletedAt(probeToken: string | null): Promise<boolean> {
    if (!probeToken) return false;

    try {
      if (isWritableStorageLayer(this.storageLayer)) {
        // DB mode: the token is the element UUID. readContent throws
        // code='ENOENT' for a missing row; query/connection failures throw
        // other errors and propagate.
        await this.storageLayer.readContent(probeToken);
      } else {
        // File mode: the token is an absolute path captured under the owning
        // session's context. fs.stat throws code='ENOENT' for a missing file;
        // other I/O errors propagate.
        await fs.stat(probeToken);
      }
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw err;
    }
  }

  /**
   * Memory-specific content validation.
   * Memories are pure YAML (no frontmatter delimiters), so they need different
   * validation than frontmatter-based elements. The base class validateSerializedContent
   * handles frontmatter elements; this override handles pure YAML memories.
   *
   * Called by the base class from super.save() before any write. Delegates to
   * validateSerializedMemoryYaml so the on-save check and the assertPersistable()
   * preflight can never disagree.
   */
  protected override validateSerializedContent(content: string): void {
    this.validateSerializedMemoryYaml(content);
  }

  /**
   * Validation applied to serialized memory YAML before any disk write.
   * Shared by save() (via validateSerializedContent) and assertPersistable() so the
   * pre-flight check and the actual write can never disagree.
   *
   * Checks: size enforcement (Fix #916/#918), YAML bomb detection (Fix #908/#918),
   * and gatekeeper policy validation.
   */
  private validateSerializedMemoryYaml(yamlContent: string): void {
    // Ordinary writes retain the 256KB limit; legacy recovery reads are separate.
    if (yamlContent.length > MEMORY_CONSTANTS.MAX_YAML_SIZE) {
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.MEMORY_SAVE_FAILED,
        severity: 'HIGH',
        source: 'MemoryManager.validateSerializedMemoryYaml',
        details: `Memory exceeds maximum serialized size (${yamlContent.length} > ${MEMORY_CONSTANTS.MAX_YAML_SIZE})`,
        metadata: { contentLength: yamlContent.length, limit: MEMORY_CONSTANTS.MAX_YAML_SIZE }
      });
      throw markContentRejection(new Error(
        `Memory exceeds maximum serialized size (${yamlContent.length} > ${MEMORY_CONSTANTS.MAX_YAML_SIZE} bytes). ` +
        `This memory is full — start a new memory for additional entries.`
      ), 'content');
    }

    // Bomb/injection detection + gatekeeper policy validation. Issue #2329 root
    // cause: this parse previously capped at MAX_YAML_LENGTH (64KB — a frontmatter
    // limit), so every save of a memory whose serialized YAML exceeded 64KB threw
    // here, and the deferred save path swallowed the error while addEntry kept
    // reporting success. The cap now matches the memory size limit enforced above
    // and on load. parseRawYaml applies safe-schema parsing plus expanded-graph
    // complexity limits with the same cap internally. Scalar entry text is
    // governed by memory policy, while control fields remain subject to the
    // content scanner below.
    const validationStart = Date.now();
    const parsedYaml = SecureYamlParser.parseRawYaml(yamlContent, {
      maxSize: MEMORY_CONSTANTS.MAX_YAML_SIZE,
      contentPolicy: 'structure-only',
    });
    if (!validateMemoryControlFields(parsedYaml)) {
      throw markContentRejection(new Error(
        'Malicious YAML content detected in memory metadata, instructions, or auxiliary entry fields'
      ));
    }
    assertMemoryValues((parsedYaml.metadata ?? parsedYaml) as object);
    const validationMs = Date.now() - validationStart;
    if (validationMs > 50) {
      logger.warn(`[MemoryManager] Write-path YAML validation took ${validationMs}ms for ${yamlContent.length} bytes`);
    }
    const gatekeeperErrors = [
      ...getGatekeeperAuthoringErrors(parsedYaml),
      ...getGatekeeperAuthoringErrors(
        parsedYaml.metadata && typeof parsedYaml.metadata === 'object' && !Array.isArray(parsedYaml.metadata)
          ? parsedYaml.metadata as Record<string, unknown>
          : undefined
      ),
    ];
    if (gatekeeperErrors.length > 0) {
      throw markContentRejection(new Error(
        `Invalid gatekeeper policy in serialized memory YAML: ${[...new Set(gatekeeperErrors)].join('; ')}`
      ));
    }
  }

  /**
   * Post-save hook: set the persisted file path and update content hash tracking.
   * In DB mode, filePath is the element UUID. In file mode, it's the relative path.
   */
  protected override afterSave(element: Memory, filePath: string): Promise<void> {
    try {
    // Set the persisted file path on the element (FIX #1320)
    element.setFilePath(filePath);

    // Update content hash index for deduplication tracking.
    // In DB mode, filePath is a UUID — use it directly as the key.
    // In file mode, resolve to an absolute path so lookups match validateAndResolvePath output.
    const contentHash = this.calculateContentHash(element);
    const indexKey = isWritableStorageLayer(this.storageLayer)
      ? filePath
      : path.join(this.memoriesDir, filePath);
    const namespacedContentHash = this.memoryHashKey(contentHash);
    const namespacedIndexKey = this.memoryHashKey(indexKey);
    this.contentHashIndex.set(namespacedContentHash, indexKey);
    this.contentHashByPath.set(namespacedIndexKey, namespacedContentHash);

    // Audit event: successful memory save (with entry count for observability)
    const stats = element.getStats();
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_SAVED,
      severity: 'LOW',
      source: 'MemoryManager.afterSave',
      details: `Saved memory '${element.metadata.name}' with ${stats.totalEntries} entries`,
    });
    return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Memory-specific post-delete hook.
   *
   * Emits MEMORY_DELETED to preserve the pre-refactor audit trail — the base
   * class already emits the generic ELEMENT_DELETED (ATTEMPT) at the start of
   * delete and `element:delete:success` via event dispatcher on commit, but
   * external SIEM consumers filter on the memory-specific event type.
   */
  protected override afterDelete(filePath: string, _displayName?: string): Promise<void> {
    try {
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_DELETED,
      severity: 'MEDIUM',
      source: 'MemoryManager.afterDelete',
      details: `Deleted memory: ${filePath}`,
    });
    return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  /**
   * Handle memory load failure
   * FIX (SonarCloud): Extract duplicated error handling to reduce code duplication
   * @private
   */
  private readonly reportedListFailures = new BoundedDiagnosticMap<Map<string, string>>(128);

  override async listReport(options?: { includePublic?: boolean }): Promise<CollectionReport<Memory>> {
    return this.readMemoryReport(options);
  }

  override async summaryReport(options?: StorageCollectionOptions): Promise<CollectionReport<ElementIndexEntry>> {
    this.assertReportOptions(options);
    const report = await super.summaryReport(options);
    if (!options?.verifySources) return report;

    // Use the loader's name for LIST, keeping the original spelling for display.
    // Guarded lookups and sync still need the unmodified storage entries.
    const items: ElementIndexEntry[] = [];
    const failures = [...report.failures];
    for (const entry of report.items) {
      const checked = this.reader.validateMemoryName(entry.name);
      if ('refusal' in checked) {
        const error = elementReadFailure(checked.refusal, entry.filePath);
        if (!(error instanceof ElementReadError)) throw error;
        failures.push({ reference: entry.filePath, elementName: entry.name, error });
      } else {
        items.push({ ...entry, name: checked.name, displayName: entry.name });
      }
    }
    if (!failures.length) return { ...report, items };
    // A failed newer copy may shadow a survivor under its logical name.
    const normalized = { ...report, items, failures, complete: false };
    return { ...normalized, items: collectionSurvivors(normalized, entry => entry.name) };
  }

  private assertReportOptions(options?: { includePublic?: boolean }): void {
    if (this.guardedUpdateAdapter && options?.includePublic) {
      throw new Error('Guarded database memory public inclusion is unavailable; use owned qualified memory reads');
    }
  }

  /**
   * The underlying reason of a classified failure (a YAML parse message) for the internal audit only;
   * a filesystem error is reduced to its client-safe form, so no absolute path is recorded.
   */
  private static internalFailureDetail(error: Error, reason: string): string | undefined {
    const cause = (error as { cause?: unknown }).cause;
    if (!(cause instanceof Error) || cause instanceof ElementReadError) return undefined;
    const safe = sanitizeStorageError(cause);
    const detail = safe instanceof Error ? safe.message : undefined;
    return detail && detail !== reason ? detail : undefined;
  }

  private async readMemoryReport(options?: { includePublic?: boolean }, select?: (entry: ElementIndexEntry) => boolean): Promise<CollectionReport<Memory>> {
    this.assertReportOptions(options);
    const report = await this.readCollectionReport(options, select);
    const namespace = this.getCacheNamespace();
    const previous = this.reportedListFailures.get(namespace) ?? new Map<string, string>();
    const current = new Map<string, string>();
    for (const failure of report.failures) {
      const reference = failure.reference ?? 'collection';
      const reason = failure.error.message;
      current.set(reference, reason);
      if (previous.get(reference) === reason) continue;
      const diagnostic = MemoryManager.internalFailureDetail(failure.error, reason);
      const detail = diagnostic ? `${reason} (${diagnostic})` : reason;
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.MEMORY_LIST_ITEM_FAILED,
        severity: 'LOW',
        source: 'MemoryManager.list',
        details: `Failed to load ${reference} for caller ${JSON.stringify(namespace)}: ${detail}`,
      });
    }
    this.reportedListFailures.set(namespace, current);
    return report;
  }

  protected override async decorateListed(memories: Memory[]): Promise<void> {
    await visitSequentially(memories.values(), async (memory) => {
      if (this.getActivationSet().has(memory.metadata.name)) {
        await memory.activate();
      }
    });
  }

  /**
   * Activate a memory by name or identifier
   * Issue #18 Phase 4: Context-loading activation strategy
   * Issue #24 (LOW PRIORITY): Performance optimization using findByName()
   * Issue #24 (LOW PRIORITY): Consistent error messages using ElementMessages
   * Issue #24 (LOW PRIORITY): Cleanup trigger for memory leak prevention
   */
  async activateMemory(identifier: string, assertCurrent?: () => void): Promise<{ success: boolean; message: string; memory?: Memory }> {
    assertCurrent?.();
    // PERFORMANCE FIX: Use findByName() instead of list()
    const memory = await this.findByName(identifier);
    assertCurrent?.();

    if (!memory) {
      return {
        success: false,
        // CONSISTENCY FIX: Use standardized error message format
        message: ElementMessages.notFound(ElementType.MEMORY, identifier)
      };
    }

    return this.activateResolvedMemory(memory, assertCurrent);
  }

  private async activateResolvedMemory(memory: Memory, assertCurrent?: () => void, onPublished?: (publication: ActivationPublication) => void) {
    await this.activateResolved(memory, {assertCurrent, onPublished}, () => this.checkActiveSetLimit());

    // Routine activation — debug only (was flooding security buffer)
    logger.debug(`[MemoryManager] Memory activated: ${memory.metadata.name}`);

    logger.info(`Memory activated: ${memory.metadata.name}`);

    return {
      success: true,
      // CONSISTENCY FIX: Use standardized success message format
      message: ElementMessages.activated(ElementType.MEMORY, memory.metadata.name),
      memory
    };
  }

  /**
   * Deactivate a memory by name or identifier
   * Issue #18 Phase 4: Remove from active set
   * Issue #24 (LOW PRIORITY): Performance optimization using findByName()
   * Issue #24 (LOW PRIORITY): Consistent error messages using ElementMessages
   */
  async deactivateMemory(identifier: string): Promise<{ success: boolean; message: string }> {
    // PERFORMANCE FIX: Use findByName() instead of list()
    const memory = await this.findByName(identifier);

    if (!memory) {
      // Explicit removal needs only the exact current-session reference, not a
      // readable definition. Never infer aliases or prune from discovery.
      if ((await this.releaseThenFinish(identifier)).success) {
        return { success: true, message: ElementMessages.deactivated(ElementType.MEMORY, identifier) };
      }
      return {
        success: false,
        // CONSISTENCY FIX: Use standardized error message format
        message: ElementMessages.notFound(ElementType.MEMORY, identifier)
      };
    }

    // Remove from active set
    await this.releaseThenFinish(memory.metadata.name, memory);

    return {
      success: true,
      // CONSISTENCY FIX: Use standardized success message format
      message: ElementMessages.deactivated(ElementType.MEMORY, memory.metadata.name)
    };
  }

  /**
   * Get all active memories
   * Issue #18 Phase 4: Return memories that are in the active set
   */
  async getActiveMemories(assertCurrent?: () => void): Promise<Memory[]> {
    return this.resolveActiveReferences({ assertCurrent });
  }

  protected override afterActiveReferenceLookup(memory: Memory): Promise<void> {
    return memory.activate();
  }

  /**
   * Issue #39: Scan all memories and repair corrupted backup names
   * This method loads all memories, checks for corrupted names, repairs them,
   * and saves the corrected files back to disk.
   *
   * @param onProgress Optional callback for progress updates during long operations
   * @returns Object with repair statistics and list of repaired memories
   */
  async repairCorruptedNames(
    onProgress?: (processed: number, total: number, current?: string) => void
  ): Promise<{
    scanned: number;
    repaired: number;
    errors: number;
    repairedMemories: Array<{ original: string; repaired: string; path: string }>;
    errorDetails: Array<{ name: string; error: string }>;
  }> {
    if (this.guardedUpdateAdapter) throw new Error('Name repair is unavailable for guarded memory updates; no memories were processed.');
    const result = {
      scanned: 0,
      repaired: 0,
      errors: 0,
      repairedMemories: [] as Array<{ original: string; repaired: string; path: string }>,
      errorDetails: [] as Array<{ name: string; error: string }>
    };

    logger.info('[MemoryManager] Issue #39: Starting corrupted name repair scan...');

    try {
      // Force fresh scan — repair must see current disk state, not cached index
      this.storageLayer.invalidate();
      const memories = await this.list();
      result.scanned = memories.length;

      let processed = 0;
      await visitSequentially(memories.values(), async (memory) => {
        const currentName = memory.metadata.name;
        processed++;

        // Report progress
        if (onProgress) {
          onProgress(processed, memories.length, currentName);
        }

        if (isCorruptedBackupName(currentName)) {
          const repairedName = extractOriginalName(currentName);
          const filePath = memory.getFilePath() || 'unknown';

          try {
            checkDefinition(memory);
            memory.assignName(repairedName);

            // Save the repaired memory
            await this.save(memory);

            result.repaired++;
            result.repairedMemories.push({
              original: currentName,
              repaired: repairedName,
              path: filePath
            });

            logger.info(
              `[MemoryManager] Issue #39: Repaired '${currentName}' -> '${repairedName}' at ${filePath}`
            );
          } catch (error) {
            result.errors++;
            result.errorDetails.push({
              name: currentName,
              error: error instanceof Error ? error.message : String(error)
            });
            logger.error(`[MemoryManager] Issue #39: Failed to repair '${currentName}':`, error);
          }
        }
      });

      logger.info(
        `[MemoryManager] Issue #39: Repair scan complete. ` +
        `Scanned: ${result.scanned}, Repaired: ${result.repaired}, Errors: ${result.errors}`
      );

      if (result.repaired > 0) {
        SecurityMonitor.logSecurityEvent({
          type: MEMORY_SECURITY_EVENTS.MEMORY_SAVED,
          severity: 'MEDIUM',
          source: 'MemoryManager.repairCorruptedNames',
          details: `Issue #39: Repaired ${result.repaired} corrupted memory names`,
          additionalData: {
            scanned: result.scanned,
            repaired: result.repaired,
            errors: result.errors
          }
        });
      }

      return result;
    } catch (error) {
      logger.error('[MemoryManager] Issue #39: Repair scan failed:', error);
      throw error;
    }
  }

  /**
   * Issue #39: Clean up excessive backup files in a directory
   * Removes versioned backup files (e.g., name.backup-...-v2.yaml, -v3.yaml, etc.)
   * keeping only the most recent backup (without version suffix)
   *
   * @param targetDir Directory to clean up (defaults to system/ folder)
   * @param dryRun If true, only reports what would be deleted without actually deleting
   * @param onProgress Optional callback for progress updates during long operations
   * @returns Object with cleanup statistics
   */
  async cleanupExcessiveBackups(
    targetDir?: string,
    dryRun: boolean = false,
    onProgress?: (processed: number, total: number, current?: string) => void
  ): Promise<BackupCleanupResult> {
    const dir = targetDir || path.join(this.memoriesDir, 'system');
    const result: BackupCleanupResult = {
      scanned: 0,
      deleted: 0,
      errors: 0,
      deletedFiles: [],
      keptFiles: [],
      errorDetails: []
    };

    logger.info(`[MemoryManager] Issue #39: Starting backup cleanup in ${dir}${dryRun ? ' (DRY RUN)' : ''}...`);

    try {
      const files = await this.fileOperations.listDirectory(dir);
      result.scanned = files.length;
      const backupGroups = this.groupVersionedBackups(files);
      this.recordKeptBackups(files, backupGroups, result);
      const versionedFiles = Array.from(backupGroups.values()).flat();
      await visitSequentially(versionedFiles.entries(), async ([index, versionedFile]) => {
        onProgress?.(index + 1, versionedFiles.length, versionedFile);
        await this.removeVersionedBackup(dir, versionedFile, dryRun, result);
      });

      logger.info(
        `[MemoryManager] Issue #39: Backup cleanup complete${dryRun ? ' (DRY RUN)' : ''}. ` +
        `Scanned: ${result.scanned}, ${dryRun ? 'Would delete' : 'Deleted'}: ${result.deleted}, Errors: ${result.errors}`
      );

      if (result.deleted > 0 && !dryRun) {
        SecurityMonitor.logSecurityEvent({
          type: MEMORY_SECURITY_EVENTS.MEMORY_CLEARED,
          severity: 'LOW',
          source: 'MemoryManager.cleanupExcessiveBackups',
          details: `Issue #39: Cleaned up ${result.deleted} excessive backup files`,
          additionalData: {
            directory: dir,
            scanned: result.scanned,
            deleted: result.deleted,
            errors: result.errors
          }
        });
      }

      return result;
    } catch (error) {
      logger.error('[MemoryManager] Issue #39: Backup cleanup failed:', error);
      throw error;
    }
  }

  private groupVersionedBackups(files: string[]): Map<string, string[]> {
    const backupGroups = new Map<string, string[]>();
    for (const file of files) {
      const match = /^(.+\.backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-\d{3})-v(\d+)\.yaml$/.exec(file);
      if (!match) continue;

      const baseName = match[1];
      const existing = backupGroups.get(baseName) ?? [];
      existing.push(file);
      backupGroups.set(baseName, existing);
    }
    return backupGroups;
  }

  private recordKeptBackups(
    files: string[],
    backupGroups: Map<string, string[]>,
    result: BackupCleanupResult
  ): void {
    for (const baseName of backupGroups.keys()) {
      const baseBackupFile = `${baseName}.yaml`;
      if (files.includes(baseBackupFile)) result.keptFiles.push(baseBackupFile);
    }
  }

  private async removeVersionedBackup(
    directory: string,
    versionedFile: string,
    dryRun: boolean,
    result: BackupCleanupResult
  ): Promise<void> {
    try {
      if (!dryRun) {
        await this.fileOperations.deleteFile(
          path.join(directory, versionedFile),
          ElementType.MEMORY,
          { source: 'MemoryManager.cleanupExcessiveBackups' }
        );
      }
      result.deleted++;
      result.deletedFiles.push(versionedFile);
      logger.debug(`[MemoryManager] Issue #39: ${dryRun ? 'Would delete' : 'Deleted'} ${versionedFile}`);
    } catch (error) {
      result.errors++;
      result.errorDetails.push({
        file: versionedFile,
        error: error instanceof Error ? error.message : String(error)
      });
      logger.error(`[MemoryManager] Issue #39: Failed to delete ${versionedFile}:`, error);
    }
  }

  /**
   * Warn when the active set reaches its configured limit.
   * Automatic pruning requires authoritative absence evidence (#2924).
   * @private
   */
  private checkActiveSetLimit(): void {
    const { max, cleanupThreshold } = getActiveElementLimitConfig('memories');

    // Below threshold — no action needed
    if (this.getActivationSet().size < cleanupThreshold) {
      return;
    }

    // At or above max — retain the existing warning
    if (this.getActivationSet().size >= max) {
      logger.warn(
        `Active memories limit reached (${max}). ` +
        `Consider deactivating unused memories or setting DOLLHOUSE_MAX_ACTIVE_MEMORIES to a higher value.`
      );

      SecurityMonitor.logSecurityEvent({
        type: 'MEMORY_LOADED',
        severity: 'MEDIUM',
        source: 'MemoryManager.checkActiveSetLimit',
        details: `Active memories limit reached: ${this.getActivationSet().size}/${max}`
      });
    }

  }
  
  /** Count readable files while preserving directory and definition failures separately. */
  private async checkDirectoryFiles(
    directory: string,
    failures: Array<{ file: string; error: string }>
  ): Promise<{ total: number; loaded: number }> {
    let files: string[];
    try {
      files = (await this.fileOperations.listDirectory(path.join(this.memoriesDir, directory)))
        .filter(file => file.endsWith('.yaml'));
    } catch (cause) {
      if (!isAbsentPathError(cause)) failures.push({ file: directory, error: elementReadFailure(cause, directory).message });
      return { total: 0, loaded: 0 };
    }

    let loaded = 0;
    await visitSequentially(files.values(), async (file) => {
      const reference = storageReferenceFromPath(path.join(directory, file));
      try {
        await this.loadStoredReference(reference);
        loaded++;
      } catch (cause) {
        failures.push({ file: reference, error: elementReadFailure(cause, reference).message });
      }
    });

    return { total: files.length, loaded };
  }

  /**
   * Get diagnostic information about memory loading status
   * FIX (#1206): New method to expose failed loads to users
   */
  async getLoadStatus(): Promise<{
    total: number;
    loaded: number;
    failed: number;
    failures: Array<{ file: string; error: string }>;
  }> {
    const failures: Array<{ file: string; error: string }> = [];
    let totalFiles = 0;
    let loadedFiles = 0;

    try {
      const dateFolders = await this.getDateFolders();

      await visitSequentially(['.', ...dateFolders].values(), async directory => {
        const counts = await this.checkDirectoryFiles(directory, failures);
        totalFiles += counts.total;
        loadedFiles += counts.loaded;
      });

      return {
        total: totalFiles,
        loaded: loadedFiles,
        failed: failures.length,
        failures
      };
    } catch (cause) {
      throw elementReadFailure(cause, '.');
    }
  }

  /**
   * Get memories marked for auto-loading on server initialization.
   * Phase 2: Queries index for autoLoad entries instead of loading all memories.
   * Drops from ~70s to <30ms for typical portfolios with 14k memories.
   * Issue #1430: Auto-load baseline memories feature
   *
   * @returns Promise resolving to array of auto-load memories sorted by priority
   */
  async getAutoLoadMemories(assertCurrent?: () => void): Promise<Memory[]> {
    return requireCompleteCollection(await this.getAutoLoadMemoryReport(assertCurrent));
  }

  /** Keep healthy auto-load candidates and discovery failures in the same operation result. */
  async getAutoLoadMemoryReport(assertCurrent?: () => void): Promise<CollectionReport<Memory>> {
    assertCurrent?.();
    let report: CollectionReport<Memory>;
    try {
      report = await this.readMemoryReport(undefined, entry => entry.autoLoad === true);
    } finally {
      assertCurrent?.();
    }
    report.items.sort((a, b) => ((a.metadata as MemoryMetadata).priority ?? 999) - ((b.metadata as MemoryMetadata).priority ?? 999));
    return report;
  }

  /** The standalone browser reads the disk index directly, even on its first request. */
  async prepareBrowserIndex(): Promise<void> {
    if (!this.storageLayer.flushIndex) return;
    await this.storageLayer.listSummaries();
    await this.storageLayer.flushIndex();
  }

  /**
   * Install seed memories from the seed-elements directory
   * Issue #1430: Copy baseline memory to user portfolio on first run
   *
   * Copies seed files from src/seed-elements/memories/ to the user's portfolio
   * if they don't already exist. This allows users to have baseline knowledge
   * available immediately without manual installation.
   *
   * @returns Promise resolving when installation is complete
   */
  async installSeedMemories(): Promise<void> {
    logger.info('[MemoryManager] 🌱 Starting seed memory installation...');
    try {
      if (this.guardedUpdateAdapter) throw new Error('Seed installation is unavailable for guarded memory updates; no seeds were changed.');
      // Define the seed file
      const seedFileName = SEED_MEMORY_FILENAME;
      logger.debug(`[MemoryManager] Step 1: Target seed file: ${seedFileName}`);

      const locator = _packageLocator;
      const seedRelativePath = `seed-elements/memories/${seedFileName}`;
      const seedSourcePath = await locator.locate(seedRelativePath);

      if (!seedSourcePath) {
        logger.error(`[MemoryManager] ❌ Seed file not found: ${seedRelativePath}`);
        return;
      }
      logger.info(`[MemoryManager] ✅ Found seed file at: ${seedSourcePath}`);

      // Check if file already exists in user portfolio
      // ISSUE #5: Seed files are system files - ALWAYS use latest version
      // Backup existing if it has user content, then install fresh seed

      logger.info(`[MemoryManager] Step 6: Checking for existing seed memory in portfolio...`);
      const existingMemory = await this.findExistingSeedMemory(seedFileName);
      if (existingMemory === 'skip') return;

      const removal = existingMemory instanceof Memory ? this.seedRemoval(existingMemory, seedFileName) : existingMemory;
      if (removal === false) return;

      // Read the seed file
      logger.info(`[MemoryManager] Step 11: Reading seed file content...`);
      const seedContent = await this.fileOperations.readFile(seedSourcePath, { encoding: 'utf-8' });
      logger.info(`[MemoryManager] ✅ Read seed file: ${seedContent.length} characters`);

      // Parse and create memory instance
      logger.info(`[MemoryManager] Step 12: Parsing seed content and creating memory instance...`);
      const events: SecurityEvent[] = [];
      const memory = await this.parseSeedMemory(seedContent, events);

      // Set memory type to SYSTEM and ensure autoLoad is enabled
      this.configureSeedMemory(memory);
      await this.admitSeed(memory);
      if (typeof removal === 'string') await this.deleteExistingSeedMemory(removal);
      else if (removal) await this.backUpUnreadableSeed(removal.reference, removal.cause);
      for (const event of events) SecurityMonitor.logSecurityEvent(event);

      // Save to portfolio (this will use system/ folder based on memoryType)
      logger.info(`[MemoryManager] Step 14: Saving seed memory to portfolio (should go to system/ folder)...`);
      await this.saveSeedMemory(memory);

      logger.info(`[MemoryManager] 🎉 Step 15: Seed memory installation COMPLETE!`);

      logger.debug(`[MemoryManager] Installed seed memory: ${seedFileName}`);

    } catch (error) {
      // Log error but don't throw - seed installation should not break server startup
      logger.error('[MemoryManager] Failed to install seed memories:', error);
      SecurityMonitor.logSecurityEvent({
        type: 'MEMORY_LOAD_FAILED',
        severity: 'LOW',
        source: 'MemoryManager.installSeedMemories',
        details: `Failed to install seed memories: ${error}`
      });
    }
  }

  /**
   * The seed copy to examine. The installer's system/ copy comes first. Only a copy whose own content
   * was read and rejected is backed up (its bytes kept) and reinstalled, with a typed warning. Any
   * other failure (a scan failure elsewhere in the tree, a permission error, an indeterminate index)
   * establishes nothing about the seed: it is left untouched and the install is skipped for this
   * startup ('skip'). Only when there is no system/ copy is a legacy copy (the memory search order)
   * examined; an unreadable legacy copy is reported and left in place, and never blocks the system/
   * install.
   */
  private async findExistingSeedMemory(seedFileName: string): Promise<Memory | undefined | 'skip' | { reference: string; cause: unknown }> {
    const systemReference = `system/${seedFileName}`;
    try {
      return this.foundSeed(seedFileName, await this.loadStoredReference(systemReference, { optional: true }));
    } catch (error) {
      if (isRejectedDefinition(error)) {
        return { reference: systemReference, cause: error };
      }
      if (!isProvenAbsence(error)) {
        logger.warn(`[MemoryManager] Seed memory '${systemReference}' could not be examined; left untouched, install skipped`,
          { reason: elementReadFailure(error, systemReference).message });
        return 'skip';
      }
    }
    const legacy = storageReferenceFromPath(path.relative(this.memoriesDir, await this.resolveMemoryPath(seedFileName)));
    try {
      if (legacy === systemReference) return this.absentSeed(seedFileName);
      return this.foundSeed(seedFileName, await this.loadStoredReference(legacy, { optional: true }));
    } catch (error) {
      if (!isProvenAbsence(error)) {
        logger.warn(`[MemoryManager] Legacy seed copy '${legacy}' could not be read; left in place, installing '${systemReference}'`,
          { reason: elementReadFailure(error, legacy).message });
      }
      return this.absentSeed(seedFileName);
    }
  }

  private foundSeed(seedFileName: string, memory: Memory): Memory {
    logger.info(`[MemoryManager] ✅ Step 7: Found existing seed memory '${seedFileName}'`);
    logger.info(`[MemoryManager] Existing file location: ${memory.getFilePath()}`);
    return memory;
  }

  private absentSeed(seedFileName: string): undefined {
    logger.info(`[MemoryManager] ℹ️  Step 7: Seed memory '${seedFileName}' not found in portfolio, will install fresh`);
    return undefined;
  }

  /** Move a rejected installed seed to the user backups (its bytes kept) so the fresh seed replaces it. */
  private async backUpUnreadableSeed(reference: string, cause: unknown): Promise<void> {
    const backup = await this.moveToUserBackup(path.join(this.memoriesDir, reference));
    logger.warn(`[MemoryManager] Seed memory '${reference}' could not be read; backed up to '${backup}' and reinstalled`,
      { reason: elementReadFailure(cause, reference).message });
  }

  private seedRemoval(
    existingMemory: Memory,
    seedFileName: string
  ): string | false {
    logger.info(`[MemoryManager] Step 8: Analyzing existing seed memory content...`);
    const entries = existingMemory.getAllEntries();
    logger.debug(`[MemoryManager] Found ${entries.length} entries in existing memory`);

    if (this.seedEntriesHaveContent(entries)) {
      // FIX #1430: Reinstalling deletes the memory from cache, losing activation status.
      logger.info(`[MemoryManager] ✅ Seed memory already installed with content - skipping reinstallation`);
      logger.info(`[MemoryManager] 🎉 Seed memory installation check complete (already installed)`);
      return false;
    }

    logger.info(`[MemoryManager] Step 9: Existing seed memory is empty (${entries.length} entries), will reinstall`);
    return existingMemory.getFilePath() ?? seedFileName;
  }

  private async admitSeed(memory: Memory): Promise<void> {
    const original = memory.metadata.name;
    try {
      await this.checkSeedForm(memory);
      if (this.memoryUpgrade && legacySaveName(memory.metadata.name) !== undefined) await this.checkSeedForm(memory);
    } catch (error) {
      logger.error('[MemoryManager] ❌ Failed to save seed memory:', error);
      throw error;
    } finally {
      memory.metadata.name = original;
    }
  }

  private async checkSeedForm(memory: Memory): Promise<void> {
    const repaired = legacySaveName(memory.metadata.name);
    if (repaired !== undefined) memory.assignName(repaired);
    const attempt = {};
    this.validateSaveValues(memory, attempt);
    this.calculateContentHash(memory);
    const { relativePath } = await this.normalizeAndValidatePath(await this.resolveMemorySavePath(memory));
    await this.assertPersistable(memory, relativePath, {attempt});
  }

  private seedEntriesHaveContent(entries: ReturnType<Memory['getAllEntries']>): boolean {
    if (entries.length === 0) return false;
    if (entries.length > 1) return true;

    const content = entries[0].content.trim();
    logger.debug(`[MemoryManager] Single entry content length: ${content.length} chars`);
    const hasContent = content !== 'entries: []' && content !== '';
    if (!hasContent) logger.info(`[MemoryManager] Entry appears empty (entries: [] or blank)`);
    return hasContent;
  }

  private async deleteExistingSeedMemory(seedFileName: string): Promise<void> {
    logger.info(`[MemoryManager] Step 10: Removing existing seed memory...`);
    try {
      if (!isWritableStorageLayer(this.storageLayer)) {
        const { absolutePath } = await this.normalizeAndValidatePath(seedFileName);
        await this.moveToUserBackup(absolutePath, true);
      }
      await this.delete(seedFileName);
      logger.info(`[MemoryManager] ✅ Removed existing seed memory, will install latest version`);
    } catch (error) {
      logger.error(`[MemoryManager] ❌ Failed to delete existing seed memory:`, error);
      throw error;
    }
  }

  private async parseSeedMemory(seedContent: string, events: SecurityEvent[]): Promise<Memory> {
    try {
      const memory = await this.importMemory(seedContent, 'yaml', events);
      logger.info(`[MemoryManager] ✅ Successfully parsed seed memory`);
      logger.debug(`[MemoryManager] Memory name: ${memory.metadata.name}`);
      return memory;
    } catch (error) {
      logger.error(`[MemoryManager] ❌ Failed to parse seed content:`, error);
      throw error;
    }
  }

  private configureSeedMemory(memory: Memory): void {
    logger.info(`[MemoryManager] Step 13: Setting memory type to SYSTEM and autoLoad...`);
    const metadata = memory.metadata as MemoryMetadata;
    metadata.memoryType = MemoryType.SYSTEM;
    metadata.autoLoad = true;
    metadata.priority = 1;
    logger.debug(`[MemoryManager] Memory type: ${metadata.memoryType}, autoLoad: ${metadata.autoLoad}, priority: ${metadata.priority}`);
  }

  private async saveSeedMemory(memory: Memory): Promise<void> {
    try {
      await this.save(memory);
      logger.info(`[MemoryManager] ✅ Successfully saved seed memory`);
      logger.info(`[MemoryManager] Saved to: ${memory.getFilePath()}`);
    } catch (error) {
      logger.error(`[MemoryManager] ❌ Failed to save seed memory:`, error);
      throw error;
    }
  }


  /**
   * Find memories matching a predicate
   */
  override async find(predicate: (element: Memory) => boolean): Promise<Memory | undefined> {
    const memories = await this.list();
    return memories.find(predicate);
  }
  
  /**
   * Find multiple memories matching a predicate
   */
  override async findMany(predicate: (element: Memory) => boolean): Promise<Memory[]> {
    const memories = await this.list();
    return memories.filter(predicate);
  }
  
  /**
   * Delete a memory file
   * SECURITY: Validates path and logs deletion
   */
  override async delete(filePath: string, onCommitted?: () => void): Promise<void> {
    if (this.guardedUpdateAdapter) throw new Error('Dormant memory adapter supports UPDATE only');
    try {
      await super.delete(filePath, onCommitted);
    } catch (error) {
      // Preserve idempotent delete semantics: ENOENT is not an error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  override async resolveDeletionTarget(identifier: string): Promise<ElementDeletionTarget<Memory>> {
    if (isWritableStorageLayer(this.storageLayer)) return super.resolveDeletionTarget(identifier);
    if (!this.storageLayer.isExactStorageReference(identifier, this.getFileExtension())) return super.resolveDeletionTarget(identifier);
    const reference = storageReferenceFromPath(path.relative(this.memoriesDir, await this.validateAndResolvePath(identifier)));
    return super.resolveDeletionTarget(reference);
  }

  /**
   * The memory path policy, then the shared reference syntax every stored read applies, is the
   * caller-syntax check for a memory reference used as a path: a reference it passes is one the
   * stored read accepts.
   */
  protected override async validateCallerReference(reference: string): Promise<void> {
    if (isWritableStorageLayer(this.storageLayer)) return;
    try {
      await this.validateAndResolvePath(reference);
    } catch (error) {
      // A wrong extension is coded as absence; every other refusal is caller syntax, as for every type.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
      throw this.pathRejection(error);
    }
    await super.validateCallerReference(reference);
  }

  override async deleteResolved(target: ElementDeletionTarget<Memory>, onCommitted?: () => void): Promise<DeletionReport> {
    if (this.guardedUpdateAdapter) throw new Error('Dormant memory adapter supports UPDATE only');
    const report = await super.deleteResolved(target, onCommitted);
    const indexKey = isWritableStorageLayer(this.storageLayer)
      ? target.storageIdentity : path.join(this.memoriesDir, target.storageIdentity);
    const namespacedIndexKey = this.memoryHashKey(indexKey);
    const hash = this.contentHashByPath.get(namespacedIndexKey);
    if (hash) {
      this.contentHashIndex.delete(hash);
      this.contentHashByPath.delete(namespacedIndexKey);
    }
    return report;
  }
  
  /**
   * Check if a memory exists.
   *
   * DB mode: delegate to base, which consults the storage-layer name index.
   * File mode: qualify the memory extension, then apply the shared exact-reference storage policy.
   */
  override async exists(filePath: string): Promise<boolean> {
    if (isWritableStorageLayer(this.storageLayer)) {
      return super.exists(filePath);
    }
    // The memory path policy refuses a caller reference directly; a non-memory extension is absence by construction.
    let fullPath: string;
    try {
      fullPath = await this.validateAndResolvePath(filePath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw cause;
    }
    return super.exists(storageReferenceFromPath(path.relative(this.memoriesDir, fullPath)));
  }
  
  /**
   * Create a new memory with metadata
   */
  async create(metadata: Partial<MemoryMetadata> & { content?: string; instructions?: string }, intent?: DefinitionIntent): Promise<Memory> {
    if (this.guardedUpdateAdapter) throw new Error('Dormant memory adapter supports UPDATE only');
    // This API creates one initial entry from content; entries belong to structured definitions.
    if (Object.hasOwn(metadata, 'entries')) {
      const message = 'Memory create does not support metadata.entries; supply content or author a structured memory definition';
      throw new ElementRequestValidationError([message], [{path: 'entries', message}]);
    }
    const patch = memoryRequestPatch({fields: metadata, prefix: ''});
    // Use specialized validator for input validation
    const validationResult = await this.validateAuthoredCreate({...metadata, entries: metadata.content === undefined ? [] : [{content: metadata.content}]}, {
      name: metadata.name,
      description: metadata.description
    }, intent);

    if (!validationResult.isValid) {
      throw new Error(`Validation failed: ${validationResult.errors.join(', ')}`);
    }

    // Log warnings if any
    if (validationResult.warnings.length > 0) {
      logger.warn(`Memory creation warnings: ${validationResult.warnings.join(', ')}`);
    }

    const requested = canonicalElementName(metadata.name ?? "");
    const name = authoredMemoryName(requested);
    const memory = await this.saveNewElement(name, async options => {
      // Separate content and instructions from metadata fields
      // Creation always assigns a fresh identity; only loading restores one.
      const { content, instructions, ...metadataFields } = metadata;
      overlayMemoryRequest(metadataFields, patch);
      delete metadataFields.unique_id;
      metadataFields.name = name;

      // Create instance
      const memory = new Memory(metadataFields, this.metadataService, this, this._retentionPolicyService);

      // Set instructions if provided (v2.0 dual-field: memory-level directives)
      if (instructions) {
        memory.instructions = instructions;
      }

      // Add initial entry if content provided (moved from createElement handler)
      if (content) {
        await memory.addEntry(content);
      }

      // Save (moved from createElement handler)
      await this.validatePreparedRequest(memory, await this.resolveMemorySavePath(memory), 'metadata.');
      await this.save(memory, undefined, options);
      return memory;
    });
    // Note: No reload() here — save() caches the element correctly.
    // See Issue #491 for why PersonaManager's reload-after-create was removed.

    if (requested !== name) this.recordLegacyNameRepair(requested, name);
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_CREATED,
      severity: 'LOW',
      source: 'MemoryManager.create',
      details: `Memory created: ${memory.metadata.name} with ${(memory.metadata as MemoryMetadata).storageBackend} backend`
    });
    logger.info(`Memory created: ${memory.metadata.name}`);
    return memory;
  }
  
  /**
   * Parse YAML data for import
   * Extracted to reduce cognitive complexity (SonarCloud)
   * @private
   */
  private parseYamlForImport(data: string): { parsed: any; markdownContent: string | undefined } {
    // Use SerializationService for consistent parsing
    const result = this.serializationService.parseFrontmatter(data, {
      maxYamlSize: MEMORY_CONSTANTS.MAX_YAML_SIZE,
      validateContent: true,
      source: 'MemoryManager.parseYamlForImport',
      schema: 'json'  // FIX #1430: Preserve booleans (autoLoad) and numbers (priority)
    });

    return {
      parsed: result.data,
      markdownContent: result.content
    };
  }

  /**
   * Create memory from parsed data
   * Extracted to reduce cognitive complexity (SonarCloud)
   * @private
   */
  private async createMemoryFromParsed(
    parsed: any,
    markdownContent: string | undefined, events?: SecurityEvent[]
  ): Promise<Memory> {
    // Handle different structures from YAML parsing
    // Support both formats (see commit feb5ce0 on main):
    // 1. Frontmatter-style (seed files): metadata fields at top level
    // 2. Saved memory files: nested under 'metadata' key
    // This matches main's parseMemoryFile logic: yamlData.metadata || yamlData
    const metadata = parsed.metadata || parsed;
    assertMemoryValues(metadata);
    applyMemoryValues(metadata, metadata);
    const entries = parsed.entries || parsed.data?.entries;

    // Validate required fields
    if (!metadata?.name) {
      throw new Error('Memory must have metadata with name');
    }

    // Create memory instance
    const memory = new Memory(metadata, this.metadataService, this, this._retentionPolicyService);

    memory.collectImportEvents(events);
    try {
      if (typeof parsed.instructions === 'string') memory.instructions = parsed.instructions;

      // Preserve the complete imported definition, including root-level extensions.
      if (entries || parsed.extensions) {
        memory.deserialize(JSON.stringify({
          id: memory.id,
          type: memory.type,
          version: memory.version,
          metadata: memory.metadata,
          extensions: parsed.extensions,
          entries: entries ?? []
        }));
      }

      // If markdown content exists after the frontmatter, add it as a memory entry
      // This preserves content from seed memories and imported YAML files with markdown sections
      if (markdownContent?.trim()) {
        await memory.addEntry(
          markdownContent.trim(),
          [],  // tags
          { importedAt: new Date().toISOString() },  // metadata
          'import'  // source
        );
      }

    } finally {
      memory.collectImportEvents();
    }
    return memory;
  }

  /**
   * Import a memory from JSON/YAML string
   * SECURITY: Full validation of imported content
   * @param data JSON or YAML string containing memory data
   * @param format Format of the input data ('json' or 'yaml')
   * @returns Promise resolving to the imported Memory instance
   * @throws {Error} When JSON/YAML parsing fails
   * @throws {Error} When imported data is missing required fields
   * @throws {Error} When YAML content exceeds maximum allowed size
   * @throws {Error} When imported memory fails validation
   */
  override async importElement(
    data: string,
    format: MemoryFormat = 'yaml'
  ): Promise<Memory> {
    return this.importMemory(data, format);
  }

  private async importMemory(data: string, format: MemoryFormat, events?: SecurityEvent[]): Promise<Memory> {
    if (this.guardedUpdateAdapter) throw new Error('Dormant memory adapter supports UPDATE only');
    try {
      let parsed: any;
      let markdownContent: string | undefined;

      if (format === 'json') {
        parsed = JSON.parse(data);
      } else {
        // HIGH SEVERITY FIX: Use secure YAML parsing
        // Memory import expects pure YAML (not frontmatter), so we parse it securely
        try {
          const result = this.parseYamlForImport(data);
          parsed = result.parsed;
          markdownContent = result.markdownContent;
        } catch (yamlError) {
          throw new Error(`Invalid YAML: ${yamlError}`);
        }

        // Validate it's an object
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('YAML must contain an object');
        }
      }

      correctStoredMemory(parsed);
      return await this.createMemoryFromParsed(parsed, markdownContent, events);

    } catch (error) {
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.MEMORY_IMPORT_FAILED,
        severity: 'MEDIUM',
        source: 'MemoryManager.importElement',
        details: `Failed to import memory: ${error}`
      });
      if (error instanceof ElementRequestValidationError) throw error;
      throw new Error(`Failed to import memory: ${error}`);
    }
  }
  
  /**
   * Export a memory to YAML string
   */
  override exportElement(
    element: Memory,
    format: MemoryFormat = 'yaml'
  ): Promise<string> {
    try {
    if (format === 'json') {
      return Promise.resolve(JSON.stringify(element.definitionExportData(JSON.parse(element.serialize())), null, 2));
    }

    const stats = element.getStats();
    const data = element.definitionExportData({
      stats: {
        totalEntries: stats.totalEntries,
        totalSize: stats.totalSize,
        oldestEntry: stats.oldestEntry?.toISOString(),
        newestEntry: stats.newestEntry?.toISOString()
      },
      entries: JSON.parse(element.serialize()).entries
    });

    // SECURITY FIX: Use secure YAML dumping
    // FIX #1430: Use JSON_SCHEMA to preserve booleans (autoLoad) and numbers (priority)
    // JSON_SCHEMA = FAILSAFE + bool/int/float/null (safer than DEFAULT which adds timestamps)
    return Promise.resolve(this.serializationService.dumpYaml(data, {
      schema: 'json',
      noRefs: true,
      skipInvalid: true,
      sortKeys: true
    }));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  protected override parseMetadata(data: any): Promise<MemoryMetadata> {
    return this.reader.parseMetadata(data);
  }

  protected override createElement(metadata: MemoryMetadata, content: string, options?: { quietMemory?: boolean; trial?: boolean }): Memory {
    return this.reader.createElement(metadata, content, options);
  }

  /** Preserve entry identities in request projections instead of the human-readable content view. */
  override definitionRequestFields(element: Memory): Record<string, unknown> {
    const entries = element.getAllEntries();
    const content = this.serializeMemoryDefinition(element, undefined, true);
    return {...super.definitionRequestFields(element), entries, content, serializedDefinitionSize: content.length};
  }

  protected override serializeElement(element: Memory): Promise<string> {
    try {
      return Promise.resolve(this.serializeMemoryDefinition(element));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private serializeMemoryDefinition(element: Memory, rawName = this.consoleSerializationNames.get(element), baseline = false): string {
    const stats = element.getStats();
    // Issue #755: Serialize type as singular and persist unique_id
    const metadata = {...structuredClone(element.metadata)};
    dropMemoryRequestKeys(metadata);
    if (!baseline) assertMemoryValues(metadata);
    applyMemoryValues(metadata, metadata);
    if (rawName !== undefined) metadata.name = rawName;
    metadata.type = toSingularLabel(ElementType.MEMORY) as any;
    (metadata as any).format_version = 'v2';  // Fix #912/#918: Explicit format marker
    (metadata as any).unique_id = element.id;
    const payload: Record<string, unknown> = {
      metadata,
      ...(element.instructions ? { instructions: element.instructions } : {}),
      extensions: element.persistedExtensionFields().extensions ?? memoryMirrorsForWrite(element.extensions ?? {}, metadata),
      stats: {
        totalEntries: stats.totalEntries,
        totalSize: stats.totalSize,
        oldestEntry: stats.oldestEntry?.toISOString(),
        newestEntry: stats.newestEntry?.toISOString(),
        topTags: Array.from(stats.tagFrequency.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([tag, count]) => ({ tag, count }))
      },
      entries: JSON.parse(element.serialize()).entries
    };

    // FIX #1430: Use JSON_SCHEMA to preserve booleans (autoLoad) and numbers (priority)
    // JSON_SCHEMA = FAILSAFE + bool/int/float/null (safer than DEFAULT which adds timestamps)
    return this.serializationService.dumpYaml(payload, {
      schema: 'json',
      noRefs: true,
      skipInvalid: true,
      sortKeys: true
    });
  }
  
  /**
   * Validate a memory element
   */
  override validate(element: Memory): ElementValidationResult {
    return element.validate();
  }
  
  /**
   * Validate and resolve a file path
   * SECURITY: Prevents directory traversal attacks
   */
  override validatePath(filePath: string): boolean {
    try {
      // Perform synchronous validation checks
      const normalized = path.normalize(filePath);
      
      // Check for path traversal attempts
      if (normalized.includes('..') || path.isAbsolute(normalized)) {
        return false;
      }
      
      // Ensure proper extension
      if (!normalized.endsWith('.md') && !normalized.endsWith('.yaml') && !normalized.endsWith('.yml')) {
        return false;
      }
      
      return true;
    } catch {
      return false;
    }
  }
  
  /**
   * Get the element type this manager handles
   */
  override getElementType(): ElementType {
    return ElementType.MEMORY;
  }

  /**
   * Get the file extension for memory files
   */
  override getFileExtension(): string {
    return ELEMENT_FILE_EXTENSIONS.memories;
  }
  
  // Private helper methods
  
  /**
   * Validate and resolve a file path to prevent security issues
   * @param filePath Path to validate and resolve
   * @returns Promise resolving to the validated full path
   * @throws {Error} When path contains traversal attempts (../)
   * @throws {Error} When path is absolute or invalid
   * @throws {Error} When file extension is not allowed (.md, .yaml, .yml)
   * @throws {Error} When resolved path would be outside memories directory
   */
  private validateAndResolvePath(filePath: string): Promise<string> {
    try {
    // SECURITY FIX: Comprehensive path validation
    // Enhanced validation inspired by Jeet Singh (@jeetsingh008) - PR #1035

    // First normalize the path to resolve any ./ or ../ sequences
    const normalized = path.normalize(filePath);

    // Check for path traversal attempts - both in original and normalized
    // Check both the normalized path and the original for any traversal patterns
    if (normalized.includes('..') ||
        filePath.includes('..') ||
        path.isAbsolute(normalized) ||
        path.isAbsolute(filePath)) {
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'HIGH',
        source: 'MemoryManager.validateAndResolvePath',
        details: `Blocked path traversal attempt: ${filePath}`
      });
      throw new ValidationError('Invalid file path: Path traversal detected');
    }
    
    // Ensure proper extension - memories should only be .yaml or .yml.
    // A reference outside the memory extension domain cannot identify a memory definition.
    // Keep that domain miss typed so resolver fallback can try its next candidate.
    if (!acceptedExtensions(ELEMENT_FILE_EXTENSIONS.memories).some(extension => normalized.toLowerCase().endsWith(extension))) {
      throw new ElementMissingError(filePath, undefined);
    }
    
    // Construct full path
    const fullPath = path.join(this.memoriesDir, normalized);
    
    // Verify it's within memories directory
    const relative = path.relative(this.memoriesDir, fullPath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('File path must be within memories directory');
    }
    
    return Promise.resolve(fullPath);
    } catch (error) {
      return Promise.reject(error);
    }
  }
  
  /** The same loader normalization used by console discovery hints. */
  private normalizeMemoryName(input: string): string;
  private normalizeMemoryName(input: string, mode: 'skip-invalid'): string | undefined;
  private normalizeMemoryName(input: string, mode?: 'skip-invalid'): string | undefined {
    const checked = this.reader.validateMemoryName(input);
    if ('name' in checked) return checked.name;
    // Unrelated discovery hints may be unreadable; raw matches still undergo
    // strict hydration and all genuine matching candidates count for ambiguity.
    if (mode === 'skip-invalid') return undefined;
    throw checked.refusal;
  }

  /**
   * Estimate tokens in memory content (rough approximation)
   * Uses 1 token ≈ 0.75 words for English text
   * @param content Memory content to estimate
   * @returns Estimated token count
   */
  public estimateTokens(content: string): number {
    if (!content || typeof content !== 'string') return 0;

    // Simple word count approximation
    const words = content.trim().split(/\s+/).length;

    // 1 token ≈ 0.75 words (conservative estimate)
    return Math.ceil(words / 0.75);
  }

  private async activateAutoLoadMemory(memory: Memory, errors: string[], counts: {loaded: number; skipped: number; totalTokens: number}, assertCurrent?: () => void): Promise<void> {
        try {
          const memoryName = memory.metadata.name || 'unknown';

          let estimatedTokens = 0;
          const activated = await this.activateResolved(memory, {assertCurrent}, () => {
            const validation = memory.validate();
            if (!validation.valid) {
              const errorMsg = `Validation failed for '${memoryName}': ${validation.errors?.map(e => e.message).join(', ')}`;
              errors.push(errorMsg);
              logger.warn(`[MemoryManager] ${errorMsg}`);
              return false;
            }
            estimatedTokens = this.estimateTokens(memory.content || '');
            return true;
          });
          if (!activated) { counts.skipped++; return; }
          counts.loaded++;
          counts.totalTokens += estimatedTokens;

          logger.info(`[MemoryManager] Auto-loaded: ${memoryName} (~${estimatedTokens} tokens)`);

          // Routine auto-load — debug only (was flooding security buffer)
          logger.debug(`[MemoryManager] Auto-loaded: ${memoryName} (~${estimatedTokens} tokens, priority: ${(memory.metadata as any).priority})`);


        } catch (error) {
          if (assertCurrent) throw error;
          const memoryName = memory.metadata.name || 'unknown';
          const errorMsg = `Failed to load '${memoryName}': ${error instanceof Error ? error.message : String(error)}`;
          errors.push(errorMsg);
          logger.warn(`[MemoryManager] ${errorMsg}`);
          counts.skipped++;
        }
  }

  /**
   * Load and activate auto-load memories during server initialization
   * Issue #1430: Auto-load baseline memories feature
   *
   * This method is called by Container.preparePortfolio() during server startup
   * to automatically load memories marked with autoLoad: true
   *
   * Architecture Note:
   * This implementation follows the DI-aligned pattern where managers own all operations
   * for their element type. Auto-load logic lives in MemoryManager (not ServerStartup)
   * because MemoryManager already owns all memory operations (CRUD, activation, etc.)
   *
   * @returns Promise resolving to auto-load statistics
   */
  async loadAndActivateAutoLoadMemories(assertCurrent?: () => void): Promise<{
    loaded: number;
    skipped: number;
    totalTokens: number;
    errors: string[];
  }> {
    assertCurrent?.();
    const startTime = Date.now();
    const counts = { loaded: 0, skipped: 0, totalTokens: 0 };
    const errors: string[] = [];

    try {
      // Check for emergency disable
      const emergencyDisabled = process.env.DOLLHOUSE_DISABLE_AUTOLOAD === 'true';
      if (emergencyDisabled) {
        logger.info('[MemoryManager] Auto-load disabled via DOLLHOUSE_DISABLE_AUTOLOAD');
        // Keep as security event — emergency disable is a notable operational decision
        SecurityMonitor.logSecurityEvent({
          type: 'MEMORY_LOADED',
          severity: 'MEDIUM',
          source: 'MemoryManager.loadAndActivateAutoLoadMemories',
          details: 'Auto-load memories disabled via emergency environment variable',
          additionalData: { reason: 'DOLLHOUSE_DISABLE_AUTOLOAD=true' }
        });
        return { loaded: 0, skipped: 0, totalTokens: 0, errors: [] };
      }

      // Install seed memories first
      if (!this.guardedUpdateAdapter) {
        await this.installSeedMemories();
        assertCurrent?.();
      }

      // Get auto-load memories
      const report = await this.getAutoLoadMemoryReport(assertCurrent);
      const autoLoadMemories = report.items;
      errors.push(...report.failures.map(failure => `${failure.reference ?? 'collection'}: ${failure.error.message}`));
      if (!report.complete) logger.warn(collectionReportNotice(report));
      assertCurrent?.();

      if (autoLoadMemories.length === 0 && report.complete) {
        logger.debug('[MemoryManager] No auto-load memories configured');
        return { loaded: 0, skipped: 0, totalTokens: 0, errors: [] };
      }

      logger.info(`[MemoryManager] Found ${autoLoadMemories.length} auto-load memories`);

      // Complete each activation and its binding checks before starting the next.
      await visitSequentially(autoLoadMemories.values(), async (memory) => {
        await this.activateAutoLoadMemory(memory, errors, counts, assertCurrent);
        assertCurrent?.();
      });

      const { loaded, skipped, totalTokens } = counts;
      const elapsedTime = Date.now() - startTime;
      logger.info(
        `[MemoryManager] Auto-load complete: ${loaded} memories activated ` +
        `(~${totalTokens} tokens), ${skipped} skipped, ${errors.length} errors, ${elapsedTime}ms`
      );

      // Summary event — fires once per startup, keep as security event
      SecurityMonitor.logSecurityEvent({
        type: 'MEMORY_LOADED',
        severity: 'LOW',
        source: 'MemoryManager.loadAndActivateAutoLoadMemories',
        details: `Auto-load complete: ${loaded} loaded, ${skipped} skipped, ${errors.length} errors`,
        additionalData: {
          loadedCount: loaded,
          skippedCount: skipped,
          errorCount: errors.length,
          totalTokens,
          loadTimeMs: elapsedTime
        }
      });

      assertCurrent?.();
      return { loaded, skipped, totalTokens, errors };

    } catch (error) {
      if (assertCurrent) throw error;
      // Don't fail startup if auto-load fails, but provide detailed diagnostics
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorType = error instanceof Error ? error.constructor.name : 'Unknown';

      logger.warn(
        `[MemoryManager] Failed to load auto-load memories (${errorType}): ${errorMessage}`
      );

      // Log failure
      SecurityMonitor.logSecurityEvent({
        type: 'MEMORY_LOAD_FAILED',
        severity: 'MEDIUM',
        source: 'MemoryManager.loadAndActivateAutoLoadMemories',
        details: `Auto-load memories failed: ${errorType} - ${errorMessage}`,
        additionalData: {
          errorType,
          errorMessage,
          loadTimeMs: Date.now() - startTime
        }
      });

      return { loaded: 0, skipped: 0, totalTokens: 0, errors: [errorMessage] };
    }
  }
}
