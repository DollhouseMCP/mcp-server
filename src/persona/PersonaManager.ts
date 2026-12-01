/**
 * Core persona management operations
 */

import type { ActivationMetricsTracker } from '../metrics/ActivationMetricsTracker.js';
import type { DeletionReport, ElementDeletionTarget } from '../elements/base/ElementDeletion.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { Persona, PersonaMetadata } from '../types/persona.js';
import type { PersonaElementMetadata } from './PersonaElement.js';
import { PersonaElement } from './PersonaElement.js';
import { SecureYamlParser } from '../security/secureYamlParser.js';
import { validateFilename, sanitizeInput, validateContentSize } from '../security/InputValidator.js';
import { ELEMENT_FILE_EXTENSIONS, canonicalElementName, resolveNamedCandidate } from '../storage/ElementNameKeys.js';
import { SECURITY_LIMITS } from '../security/constants.js';
import { ContentValidator } from '../security/contentValidator.js';
// Issue #1948: PathValidator import removed — initialized via DI container, not PersonaManager
import type { FileLockManager } from '../security/fileLockManager.js';
import { SecureErrorHandler } from '../security/errorHandler.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import type { IndicatorConfig} from '../config/indicator-config.js';
import { formatIndicator } from '../config/indicator-config.js';
import type { PortfolioManager} from '../portfolio/PortfolioManager.js';
import { ElementType } from '../portfolio/PortfolioManager.js';
import { toSingularLabel } from '../utils/elementTypeNormalization.js';
import type { StateChangeNotifier, PersonaStateChangeType } from '../services/StateChangeNotifier.js';
import type { SessionActivationState, SessionUserIdentity } from '../state/SessionActivationState.js';
import { generateUniqueId } from '../utils/filesystem.js';
import { logger } from '../utils/logger.js';
import { isDefaultPersona } from '../constants/defaultPersonas.js';
import type { PersonaImporter, ImportResult } from './export-import/PersonaImporter.js';
import { BaseElementManager, type ElementManagerDeps } from '../elements/base/BaseElementManager.js';
import { requireCompleteCollection } from '../elements/base/CollectionReport.js';
import { VALIDATION_CONSTANTS } from '../elements/base/ElementValidation.js';
import { normalizeVersion } from '../elements/BaseElement.js';
import type { TriggerValidationService } from '../services/validation/TriggerValidationService.js';
import type { ValidationService } from '../services/validation/ValidationService.js';
import type { MetadataService } from '../services/MetadataService.js';
import { SerializationService } from '../services/SerializationService.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
// STDIO_DEFAULT_USER_ID guard removed in Phase 3 (Issue #1946) — SessionContext is now the identity authority
import { SYSTEM_CONTEXT } from '../context/ContextPolicy.js';

/**
 * Validated and sanitized persona input data
 */
interface ValidatedPersonaInputs {
  name: string;
  sanitizedName: string;
  description: string;
  instructions: string;
  filename: string;
  triggers: string[];
  uniqueId: string;
  author: string;
}


export interface PersonaManagerDeps extends ElementManagerDeps {
  activationMetricsTracker: ActivationMetricsTracker;
  indicatorConfig: IndicatorConfig;
  personaImporter?: PersonaImporter;
  notifier?: StateChangeNotifier;
  contextTracker?: ContextTracker;
}

/**
 * Validate + sanitize an edit-value through the security pipeline
 * (Unicode normalization → ContentValidator). Logs a CONTENT_INJECTION_ATTEMPT
 * security event on rejection. Throws on any validation failure; returns
 * the sanitized value on success. Extracted from editPersona to keep its
 * cognitive complexity ≤15 (S3776).
 */
function validateAndSanitizeEditValue(value: string, fieldName: string): string {
  const unicodeResult = UnicodeValidator.normalize(value);
  if (!unicodeResult.isValid && unicodeResult.severity === 'critical') {
    throw new Error(`Value contains dangerous Unicode patterns: ${unicodeResult.detectedIssues?.join(', ')}`);
  }
  const valueValidation = ContentValidator.validateAndSanitize(unicodeResult.normalizedContent);
  if (!valueValidation.isValid) {
    SecurityMonitor.logSecurityEvent({
      type: 'CONTENT_INJECTION_ATTEMPT',
      severity: 'MEDIUM',
      source: 'PersonaManager.editPersona',
      details: `Edit value validation failed: ${valueValidation.detectedPatterns?.join(', ')}`,
      additionalData: {
        field: fieldName,
        severity: valueValidation.severity,
      },
    });
    throw new Error(`Security Validation Failed: The new value contains prohibited content: ${valueValidation.detectedPatterns?.join(', ')}`);
  }
  return valueValidation.sanitizedContent || unicodeResult.normalizedContent;
}

/**
 * Dispatch a sanitized edit value into the matching persona field.
 * Mutates `persona` in place. Extracted from editPersona to keep its
 * cognitive complexity ≤15 (S3776).
 */
function applyEditValueToPersona(
  persona: PersonaElement,
  field: string,
  sanitizedValue: string,
): void {
  if (field === 'instructions') {
    persona.instructions = sanitizedValue;
    return;
  }
  if (field === 'triggers') {
    persona.metadata.triggers = sanitizedValue
      .split(',')
      .map(t => sanitizeInput(t.trim(), 50))
      .filter(t => t.length > 0);
    return;
  }
  if (field === 'name') {
    persona.assignName(canonicalElementName(sanitizedValue));
    return;
  }
  if (field === 'category') {
    persona.metadata.category = sanitizeInput(sanitizedValue, 50).toLowerCase() || 'general';
    return;
  }
  if (field === 'description') {
    persona.metadata.description = sanitizedValue;
    return;
  }
  if (field === 'version') {
    persona.metadata.version = sanitizedValue;
    persona.version = sanitizedValue;
  }
}

/**
 * Auto-increment a persona's version following semver rules. Pre-release
 * versions bump the pre-release counter; standard versions bump patch.
 * Returns the new version string. Extracted from editPersona to keep
 * its cognitive complexity ≤15 (S3776).
 */
function bumpPatchVersion(currentVersion: string | undefined): string {
  if (!currentVersion) return '1.0.0';
  const normalized = normalizeVersion(String(currentVersion));
  const versionMatch = /^(\d+)\.(\d+)\.(\d+)(-.*)?$/.exec(normalized);
  if (!versionMatch) return '1.0.1';

  const [, major, minor, patch, preRelease] = versionMatch;
  if (!preRelease) {
    return `${major}.${minor}.${Number.parseInt(patch) + 1}`;
  }

  const preReleaseMatch = /^-([a-zA-Z]+)\.?(\d+)?$/.exec(preRelease);
  if (!preReleaseMatch) {
    return `${major}.${minor}.${Number.parseInt(patch) + 1}`;
  }
  const [, preReleaseType, preReleaseNum] = preReleaseMatch;
  const nextNum = Number.parseInt(preReleaseNum || '0') + 1;
  return `${major}.${minor}.${patch}-${preReleaseType}.${nextNum}`;
}

/**
 * Whether a body already opens with the element's `# name` title heading (after
 * any leading whitespace). Used to keep the serialize-time heading prepend
 * idempotent across the multiple serialize passes a single write performs.
 */
function bodyOpensWithHeading(body: string, name: string): boolean {
  const firstLine = body.replace(/^\s+/, '').split('\n', 1)[0] ?? '';
  return firstLine.trim() === `# ${name}`;
}

/**
 * Validate and sanitize a username for setUserIdentity. Applies Unicode
 * normalization, refuses critical Unicode patterns, enforces the
 * project-wide username format (3-50 chars, alphanumeric + `-` + `_`),
 * and returns the sanitized value. Throws on any rejection. Extracted
 * from setUserIdentity for the cognitive-complexity refactor.
 */
function validateAndSanitizeUsername(username: string): string {
  const usernameUnicode = UnicodeValidator.normalize(username);
  if (!usernameUnicode.isValid && usernameUnicode.severity === 'critical') {
    throw new Error(`Username contains dangerous Unicode patterns: ${usernameUnicode.detectedIssues?.join(', ')}`);
  }
  const usernameRegex = /^[a-zA-Z0-9\-_]{3,50}$/;
  if (!usernameRegex.test(usernameUnicode.normalizedContent)) {
    throw new Error(
      'Invalid username format. Must be 3-50 characters, alphanumeric with hyphens/underscores only'
    );
  }
  return sanitizeInput(usernameUnicode.normalizedContent, 50);
}

