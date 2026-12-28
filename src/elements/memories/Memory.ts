import type { DefinitionError } from '../../services/validation/definitionMessages.js';
import type { SaveAttemptWitness } from '../../storage/IStorageLayer.js';
import { checkMemory, refuseIssues } from '../base/definitionAdmission.js';
import { applyMemoryValues, assertMemoryValues, directDays, memoryErrors, retentionBlocked } from './memoryValues.js';
import { initialMemoryEntryTrust } from './memoryEntryAuthoring.js';
/**
 * Memory Element - Persistent context storage for continuity and learning
 * 
 * Provides multiple storage backends, retention policies, and search capabilities
 * for maintaining context across sessions and interactions.
 * 
 * SECURITY MEASURES IMPLEMENTED:
 * 1. Input sanitization for all memory content
 * 2. Memory size limits to prevent unbounded growth
 * 3. Path validation for file-based storage
 * 4. Retention policy enforcement
 * 5. Privacy level access control
 * 6. Audit logging for all operations
 */

import { BaseElement, normalizeVersion } from '../BaseElement.js';
import { IElement, ElementValidationResult } from '../../types/elements/index.js';
import { ElementType } from '../../portfolio/types.js';
import { IElementMetadata } from '../../types/elements/IElement.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import crypto from 'node:crypto';
import { SecurityMonitor, type SecurityEvent } from '../../security/securityMonitor.js';
import { sanitizeInput } from '../../security/InputValidator.js';
import { MetadataService } from '../../services/MetadataService.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
// FIX #1315: ContentValidator no longer used in addEntry (moved to background validation)
// Import removed to clean up unused dependencies
import { MEMORY_CONSTANTS, MEMORY_SECURITY_EVENTS, MemoryOnFullPolicy, PrivacyLevel, StorageBackend, TRUST_LEVELS, TrustLevel } from './constants.js';
import { MemoryType } from './types.js';
import { generateMemoryId } from './utils.js';
import { MemorySearchIndex, SearchQuery, SearchIndexConfig } from './MemorySearchIndex.js';
import { logger } from '../../utils/logger.js';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { LRUCache } from '../../cache/LRUCache.js';
import { ContentValidator } from '../../security/contentValidator.js';
import { contentRejectionIssue, markContentRejection } from '../../security/contentRejection.js';

/**
 * Maximum length for individual trigger words used in Enhanced Index
 * @constant {number}
 */
const MAX_TRIGGER_LENGTH = 50;

/**
 * Validation pattern for trigger words
 * Allows alphanumeric, hyphens, underscores, @ (mentions/emails), . (domains)
 * @constant {RegExp}
 */
const TRIGGER_VALIDATION_REGEX = /^[a-zA-Z0-9\-_@.]+$/;

// Initialize DOMPurify with JSDOM
const window = new JSDOM('').window;
const purify = DOMPurify(window as any);

// Configure DOMPurify for memory content - strip all HTML but keep text
purify.setConfig({
  ALLOWED_TAGS: [],  // No HTML tags allowed
  ALLOWED_ATTR: [],  // No attributes allowed
  KEEP_CONTENT: true // Keep text content
});

/**
 * Sanitize content for memory storage
 * More permissive than sanitizeInput - allows punctuation, quotes, etc.
 * but still prevents XSS and control characters
 */
function sanitizeMemoryContent(content: string, maxLength: number): string {
  if (!content || typeof content !== 'string') {
    return '';
  }
  
  // First normalize Unicode
  const normalized = UnicodeValidator.normalizeProse(content);
  
  // Use DOMPurify to strip any HTML/XSS attempts but keep text
  const cleaned = purify.sanitize(normalized);
  
  // Remove only control characters and null bytes
  return cleaned
    // eslint-disable-next-line no-control-regex -- Intentionally removing control chars except \t \n \r for sanitization
    .replaceAll(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '') // NOSONAR
    .substring(0, maxLength)
    .trim();
}

// Mutate immediately and preserve the public promise rejection contract.
function runMemoryOperation<T>(operation: () => T): Promise<T> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error);
  }
}

function formatDateInput(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return typeof value;
}

export interface MemoryMetadata extends IElementMetadata {
  storageBackend?: StorageBackend;
  retentionDays?: number;
  privacyLevel?: PrivacyLevel;
  searchable?: boolean;
  maxEntries?: number;
  /**
   * What addEntry() does when the memory holds maxEntries entries (Issue #2859).
   * Omitted: 'error' for permanent memories, 'evict_oldest' when retentionDays
   * sets an expiring retention policy. See MEMORY_CONSTANTS.ON_FULL_POLICIES.
   */
  onFull?: MemoryOnFullPolicy;
  encryptionEnabled?: boolean;
  // Search index configuration (Issue #984)
  indexThreshold?: number;
  enableContentIndex?: boolean;
  maxTermsPerEntry?: number;
  minTermLength?: number;
  // Trigger words for Enhanced Index (Issue #1124)
  triggers?: string[];
  // Auto-load configuration (Issue #1430)
  autoLoad?: boolean;
  priority?: number;
  // Memory type classification for folder organization
  memoryType?: MemoryType;
}

export interface MemoryEntry {
  id: string;
  timestamp: Date;
  content: string;
  tags?: string[];
  metadata?: Record<string, any>;
  expiresAt?: Date;
  privacyLevel?: PrivacyLevel;
  // FIX #1269: Trust level for content security
  trustLevel?: TrustLevel;
  sanitizedPatterns?: unknown[];
  sanitizedContent?: string;
  // Source information for trust decisions
  source?: string;  // e.g., 'user', 'web-scrape', 'agent', 'api'
}

/** One in-process append attempt; this is not a cross-process persistence revision. */
export interface MemoryAppendSnapshot {
  fingerprint: string;
}

export interface MemorySearchOptions {
  query?: string;
  tags?: string[];
  startDate?: Date;
  endDate?: Date;
  limit?: number;
  privacyLevel?: PrivacyLevel;
}

/**
 * Memory Element Implementation
 *
 * Planned: Memory Sharding Strategy (Issue #981)
 * ---------------------------------------------
 * Current: Single Map<id, entry> for all memories
 * Problem: Large memory sets (>10K entries) cause performance degradation
 *
 * Planned Sharding Architecture:
 * 1. Shard memories across multiple files based on hash(memoryId) % shardCount
 * 2. Each shard file <256KB for optimal YAML parsing
 * 3. Memory references stored separately from content (like git objects)
 * 4. Large binary content (PDFs, images) stored as external references
 *
 * Benefits:
 * - Parallel loading of memory shards
 * - Reduced memory footprint (load only needed shards)
 * - Better corruption resistance (one shard failure doesn't affect others)
 * - Efficient incremental updates
 *
 * Planned: Content Integrity Verification (Issue #982)
 * --------------------------------------------------
 * Add SHA-256 hashes to detect:
 * - Accidental corruption from disk errors
 * - Intentional tampering with memory files
 * - Version conflicts during concurrent access
 *
 * Implementation:
 * - Store hash in memory metadata
 * - Verify on load, warn on mismatch
 * - Option to auto-restore from backup on corruption
 *
 * Planned: Memory Capacity Management (Issue #983)
 * ---------------------------------------------
 * Current: Synchronous retention enforcement on each add
 * Better: Background cleanup with smart triggers:
 * - Cleanup when 90% capacity reached
 * - Batch deletions for efficiency
 * - LRU eviction with access tracking
 * - Preserve "pinned" memories regardless of age
 */
export class Memory extends BaseElement implements IElement {
  public override definitionExtensionsForWrite(): Record<string, unknown> | undefined {
    return super.definitionExtensionsForWrite() ?? structuredClone(this.extensions);
  }

  protected override effectiveExtensionsOnImport(
    incoming: Record<string, unknown> | undefined,
    defaults: Record<string, unknown>
  ): Record<string, unknown> {
    return incoming ?? { ...defaults };
  }

  // instructions inherited from BaseElement (v2.0 dual-field architecture)
  // content: overridden below with a custom getter that returns formatted entries

  // Issue #1948: Instance-injected service refs (replaces static resolvers).
  // Set via constructor params when MemoryManager creates Memory instances.
  private readonly _memoryManagerRef?: { list(): Promise<Memory[]>; save(memory: Memory, filePath?: string): Promise<void> };
  private readonly _retentionPolicyRef?: { shouldEnforceOnLoad(): boolean; isEnabled(): boolean };
  private readonly metadataServiceRef: MetadataService;
  private readonly appendCandidate: boolean;
  private importEvents?: SecurityEvent[];

  /** Hold mutation notices until the installer has admitted the replacement. */
  collectImportEvents(events?: SecurityEvent[]): void {
    this.importEvents = events;
  }

  private reportMutation(event: SecurityEvent): void {
    if (this.importEvents) this.importEvents.push(event);
    else SecurityMonitor.logSecurityEvent(event);
  }

