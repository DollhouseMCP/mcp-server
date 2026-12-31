/**
 * MemoryStorageLayer - IStorageLayer implementation for multi-directory memory scanning.
 *
 * Memories use pure YAML across a multi-directory layout:
 *   system/       — System-provided memories
 *   adapters/     — Adapter-specific memories
 *   YYYY-MM-DD/   — User-created date-folder memories
 *   (root)        — Legacy root-level memories
 *
 * Shares the file scan lifecycle with ElementStorageLayer while retaining
 * multi-directory enumeration and _index.json cold-start persistence.
 */

import { DEFAULT_MEMORY_NAME } from '../elements/memories/constants.js';
import { sanitizeStorageError } from './StorageScanError.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import { mapStorageItems } from './mapStorageItems.js';
import { FileStorageLayerBase, type DirScanState } from './FileStorageLayerBase.js';
import { DirectoryStateCache, MAX_CACHED_DIRECTORY_STATES } from './DirectoryStateCache.js';
import * as path from 'node:path';
import { logger } from '../utils/logger.js';
import type { IStorageBackend } from './IStorageBackend.js';
import { type ElementIndexEntry, type ManifestDiffResult } from './types.js';
import { FileStorageBackend } from './FileStorageBackend.js';
import { MemoryMetadataExtractor } from './MemoryMetadataExtractor.js';
import { MemoryIndexFile } from './MemoryIndexFile.js';
import { MemoryIndexPersistence } from './MemoryIndexPersistence.js';
import { FileStateTable } from './FileStateTable.js';
import { type FileOperationsService, isAbsentPathError } from '../services/FileOperationsService.js';
import type { FreshCollectionSnapshot, UnindexedEntry } from './IStorageLayer.js';
import { ELEMENT_FILE_EXTENSIONS, filenameKey } from './ElementNameKeys.js';
import { ValidationError } from '../security/errors.js';


export interface MemoryStorageLayerOptions {
  /** Absolute path to the memories directory */
  memoriesDir: string;
  /** Minimum milliseconds between full scans (default: 1000) */
  scanCooldownMs?: number;
  /** Override the storage backend (useful for testing) */
  storageBackend?: IStorageBackend;
  retainDirectoryState?: (dir: string) => boolean;
  onFailedRecordRecovered?: (reference: string) => void;
  /** Debounce interval for _index.json writes (default: 2000) */
  indexDebounceMs?: number;
  /** Maximum total wait for all final persistence flushes (default: 5000). */
  shutdownFlushTimeoutMs?: number;
  /** File filter predicate (e.g., exclude backup files) */
  fileFilter?: (filename: string) => boolean;
  /**
   * Dynamic per-user directory resolver. Same pattern as
   * ElementStorageLayer.elementDirResolver — when present, overrides the
   * static `memoriesDir` at call time for multi-user HTTP mode.
   */
  memoriesDirResolver?: () => string;
}

const DATE_FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Per-directory scan state for multi-user mode. Each user's memories
 * directory gets its own independent manifest, index, cooldown, and
 * index file — no cross-user data leakage.
 */
interface MemoryDirScanState extends DirScanState {
  persistence: MemoryIndexPersistence;
}

export class MemoryStorageLayer extends FileStorageLayerBase<MemoryDirScanState> {
  protected readonly fileExtension = ELEMENT_FILE_EXTENSIONS.memories;
  private shutdown: Promise<void> | undefined;
  private readonly warnedDirtyStates = new WeakSet<MemoryDirScanState>();
  private readonly retainDirectoryState?: (dir: string) => boolean;
  private readonly staticMemoriesDir: string;
  private readonly memoriesDirResolver?: () => string;
  private readonly indexDebounceMs: number;
  private readonly shutdownFlushTimeoutMs: number;
  private readonly fileFilter?: (filename: string) => boolean;

  constructor(
    private readonly fileOps: FileOperationsService,
    options: MemoryStorageLayerOptions
  ) {
    super(options.storageBackend ?? new FileStorageBackend(fileOps),
      new DirectoryStateCache<MemoryDirScanState>(
        (state, dir) => this.isIdleDirectory(state, dir),
        state => state.persistence.dispose(),
      ), options.scanCooldownMs, options.onFailedRecordRecovered);
    this.retainDirectoryState = options.retainDirectoryState;
    this.staticMemoriesDir = options.memoriesDir;
    this.memoriesDirResolver = options.memoriesDirResolver;
    this.indexDebounceMs = options.indexDebounceMs ?? 2000;
    this.shutdownFlushTimeoutMs = options.shutdownFlushTimeoutMs ?? 5000;
    this.fileFilter = options.fileFilter;
  }

  private isIdleDirectory(state: MemoryDirScanState, dir: string): boolean {
    if (state.table.hasUnsavedChanges()) {
      if (this.dirStates.size > MAX_CACHED_DIRECTORY_STATES && !this.warnedDirtyStates.has(state)) {
        this.warnedDirtyStates.add(state);
        logger.warn('MemoryStorageLayer: retaining unsaved directory state beyond cache capacity');
      }
      return false;
    }
    return !state.persistence.hasPendingWrite() && !this.retainDirectoryState?.(dir);
  }