/**
 * Validate an email's Unicode normalization + format. Throws on any
 * rejection. Caller is responsible for storing the normalized value.
 * Extracted from setUserIdentity for the cognitive-complexity refactor.
 */
function validateEmail(email: string): void {
  const emailUnicode = UnicodeValidator.normalize(email);
  if (!emailUnicode.isValid && emailUnicode.severity === 'critical') {
    throw new Error(`Email contains dangerous Unicode patterns: ${emailUnicode.detectedIssues?.join(', ')}`);
  }
  const emailRegex = /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/;
  if (!emailRegex.test(emailUnicode.normalizedContent)) {
    throw new Error('Invalid email format');
  }
}

export class PersonaManager extends BaseElementManager<PersonaElement> {
  // Fallback identity for when no registry is injected (tests)
  private _localUserIdentity?: SessionUserIdentity;
  private readonly activationMetricsTracker: ActivationMetricsTracker;
  private indicatorConfig: IndicatorConfig;
  protected override readonly portfolioManager: PortfolioManager;
  protected override readonly fileLockManager: FileLockManager;
  private readonly personaImporter?: PersonaImporter;
  private readonly notifier?: StateChangeNotifier;
  private readonly personasDir: string;
  private readonly triggerValidationService: TriggerValidationService;
  private readonly validationService: ValidationService;
  private readonly metadataService: MetadataService;
  private readonly serializationService: SerializationService;

  constructor(deps: PersonaManagerDeps) {
    super(
      ElementType.PERSONA,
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
    this.portfolioManager = deps.portfolioManager;
    this.fileLockManager = deps.fileLockManager;

    this.activationMetricsTracker = deps.activationMetricsTracker;
    this.indicatorConfig = deps.indicatorConfig;
    this.personaImporter = deps.personaImporter;
    this.notifier = deps.notifier;
    this.personasDir = this.portfolioManager.getElementDir(ElementType.PERSONA);
    this.triggerValidationService = deps.validationRegistry.getTriggerValidationService();
    this.validationService = deps.validationRegistry.getValidationService();
    this.metadataService = deps.metadataService;
    this.serializationService = new SerializationService();
    this.initializePathValidator();
  }

  // Weak session-set keys avoid retaining disconnected sessions; entries exist only during deletion.
  private readonly pendingDeletes = new WeakMap<Set<string>, Map<string, { count: number; restore: boolean }>>();

  protected override deletedActivationKey(locator: string, _name: string): string {
    return locator;
  }

  /** Issue #1946: Per-session activation state via base class helper. */
  private getActivationSet(): Set<string> {
    return this.resolveActivationSet('personas');
  }

  /**
   * Get the full SessionActivationState for the current session.
   * Used for identity override access (userIdentity field).
   * Issue #1946: Per-session identity.
   */
  private getSessionActivationState(): SessionActivationState | undefined {
    if (!this.activationRegistry) return undefined;
    const sessionId = this.contextTracker?.getSessionContext()?.sessionId
      ?? this.activationRegistry.getDefaultSessionId();
    return this.activationRegistry.getOrCreate(sessionId);
  }

  /** Get the current session's user identity override (with local fallback). */
  private getSessionUserIdentity(): SessionUserIdentity | undefined {
    return this.getSessionActivationState()?.userIdentity ?? this._localUserIdentity;
  }

  /** Set the current session's user identity override (with local fallback). */
  private setSessionUserIdentity(identity: SessionUserIdentity | undefined): void {
    const state = this.getSessionActivationState();
    if (state) {
      state.userIdentity = identity;
    } else {
      this._localUserIdentity = identity;
    }
  }

  /**
   * Override to return singular form for element type labeling.
   */
  protected override getElementLabel(): string {
    return 'persona';
  }

  /** Run immediately, preserving async-style success and rejection values. */
  private settle<T>(fn: () => T): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Initialize and load all personas
   */
  initialize(): Promise<void> {
    return this.settle(() => {
      this.initializePathValidator();
      // Base class handles element loading
    });
  }

  /**
   * Reload personas using BaseElementManager caches
   */
  async reload(): Promise<PersonaElement[]> {
    this.initializePathValidator();

    // Clear BaseElementManager caches and reload
    this.clearCache();
    const report = await this.listReport();
    await this.resolveActiveReferences({ resolve: async activeFilename => {
      const persona = await this.findPersonaAsync(activeFilename);
      if (!persona && this.getActivationSet().delete(activeFilename)) {
        this.notifyPersonaChange('persona-deactivated', activeFilename, null);
      }
      return persona;
    } });
    return requireCompleteCollection(report);
  }

  private deriveFilename(persona: PersonaElement): string {
    if (persona.filename) {
      return persona.filename;
    }

    const base =
      persona.metadata.unique_id ||
      this.normalizeFilename(persona.metadata.name || 'persona');

    return base.endsWith('.md') ? base : `${base}.md`;
  }


  private clonePersona(basePersona: PersonaElement, options: { writableCopy?: boolean } = {}): PersonaElement {
    const metadata: PersonaMetadata = {
      ...basePersona.metadata,
      triggers: basePersona.metadata.triggers ? [...basePersona.metadata.triggers] : undefined,
      content_flags: basePersona.metadata.content_flags ? [...basePersona.metadata.content_flags] : undefined
    };

    let uniqueId = basePersona.id;
    let filename = basePersona.filename;

    if (options.writableCopy) {
      const author = this.getCurrentUserForAttribution();
      uniqueId = generateUniqueId(metadata.name, author);
      filename = `${uniqueId}.md`;

      metadata.unique_id = uniqueId;
      if (author) {
        metadata.author = author;
      }
    }

    // Create new PersonaElement instance (v2.0 dual-field: pass both instructions and content)
    const cloned = new PersonaElement(
      {
        ...metadata,
        type: ElementType.PERSONA,
        unique_id: uniqueId
      } as Partial<PersonaElementMetadata>,
      basePersona.instructions,
      filename,
      this.metadataService,
      basePersona.content
    );

    cloned.extensions = structuredClone(basePersona.extensions);
    basePersona.copyDefinitionExtensionsTo(cloned);

    // Set the ID
    cloned.id = uniqueId;

    return cloned;
  }

  private normalizePersonaForSave(persona: PersonaElement): void {
    const metadata: PersonaMetadata = { ...persona.metadata };

    // Sanitize name first (before MetadataService)
    const sanitizedName =
      canonicalElementName(metadata.name || persona.filename || `persona-${Date.now()}`) || 'Persona';
    metadata.name = sanitizedName;

    // Use MetadataService for common fields + persona-specific defaults
    const normalized = this.metadataService.normalizeMetadata<PersonaMetadata>(
      metadata,
      ElementType.PERSONA,
      {
        typeDefaults: {
          category: 'general',
          content_flags: ['user-created'],
          age_rating: 'all',
          created_date: new Date().toISOString().split('T')[0]  // Persona uses date-only format
        }
      }
    );

    // Handle unique_id (persona-specific)
    if (!normalized.unique_id) {
      normalized.unique_id = generateUniqueId(normalized.name, normalized.author);
    }

    // Handle triggers (element-specific validation)
    if (normalized.triggers && normalized.triggers.length > 0) {
      const validationResult = this.triggerValidationService.validateTriggers(
        normalized.triggers,
        ElementType.PERSONA,
        normalized.name
      );
      // CRITICAL: Preserve undefined behavior when no valid triggers
      normalized.triggers = validationResult.validTriggers.length > 0
        ? validationResult.validTriggers
        : undefined;
    } else {
      normalized.triggers = undefined;
    }

    const filename = persona.filename || this.getElementFilename(normalized.name);
    persona.filename = validateFilename(filename);

    persona.metadata = normalized as PersonaElementMetadata;
    persona.unique_id = normalized.unique_id;
    persona.id = normalized.unique_id;
  }


  /**
   * Get all loaded personas as a Map (used by import operations)
   */
  async getAllPersonas(): Promise<Map<string, Persona>> {
    const personas = await this.list();
    const map = new Map<string, Persona>();
    for (const persona of personas) {
      map.set(persona.filename, persona);
    }
    return map;
  }

  /**
   * Ensure listed personas have filenames set
   */
  protected override decorateListed(personas: PersonaElement[]): Promise<void> {
    // Ensure filenames are set using deriveFilename logic
    for (const persona of personas) {
      if (!persona.filename) {
        persona.filename = this.deriveFilename(persona);
      }
    }
    return Promise.resolve();
  }

  /**
   * Reload personas and return MCP-formatted response
   */
  async reloadPersonas() {
    const personas = await this.reload();
    return {
      content: [{
        type: "text",
        text: `🔄 Reloaded ${personas.length} personas`
      }]
    };
  }

  /** Cache miss metrics for monitoring persona lookup health (Issue #843) */
  private readonly cacheMissMetrics = {
    cacheHits: 0,
    cacheMisses: 0,
    diskRecoveries: 0,
    diskFailures: 0,
    notFound: 0,
    deduplicatedLookups: 0,
  };

  /** Get cache miss metrics for monitoring and diagnostics */
  getCacheMissMetrics(): Readonly<typeof this.cacheMissMetrics> {
    return { ...this.cacheMissMetrics };
  }

  /** The storage reference a cached persona is selected by (the selector's exact tier). */
  private cachedReferenceOf(persona: PersonaElement): string {
    return (persona as PersonaElement & { filePath?: string }).filePath ?? this.deriveFilename(persona);
  }

  /**
   * Find a cached persona synchronously (displays and deactivation of an active reference): the
   * shared selector over the cached personas, with the storage reference (filename or row id) as
   * the exact tier. A filename alone never selects, and a tie selects nothing. Cache-only and never
   * checked for currency; every lookup that reads definitions goes through findPersonaAsync.
   */
  findPersona(identifier: string): PersonaElement | undefined {
    if (!identifier) {
      return undefined;
    }

    const text = identifier.trim();
    // An exact activation key is the selector's exact tier: one cache lookup, taken only when the
    // text is the stored reference itself (never a path that merely resolves to it).
    const exact = this.getCachedElementByStorageIdentity(text);
    const candidate = (exact && this.cachedReferenceOf(exact) === text ? exact : undefined) ?? resolveNamedCandidate(text,
      this.getCachedElementsForCurrentNamespace().map(persona => ({
        reference: this.cachedReferenceOf(persona), name: persona.metadata.name, persona,
      }))).selected?.persona;

    if (candidate) {
      // Issue #843 follow-up: the selection above reads cache values without LRUCache.get(), so the
      // LRU never sees the access. Touch the entry by ID so the LRU promotes it to MRU.
      this.touchCachedElement(candidate.id);
      this.cacheMissMetrics.cacheHits++;
    } else {
      this.cacheMissMetrics.cacheMisses++;
    }

    return candidate;
  }

  /** In-flight disk lookups scoped by user namespace and identifier. */
  private readonly pendingLookups = new Map<string, Promise<PersonaElement | undefined>>();

  /**
   * Find a persona through the shared read contract (performLookup). Concurrent lookups for the
   * same identifier share one read.
   */
  async findPersonaAsync(identifier: string, options: { refreshed?: boolean } = {}): Promise<PersonaElement | undefined> {
    if (!identifier) return undefined;
    // Resolve the namespace in the caller's context before sharing a lookup.
    // Exact text: 'Alpha.md' and 'alpha.md' are different references, so they never share a lookup.
    const lookupKey = `${this.getCacheNamespace()}:${identifier.trim()}`;
    const pending = this.pendingLookups.get(lookupKey);
    if (pending) {
      this.cacheMissMetrics.deduplicatedLookups++;
      logger.debug(`[PersonaManager] findPersonaAsync: deduplicating concurrent lookup for "${identifier}"`);
      return pending;
    }

    const lookup = this.performLookup(identifier.trim(), options);
    this.pendingLookups.set(lookupKey, lookup);

    try {
      return await lookup;
    } finally {
      this.pendingLookups.delete(lookupKey);
    }
  }

  /**
   * One persona lookup through the shared classifier and selector: findByStorageIdentity (which
   * classifies first and serves a cached instance only by the shared currency rule), then
   * findByName. No cache step runs on raw caller text, and a selector hit is never dropped.
   */
  private async performLookup(identifier: string, options: { refreshed?: boolean } = {}): Promise<PersonaElement | undefined> {
    try {
      const found = await this.findByStorageIdentity(identifier)
        ?? await this.findByName(identifier, options);
      if (!found) {
        this.cacheMissMetrics.notFound++;
        logger.debug(`[PersonaManager] findPersonaAsync: "${identifier}" not found`);
      }
      return found;
    } catch (error) {
      this.cacheMissMetrics.diskFailures++;
      logger.debug(`[PersonaManager] findPersonaAsync: lookup failed for "${identifier}" (parse/validation error)`);
      throw error;
    }
  }

  /**
   * Activate a persona
   * Issue #281: Now supports multiple active personas (adds to set instead of replacing)
   * Issue #843: Now async — uses findPersonaAsync() to recover from cache eviction
   */
  async activatePersona(identifier: string): Promise<{ success: boolean; message: string; persona?: Persona; notices?: string[] }> {
    const notices = await this.reportActiveSetPressure();
    const persona = await this.findPersonaAsync(identifier);

    if (!persona) {
      return {
        success: false,
        message: `Persona not found: "${identifier}"`
      };
    }

    // Issue #281: Add to set instead of replacing
    const wasAlreadyActive = this.getActivationSet().has(persona.filename);
    if (wasAlreadyActive) {
      this.getActivationSet().add(persona.filename);
      this.recordPendingActivation(persona);
      return {
        success: true,
        message: `Persona '${persona.metadata.name}' is already active`,
        persona
      };
    }

    this.getActivationSet().add(persona.filename);

    this.recordPendingActivation(persona);
    this.notifyPersonaChange('persona-activated', null, persona.filename);

    // SECURITY: Phase 4.4 - Log persona activation event
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'PersonaManager.activatePersona',
      details: `Persona activated: ${persona.metadata.name}`,
      additionalData: {
        activeCount: this.getActivationSet().size,
        filename: persona.filename
      }
    });