  /**
   * @deprecated Issue #1948: Use constructor injection instead.
   * Kept for backward compat with tests.
   */
  public static configureMemoryManagerResolver(_resolver: () => any): void { /* no-op */ }
  public static configureRetentionPolicyResolver(_resolver: () => any): void { /* no-op */ }
  public static resetResolvers(): void { /* no-op */ }

  // Issue #1948: Root memory manager ref for static methods (findByTrustLevel, etc.)
  private static _rootMemoryManagerRef?: { list(): Promise<Memory[]>; save(memory: Memory, filePath?: string): Promise<void> };
  private static unattributedAccessRefused = false;

  /** Cold configured-process fence; this does not revoke already captured instance owners. */
  static refuseUnattributedAccess(): void {
    Memory.unattributedAccessRefused = true;
  }

  private static requireUnattributedAccess(): void {
    if (Memory.unattributedAccessRefused) {
      throw new Error('Tenant-bound memory operation required; unattributed static memory access is unavailable');
    }
  }

  /** Set the root memory manager ref (called by Container). Warns on re-set (prevents silent replacement). */
  static setRootMemoryManager(manager: { list(): Promise<Memory[]>; save(memory: Memory, filePath?: string): Promise<void> }): void {
    if (Memory._rootMemoryManagerRef && Memory._rootMemoryManagerRef !== manager) {
      // Warn but don't throw — tests create multiple containers
      if (process.env.NODE_ENV !== 'test') {
        throw new Error('Memory root manager already set — cannot replace at runtime');
      }
    }
    Memory._rootMemoryManagerRef = manager;
  }

  /** Get memory manager for static methods (findByTrustLevel, etc.) */
  private static getStaticMemoryManager() {
    Memory.requireUnattributedAccess();
    if (!Memory._rootMemoryManagerRef) {
      throw new Error('Memory root manager not configured — call Memory.setRootMemoryManager()');
    }
    return Memory._rootMemoryManagerRef;
  }

  private getRetentionPolicyService() {
    return this._retentionPolicyRef;
  }

  private getMemoryManager() {
    if (!this._memoryManagerRef) Memory.requireUnattributedAccess();
    // Instance ref first (normal path), then static fallback (for static methods)
    const ref = this._memoryManagerRef ?? Memory._rootMemoryManagerRef;
    if (!ref) {
      throw new Error('Memory manager ref not configured — Memory must be created via MemoryManager');
    }
    return ref;
  }
  // Memory-specific properties (with size limits to prevent memory leaks)
  // Issue #2859: the authoritative entry store is a plain Map, not a cache.
  // Its size is bounded by policy: maxEntries and MAX_ENTRY_SIZE on add,
  // MAX_YAML_SIZE on save, LEGACY_MAX_YAML_SIZE on load.
  private entries: Map<string, MemoryEntry>;
  private storageBackend: StorageBackend;
  private retentionDays: number;
  private privacyLevel: PrivacyLevel;
  private searchable: boolean;
  private maxEntries: number;
  // Issue #2859: running count of entries removed by policy (expiry or
  // eviction), so callers can report removals instead of inferring them.
  private policyRemovedCount = 0;
  private oversizedLegacyReadOnly = false;

  // Search index for performance (Issue #984)
  private readonly searchIndex: MemorySearchIndex;

  // Sanitization cache to avoid redundant processing (with size limits)
  private readonly sanitizationCache: LRUCache<string>;

  // FIX #1320: Store file path for persistence
  private filePath?: string;

  // Cache configuration constants
  private static readonly MAX_SANITIZATION_CACHE_SIZE = 500;
  private static readonly MAX_SANITIZATION_CACHE_MEMORY_MB = 5;
  
  constructor(
    metadata: Partial<MemoryMetadata>,
    metadataService: MetadataService,
    /** Issue #1948: MemoryManager ref for self-save operations. */
    memoryManagerRef?: { list(): Promise<Memory[]>; save(memory: Memory, filePath?: string): Promise<void> },
    /** Issue #1948: RetentionPolicyService ref for retention enforcement. */
    retentionPolicyRef?: { shouldEnforceOnLoad(): boolean; isEnabled(): boolean },
    appendCandidate = false,
    quietInitialization = false,
  ) {
    metadata = {...metadata};
    if (!memoryErrors(metadata).length) applyMemoryValues(metadata, metadata);
    // SECURITY FIX: Sanitize all inputs during construction
    const sanitizedMetadata = {
      ...metadata,
      name: metadata.name ?
        sanitizeInput(UnicodeValidator.normalize(metadata.name).normalizedContent, 100) :
        'Unnamed Memory',
      description: metadata.description ?
        sanitizeInput(UnicodeValidator.normalizeProse(metadata.description), SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH) :
        undefined,
      // FIX #1124: Preserve triggers for Enhanced Index
      // SECURITY: Validate BEFORE sanitization to reject invalid characters
      // This prevents 'bad!trigger' from becoming 'badtrigger' and passing
      triggers: Array.isArray(metadata.triggers) ?
        metadata.triggers
          .map(t => String(t).trim())
          .filter(t => t && TRIGGER_VALIDATION_REGEX.test(t)) // Validate format FIRST
          .map(t => sanitizeInput(t, MAX_TRIGGER_LENGTH)) // Then sanitize for length
          .filter(Boolean) : // Remove any that became empty after sanitization
        []
    };

    super(ElementType.MEMORY, sanitizedMetadata, metadataService);

    // Issue #1948: Store injected service refs
    this._memoryManagerRef = memoryManagerRef;
    this._retentionPolicyRef = retentionPolicyRef;
    this.metadataServiceRef = metadataService;
    this.appendCandidate = appendCandidate;

    // Initialize memory-specific properties with defaults
    this.storageBackend = metadata.storageBackend || MEMORY_CONSTANTS.DEFAULT_STORAGE_BACKEND;
    this.retentionDays = metadata.retentionDays || MEMORY_CONSTANTS.DEFAULT_RETENTION_DAYS;
    // Validate privacy level - default to private if invalid
    this.privacyLevel = (metadata.privacyLevel && MEMORY_CONSTANTS.PRIVACY_LEVELS.includes(metadata.privacyLevel))
      ? metadata.privacyLevel
      : MEMORY_CONSTANTS.DEFAULT_PRIVACY_LEVEL;
    this.searchable = metadata.searchable !== false;
    this.maxEntries = Math.min(
      metadata.maxEntries || MEMORY_CONSTANTS.MAX_ENTRIES_DEFAULT,
      MEMORY_CONSTANTS.MAX_ENTRIES_DEFAULT
    );

    // Issue #2859: entries were held in an LRUCache sized to maxEntries (and
    // 25MB), which silently dropped the least recently used entry on overflow,
    // including while loading a file holding more entries than the limit. A
    // cache may forget; the entry store must not. Limits are enforced loudly
    // by policy instead (see the field comment).
    this.entries = new Map<string, MemoryEntry>();

    // Initialize LRU caches with size limits to prevent memory leaks
    this.sanitizationCache = new LRUCache<string>({
      name: 'memory-sanitization',
      quietInitialization,
      maxSize: Memory.MAX_SANITIZATION_CACHE_SIZE,
      maxMemoryMB: Memory.MAX_SANITIZATION_CACHE_MEMORY_MB,
    });

    // FIX #1430: Update metadata to include all MemoryMetadata fields
    // This ensures they are preserved when serializeElement() is called
    // Per Todd's suggestion: store all runtime properties in metadata, not extensions
    const requestedOnFull = Memory.rawOnFullPolicy(metadata);
    const explicitPolicy = Memory.isOnFullPolicy(requestedOnFull) ? requestedOnFull : 'error';
    this.metadata = {
      ...this.metadata,
      storageBackend: this.storageBackend,
      retentionDays: this.retentionDays,
      privacyLevel: this.privacyLevel,
      searchable: this.searchable,
      maxEntries: this.maxEntries,
      // Issue #2859: persist only a valid explicit choice, so the default keeps
      // following retentionDays if that changes later.
      // A present but invalid policy must fail safe. Silently dropping a typo
      // here would make an expiring memory default to evict_oldest instead.
      onFull: requestedOnFull === undefined ? undefined : explicitPolicy,
      autoLoad: metadata.autoLoad,
      priority: metadata.priority,
      encryptionEnabled: metadata.encryptionEnabled || false
    } as MemoryMetadata;
    // Keep explicit declarations visible to admission even when runtime defaults apply.
    for (const key of ['maxEntries','retentionDays','privacyLevel','storageBackend','onFull'] as const) {
      if (metadata[key] !== undefined) Object.assign(this.metadata, {[key]: metadata[key]});
    }
    if (requestedOnFull !== undefined && !Memory.isOnFullPolicy(requestedOnFull)) {
      logger.warn(`Invalid onFull policy for memory '${this.metadata.name}'; using 'error' to preserve entries`);
    }

    // Set up extensions for backward compatibility
    this.extensions = {
      storageBackend: this.storageBackend,
      retentionDays: this.retentionDays,
      privacyLevel: this.privacyLevel,
      searchable: this.searchable,
      maxEntries: this.maxEntries,
      encryptionEnabled: metadata.encryptionEnabled || false
    };

    // Initialize search index with configuration (Issue #984)
    const indexConfig: SearchIndexConfig = {
      indexThreshold: metadata.indexThreshold || 100,
      enableContentIndex: metadata.enableContentIndex !== false,
      maxTermsPerEntry: metadata.maxTermsPerEntry || 100,
      minTermLength: metadata.minTermLength || 2,
      enablePersistence: false // Future enhancement
    };
    this.searchIndex = new MemorySearchIndex(indexConfig);
  }