  /** The active memories directory — dynamic when a resolver is present. */
  private get memoriesDir(): string {
    return this.memoriesDirResolver ? this.memoriesDirResolver() : this.staticMemoriesDir;
  }

  // ---- IStorageLayer implementation ----

  async flushIndex(): Promise<void> {
    await this.getState().persistence.flush();
  }

  async listSummaries(options?: { includePublic?: boolean; preserveDuplicates?: boolean; freshMetadata?: boolean }): Promise<ElementIndexEntry[]> {
    if (options?.freshMetadata) return this.readFreshSummariesAtDirectory(this.memoriesDir, options.preserveDuplicates === true);
    // File-mode memories are single-user per installation; includePublic is a
    // no-op here until Step 4.5 delivers the per-user layout + shared/ dir.
    const state = this.getState();
    await this.scan();
    return options?.preserveDuplicates ? state.table.entries() : state.table.ownerEntries();
  }

  /** The fresh inventory as a typed snapshot: readable entries plus every unreadable file's evidence. */
  override async readFreshCollection(options: { preserveDuplicates?: boolean } = {}): Promise<FreshCollectionSnapshot> {
    const { entries, unindexed } = await this.readFreshAtDirectory(this.memoriesDir, options.preserveDuplicates === true);
    return { entries, unindexed };
  }

  /** Internal scoped discovery using the injected backend/filter, without index publication; any unreadable file refuses. */
  async readFreshSummariesAtDirectory(dir: string, preserveDuplicates = false): Promise<ElementIndexEntry[]> {
    const snapshot = await this.readFreshAtDirectory(dir, preserveDuplicates);
    if (snapshot.refusal !== undefined) throw snapshot.refusal;
    return snapshot.entries;
  }

  private async readFreshAtDirectory(dir: string, preserveDuplicates: boolean):
    Promise<{ entries: ElementIndexEntry[]; unindexed: ReadonlyMap<string, UnindexedEntry>; refusal?: unknown }> {
    this.assertActive();
    let paths: string[];
    try {
      const subdirs = await this.discoverSubdirectoriesForDir(dir);
      paths = await this.enumerateYamlFiles(dir, subdirs, true);
    } catch (error) { throw sanitizeStorageError(error, dir); }
    const entries: ElementIndexEntry[] = [];
    const failures = new Map<string, UnindexedEntry>();
    let refusal: unknown;
    // Keep each read/stat pair ordered; a failed file is recorded with its evidence, never skipped.
    await visitSequentially(paths.values(), async filePath => {
      const absolutePath = path.join(dir, filePath);
      try {
        const content = await this.readEntryContent(dir, filePath);
        const meta = await this.backend.stat(absolutePath);
        entries.push(this.buildEntry(content, filePath, meta));
      } catch (error) {
        if (isAbsentPathError(error)) return;
        const safe = sanitizeStorageError(error, dir, absolutePath);
        refusal ??= safe;
        failures.set(filePath, this.freshFailure(error, safe, filePath));
      }
    });
    this.assertActive();
    const result = preserveDuplicates ? entries : MemoryStorageLayer.ownersOf(entries);
    return { entries: result, unindexed: failures, refusal };
  }

  private static ownersOf(entries: readonly ElementIndexEntry[]): ElementIndexEntry[] {
    const table = new FileStateTable();
    for (const entry of entries) table.applySaved(entry.filePath, entry.mtimeMs, entry);
    return table.ownerEntries();
  }

  /** A never-parsed fresh-inventory failure: it could hold only its filename key, and it is logged here. */
  private freshFailure(error: unknown, safe: unknown, filePath: string): UnindexedEntry {
    const reason = safe instanceof Error ? safe.message : String(safe);
    const code = (error as NodeJS.ErrnoException)?.code;
    const details = { reference: filePath, reason, ...(code === undefined ? {} : { code }) };
    // A reference-policy refusal is a security signal; a parse or storage failure is a warning.
    if (error instanceof ValidationError) logger.error('MemoryStorageLayer: fresh inventory refused a stored memory reference', details);
    else logger.warn('MemoryStorageLayer: fresh inventory could not read a memory', details);
    return { reason, name: error instanceof Error ? error.name : typeof error, candidateNames: [filenameKey(filePath)],
      unattributed: true, ...(code === undefined ? {} : { code }) };
  }

  async getIndexedPaths(): Promise<string[]> {
    const state = this.getState();
    await this.scan();
    return state.table.ownerEntries().map(entry => entry.filePath);
  }

  /** A definition read is audited by the layer that performs it. */
  override async readContent(reference: string): Promise<string> {
    const content = await super.readContent(reference);
    this.fileOps.auditElementRead(path.join(this.memoriesDir, reference), 'memories', 'MemoryStorageLayer.readContent');
    return content;
  }

  protected override collectionEntries(state: MemoryDirScanState): ElementIndexEntry[] {
    return state.table.ownerEntries();
  }