    // Emit activation event for subscribers
    this.dispatcher.emit(
      'element:activate',
      this.createEventPayload({
        correlationId: randomUUID(),
        element: persona,
        filePath: persona.filename
      })
    );

    return {
      success: true,
      message: [`Activated persona: ${persona.metadata.name}`, ...notices].join("\n"),
      notices,
      persona
    };
  }
  
  /** Clear explicit recovery intent without reading a possibly unavailable definition. */
  override releaseActivationReference(key: string): ReturnType<BaseElementManager<PersonaElement>['releaseActivationReference']> {
    const rollback = this.pendingDeletes.get(this.getActivationSet())?.get(key);
    if (rollback) rollback.restore = false;
    const result = super.releaseActivationReference(key);
    if (result.released) {
      this.activationMetricsTracker.forget('persona', key);
      this.notifyPersonaChange('persona-deactivated', key, null);
    }
    return result;
  }

  /**
   * Deactivate a specific persona by name
   * Issue #281: Now requires a name parameter to deactivate specific persona from the set
   */
  deactivatePersona(identifier?: string): { success: boolean; message: string; storedReference?: string } {
    // If no identifier provided, return error (breaking change from single-active)
    if (!identifier) {
      if (this.getActivationSet().size === 0) {
        return {
          success: false,
          message: "No persona is currently active"
        };
      }
      return {
        success: false,
        message: "Persona name is required for deactivation. Use 'deactivate_element' with a specific persona name."
      };
    }

    const persona = this.findPersona(identifier);
    const pending = this.pendingDeletes.get(this.getActivationSet());
    const rollback = pending?.get(persona?.filename ?? identifier);
    if (rollback) rollback.restore = false;
    if (!persona) {
      if (!this.getActivationSet().delete(identifier)) {
        return { success: false, message: `Persona not found: "${identifier}"` };
      }
      this.activationMetricsTracker.forget('persona', identifier);
      this.notifyPersonaChange('persona-deactivated', identifier, null);
      return { success: true, message: `Deactivated persona reference: ${JSON.stringify(identifier)}`, storedReference: identifier };
    }
    this.activationMetricsTracker.forget('persona', persona.filename);
    this.activationMetricsTracker.forget('persona', identifier);

    const reference = this.getActivationSet().has(persona.filename) ? persona.filename : identifier;
    // Issue #281: Return success=true for idempotent behavior (persona already inactive)
    if (!this.getActivationSet().has(reference)) {
      return {
        success: true,
        message: `Persona '${persona.metadata.name}' is already inactive`
      };
    }

    const deleted = this.getActivationSet().delete(reference);
    logger.debug(`[PersonaManager.deactivatePersona] deleted: ${deleted}, new size: ${this.getActivationSet().size}`);
    this.notifyPersonaChange('persona-deactivated', persona.filename, null);

    // Emit deactivation event for subscribers
    this.dispatcher.emit(
      'element:deactivate',
      this.createEventPayload({
        correlationId: randomUUID(),
        element: persona,
        filePath: persona.filename
      })
    );

    return {
      success: true,
      message: `Deactivated persona: ${persona.metadata.name}`,
      storedReference: reference
    };
  }

  /**
   * Get the first active persona (for backward compatibility)
   * Issue #281: With multiple active personas, returns the first one
   */
  getActivePersona(): PersonaElement | null {
    if (this.getActivationSet().size === 0) return null;
    const firstActive = this.getActivationSet().values().next().value;
    return firstActive ? this.findPersona(firstActive) || null : null;
  }

  /**
   * Get all active personas
   * Issue #281: New method to get all active personas
   */
  getActivePersonas(): PersonaElement[] {
    const personas: PersonaElement[] = [];
    for (const filename of this.getActivationSet()) {
      const persona = this.findPersona(filename);
      if (persona) {
        personas.push(persona);
      }
    }
    return personas;
  }

  /**
   * Resolve active personas through the storage-backed lookup path.
   * Used after a freshness scan, which may evict changed personas from the
   * synchronous cache that getActivePersonas() intentionally relies on.
   */
  async resolveActivePersonas(): Promise<PersonaElement[]> {
    return this.resolveActiveReferences({ resolve: reference => this.findPersonaAsync(reference, { refreshed: true }) });
  }

  protected override findActiveReference(reference: string): Promise<PersonaElement | undefined> {
    return this.findPersonaAsync(reference, { refreshed: true });
  }

  /**
   * Get identifier for the first active persona (filename).
   * Issue #281: For backward compatibility, returns first active persona ID
   */
  getActivePersonaId(): string | null {
    if (this.getActivationSet().size === 0) return null;
    return this.getActivationSet().values().next().value ?? null;
  }

  /**
   * Get all active persona IDs (filenames)
   * Issue #281: New method to get all active persona IDs
   */
  getActivePersonaIds(): string[] {
    return [...this.getActivationSet()];
  }

  /**
   * Check if a specific persona is active
   * Issue #281: New method to check if a persona is active
   */
  isPersonaActive(identifier: string): boolean {
    const persona = this.findPersona(identifier);
    if (!persona) return false;
    return this.getActivationSet().has(persona.filename);
  }
  
  /**
   * Get persona indicator for responses
   * Issue #281: Now supports multiple active personas - concatenates all indicators
   */
  getPersonaIndicator(): string {
    if (this.getActivationSet().size === 0) return "";

    const indicators: string[] = [];
    for (const filename of this.getActivationSet()) {
      const persona = this.findPersona(filename);
      if (persona) {
        const indicator = formatIndicator(this.indicatorConfig, {
          name: persona.metadata.name,
          version: persona.metadata.version,
          author: persona.metadata.author,
          category: persona.metadata.category
        });
        if (indicator) {
          indicators.push(indicator);
        }
      }
    }

    return indicators.join('');
  }
  


  /**
   * Build persona metadata with default values and optional overrides
   *
   * @param validatedInputs - Validated input data
   * @param metadataOverrides - Optional metadata overrides from user
   * @returns Complete PersonaMetadata object
   */
  private buildPersonaMetadata(
    validatedInputs: ValidatedPersonaInputs,
    metadataOverrides?: Partial<PersonaMetadata>
  ): PersonaElementMetadata {
    // SECURITY: Validate metadata keys BEFORE object construction to prevent prototype pollution
    if (metadataOverrides) {
      this.validateMetadataKeys(metadataOverrides);
    }

    const metadata: PersonaMetadata = {
      ...metadataOverrides,
      name: validatedInputs.sanitizedName,
      description: validatedInputs.description,
      unique_id: validatedInputs.uniqueId,
      author: validatedInputs.author,
      triggers: validatedInputs.triggers,
      version: metadataOverrides?.version || "1.0.0",
      age_rating: metadataOverrides?.age_rating || "all",
      content_flags: metadataOverrides?.content_flags || ["user-created"],
      ai_generated: metadataOverrides?.ai_generated ?? true,
      generation_method: metadataOverrides?.generation_method || "Claude",
      price: metadataOverrides?.price || "free",
      revenue_split: metadataOverrides?.revenue_split || "80/20",
      license: metadataOverrides?.license || "CC-BY-SA-4.0",
      created_date: metadataOverrides?.created_date || new Date().toISOString().slice(0, 10),
      category: metadataOverrides?.category || 'general'
    };

    if (metadataOverrides) {
      this.applyMetadataOverrideSanitization(metadata, metadataOverrides);
    }

    // Convert legacy PersonaMetadata to PersonaElementMetadata before returning
    return this.toPersonaElementMetadata(metadata);
  }

  /**
   * Apply override-specific sanitization (category, triggers, age_rating)
   * to a partially-built metadata object. Extracted from
   * buildPersonaMetadata to keep its cognitive complexity ≤15 (S3776);
   * each override case applies independent validation and would inflate
   * the host function otherwise.
   */
  private applyMetadataOverrideSanitization(
    metadata: PersonaMetadata,
    metadataOverrides: Partial<PersonaMetadata>,
  ): void {
    if (typeof metadataOverrides.category === 'string') {
      // SECURITY FIX: Use ValidationService to validate BEFORE sanitization
      const categoryResult = this.validationService.validateCategory(metadataOverrides.category);
      if (categoryResult.isValid && categoryResult.sanitizedValue) {
        metadata.category = categoryResult.sanitizedValue.toLowerCase();
      }
    }

    if (Array.isArray(metadataOverrides.triggers) && metadataOverrides.triggers.length > 0) {
      // Use TriggerValidationService to apply proper validation
      const validationResult = this.triggerValidationService.validateTriggers(
        metadataOverrides.triggers,
        ElementType.PERSONA,
        metadata.name
      );
      // CRITICAL: Preserve undefined behavior
      metadata.triggers = validationResult.validTriggers.length > 0
        ? validationResult.validTriggers
        : undefined;
    }

    if (typeof metadataOverrides.age_rating === 'string') {
      const sanitizedAgeRating = sanitizeInput(metadataOverrides.age_rating, 10);
      if (sanitizedAgeRating) {
        metadata.age_rating = sanitizedAgeRating.toLowerCase();
      }
    }
  }

  /**
   * Validate and sanitize all persona creation inputs
   * SECURITY: Phase 4.3 - Added Unicode validation to all text inputs
   * SECURITY: Phase 4.1 - Block ALL invalid content, not just critical
   * SECURITY: Phase 4.7 - Accept normalized content even if Unicode issues were detected and fixed
   *
   * @param name - Raw persona name
   * @param description - Raw persona description
   * @param instructions - Raw persona instructions
   * @param triggers - Optional comma-separated trigger words
   * @returns Validated and sanitized inputs ready for metadata construction
   * @throws Error if validation fails
   */
  private validatePersonaInputs(
    name: string,
    description: string,
    instructions: string,
    triggers?: string
  ): ValidatedPersonaInputs {
    // Validate required fields
    if (!name || !description || !instructions) {
      throw new Error('Missing required fields: name, description, instructions');
    }

    // SECURITY: Phase 4.3 - Apply Unicode normalization BEFORE validation
    // SECURITY: Phase 4.7 - Only reject CRITICAL Unicode issues; accept normalized content for lower severities
    const nameUnicode = UnicodeValidator.normalize(name);
    const descUnicode = UnicodeValidator.normalize(description);
    const instructionsUnicode = UnicodeValidator.normalize(instructions);

    // Reject content with critical Unicode issues ONLY
    // Lower severity issues (confusable chars, etc.) are normalized and accepted
    if (!nameUnicode.isValid && nameUnicode.severity === 'critical') {
      throw new Error(`Name contains dangerous Unicode patterns: ${nameUnicode.detectedIssues?.join(', ')}`);
    }
    if (!descUnicode.isValid && descUnicode.severity === 'critical') {
      throw new Error(`Description contains dangerous Unicode patterns: ${descUnicode.detectedIssues?.join(', ')}`);
    }
    if (!instructionsUnicode.isValid && instructionsUnicode.severity === 'critical') {
      throw new Error(`Instructions contain dangerous Unicode patterns: ${instructionsUnicode.detectedIssues?.join(', ')}`);
    }

    // SECURITY: Phase 4.7 - CRITICAL FIX: Validate BEFORE sanitization
    // If we sanitize first, malicious patterns get removed before detection!
    // Detection order: Unicode normalize → Threat detect → Sanitize → Accept
    const nameValidation = ContentValidator.validateAndSanitize(nameUnicode.normalizedContent);
    if (!nameValidation.isValid) {
      throw new Error(`Name contains prohibited content: ${nameValidation.detectedPatterns?.join(', ')}`);
    }

    const descValidation = ContentValidator.validateAndSanitize(descUnicode.normalizedContent);
    if (!descValidation.isValid) {
      throw new Error(`Description contains prohibited content: ${descValidation.detectedPatterns?.join(', ')}`);
    }

    const instructionsValidation = ContentValidator.validateAndSanitize(instructionsUnicode.normalizedContent);
    if (!instructionsValidation.isValid) {
      // SECURITY: Phase 4.4 - Log validation failures
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_INJECTION_ATTEMPT',
        severity: (instructionsValidation.severity?.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | undefined) ?? 'MEDIUM',
        source: 'PersonaManager.validatePersonaInputs',
        details: `Content validation failed: ${instructionsValidation.detectedPatterns?.join(', ')}`,
        additionalData: {
          field: 'instructions',
          severity: instructionsValidation.severity
        }
      });
      throw new Error(`Instructions contain security threats: ${instructionsValidation.detectedPatterns?.join(', ')}`);
    }

    // Now sanitize the VALIDATED content (ContentValidator already returns sanitizedContent)
    // SECURITY: Use nullish coalescing (??) instead of logical OR (||) to properly handle empty strings
    // Empty string '' is a valid sanitization result that should be checked for minimum length
    // SECURITY: Trim whitespace from name to prevent whitespace-only names from passing validation
    const sanitizedName = (nameValidation.sanitizedContent ?? nameUnicode.normalizedContent).trim();
    const sanitizedDescription = descValidation.sanitizedContent ?? descUnicode.normalizedContent;
    const sanitizedInstructions = instructionsValidation.sanitizedContent ?? instructionsUnicode.normalizedContent;

    if (sanitizedName.length < 2) {
      throw new Error('Persona name must be at least 2 characters long');
    }

    validateContentSize(sanitizedInstructions, SECURITY_LIMITS.MAX_CONTENT_LENGTH);
    validateContentSize(sanitizedDescription, 2000);

    const author = this.getCurrentUserForAttribution();
    const uniqueId = generateUniqueId(sanitizedName, this.getCurrentUserForAttribution() || undefined);
    const filename = validateFilename(this.getElementFilename(sanitizedName));

    // Path validation handled by BaseElementManager.save()

    // SECURITY: Validate BEFORE sanitization to reject invalid characters
    // This prevents 'bad!trigger' from becoming 'badtrigger' and passing
    const triggerList = triggers ?
      triggers.split(',')
        .map(t => t.trim())
        .filter(t => t && VALIDATION_CONSTANTS.TRIGGER_VALIDATION_REGEX.test(t)) // Validate format FIRST
        .map(t => sanitizeInput(t, 50)) // Then sanitize for length
        .filter(t => t.length > 0) :
      [];

    return {
      name: sanitizedName,
      sanitizedName,
      description: sanitizedDescription,
      instructions: sanitizedInstructions,
      filename,
      triggers: triggerList,
      uniqueId,
      author
    };
  }

  /**
   * Validates metadata keys to prevent prototype pollution
   * @throws Error if dangerous keys are detected
   * @private
   */
  private validateMetadataKeys(metadata: any): void {
    if (!metadata || typeof metadata !== 'object') {
      return;
    }

    const dangerousKeys = new Set(['__proto__', 'constructor', 'prototype']);
    const foundDangerousKeys = Object.keys(metadata).filter(
      key => dangerousKeys.has(key)
    );

    if (foundDangerousKeys.length > 0) {
      logger.error('Prototype pollution attempt detected', {
        dangerousKeys: foundDangerousKeys,
        source: 'PersonaManager.validateMetadataKeys'
      });
      throw new Error(
        `Rejected dangerous metadata keys: ${foundDangerousKeys.join(', ')}`
      );
    }
  }


  /**
   * Create a new persona following the unified element manager pattern.
   *
   * This is the primary API for persona creation, replacing the deprecated
   * `createPersona()` and `createNewPersona()` methods (v2 breaking change).
   *
   * @param data - Persona creation options
   * @param data.name - Display name for the persona (required)
   * @param data.description - Short description of the persona's purpose
   * @param data.instructions - Behavioral instructions (alias: content)
   * @param data.category - Optional category for organization
   * @param data.triggers - Optional keywords that activate this persona
   * @returns The created PersonaElement
   * @throws {Error} If validation fails or persona already exists
   *
   * @example
   * // Basic persona creation
   * const persona = await personaManager.create({
   *   name: 'Code Reviewer',
   *   description: 'Expert at reviewing code for quality',
   *   instructions: 'You are a meticulous code reviewer...'
   * });
   *
   * @example
   * // With category and triggers
   * const persona = await personaManager.create({
   *   name: 'Technical Writer',
   *   description: 'Specializes in clear documentation',
   *   instructions: 'You write clear, concise documentation...',
   *   category: 'professional',
   *   triggers: ['docs', 'documentation', 'readme']
   * });
   *
   * @example
   * // Minimal creation (defaults applied)
   * const persona = await personaManager.create({
   *   name: 'Quick Helper'
   * });
   *
   * @since v2.0.0 - Replaces createPersona() and createNewPersona()
   */
  async create(data: Partial<PersonaElementMetadata> & { content?: string; instructions?: string }): Promise<PersonaElement> {
    this.initializePathValidator();

    // Extract name and description with defaults
    const name = data.name || 'new-persona';
    const description = data.description || '';
    // Dual-field: instructions = behavioral directives, content = reference material
    // Both are first-class fields. Instructions is the primary field for personas.
    const instructions = data.instructions ?? '';
    const content = data.content ?? '';

    // If neither provided, error
    if ((!instructions || instructions.trim().length === 0) && (!content || content.trim().length === 0)) {
      throw new Error(`Persona instructions are required to create '${name}'.`);
    }

    // If only content provided (no instructions), treat content as instructions for backward compat
    const effectiveInstructions = instructions.trim() ? instructions : content;
    const effectiveContent = instructions.trim() ? content : '';

    // Use specialized validator for initial validation
    const validationResult = await this.validator.validateCreate({
      name,
      description,
      content: effectiveInstructions
    });

    if (!validationResult.isValid) {
      throw new Error(`Validation failed: ${validationResult.errors.join(', ')}`);
    }

    // Log warnings if any
    if (validationResult.warnings.length > 0) {
      logger.warn(`Persona creation warnings: ${validationResult.warnings.join(', ')}`);
    }

    // Parse triggers from data
    let triggersString: string | undefined;
    if (data.triggers) {
      if (Array.isArray(data.triggers)) {
        triggersString = data.triggers.join(', ');
      } else if (typeof data.triggers === 'string') {
        triggersString = data.triggers;
      }
    }

    // Validate and sanitize all inputs - throws on validation failure
    const validatedInputs = this.validatePersonaInputs(name, description, effectiveInstructions, triggersString);

    // Check for duplicate - throw instead of returning result object. The name is certified through
    // the shared selector; the target file is probed too, so a create never overwrites another persona.
    await this.assertNameAvailable(validatedInputs.sanitizedName, await this.exists(validatedInputs.filename));

    // Build metadata overrides from remaining data fields
    const { name: _n, description: _d, content: _c, instructions: _i, triggers: _t, ...metadataOverrides } = data;

    // Build metadata with defaults and optional overrides
    const metadata = this.buildPersonaMetadata(validatedInputs, metadataOverrides as Partial<PersonaMetadata>);

    // Create persona element with dual fields
    const persona = this.createElement(metadata, validatedInputs.instructions);
    persona.content = effectiveContent;
    persona.filename = validatedInputs.filename;
    persona.unique_id = metadata.unique_id ?? validatedInputs.uniqueId;
    persona.id = persona.unique_id;

    await super.save(persona, persona.filename);
    // Note: reload() intentionally NOT called here (Issue #491).
    // save() already caches the element correctly. reload() would clear the
    // cache and rebuild with different IDs, making the persona invisible.
    // reload() is only needed after edit/delete where files may be renamed/removed.

    // SECURITY: Log persona creation event
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'PersonaManager.create',
      details: `Persona created: ${metadata.name}`,
      additionalData: {
        filename: persona.filename,
        author: metadata.author,
        category: metadata.category,
        triggerCount: metadata.triggers?.length || 0
      }
    });

    return persona;
  }

  /**
   * Edit an existing persona
   */
  async editPersona(personaIdentifier: string, field: string, value: string) {
    if (!personaIdentifier || !field || !value) {
      throw new Error('Missing parameters. Usage: editPersona "persona_name" "field" "new_value"');
    }

    // Issue #843: Use async fallback to recover from cache eviction
    const persona = await this.findPersonaAsync(personaIdentifier);

    if (!persona) {
      // SECURITY: Sanitize user input before including in error messages
      const sanitizedId = sanitizeInput(personaIdentifier, 100);
      throw new Error(`Persona not found: "${sanitizedId}"`);
    }

    this.initializePathValidator();

    // Use specialized validator for edit validation
    const validationResult = await this.validator.validateEdit(persona, { [field]: value });

    if (!validationResult.isValid) {
      throw new Error(`Validation failed: ${validationResult.errors.join(', ')}`);
    }

    // Log warnings if any
    if (validationResult.warnings.length > 0) {
      logger.warn(`Persona edit warnings: ${validationResult.warnings.join(', ')}`);
    }

    const fieldAliasMap: Record<string, string> = {
      content: 'instructions'
    };
    const normalizedInputField = field.toLowerCase();
    const normalizedField = fieldAliasMap[normalizedInputField] ?? normalizedInputField;

    const validFields = ['name', 'description', 'instructions', 'triggers', 'version', 'category'];
    if (!validFields.includes(normalizedField)) {
      const fieldList = [...validFields, ...Object.keys(fieldAliasMap)].join(', ');
      // SECURITY: Sanitize user input before including in error messages
      const sanitizedField = sanitizeInput(field, 50);
      throw new Error(`Invalid field: "${sanitizedField}" is not editable. Valid fields: ${fieldList}`);
    }

    const isDefault = isDefaultPersona(persona.filename);
    let editablePersona = this.clonePersona(persona, { writableCopy: isDefault });

    try {
      const sanitizedValue = validateAndSanitizeEditValue(value, normalizedField);
      applyEditValueToPersona(editablePersona, normalizedField, sanitizedValue);

      // Auto-increment version when an unrelated field changed
      if (normalizedField !== 'version') {
        editablePersona.version = bumpPatchVersion(editablePersona.version);
        editablePersona.metadata.version = editablePersona.version;
      }

      editablePersona.metadata.unique_id = editablePersona.unique_id;

      // Path validation handled by BaseElementManager.save()
      await super.save(editablePersona, editablePersona.filename);
      await this.reload();

      const fieldDisplay = fieldAliasMap[normalizedInputField]
        ? `${normalizedField} (alias: ${field})`
        : normalizedField;

      // SECURITY: Phase 4.4 - Log persona edit event
      SecurityMonitor.logSecurityEvent({
        type: 'ELEMENT_CREATED',
        severity: 'LOW',
        source: 'PersonaManager.editPersona',
        details: `Persona edited: ${editablePersona.metadata.name} (field: ${normalizedField})`,
        additionalData: {
          field: normalizedField,
          isDefaultPersonaCopy: isDefault,
          oldValue: persona.content.substring(0, 50),
          newValue: editablePersona.content.substring(0, 50)
        }
      });

      return {
        success: true,
        message: `Persona Updated Successfully. Field Updated: ${fieldDisplay}`,
        isDefault,
        newName: editablePersona.metadata.name || persona.metadata.name,
        version: editablePersona.metadata.version,
        newId: isDefault ? editablePersona.unique_id : undefined,
        // The stored reference of the writable copy, the key a lookup of it uses.
        newFilename: isDefault ? editablePersona.filename : undefined
      };
    } catch (error) {
      const sanitized = SecureErrorHandler.sanitizeError(error);
      throw new Error(`Error Updating Persona: ${sanitized.message}`);
    }
  }

  /**
   * Edit existing persona and return the updated persona (for PersonaHandler compatibility)
   */
  async editExistingPersona(persona: PersonaElement, field: string, value: string): Promise<PersonaElement> {
    const result = await this.editPersona(persona.filename, field, value);
    // Note: editPersona already calls reload(), no need to reload again

    // A copy-on-write edit saved a writable copy: look it up by its stored reference (a unique_id is
    // not a name), through the shared read contract.
    const identifierToFind = result.isDefault && result.newFilename ? result.newFilename : persona.filename;
    const updatedPersona = await this.findPersonaAsync(identifierToFind);
    if (!updatedPersona) {
      // SECURITY: Don't include unsanitized user input in error messages
      throw new Error('Failed to retrieve updated persona');
    }

    return updatedPersona;
  }


  /**
   * Validate a persona and return a formatted report
   */
  async validatePersona(personaIdentifier: string) {
    if (!personaIdentifier) {
      throw new Error('Missing Persona Identifier. Usage: validate_persona "persona_name"');
    }

    const persona = await this.findPersonaAsync(personaIdentifier);

    if (!persona) {
      // SECURITY: Sanitize user input before including in error messages
      const sanitizedId = sanitizeInput(personaIdentifier, 100);
      throw new Error(`Persona not found: "${sanitizedId}"`);
    }

    const validationResult = persona.validate();
    const statusLine = validationResult.valid ? '✅ Status: Valid' : '❌ Status: Invalid';

    // Build formatted report from validation result
    const reportParts: string[] = [statusLine];

    if (validationResult.errors && validationResult.errors.length > 0) {
      reportParts.push('\n\nErrors:');
      validationResult.errors.forEach((error, i) => {
        reportParts.push(`  ${i + 1}. [${error.field}] ${error.message}`);
      });
    }

    if (validationResult.warnings && validationResult.warnings.length > 0) {
      reportParts.push('\n\nWarnings:');
      validationResult.warnings.forEach((warning, i) => {
        reportParts.push(`  ${i + 1}. [${warning.field}] ${warning.message}`);
      });
    }

    if (validationResult.suggestions && validationResult.suggestions.length > 0) {
      reportParts.push('\n\nSuggestions:');
      validationResult.suggestions.forEach((suggestion, i) => {
        reportParts.push(`  ${i + 1}. ${suggestion}`);
      });
    }

    const formattedReport = reportParts.join('\n');

    logger.debug('[PersonaManager] Validation report preview', {
      name: persona.metadata.name,
      valid: validationResult.valid
    });

    return {
      success: validationResult.valid,
      message: formattedReport,
      report: validationResult
    };
  }
  
  /**
   * Set current user identity
   * SECURITY: Phase 4.6 - Added username and email validation
   */
  setUserIdentity(username: string | null, email?: string): void {
    if (!username) {
      const previous = this.getSessionUserIdentity()?.username ?? null;
      this.setSessionUserIdentity(undefined);
      logger.info('User identity cleared');
      this.notifyPersonaChange('user-changed', previous, null);
      return;
    }

    const validUsername = validateAndSanitizeUsername(username);
    if (email) {
      validateEmail(email);  // throws on bad format; value is sanitized below
    }

    // Issue #1946: Write identity to session-scoped state only (no singleton, no process.env)
    const previous = this.getSessionUserIdentity()?.username ?? null;
    this.setSessionUserIdentity({
      username: validUsername,
      ...(email ? { email: sanitizeInput(UnicodeValidator.normalize(email).normalizedContent, 100) } : {}),
    });

    logger.info('User identity set', { username: validUsername });
    this.notifyPersonaChange('user-changed', previous, validUsername);
  }
  
  /**
   * Get current user identity
   */
  getUserIdentity(): { username: string | null; email: string | null } {
    // Priority 1: Session-scoped identity override (from set_user_identity)
    const userIdentity = this.getSessionUserIdentity();
    if (userIdentity) {
      return {
        username: userIdentity.username,
        email: userIdentity.email || null,
      };
    }

    // Priority 2: SessionContext identity (HTTP auth, DOLLHOUSE_USER at startup)
    const session = this.contextTracker?.getSessionContext();
    if (session && session.userId !== SYSTEM_CONTEXT.userId) {
      return {
        username: session.displayName || session.userId,
        email: session.email || null,
      };
    }

    // Priority 3: MetadataService fallback (OS username → anonymous ID)
    return {
      username: this.metadataService.getCurrentUser(),
      email: null,
    };
  }
  
  /**
   * Clear user identity
   */
  clearUserIdentity(): void {
    this.setUserIdentity(null);
  }
  
  /**
   * Update indicator configuration
   */
  updateIndicatorConfig(config: IndicatorConfig): void {
    this.indicatorConfig = config;
  }
  
  /**
   * Get current indicator configuration
   */
  getIndicatorConfig(): IndicatorConfig {
    return this.indicatorConfig;
  }
  
  /**
   * Helper to get current user for attribution
   * REFACTORED: Now delegates to MetadataService for consistent user attribution
   */
  public getCurrentUserForAttribution(): string {
    // Priority 1: Session-scoped identity override (from set_user_identity)
    const userIdentity = this.getSessionUserIdentity();
    if (userIdentity) {
      return userIdentity.username;
    }

    // Priority 2: SessionContext identity (HTTP auth, DOLLHOUSE_USER at startup)
    const session = this.contextTracker?.getSessionContext();
    if (session && session.userId !== SYSTEM_CONTEXT.userId) {
      return session.displayName || session.userId;
    }

    // Priority 3: MetadataService fallback chain (OS username → anonymous ID)
    return this.metadataService.getCurrentUser();
  }
  

  /**
   * Reset internal state; aligns PersonaManager with DI lifecycle hooks.
   * CRITICAL: Must call super.dispose() to clean up file watchers and prevent open handles
   */
  override async dispose(): Promise<void> {
    // Issue #281: Clear the active personas set
    this.getActivationSet().clear();

    // CRITICAL: Clean up base class resources (file watchers, caches)
    await super.dispose();
  }

  /** Report capacity pressure and references that cannot currently be loaded. */
  private reportActiveSetPressure(): Promise<string[]> {
    return this.reportActivationPressure('personas', 'PersonaManager.reportActiveSetPressure', () => this.collectRetainedReferenceNotices());
  }

  private collectRetainedReferenceNotices(): Promise<string[]> {
    return this.retainedReferenceNotices('persona', async key => !!await this.findPersonaAsync(key), this.activationMetricsTracker);
  }

  private notifyPersonaChange(
    type: PersonaStateChangeType,
    previousValue: string | null,
    newValue: string | null
  ): void {
    if (!this.notifier) {
      return;
    }

    const session = this.contextTracker?.getSessionContext();
    this.notifier.notifyPersonaChange({
      type,
      previousValue,
      newValue,
      timestamp: new Date(),
      ...(session ? { userId: session.userId, sessionId: session.sessionId } : {}),
    });
  }

  /**
   * Issue #1948: PathValidator is now initialized by the DI container as an
   * instance-based service. This method is kept as a no-op to avoid removing
   * all 7 call sites in one step. The calls are harmless and can be removed
   * in a future cleanup.
   */
  private initializePathValidator(): void {
    // No-op: PathValidator initialized via DI container (Issue #1948)
  }

  /**
   * Override delete to handle auto-deactivation before deletion.
   * FIX: Issue #281 - Unified delete pattern for standard element-crud flow
   *
   * @param filePath - The filename of the persona to delete
   */
  override async deleteResolved(target: ElementDeletionTarget<PersonaElement>, onCommitted?: () => void): Promise<DeletionReport> {
    const filePath = target.storageIdentity;
    // Issue #281: Auto-deactivate before deletion
    // This allows deleting active personas without requiring explicit deactivation
    const active = this.getActivationSet();
    // Automatic removal must preserve another pending delete's rollback obligation.
    // Only explicit recovery/deactivation cancels that intent before commit.
    const wasActive = active.delete(filePath);
    let pending = this.pendingDeletes.get(active);
    if (!pending) {
      pending = new Map();
      this.pendingDeletes.set(active, pending);
    }
    const obligation = pending.get(filePath) ?? { count: 0, restore: false };
    obligation.count++;
    obligation.restore ||= wasActive;
    pending.set(filePath, obligation);

    let report: DeletionReport;
    try {
      report = await super.deleteResolved(target, () => {
        // Clear every pre-commit activation before asynchronous post-delete work.
        obligation.restore = false;
        active.delete(filePath);
        onCommitted?.();
      });
    } finally {
      obligation.count--;
      if (obligation.count === 0) {
        if (obligation.restore) active.add(filePath);
        pending.delete(filePath);
      }
    }
    this.activationMetricsTracker.forget('persona', filePath);
    await this.reload();

    // SECURITY: Log persona deletion event (BaseElementManager also logs, but with different details)
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_DELETED',
      severity: 'LOW',
      source: 'PersonaManager.delete',
      details: `Persona deleted: ${filePath}`,
      additionalData: {
        filename: filePath,
        wasActive
      }
    });
    return report;
  }

  protected override canDeleteRepair(storageIdentity: string, _reason: string, storedName?: string): Promise<{ allowed: boolean; reason?: string }> {
    const filename = storedName === undefined ? basename(storageIdentity) : this.getElementFilename(storedName);
    return Promise.resolve(isDefaultPersona(filename)
      ? { allowed: false, reason: 'Cannot delete a default persona. Edit it to create a personal copy instead.' }
      : { allowed: true });
  }

  /**
   * Delete persona by name or identifier (legacy API)
   * @deprecated Use delete(filename) via standard element-crud flow
   */
  async deletePersona(personaIdentifier: string): Promise<{ success: boolean; message: string }> {
    // Issue #843: Use async fallback to recover from cache eviction
    const persona = await this.findPersonaAsync(personaIdentifier);
    if (!persona) {
      return { success: false, message: `Persona '${personaIdentifier}' not found` };
    }

    try {
      await this.delete(persona.filename);
      return { success: true, message: `Successfully deleted persona '${personaIdentifier}'` };
    } catch (error) {
      const sanitized = SecureErrorHandler.sanitizeError(error);
      throw new Error(`Failed to delete persona: ${sanitized.message}`);
    }
  }

  async importPersona(source: string, overwrite = false): Promise<ImportResult> {
    if (!this.personaImporter) {
      return {
        success: false,
        message: "Persona import is not available. PersonaImporter service not configured."
      };
    }
    this.initializePathValidator();

    const personasMap = await this.getAllPersonas();
    const result = await this.personaImporter.importPersona(source, personasMap, overwrite);
    if (result.success && result.persona) {
      // Convert legacy PersonaMetadata to PersonaElementMetadata
      const elementMetadata = this.toPersonaElementMetadata(result.persona.metadata);

      // Fix #906: For v1 format imports (no instructions in frontmatter), the markdown
      // body must stay as the document body below '---', not be stuffed into the YAML
      // instructions field. Setting instructions to the description triggers the v2 path
      // in createElement(), keeping bodyText as content (document body).
      if (!elementMetadata.instructions && result.persona.content) {
        // Prefer description (concise behavioral summary) over name (just a label).
        // name is guaranteed to exist (validated by PersonaImporter.validateAndEnrichMetadata).
        elementMetadata.instructions = elementMetadata.description || elementMetadata.name;
      }

      const personaToSave = this.createElement(elementMetadata, result.persona.content);
      personaToSave.filename = result.persona.filename;
      personaToSave.unique_id = result.persona.unique_id;
      personaToSave.id = personaToSave.unique_id;

      await super.save(personaToSave, personaToSave.filename);
      // Note: reload() intentionally NOT called here (Issue #491).
      // Import only adds files — no active persona cleanup needed.

      return {
        ...result,
        persona: personaToSave,
        filename: personaToSave.filename
      };
    }
    return result;
  }

  // Type Adapters ----------------------------------------------------------------

  /**
   * Convert PersonaMetadata (legacy) to PersonaElementMetadata (new standard)
   * Ensures strict typing for age_rating and generation_method
   * NOTE: Filename is infrastructure data, not business metadata - it's excluded here
   */
  private toPersonaElementMetadata(metadata: PersonaMetadata): PersonaElementMetadata {
    const { filename, ...metadataWithoutFilename } = metadata; // Strip filename from legacy data

    // Legacy/imported metadata is cast to PersonaMetadata upstream but may omit
    // fields at runtime (parsed YAML/JSON), so default defensively through a
    // Partial view — the declared type alone would mark these defaults dead.
    const source = metadata as Partial<PersonaMetadata>;
    return {
      ...metadataWithoutFilename,
      type: ElementType.PERSONA,
      name: source.name ?? 'Untitled Persona',
      description: source.description ?? '',
      age_rating: (source.age_rating as 'all' | '13+' | '18+' | undefined) ?? 'all',
      generation_method: (source.generation_method as 'human' | 'ChatGPT' | 'Claude' | 'hybrid' | undefined) ?? 'human'
    };
  }

  /**
   * Type guard to check if metadata is PersonaElementMetadata
   */
  private isPersonaElementMetadata(metadata: any): metadata is PersonaElementMetadata {
    return metadata && typeof metadata === 'object' && metadata.type === ElementType.PERSONA;
  }

  // BaseElementManager overrides ------------------------------------------------

  protected override parseMetadata(data: any): Promise<PersonaElementMetadata> {
    return this.settle(() => {
      const personaData = data as PersonaMetadata;
      const metadata = this.toPersonaElementMetadata(personaData);
      if (Array.isArray(metadata.triggers)) {
        const triggers = this.triggerValidationService.validateTriggers(metadata.triggers, ElementType.PERSONA, metadata.name).validTriggers;
        metadata.triggers = triggers.length ? triggers : undefined;
      }

      if (!metadata.unique_id) {
        metadata.unique_id = generateUniqueId(metadata.name, metadata.author);
      }

      return metadata;
    });
  }

  protected createElement(metadata: PersonaElementMetadata, bodyText: string): PersonaElement {
    const uniqueId = metadata.unique_id ?? generateUniqueId(metadata.name, metadata.author);
    // Filename is derived from name - use inherited getElementFilename() for consistent normalization
    const filename = this.getElementFilename(metadata.name);

    // Fix #912: Prefer explicit format_version marker, fall back to instructions-presence check
    delete (metadata as any).format_version;  // Strip marker from runtime metadata
    const metadataInstructions = metadata.instructions;
    let instructions: string;
    let content: string;
    if (metadataInstructions) {
      // v2 format: instructions from metadata, bodyText is content (reference material)
      instructions = metadataInstructions;
      content = bodyText;
    } else {
      // v1 format or direct creation: bodyText maps to instructions
      instructions = bodyText;
      content = '';
    }

    // Strip instructions from metadata to prevent duplicate YAML keys during serialization
    const { instructions: _stripInstr, ...cleanMetadata } = metadata as any;

    // Create PersonaElement instance - metadata is already PersonaElementMetadata with correct types
    const personaElement = new PersonaElement(
      {
        ...cleanMetadata,
        unique_id: uniqueId
      },
      instructions,
      filename,
      this.metadataService,
      content
    );

    // Set the ID to match unique_id for consistency
    personaElement.id = uniqueId;

    return personaElement;
  }

  protected serializeElement(element: PersonaElement): Promise<string> {
    return this.settle(() => {
      // Fix #909: Use spread copy to avoid mutating live element metadata in-place
      const metadata: Record<string, any> = { ...element.metadata };

      // Issue #755: Serialize type as singular and persist unique_id
      metadata.type = toSingularLabel(ElementType.PERSONA);
      metadata.format_version = 'v2';  // Fix #912: Explicit format marker
      metadata.unique_id = element.id;

      // v2.0 dual-field format: instructions in YAML frontmatter
      if (element.instructions) {
        metadata.instructions = element.instructions;
      }

      // Build body: content (reference material) below '---', with name heading.
      // The prepend is idempotent: an element round-trips through serialize more
      // than once per write (save, then record projection), and the v1→v2 format
      // flip turns a previously-serialized body into `content` — so re-adding the
      // heading unconditionally would stack duplicate "# name" titles on each pass.
      const name = element.metadata.name;
      const bodyContent = element.content || '';
      const description = element.metadata.description.trim();

      let body: string;
      if (bodyContent.trim()) {
        body = bodyOpensWithHeading(bodyContent, name)
          ? bodyContent.replace(/^\s+/, '')
          : `# ${name}\n\n${bodyContent}`;
      } else if (description) {
        body = `# ${name}\n\n${description}`;
      } else {
        body = `# ${name}`;
      }

      // Fix #909: Use SerializationService instead of manual YAML construction.
      // JSON schema preserves booleans and numbers; remove-both cleans null/undefined.
      const personaContent = this.serializationService.createFrontmatter({ ...this.serializationService.cleanMetadata(metadata, { strategy: 'remove-both' }),
        ...element.persistedExtensionFields() }, body, {
        method: 'manual',
        schema: 'json',
        cleanMetadata: false,
        cleaningStrategy: 'remove-both',
        sortKeys: true
      });

      validateContentSize(personaContent, SECURITY_LIMITS.MAX_PERSONA_SIZE_BYTES);

      return personaContent;
    });
  }

  getFileExtension(): string {
    return ELEMENT_FILE_EXTENSIONS.personas;
  }

  private validateImportYaml(data: string): void {
    // SECURITY: Phase 4.5 - Validate YAML content before parsing
    // SECURITY: Phase 4.7 - Throw descriptive error message for test expectations
    if (data.includes('---')) {
      const yamlPart = data.split('---')[1];
      if (yamlPart) {
        const yamlValidation = ContentValidator.validateYamlContent(yamlPart);
        if (!yamlValidation) {
          SecurityMonitor.logSecurityEvent({
            type: 'YAML_INJECTION_ATTEMPT',
            severity: 'HIGH',
            source: 'PersonaManager.importElement',
            details: 'Malicious YAML content detected'
          });
          throw new Error('Failed to parse markdown: Malicious YAML content detected');
        }
      }
    }
  }

  importElement(data: string, format: 'json' | 'yaml' | 'markdown' = 'markdown'): Promise<PersonaElement> {
    return this.settle(() => {
      let metadata: PersonaMetadata;
      let instructions: string;
      let content: string;
      let extensions: Record<string, unknown> | undefined;

      if (format === 'json' || format === 'yaml') {
        const parsed = JSON.parse(data) as Persona;
        metadata = parsed.metadata;
        extensions = (parsed as unknown as { extensions?: Record<string, unknown> }).extensions;
        instructions = parsed.instructions || '';
        content = parsed.content || '';
      } else {
        this.validateImportYaml(data);

        const parsed = SecureYamlParser.safeMatter(data);

        // SECURITY: Validate metadata keys to prevent prototype pollution
        this.validateMetadataKeys(parsed.data);

        metadata = parsed.data as PersonaMetadata;
        extensions = parsed.data.extensions;
        const bodyText = parsed.content;

        // Dual-field loading: detect v2 format (instructions in YAML frontmatter)
        if (typeof metadata.instructions === 'string') {
          // v2 format: instructions from YAML, body text is content (reference material)
          instructions = metadata.instructions;
          content = bodyText;
        } else {
          // v1 format: body text maps to instructions (it IS behavioral directives)
          instructions = bodyText;
          content = '';
        }
      }

      // Convert legacy PersonaMetadata to PersonaElementMetadata before creating element
      const elementMetadata = this.toPersonaElementMetadata(metadata);
      const element = this.createElement(elementMetadata, instructions);
      element.content = content;
      element.importDefinitionExtensions(extensions);
      return element;
    });
  }

  async exportElement(persona: PersonaElement, _format: 'json' | 'yaml' | 'markdown' = 'markdown'): Promise<string> {
    // Use base element serialization for secure YAML generation
    // Pass instructions (behavioral directives) as the primary text
    const element = this.createElement(persona.metadata, persona.instructions);
    persona.copyDefinitionExtensionsTo(element);
    element.content = persona.content;  // Preserve reference material
    return await this.serializeElement(element);
  }

  protected override canDelete(element: PersonaElement): Promise<{ allowed: boolean; reason?: string }> {
    return this.settle(() => {
      if (isDefaultPersona(element.filename)) {
        return {
          allowed: false,
          reason: 'Cannot delete a default persona. Edit it to create a personal copy instead.'
        };
      }

      // Issue #281: Check if persona is in the active set
      if (this.getActivationSet().has(element.filename)) {
        return {
          allowed: false,
          reason: 'Cannot delete an active persona. Deactivate it first.'
        };
      }

      return { allowed: true };
    });
  }

  protected override async beforeSourceSave(persona: PersonaElement): Promise<void> {
    const candidate = new PersonaElement(structuredClone(persona.metadata), persona.instructions,
      persona.filename, this.metadataService, persona.content);
    candidate.extensions = structuredClone(persona.extensions);
    await this.beforeSave(candidate);
  }

  protected override beforeSave(persona: PersonaElement): Promise<void> {
    return this.settle(() => {
      this.initializePathValidator();
      this.normalizePersonaForSave(persona);
      // Path validation handled by BaseElementManager.save() before this hook is called
    });
  }
}