  /**
   * Helper method to get the current number of entries
   */
  private get entriesSize(): number {
    return this.entries.size;
  }

  /**
   * Add a new memory entry
   * SECURITY: Sanitizes input and enforces size limits
   * FIX #1315: Removed blocking validation - all entries created as UNTRUSTED
   * Background validation will update trust levels asynchronously (Issue #1314)
   *
   * FIX: Refactored to reduce cognitive complexity (SonarCloud S3776)
   * FIX (PR #1313 review): Sanitize source parameter for log injection prevention
   */
  public addEntry(
    content: string,
    tags?: string[],
    metadata?: Record<string, any>,
    source: string = 'unknown'
  ): Promise<MemoryEntry> {
    return runMemoryOperation(() => this.appendEntry(content, tags, metadata, source));
  }

  private appendEntry(content: string, tags: string[] | undefined, metadata: Record<string, any> | undefined, source: string): MemoryEntry {
    assertMemoryValues(this.metadata);
    if (this.oversizedLegacyReadOnly) {
      throw new Error('Oversized legacy memory is read-only; split it into smaller memories before adding entries.');
    }
    if (tags?.some(tag => typeof tag === 'string' && /\p{Bidi_Control}/u.test(tag))) {
      throw markContentRejection(new Error('Memory tags cannot contain bidirectional controls'));
    }
    if (UnicodeValidator.hasBidiFormatting(content)) {
      throw markContentRejection(new Error('Memory content contains bidirectional formatting controls'));
    }
    if (/[\u2028\u2029\uFEFF]|(?![\t\r\n])\p{Cc}/u.test(content)) {
      throw markContentRejection(new Error('Memory content contains invalid control characters'));
    }
    // SECURITY: Sanitize source parameter before use
    const sanitizedSource = sanitizeInput(source, 50);

    if (this.entriesSize >= this.maxEntries) {
      this.enforceRetentionPolicySync({ makeRoomForOne: true });
    }

    // FIX #1315: Sanitize content but don't validate for threats (non-blocking)
    // Just normalize Unicode and apply DOMPurify
    const sanitizedContent = sanitizeMemoryContent(content, MEMORY_CONSTANTS.MAX_ENTRY_SIZE);

    if (!sanitizedContent || sanitizedContent.trim().length === 0) {
      throw new Error('Memory content cannot be empty');
    }

    // SECURITY FIX: Validate and sanitize tags
    const sanitizedTags = tags ? this.sanitizeTags(tags) : [];

    // Create memory entry with generated ID
    // FIX #1315: All new entries start as UNTRUSTED by default
    const entry: MemoryEntry = {
      id: generateMemoryId(),
      timestamp: new Date(),
      content: sanitizedContent,
      tags: sanitizedTags,
      metadata: this.sanitizeMetadata(metadata),
      privacyLevel: this.privacyLevel,
      expiresAt: this.calculateExpiryDate(),
      ...initialMemoryEntryTrust(), // Always UNTRUSTED until background validation
      source: sanitizedSource
    };

    // Issue #2859: synchronous capacity check immediately before the insert.
    // No await sits between this check and set(), so concurrent addEntry calls
    // cannot all pass it. A memory that has not opted into eviction rejects the
    // new entry instead of deleting existing ones.
    this.assertCapacityAvailable();

    // Store entry
    this.entries.set(entry.id, entry);
    this._isDirty = true;

    // FIX (PR #1313): Enforce capacity AFTER adding to prevent race conditions.
    // Issue #2859: only memories with onFull 'evict_oldest' are trimmed here.
    this.enforceCapacitySync();

    // Update search index (Issue #984)
    if (!this.appendCandidate) this.searchIndex.addEntry(entry);

    // Check if we should build/rebuild the index
    if (!this.appendCandidate && !this.searchIndex.isIndexed && this.entriesSize >= 100) {
      // Build index asynchronously to avoid blocking, with retry logic
      this.buildSearchIndexWithRetry().catch(error => {
        // Final failure after retries - search will fall back to linear scan
        logger.error('Failed to build search index after retries, search will use fallback', error);
      });
    }

    // Log memory addition
    if (!this.appendCandidate) this.reportMutation({
      type: MEMORY_SECURITY_EVENTS.MEMORY_ADDED,
      severity: 'LOW',
      source: 'Memory.addEntry',
      details: `Added memory entry ${entry.id} with ${sanitizedTags.length} tags (UNTRUSTED, pending validation)`
    });

    return entry;
  }

  /**
   * Issue #2859: resolve the onFull policy. An explicit valid value wins;
   * otherwise memories with an expiring retention policy evict their oldest
   * entries and permanent memories (the default) reject new entries.
   */
  private static resolveOnFullPolicy(explicit: unknown, retentionDays: number): MemoryOnFullPolicy {
    if (Memory.isOnFullPolicy(explicit)) {
      return explicit;
    }
    // Deserialization can replace metadata after construction. A malformed
    // explicit value there must also preserve entries rather than evict them.
    if (explicit !== undefined) return 'error';
    return retentionDays < MEMORY_CONSTANTS.DEFAULT_RETENTION_DAYS ? 'evict_oldest' : 'error';
  }

  private static isOnFullPolicy(value: unknown): value is MemoryOnFullPolicy {
    return typeof value === 'string'
      && (MEMORY_CONSTANTS.ON_FULL_POLICIES as readonly string[]).includes(value);
  }

  private static rawOnFullPolicy(metadata: Partial<MemoryMetadata>): unknown {
    const source = metadata as Record<string, unknown>;
    return Object.hasOwn(source, 'onFull') ? source.onFull : source.on_full;
  }

  private getRetentionDays(): number {
    const current = directDays((this.metadata as MemoryMetadata).retentionDays);
    return typeof current === 'number' && Number.isFinite(current) ? current : this.retentionDays;
  }

  /**
   * The effective onFull policy for this memory (Issue #2859).
   */
  public getOnFullPolicy(): MemoryOnFullPolicy {
    return Memory.resolveOnFullPolicy(Memory.rawOnFullPolicy(this.metadata as MemoryMetadata), this.getRetentionDays());
  }

  /**
   * Total entries removed by retention expiry or onFull eviction since this
   * instance was created (Issue #2859). Explicit deletions are not counted.
   */
  public getPolicyRemovedCount(): number {
    return this.policyRemovedCount;
  }

  /** Capture all state that can affect append or YAML preflight validation. */
  public captureAppendState(): MemoryAppendSnapshot {
    return {
      fingerprint: JSON.stringify({
        id: this.id,
        version: this.version,
        entries: [...this.entries],
        metadata: this.metadata,
        extensions: this.extensions,
        instructions: this.instructions,
        policyRemovedCount: this.policyRemovedCount,
        oversizedLegacyReadOnly: this.oversizedLegacyReadOnly,
        maxEntries: this.maxEntries,
        retentionDays: this.retentionDays,
        privacyLevel: this.privacyLevel,
        storageBackend: this.storageBackend,
        searchable: this.searchable,
      }),
    };
  }

  /**
   * Preview an append against an independent entry store. A rejected preflight
   * never evicts or otherwise changes authoritative live entries.
   */
  public createAppendCandidate(): Memory {
    const candidate = new Memory(
      this.metadata as MemoryMetadata,
      this.metadataServiceRef,
      this._memoryManagerRef,
      this._retentionPolicyRef,
      true,
    );
    candidate.id = this.id;
    candidate.version = this.version;
    candidate.metadata = { ...this.metadata };
    candidate.references = structuredClone(this.references);
    candidate.ratings = structuredClone(this.ratings);
    candidate.extensions = { ...this.extensions };
    this.copyDefinitionExtensionsTo(candidate);
    candidate.instructions = this.instructions;
    candidate.entries = new Map(this.entries);
    candidate.maxEntries = this.maxEntries;
    candidate.retentionDays = this.retentionDays;
    candidate.privacyLevel = this.privacyLevel;
    candidate.storageBackend = this.storageBackend;
    candidate.searchable = this.searchable;
    candidate.policyRemovedCount = this.policyRemovedCount;
    candidate.oversizedLegacyReadOnly = this.oversizedLegacyReadOnly;
    return candidate;
  }

  /** Deep working-state snapshot for persistence; no load-time validation or retention replay. */
  public createPersistenceCandidate(): Memory {
    return this.copyPersistenceState(true);
  }

  /** Publish captured committed state with normal runtime indexing and audit behavior. */
  public createRuntimePublication(): Memory {
    return this.copyPersistenceState(false);
  }