  /** Newest-owner rule: a copy of a name in any date folder, parsed or not, may own that name. */
  protected override failureShadowsSurvivors(): boolean { return true; }

  /** Name lookups offer the same newest-owner entries the collection snapshot lists. */
  protected override candidateEntries(state: MemoryDirScanState, name: string): ElementIndexEntry[] {
    return super.candidateEntries(state, name).filter(entry => state.table.isOwner(entry.filePath));
  }

  /** Fence scans immediately, then flush all directories under one deadline. */
  override dispose(): Promise<void> {
    this.shutdown ??= super.dispose().then(() => this.flushForShutdown([...this.dirStates.values()]));
    return this.shutdown;
  }

  private async flushForShutdown(states: MemoryDirScanState[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), this.shutdownFlushTimeoutMs);
    });
    try {
      const flushes = Promise.allSettled(states.map(state => state.persistence.flush()));
      const result = await Promise.race([flushes, timeout]);
      if (result === 'timeout') logger.error('MemoryStorageLayer: index persistence flush timed out');
      else if (result.some(item => item.status === 'rejected' || !item.value)) {
        logger.error('MemoryStorageLayer: index persistence flush failed');
      }
    } finally {
      clearTimeout(timer);
      for (const state of states) state.persistence.dispose();
    }
  }

  /**
   * Discover all subdirectories to scan.
   * Returns ['system', 'adapters', ...dateFolders, ''] where '' = root.
   */
  private async discoverSubdirectoriesForDir(dir: string): Promise<string[]> {
    const entries = await this.backend.listDirectories(dir);
    const subdirs = ['system', 'adapters'].filter(name => entries.includes(name));
    const dateFolders: string[] = [];
    for (const entry of entries) {
      if (DATE_FOLDER_PATTERN.test(entry)) dateFolders.push(entry);
    }
    // Keep discovery order stable; name ownership is determined by file mtime.
    dateFolders.sort((a, b) => a.localeCompare(b));
    return [...subdirs, ...dateFolders, ''];
  }

  private async enumerateYamlFiles(dir: string, subdirs: string[], strict = false): Promise<string[]> {
    // A portfolio can have a directory per day. Resolve listings concurrently,
    // then apply filters and report the first failure in discovery order.
    const listings = await mapStorageItems(subdirs, async subdir => {
      try {
        const files = await this.backend.listFiles(subdir ? path.join(dir, subdir) : dir, this.fileExtension);
        return { subdir, files };
      } catch (error) {
        // Only a discovered subdirectory may vanish; strict inventory and root failures reject.
        if (!strict && subdir && isAbsentPathError(error)) return { subdir, files: [] };
        return { error };
      }
    });
    return listings.flatMap(listing => {
      if ('error' in listing) throw listing.error;
      const { subdir, files } = listing;
      return files.filter(file => !this.fileFilter || this.fileFilter(file))
        .map(file => subdir ? `${subdir}/${file}` : file);
    });
  }

  // ---- scan hooks (FileStorageLayerBase) ----

  /** Extend shared directory state with memory index persistence. */
  protected extendState(dir: string, base: DirScanState): MemoryDirScanState {
    const indexPath = path.join(dir, '_index.json');
    return {
      ...base,
      persistence: new MemoryIndexPersistence(new MemoryIndexFile(indexPath, this.fileOps), { debounceMs: this.indexDebounceMs, onIdle: () => this.dirStates.trim() }),
    };
  }

  protected readonly scanLabel = 'MemoryStorageLayer';

  protected get directory(): string { return this.memoriesDir; }

  protected async enumerate(dir: string): Promise<string[]> {
    const subdirs = await this.discoverSubdirectoriesForDir(dir);
    return this.enumerateYamlFiles(dir, subdirs);
  }

  protected logCooldown(_dir: string, _remainingMs: number): void {
    // Memory scans retain their silent cooldown behavior.
  }

  protected logDiskScan(_dir: string, fileCount: number, diff: ManifestDiffResult): void {
    logger.debug(`MemoryStorageLayer.scan: DISK SCAN — ${fileCount} files, ${diff.added.length} added, ${diff.modified.length} modified, ${diff.removed.length} removed`);
  }

  protected readIndexEntry(content: string, relPath: string, stats: Map<string, { mtimeMs: number; sizeBytes: number }>): ElementIndexEntry {
    return this.buildEntry(content, relPath, stats.get(relPath));
  }

  private buildEntry(content: string, filePath: string, meta?: { mtimeMs: number; sizeBytes: number }): ElementIndexEntry {
    const extracted = MemoryMetadataExtractor.extractMetadata(content, filePath, DEFAULT_MEMORY_NAME, true);
    return {
      ...extracted,
      filePath,
      name: extracted.name ?? DEFAULT_MEMORY_NAME,
      description: extracted.description ?? '',
      version: extracted.version ?? '1.0.0',
      author: extracted.author ?? '',
      tags: extracted.tags ?? [],
      mtimeMs: meta?.mtimeMs ?? 0,
      sizeBytes: meta?.sizeBytes ?? 0,
    };
  }
}