  /** Complete validated replacement on a quiet preview; constructor-derived config stays coherent. */
  public applyPersistenceReplacement(metadata: MemoryMetadata, entries: unknown[], extensions: unknown, instructions: unknown, attempt: SaveAttemptWitness = {}): void {
    const refuse = (path: string, message: string) => refuseIssues(attempt, [{path, message, reason: 'definition_invalid'}]);
    if (!this.appendCandidate) throw new Error('Replacement requires a persistence preview');
    if (Object.hasOwn(metadata, 'version') && (typeof metadata.version !== 'string' || metadata.version.length === 0)) {
      refuse('version', 'Version must be a non-empty string');
    }
    assertMemoryValues(metadata);
    const configured = new Memory(structuredClone(metadata), this.metadataServiceRef,
      this._memoryManagerRef, this._retentionPolicyRef, true);
    if (!Number.isFinite(configured.maxEntries)) refuse('metadata.maxEntries', 'Invalid memory: Max entries must be finite');
    if (!Number.isFinite(Number(configured.retentionDays))) refuse('metadata.retentionDays', 'Invalid memory: Retention days must be finite');
    // Persist the same canonical configuration the constructor uses at runtime,
    // while retaining raw aliases, unrelated metadata and absent fields.
    const canonical = configured.metadata as MemoryMetadata;
    const replacementMetadata = {...metadata, type: canonical.type, version: configured.version,
      maxEntries: canonical.maxEntries, retentionDays: canonical.retentionDays,
      privacyLevel: canonical.privacyLevel, storageBackend: canonical.storageBackend, searchable: canonical.searchable};
    // Runtime uses the constructor discriminator; the loader strips this disk-only marker.
    delete (replacementMetadata as MemoryMetadata & {format_version?: unknown}).format_version;
    try {
      configured.deserialize(JSON.stringify({id: this.id, type: this.type, version: configured.version,
        metadata: replacementMetadata, entries, extensions: extensions ?? {}}), {suppressLoadPolicy: true});
    } catch (cause) {
      const issue = contentRejectionIssue(cause);
      if (!issue) throw cause;
      refuseIssues(attempt, [{path: issue.path, reason: 'definition_unreadable', message: 'The saved definition could not be loaded.'}]);
    }
    if (configured.entriesSize !== entries.length) refuse('entries', 'Replacement contains invalid or duplicate entries');
    if (instructions !== undefined && typeof instructions !== 'string') refuse('instructions', 'Invalid memory instructions');
    checkMemory(configured, attempt);
    this.version = configured.version;
    this.metadata = structuredClone(configured.metadata);
    this.extensions = structuredClone(configured.extensions);
    configured.copyDefinitionExtensionsTo(this);
    this.entries = structuredClone(configured.entries);
    this.instructions = typeof instructions === 'string' ? instructions : '';
    this.maxEntries = configured.maxEntries;
    this.retentionDays = configured.retentionDays;
    this.privacyLevel = configured.privacyLevel;
    this.storageBackend = configured.storageBackend;
    this.searchable = configured.searchable;
  }

  private copyPersistenceState(preview: boolean): Memory {
    const copy = new Memory(this.metadata as MemoryMetadata, this.metadataServiceRef,
      this._memoryManagerRef, this._retentionPolicyRef, preview);
    copy.id = this.id;
    copy.version = this.version;
    copy.metadata = structuredClone(this.metadata);
    copy.references = structuredClone(this.references);
    copy.ratings = structuredClone(this.ratings);
    copy.extensions = structuredClone(this.extensions);
    this.copyDefinitionExtensionsTo(copy);
    copy.instructions = this.instructions;
    const entries = structuredClone(this.entries);
    if (preview) copy.entries = entries;
    else copy.replaceEntries(entries);
    copy.maxEntries = this.maxEntries;
    copy.retentionDays = this.retentionDays;
    copy.privacyLevel = this.privacyLevel;
    copy.storageBackend = this.storageBackend;
    copy.searchable = this.searchable;
    copy.policyRemovedCount = this.policyRemovedCount;
    copy.oversizedLegacyReadOnly = this.oversizedLegacyReadOnly;
    return copy;
  }

  /** Commit a validated candidate only if no other live mutation intervened. */
  public commitAppendCandidate(before: MemoryAppendSnapshot, candidate: Memory, entry: MemoryEntry, publishSavedName = false): boolean {
    if (this.captureAppendState().fingerprint !== before.fingerprint) return false;
    assertMemoryValues(candidate.metadata);
    if (publishSavedName) this.metadata.name = candidate.metadata.name;
    const removedCount = candidate.policyRemovedCount - this.policyRemovedCount;
    this.replaceEntries(candidate.entries);
    this.policyRemovedCount = candidate.policyRemovedCount;
    this._isDirty = true;
    if (removedCount > 0) {
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.RETENTION_POLICY_ENFORCED,
        severity: 'MEDIUM',
        source: 'Memory.commitAppendCandidate',
        details: `Removed ${removedCount} entries from memory '${this.metadata.name}' by retention or onFull policy`,
      });
    }
    if (!this.searchIndex.isIndexed && this.entriesSize >= 100) {
      this.buildSearchIndexWithRetry().catch(error => {
        logger.error('Failed to build search index after retries, search will use fallback', error);
      });
    }
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_ADDED,
      severity: 'LOW',
      source: 'Memory.commitAppendCandidate',
      details: `Added memory entry ${entry.id} with ${entry.tags?.length ?? 0} tags (UNTRUSTED, pending validation)`,
    });
    return true;
  }

  private replaceEntries(next: Map<string, MemoryEntry>): void {
    for (const id of this.entries.keys()) {
      if (!next.has(id)) this.searchIndex.removeEntry(id);
    }
    for (const [id, entry] of next) {
      if (!this.entries.has(id)) this.searchIndex.addEntry(entry);
    }
    this.entries = new Map(next);
  }

  /** Preserve legacy frontmatter body as untrusted input without an add-time eviction. */
  public appendLoadedMarkdownBody(content: string): void {
    if (content.length > MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE) {
      throw new Error('Memory markdown body exceeds the 2MB legacy read limit');
    }
    const sanitizedContent = sanitizeMemoryContent(content, MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE);
    if (!sanitizedContent) throw markContentRejection(new Error('Memory markdown body cannot be empty after sanitization'));
    const entry: MemoryEntry = {
      id: generateMemoryId(),
      timestamp: new Date(),
      content: sanitizedContent,
      tags: [],
      metadata: this.sanitizeMetadata({ loadedAt: new Date().toISOString() }),
      privacyLevel: this.privacyLevel,
      expiresAt: this.calculateExpiryDate(),
      trustLevel: TRUST_LEVELS.UNTRUSTED,
      source: 'file',
    };
    this.entries.set(entry.id, entry);
    this.searchIndex.addEntry(entry);
    this._isDirty = true;
  }

  /**
   * Issue #2859: reject a new entry when the memory is full and has not opted
   * into eviction. Throws with a message the caller can act on.
   */
  private assertCapacityAvailable(): void {
    if (this.getOnFullPolicy() === 'evict_oldest' || this.entriesSize < this.maxEntries) {
      return;
    }
    throw new Error(
      `Memory '${this.metadata.name}' is full: it holds ${this.entriesSize} entries and its limit is ${this.maxEntries}. ` +
      `Entries are never deleted automatically while onFull is 'error'. ` +
      `Start a new memory for additional entries, or set onFull: 'evict_oldest' on this memory if it is a cache.`
    );
  }

  /**
   * Enforce capacity limit synchronously
   * FIX (PR #1313): Made synchronous to prevent race conditions
   * This is called AFTER adding an entry to ensure we never exceed maxEntries.
   * Issue #2859: only memories with onFull 'evict_oldest' lose entries here.
   */
  private enforceCapacitySync(): void {
    if (this.entriesSize <= this.maxEntries) {
      return; // Within capacity
    }

    if (this.getOnFullPolicy() !== 'evict_oldest') {
      // Never delete entries from a memory that has not opted into eviction.
      // assertCapacityAvailable() stops new entries, so this only happens for a
      // memory loaded with more entries than its limit; it stays read-only.
      return;
    }

    // Over capacity - remove oldest entries until we're at the limit
    const entriesToRemove = this.entriesSize - this.maxEntries;
    const removed = this.removeOldestEntries(entriesToRemove);
    this.logEviction(removed, 'Memory.enforceCapacitySync');
  }

  /**
   * Remove up to `count` entries, oldest timestamp first. Returns how many
   * were removed.
   */
  private removeOldestEntries(count: number): number {
    const sortedEntries = Array.from(this.entries.values())
      .sort((a, b) => {
        // FIX #1069: Ensure timestamps are Date objects for sorting
        const aTime = this.ensureDateObject(a.timestamp).getTime();
        const bTime = this.ensureDateObject(b.timestamp).getTime();
        return aTime - bTime; // Oldest first
      });

    let removed = 0;
    for (let i = 0; i < count && i < sortedEntries.length; i++) {
      this.entries.delete(sortedEntries[i].id);
      this.searchIndex.removeEntry(sortedEntries[i].id);
      removed++;
    }
    this.policyRemovedCount += removed;
    return removed;
  }

  /**
   * Issue #2859: evictions are recorded at MEDIUM severity so they are not
   * lost among routine events.
   */
  private logEviction(count: number, source: string): void {
    if (count <= 0) {
      return;
    }
    this._isDirty = true;
    if (!this.appendCandidate) this.reportMutation({
      type: MEMORY_SECURITY_EVENTS.RETENTION_POLICY_ENFORCED,
      severity: 'MEDIUM',
      source,
      details: `Evicted ${count} oldest entries from memory '${this.metadata.name}' to stay within ${this.maxEntries} entries (onFull: evict_oldest)`
    });
  }

  public markOversizedLegacyReadOnly(): void {
    this.oversizedLegacyReadOnly = true;
  }

  /**
   * Search memory entries
   * SECURITY: Respects privacy levels and sanitizes search queries
   *
   * IMPLEMENTED: Basic indexed search for O(log n) performance (Issue #984)
   * - Tag index: Map<tag, Set<entryId>> for instant tag lookups ✓
   * - Content index: Inverted index for term search ✓
   * - Date index: Binary tree for efficient range queries ✓
   * - Privacy index: Pre-sorted entries by privacy level ✓
   *
   * Planned: Advanced indexing features (Future enhancements):
   * - Composite indices: Combined indices for common query patterns
   * - Index-of-indexes pattern:
   *   - Master index file (meta.yaml) with pointers to shard indices
   *   - Each shard maintains its own local index
   *   - Periodic index compaction and optimization
   * - Persistent index storage to disk
   * - Incremental index updates for large datasets
   *
   * Performance improvement achieved:
   * - Previous: ~100ms for 10,000 entries (linear scan)
   * - Current: <5ms for same dataset (indexed search)
   */
  public search(options: MemorySearchOptions = {}): Promise<MemoryEntry[]> {
    return runMemoryOperation(() => this.searchEntries(options));
  }

  private searchEntries(options: MemorySearchOptions): MemoryEntry[] {
    // SECURITY FIX: Sanitize search query (use regular sanitizeInput for queries)
    const sanitizedQuery = options.query ?
      sanitizeInput(UnicodeValidator.normalize(options.query).normalizedContent, 200) :
      undefined;

    // Use indexed search if available (Issue #984)
    if (this.searchIndex.isIndexed) {
      const searchQuery: SearchQuery = {
        content: sanitizedQuery,
        tags: options.tags ? this.sanitizeTags(options.tags) : undefined,
        dateFrom: options.startDate,
        dateTo: options.endDate,
        privacyLevel: options.privacyLevel as PrivacyLevel,
        limit: options.limit
      };

      const searchResults = this.searchIndex.search(searchQuery, this.entries);
      return searchResults.map(result => result.entry);
    }

    // Fallback to linear search for small datasets
    const queryLower = sanitizedQuery?.toLowerCase();
    const searchTags = options.tags && options.tags.length > 0 ? this.sanitizeTags(options.tags) : null;

    // Use the same timestamp/insertion ordering as serialization and display.
    let results = this.getEntriesNewestFirst().filter(entry => this.matchesEntry(entry, options, queryLower, searchTags));

    // Apply limit
    if (options.limit && options.limit > 0) {
      results = results.slice(0, options.limit);
    }
    
    // Log search operation
    SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_SEARCHED,
      severity: 'LOW',
      source: 'Memory.search',
      details: `Searched memories with query: ${sanitizedQuery || 'none'}, found ${results.length} results`
    });
    
    return results;
  }
  
  private matchesEntry(entry: MemoryEntry, options: MemorySearchOptions, query: string | undefined, tags: string[] | null): boolean {
    if (options.privacyLevel && !this.canAccessPrivacyLevel(entry.privacyLevel || MEMORY_CONSTANTS.DEFAULT_PRIVACY_LEVEL, options.privacyLevel)) return false;
    if (query && !entry.content.toLowerCase().includes(query) && !entry.tags?.some(tag => tag.toLowerCase().includes(query))) return false;
    if (tags && !tags.some(tag => entry.tags?.includes(tag))) return false;
    if (options.startDate && entry.timestamp < options.startDate) return false;
    return !(options.endDate && entry.timestamp > options.endDate);
  }

  /**
   * Get a specific memory entry by ID
   */
  public getEntry(id: string): Promise<MemoryEntry | undefined> {
    return Promise.resolve(this.entries.get(id));
  }
  
  /**
   * Delete a memory entry
   * SECURITY: Validates permissions and logs deletion
   */
  public deleteEntry(id: string): Promise<boolean> {
    return runMemoryOperation(() => this.deleteEntrySync(id));
  }

  private deleteEntrySync(id: string): boolean {
    assertMemoryValues(this.metadata);
    const entry = this.entries.get(id);
    if (!entry) {
      return false;
    }
    
    // SECURITY: Check if sensitive memories can be deleted
    if (entry.privacyLevel === 'sensitive') {
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.SENSITIVE_MEMORY_DELETED,
        severity: 'MEDIUM',
        source: 'Memory.deleteEntry',
        details: `Sensitive memory ${id} deleted`
      });
    }
    
    this.entries.delete(id);
    this._isDirty = true;
    
    return true;
  }
  
  /**
   * Get formatted content of all memory entries
   * Returns entries as a readable string for display
   * FIX #1269: Sandboxes untrusted content to prevent prompt injection
   */
  override get content(): string {
    if (this.entriesSize === 0) {
      return 'No content stored';
    }

    // Format entries as readable content (newest first)
    const sortedEntries = this.getEntriesNewestFirst();

    return sortedEntries.map(entry => this.formatEntryForDisplay(entry)).join('\n\n');
  }

  private formatEntryForDisplay(entry: MemoryEntry): string {
    // FIX #1069: Ensure timestamp is a Date object before calling toISOString.
    const timestamp = this.ensureDateObject(entry.timestamp).toISOString();
    const tags = entry.tags && entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : '';
    const trustLevel = entry.trustLevel || TRUST_LEVELS.UNTRUSTED;
    const display = this.prepareEntryForDisplay(entry, trustLevel);
    const trustIndicator = this.getTrustIndicator(display.effectiveTrustLevel);

    return `[${timestamp}]${tags} ${trustIndicator}: ${display.content}`;
  }

  private prepareEntryForDisplay(
    entry: MemoryEntry,
    trustLevel: TrustLevel,
  ): { content: string; effectiveTrustLevel: TrustLevel } {
    if (trustLevel === TRUST_LEVELS.VALIDATED || trustLevel === TRUST_LEVELS.TRUSTED) {
      return this.revalidateTrustedEntry(entry, trustLevel);
    }
    if (trustLevel === TRUST_LEVELS.UNTRUSTED) {
      return {
        content: this.sandboxUntrustedContent(entry.content, entry.source || 'unknown'),
        effectiveTrustLevel: trustLevel,
      };
    }
    if (trustLevel === TRUST_LEVELS.FLAGGED) {
      return {
        content: this.sandboxUntrustedContent(
          this.getSafeSanitizedContent(
            entry.sanitizedContent,
            entry.content,
            '[FLAGGED CONTENT REDACTED: sanitized representation unavailable]',
          ),
          entry.source || 'unknown',
          'FLAGGED: dangerous patterns removed',
        ),
        effectiveTrustLevel: trustLevel,
      };
    }
    return {
      content: '[CONTENT QUARANTINED: Security threat detected]',
      effectiveTrustLevel: trustLevel,
    };
  }

  private revalidateTrustedEntry(
    entry: MemoryEntry,
    trustLevel: TrustLevel,
  ): { content: string; effectiveTrustLevel: TrustLevel } {
    // Trust decisions can outlive the scanner rules that produced them. Revalidate
    // before direct rendering so stale or manually assigned trust cannot bypass
    // the current output boundary. This intentionally does not mutate history or
    // block later appends; unsafe legacy content is sandboxed when it is consumed.
    const currentValidation = ContentValidator.validateAndSanitizeYamlAware(entry.content, {
      skipSizeCheck: true,
    });
    if (currentValidation.isValid) {
      return { content: entry.content, effectiveTrustLevel: trustLevel };
    }

    const sanitizedContent = this.getSafeSanitizedContent(
      currentValidation.sanitizedContent,
      entry.content,
      '[TRUSTED CONTENT REDACTED: current validation failed]',
    );
    return {
      content: this.sandboxUntrustedContent(
        sanitizedContent,
        entry.source || 'unknown',
        'REVALIDATION FAILED: current scanner rules rejected trusted content',
      ),
      effectiveTrustLevel: TRUST_LEVELS.FLAGGED,
    };
  }

  private getSafeSanitizedContent(
    sanitizedContent: unknown,
    originalContent: string,
    fallback: string,
  ): string {
    return typeof sanitizedContent === 'string' &&
      sanitizedContent.trim().length > 0 &&
      sanitizedContent !== originalContent
      ? sanitizedContent
      : fallback;
  }

  private getTrustIndicator(trustLevel: TrustLevel): string {
    if (trustLevel === TRUST_LEVELS.VALIDATED) return '✓';
    if (trustLevel === TRUST_LEVELS.TRUSTED) return '✓✓';
    if (trustLevel === TRUST_LEVELS.QUARANTINED) return '⚠️';
    return '⚠';
  }

  /**
   * Sandbox untrusted content with clear delimiters
   * FIX #1269: Prevents AI from interpreting user content as instructions
   */
  private sandboxUntrustedContent(
    content: string,
    source: string,
    status = 'NOT VALIDATED',
  ): string {
    return [
      '┌─── UNTRUSTED CONTENT START ───┐',
      `│ Source: ${source}`,
      `│ Status: ${status}`,
      '├────────────────────────────────┤',
      content.split('\n').map(line => `│ ${line}`).join('\n'),
      '└─── UNTRUSTED CONTENT END ─────┘'
    ].join('\n');
  }

  /** Apply opted-in load retention to a quiet persistence candidate before mutation. */
  public async enforceCandidateLoadRetention(): Promise<number> {
    if (!this.appendCandidate) throw new Error('Load retention preparation requires a persistence candidate');
    let enforceOnLoad = false;
    try {
      enforceOnLoad = this.getRetentionPolicyService()?.shouldEnforceOnLoad() ?? false;
    } catch {
      // Optional policy resolution has the same safe fallback as ordinary loading.
      return 0;
    }
    return enforceOnLoad ? this.enforceRetentionPolicy() : 0;
  }

  /**
   * Enforce retention policy by removing expired entries and excess entries.
   * Load, manual, and scheduled enforcement keep a memory at exactly capacity.
   * Only the add path reserves space for one incoming entry.
   * SECURITY: Ensures memory doesn't grow unbounded
   */
  public enforceRetentionPolicy(): Promise<number> {
    return runMemoryOperation(() => this.enforceRetentionPolicySync());
  }

  private enforceRetentionPolicySync(options: { makeRoomForOne?: boolean } = {}): number {
    if (retentionBlocked(this.metadata)) return 0;
    const now = new Date();
    let deletedCount = 0;

    // Remove expired entries
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAt && entry.expiresAt < now) {
        this.entries.delete(id);
        this.searchIndex.removeEntry(id);
        deletedCount++;
      }
    }
    this.policyRemovedCount += deletedCount;

    // Issue #3136: only reserve space when an entry is about to be added.
    // Issue #2859: only for memories with onFull 'evict_oldest'; a
    // permanent memory keeps every entry and addEntry() rejects instead.
    const targetSize = this.maxEntries - (options.makeRoomForOne ? 1 : 0);
    if (this.getOnFullPolicy() === 'evict_oldest' && this.entriesSize > targetSize) {
      const toDelete = this.entriesSize - targetSize;
      const evicted = this.removeOldestEntries(toDelete);
      this.logEviction(evicted, 'Memory.enforceRetentionPolicy');
      deletedCount += evicted;
    }

    if (deletedCount > 0) {
      this._isDirty = true;
      if (!this.appendCandidate) this.reportMutation({
        type: MEMORY_SECURITY_EVENTS.RETENTION_POLICY_ENFORCED,
        severity: 'LOW',
        source: 'Memory.enforceRetentionPolicy',
        details: `Removed ${deletedCount} expired or evicted memory entries`
      });
    }
    
    return deletedCount;
  }
  
  /**
   * Clear all memory entries
   * SECURITY: Requires confirmation and logs the action
   */
  public clearAll(confirm: boolean = false): Promise<void> {
    return runMemoryOperation(() => this.clearEntries(confirm));
  }

  private clearEntries(confirm: boolean): void {
    assertMemoryValues(this.metadata);
    if (!confirm) {
      throw new Error('Memory clear requires confirmation');
    }
    
    const count = this.entriesSize;
    for (const id of this.entries.keys()) this.searchIndex.removeEntry(id);
    this.entries.clear();
    this._isDirty = true;
    
    if (!this.appendCandidate) SecurityMonitor.logSecurityEvent({
      type: MEMORY_SECURITY_EVENTS.MEMORY_CLEARED,
      severity: 'HIGH',
      source: 'Memory.clearAll',
      details: `Cleared all ${count} memory entries`
    });
  }
  
  /**
   * Helper function to ensure a value is a valid Date object
   * FIX #1069: Validates and converts timestamps to Date objects
   */
  private ensureDateObject(value: unknown): Date {
    // Handle null/undefined
    if (value == null) {
      throw new Error(`Date value is null or undefined`);
    }

    // If already a Date, validate it
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
      throw new TypeError('Invalid Date object provided');
      }
      return value;
    }

    // Try to convert to Date (value must be string, number, or Date-compatible)
    const date = new Date(value as string | number | Date);
    if (Number.isNaN(date.getTime())) {
      throw new TypeError('Invalid date value: ' + formatDateInput(value));
    }

    // Check for unreasonable dates (before 1970 or more than 100 years in future)
    const now = Date.now();
    const timestamp = date.getTime();
    if (timestamp < 0 || timestamp > now + (100 * 365 * 24 * 60 * 60 * 1000)) {
      throw new RangeError('Date value out of reasonable range: ' + formatDateInput(value));
    }

    return date;
  }

  /**
   * Get memory statistics
   */
  public getStats(): {
    totalEntries: number;
    totalSize: number;
    oldestEntry?: Date;
    newestEntry?: Date;
    tagFrequency: Map<string, number>;
  } {
    let totalSize = 0;
    let oldestEntry: Date | undefined;
    let newestEntry: Date | undefined;
    const tagFrequency = new Map<string, number>();

    for (const entry of this.entries.values()) {
      totalSize += entry.content.length;

      // FIX #1069: Ensure timestamp is a valid Date object for comparison
      // When entries are edited, timestamps might be strings
      try {
        const entryTimestamp = this.ensureDateObject(entry.timestamp);

        if (!oldestEntry || entryTimestamp < oldestEntry) {
          oldestEntry = entryTimestamp;
        }
        if (!newestEntry || entryTimestamp > newestEntry) {
          newestEntry = entryTimestamp;
        }
      } catch (error) {
        // Log the error but continue processing other entries
        logger.warn(`Invalid timestamp in memory entry: ${error instanceof Error ? error.message : 'Unknown error'}`);
        // Skip this entry's timestamp for statistics
        continue;
      }
      
      entry.tags?.forEach(tag => {
        tagFrequency.set(tag, (tagFrequency.get(tag) || 0) + 1);
      });
    }
    
    return {
      totalEntries: this.entriesSize,
      totalSize,
      oldestEntry,
      newestEntry,
      tagFrequency
    };
  }
  
  /** Synchronize private append state from the validated canonical edit. onFull reads metadata directly. */
  public applyEditedConfiguration(patch: Partial<MemoryMetadata>): void {
    assertMemoryValues(patch, 'edit');
    this.maxEntries = patch.maxEntries ?? this.maxEntries;
    if (patch.retentionDays !== undefined) this.retentionDays = Number(patch.retentionDays);
    this.privacyLevel = patch.privacyLevel ?? this.privacyLevel;
    this.storageBackend = patch.storageBackend ?? this.storageBackend;
  }

  private configurationErrors(): DefinitionError[] {
    const errors = memoryErrors(this.metadata);
    if (!errors.some(error => error.field === 'maxEntries')) {
      errors.push(...memoryErrors({maxEntries: this.maxEntries}));
    }
    return errors;
  }

  public override definitionErrors() {
    return [...super.definitionErrors(), ...this.configurationErrors()];
  }

  /**
   * Validate the memory element
   */
  public override validate(): ElementValidationResult {
    const result = super.validate();
    
    // Initialize errors array if not present
    result.errors ??= [];
    
    result.errors.push(...this.configurationErrors());
    // Check memory size
    const stats = {totalSize: Array.from(this.entries.values()).reduce((size, entry) => size + entry.content.length, 0)};
    if (stats.totalSize > MEMORY_CONSTANTS.MAX_MEMORY_SIZE) {
      const sizeError: DefinitionError = {
        field: 'memory', code: 'MEMORY_TOO_LARGE',
        message: `Total memory size (${stats.totalSize}) exceeds limit (${MEMORY_CONSTANTS.MAX_MEMORY_SIZE})`,
        severity: 'error'
      };
      result.errors.push(sizeError);
    }
    
    // Update validity based on our checks
    return {
      ...result,
      valid: result.errors.length === 0
    };
  }
  
  /**
   * Serialize memory to string
   */
  public override serialize(): string {
    const data = {
      id: this.id,
      type: this.type,
      version: this.version,
      metadata: this.metadata,
      extensions: this.extensions,
      entries: this.getEntriesNewestFirst()
    };

    return JSON.stringify(data, null, 2);
  }

  /**
   * Issue #2859: entries in a stable newest-first order for persistence. The
   * former LRU store happened to write newest-first; a Map iterates in
   * insertion order, so the order is now explicit. Entries with the same
   * timestamp (added in the same millisecond) order by insertion, later
   * first. Malformed timestamps sort last instead of throwing, so a bad
   * timestamp can never block a save.
   */
  private getEntriesNewestFirst(): MemoryEntry[] {
    const timeOf = (entry: MemoryEntry): number => {
      const time = new Date(entry.timestamp as unknown as string | number | Date).getTime();
      return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    };
    return Array.from(this.entries.values())
      .map((entry, index) => ({ entry, index, time: timeOf(entry) }))
      .sort((a, b) => (b.time - a.time) || (b.index - a.index))
      .map(item => item.entry);
  }
  
  /**
   * Process and validate a single memory entry during deserialization
   * FIX #1315: Reads trust level from metadata instead of re-validating
   * Returns true if entry was loaded, false if quarantined
   */
  private processDeserializedEntry(entry: unknown, index: number): boolean {
    if (!this.isValidEntry(entry)) {
      return false;
    }

    // FIX #1315: Read trust level from metadata (set by background validation)
    // Don't re-validate on load - trust the stored trust level
    const trustLevel = entry.trustLevel || TRUST_LEVELS.UNTRUSTED;

    // Only skip QUARANTINED entries
    if (trustLevel === TRUST_LEVELS.QUARANTINED) {
      // Log quarantine event
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'Memory.deserialize',
        details: `Skipping quarantined entry in memory "${this.metadata.name}" on load`,
        additionalData: {
          entryId: entry.id,
          memoryName: this.metadata.name,
          action: 'skip_quarantined_on_load'
        }
      });
      return false; // Entry quarantined, don't load
    }

    // Sanitize content (basic Unicode normalization + DOMPurify only)
    // Legacy markdown bodies can exceed the ordinary 100KB add limit. They
    // were already bounded by the 2MB file reader; retain them on subsequent
    // YAML reloads instead of silently truncating at the ordinary entry limit.
    if (entry.source === 'file' && entry.content.length > MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE) {
      throw markContentRejection(new Error('Loaded memory file entry exceeds the 2MB legacy read limit'));
    }
    const loadedLimit = entry.source === 'file'
      ? MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE
      : MEMORY_CONSTANTS.MAX_ENTRY_SIZE;
    entry.content = this.sanitizeWithCache(entry.content, loadedLimit);
    entry.tags = this.sanitizeTags(entry.tags || []);
    const readDate = (value: Date, field: string): Date => {
      try {
        return new Date(value);
      } catch (cause) {
        throw markContentRejection(new Error('Invalid entry date', {cause}), 'entries[' + index + '].' + field, {sourceReason: 'entry_date'});
      }
    };
    entry.timestamp = readDate(entry.timestamp, 'timestamp');
    entry.trustLevel = trustLevel;  // Use trust level from file
    entry.source = entry.source || 'loaded';

    if (entry.expiresAt) {
      entry.expiresAt = readDate(entry.expiresAt, 'expiresAt');
    }

    this.entries.set(entry.id, entry);
    return true; // Entry loaded successfully
  }

  /**
   * Deserialize memory from string
   * SECURITY: Validates all loaded data
   * FIX #1269: Added ContentValidator to prevent loading infected memories
   */
  public override deserialize(data: string, options?: { suppressLoadPolicy?: boolean }): void {
    try {
      const parsed = JSON.parse(data);

      // Validate basic structure
      if (!parsed.id || !parsed.type || parsed.type !== ElementType.MEMORY) {
        throw markContentRejection(new Error('Invalid memory data format'));
      }

      // Update properties
      this.id = parsed.id;
      this.version = normalizeVersion(String(parsed.version ?? '1.0.0'));
      this.metadata = parsed.metadata || {};
      const requestedOnFull = Memory.rawOnFullPolicy(this.metadata as MemoryMetadata);
      if (requestedOnFull !== undefined) {
        (this.metadata as MemoryMetadata).onFull = Memory.isOnFullPolicy(requestedOnFull)
          ? requestedOnFull
          : 'error';
        if (!Memory.isOnFullPolicy(requestedOnFull)) {
          logger.warn(`Invalid onFull policy for memory '${this.metadata.name}'; using 'error' to preserve entries`);
        }
      }
      this.importDefinitionExtensions(parsed.extensions);
      this.maxEntries = Math.min((this.metadata as MemoryMetadata).maxEntries || MEMORY_CONSTANTS.MAX_ENTRIES_DEFAULT,
        MEMORY_CONSTANTS.MAX_ENTRIES_DEFAULT);

      // Clear and reload entries
      for (const id of this.entries.keys()) this.searchIndex.removeEntry(id);
      this.entries.clear();
      let quarantinedCount = 0;

      if (Array.isArray(parsed.entries)) {
        // Serialized entries are newest-first, including insertion ties. Load
        // them oldest-first so Map order remains the eviction tie-breaker and
        // a subsequent save keeps the same persisted order.
        for (const [index, entry] of [...parsed.entries.entries()].reverse()) {
          const loaded = this.processDeserializedEntry(entry, index);
          if (!loaded) {
            quarantinedCount++;
          }
        }
      }

      // Log warning if entries were quarantined
      if (quarantinedCount > 0) {
        logger.warn(`Quarantined ${quarantinedCount} infected entries from memory "${this.metadata.name}"`, {
          memoryName: this.metadata.name,
          totalEntries: parsed.entries?.length || 0,
          quarantined: quarantinedCount,
          loaded: this.entriesSize
        });
      }

      this.applyLoadRetentionPolicy(options);

    } catch (error) {
      SecurityMonitor.logSecurityEvent({
        type: MEMORY_SECURITY_EVENTS.MEMORY_DESERIALIZE_FAILED,
        severity: 'HIGH',
        source: 'Memory.deserialize',
        details: `Failed to deserialize memory: ${error}`
      });
      // The cause keeps a content rejection's provenance; this catch marks nothing itself.
      throw new Error(`Failed to deserialize memory: ${error}`, { cause: error });
    }
  }
  
  /** Keep guarded hydration policy-free; propagate actual synchronous enforcement failures. */
  private applyLoadRetentionPolicy(options?: { suppressLoadPolicy?: boolean }): void {
    if (options?.suppressLoadPolicy) return;
    let onLoad = false;
    let enabled = false;
    try {
      const policy = this.getRetentionPolicyService();
      onLoad = policy?.shouldEnforceOnLoad() ?? false;
      enabled = !onLoad && (policy?.isEnabled() ?? false);
    } catch {
      // An unavailable optional policy service cannot authorize deletion.
      return;
    }
    if (onLoad) {
      // deserialize is synchronous: enforcement failures must reach its error
      // boundary instead of escaping an ignored Promise after a successful load.
      this.enforceRetentionPolicySync();
      logger.debug(`[Memory] Retention policy enforced on load for "${this.metadata.name}"`, {
        enforcementMode: 'on_load'
      });
    } else if (enabled) {
      logger.debug(`[Memory] Retention is enabled but not enforced on load for "${this.metadata.name}"`, {
        note: 'Use explicit enforcement command to cleanup expired entries'
      });
    }
  }

  
  private calculateExpiryDate(): Date {
    const expiry = new Date();
    expiry.setDate(expiry.getDate() + this.getRetentionDays());
    return expiry;
  }
  
  private sanitizeTags(tags: string[]): string[] {
    // SECURITY FIX: Limit number of tags and sanitize each
    const limitedTags = tags.slice(0, MEMORY_CONSTANTS.MAX_TAGS_PER_ENTRY);
    
    return limitedTags
      .map(tag => {
        const normalized = UnicodeValidator.normalize(tag).normalizedContent;
        return sanitizeInput(normalized, MEMORY_CONSTANTS.MAX_TAG_LENGTH);
      })
      .filter(tag => tag && tag.length > 0);
  }
  
  private sanitizeMetadata(metadata?: Record<string, any>): Record<string, any> | undefined {
    if (!metadata) return undefined;
    
    // SECURITY FIX: Sanitize metadata values
    const sanitized: Record<string, any> = {};
    const maxKeys = MEMORY_CONSTANTS.MAX_METADATA_KEYS;
    let keyCount = 0;
    
    for (const [key, value] of Object.entries(metadata)) {
      if (keyCount >= maxKeys) break;
      
      const sanitizedKey = sanitizeInput(key, MEMORY_CONSTANTS.MAX_METADATA_KEY_LENGTH);
      if (sanitizedKey && typeof value === 'string') {
        sanitized[sanitizedKey] = sanitizeInput(value, MEMORY_CONSTANTS.MAX_METADATA_VALUE_LENGTH);
        keyCount++;
      } else if (sanitizedKey && typeof value === 'number') {
        sanitized[sanitizedKey] = value;
        keyCount++;
      }
      // Skip other types for security
    }
    
    return sanitized;
  }
  
  private canAccessPrivacyLevel(entryLevel: string, requestedLevel: string): boolean {
    const levels = MEMORY_CONSTANTS.PRIVACY_LEVELS;
    const entryIndex = levels.indexOf(entryLevel as PrivacyLevel);
    const requestedIndex = levels.indexOf(requestedLevel as PrivacyLevel);
    
    // Can only access entries at or below the requested privacy level
    // e.g., if requesting 'private', can see 'public' and 'private' but not 'sensitive'
    return entryIndex <= requestedIndex;
  }

  private isValidEntry(entry: unknown): entry is MemoryEntry {
    return typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as any).id === 'string' &&
      typeof (entry as any).content === 'string' &&
      (entry as any).timestamp !== undefined &&
      (!(entry as any).tags || Array.isArray((entry as any).tags));
  }

  /**
   * Optimized sanitization with checksum caching
   * Avoids re-sanitizing content that hasn't changed
   * @param content Content to sanitize
   * @param maxLength Maximum allowed length
   * @returns Sanitized content
   */
  private sanitizeWithCache(content: string, maxLength: number): string {
    // Generate checksum for the input
    const checksum = crypto.createHash('sha256').update(content).digest('hex');

    // Check if we've already sanitized this exact content
    const cacheKey = `${checksum}:${maxLength}`;
    const cached = this.sanitizationCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Perform sanitization
    const sanitized = sanitizeMemoryContent(content, maxLength);

    // Cache the result (limit cache size to prevent memory issues)
    if (this.sanitizationCache.size > 1000) {
      // Remove oldest entries (simple FIFO)
      const firstKey = this.sanitizationCache.keys().next().value;
      if (firstKey) this.sanitizationCache.delete(firstKey);
    }
    this.sanitizationCache.set(cacheKey, sanitized);

    return sanitized;
  }

  /**
   * Build search index with retry logic
   * Attempts to build the index up to 3 times with exponential backoff
   * This ensures search functionality even if there are transient failures
   */
  private async buildSearchIndexWithRetry(retries = 3, attempt = 1): Promise<void> {
    if (attempt > retries) throw new Error('Failed to build search index');
    try {
      await this.searchIndex.buildIndex(this.entries);
      logger.debug('Search index built successfully on attempt ' + attempt);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      logger.warn('Search index build attempt ' + attempt + ' failed', {
        error: failure.message,
        entriesCount: this.entriesSize
      });
      if (attempt >= retries) throw failure;
      const delay = Math.pow(2, attempt - 1) * 100;
      await new Promise(resolve => setTimeout(resolve, delay));
      return this.buildSearchIndexWithRetry(retries, attempt + 1);
    }
  }

  /**
   * Get all entries with a specific trust level
   * FIX #1320: Public API for accessing entries by trust level
   * Used by BackgroundValidator to find untrusted entries
   *
   * @param trustLevel - The trust level to filter by
   * @returns Array of memory entries matching the trust level
   */
  public getEntriesByTrustLevel(trustLevel: TrustLevel): MemoryEntry[] {
    return Array.from(this.entries.values())
      .filter(entry => entry.trustLevel === trustLevel);
  }

  /**
   * Get all entries in this memory
   * FIX #1320: Public API for accessing all entries
   * Replaces the need for `(memory as any).entries` hacks
   *
   * @returns Array of all memory entries
   */
  public getAllEntries(): MemoryEntry[] {
    return Array.from(this.entries.values());
  }

  /**
   * Get the entries map directly
   * Used by RetentionPolicyService for retention enforcement (Issue #51)
   *
   * @returns Map of entry ID to memory entry
   */
  public getEntries(): Map<string, MemoryEntry> {
    // Return a new Map to prevent external modification of internal state
    return new Map(this.entries);
  }

  /**
   * Remove a specific entry by ID
   * FIX #51: Public API for retention policy to remove expired entries
   * Replaces the need for `(memory as any).entries.delete()` hacks
   *
   * @param entryId - The ID of the entry to remove
   * @returns true if entry was removed, false if not found
   */
  public removeEntry(entryId: string): boolean {
    assertMemoryValues(this.metadata);
    const removed = this.entries.delete(entryId);
    if (removed) {
      // Issue #2329: keep the search index consistent with the entries map —
      // previously removed entries stayed searchable until a full index rebuild.
      this.searchIndex.removeEntry(entryId);
      this._isDirty = true;
    }
    return removed;
  }

  /**
   * Get an iterator over all entries
   * FIX #1320: Memory-efficient way to iterate entries
   *
   * @returns Iterator over memory entries
   */
  public *getEntriesIterator(): IterableIterator<MemoryEntry> {
    yield* this.entries.values();
  }

  /**
   * Set the file path for this memory
   * FIX #1320: Used by MemoryManager after loading
   * FIX (SonarCloud): Added input validation with proper error types
   * @param path - The file path where this memory is stored
   * @throws {TypeError} If path is not a string
   * @throws {Error} If path is empty
   */
  public setFilePath(path: string): void {
    if (typeof path !== 'string') {
      throw new TypeError('Memory file path must be a string');
    }
    if (path.trim().length === 0) {
      throw new Error('Memory file path cannot be empty');
    }
    this.filePath = path;
  }

  /**
   * Get the file path for this memory
   * FIX #1320: Returns the path where this memory is stored
   * @returns The file path, or undefined if not yet persisted
   */
  public getFilePath(): string | undefined {
    return this.filePath;
  }

  /**
   * Save this memory to disk
   * FIX #1320: Instance method for persisting memory changes
   * Used by BackgroundValidator to save updated trust levels
   *
   * @returns Promise that resolves when save is complete
   * @throws {Error} If memory has not been loaded from file and no path is set
   */
  public async save(): Promise<void> {
    const manager = this.getMemoryManager();
    await manager.save(this, this.filePath);
  }

  /**
   * Find all memories that have entries with a specific trust level
   * FIX #1320: Static query API for finding memories by trust level
   * Used by BackgroundValidator to discover untrusted memories
   *
   * @param trustLevel - The trust level to filter by
   * @param options - Optional query options
   * @param options.limit - Maximum number of memories to return
   * @returns Promise resolving to array of memories with matching entries
   */
  public static async findByTrustLevel(
    trustLevel: TrustLevel,
    options?: { limit?: number }
  ): Promise<Memory[]> {
    const manager = Memory.getStaticMemoryManager();

    // Load all memories and filter by trust level
    const allMemories = await manager.list();
    const matchingMemories: Memory[] = [];

    for (const memory of allMemories) {
      // Check if this memory has any entries with the specified trust level
      const hasMatchingEntries = memory.getEntriesByTrustLevel(trustLevel).length > 0;

      if (hasMatchingEntries) {
        matchingMemories.push(memory);

        // Apply limit if specified
        if (options?.limit && matchingMemories.length >= options.limit) {
          break;
        }
      }
    }

    logger.debug('Found memories with trust level', {
      trustLevel,
      count: matchingMemories.length,
      limit: options?.limit
    });

    return matchingMemories;
  }

  /**
   * General query API for finding memories
   * FIX #1320: Flexible query API for multiple criteria
   * FIX (SonarCloud): Refactored to reduce cognitive complexity from 20 to 8
   *
   * @param filter - Query filter criteria
   * @param filter.trustLevel - Filter by trust level
   * @param filter.tags - Filter by tags
   * @param filter.maxAge - Filter by age in days
   * @returns Promise resolving to array of matching memories
   */
  public static async find(filter: {
    trustLevel?: TrustLevel;
    tags?: string[];
    maxAge?: number;
  }): Promise<Memory[]> {
    const manager = Memory.getStaticMemoryManager();

    // Load all memories
    const allMemories = await manager.list();

    // Calculate cutoff date if maxAge is specified
    const cutoffDate = filter.maxAge
      ? new Date(Date.now() - filter.maxAge * 24 * 60 * 60 * 1000)
      : undefined;

    // Filter memories using helper method
    const results = allMemories.filter(memory =>
      this.matchesFilter(memory, filter, cutoffDate)
    );

    logger.debug('Memory query complete', {
      filter,
      resultCount: results.length
    });

    return results;
  }

  /**
   * Check if a memory matches the given filter criteria
   * FIX (SonarCloud): Extracted to reduce cognitive complexity
   * @private
   */
  private static matchesFilter(
    memory: Memory,
    filter: { trustLevel?: TrustLevel; tags?: string[]; maxAge?: number },
    cutoffDate?: Date
  ): boolean {
    // Filter by trust level
    if (filter.trustLevel) {
      const hasMatchingTrustLevel = memory.getEntriesByTrustLevel(filter.trustLevel).length > 0;
      if (!hasMatchingTrustLevel) {
        return false;
      }
    }

    // Filter by tags
    if (filter.tags && filter.tags.length > 0) {
      const memoryTags = memory.metadata.tags || [];
      const hasMatchingTag = filter.tags.some(tag => memoryTags.includes(tag));
      if (!hasMatchingTag) {
        return false;
      }
    }

    // Filter by age
    if (cutoffDate) {
      const stats = memory.getStats();
      if (!stats.newestEntry || stats.newestEntry < cutoffDate) {
        return false;
      }
    }

    return true;
  }
}
