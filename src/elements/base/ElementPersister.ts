import { MAX_GLOB_PATTERN_LENGTH } from '../../utils/patternMatcher.js';
import { ElementRequestValidationError } from '../../services/validation/ElementRequestValidationError.js';
import { admitRead, checkSerialized, checkDefinition } from './definitionAdmission.js';
import { ElementCreateConflict } from '../../storage/ElementCreateConflict.js';
import { notifyElementPublished } from './notifyElementPublished.js';
/**
 * ElementPersister - Save, delete, exists, and content-validation logic.
 *
 * Owns the full save() and delete() method bodies plus the exists(),
 * validatePath(), and validateSerializedContent() helpers.
 * Services that need to call subclass-overridable methods (serializeElement,
 * beforeSave, afterSave, afterDelete, canDelete, onSaveError,
 * createBackupBeforeSave, createBackupBeforeDelete) receive them via
 * the ElementPersisterHost interface so late binding is preserved.
 * Every write is checked against the reader's own field rules, so a saved definition reads back.
 */

import { createHash, randomUUID } from 'node:crypto';
import { ElementMissingError, ElementReadError, ElementUnreadableError, identityResolutionFailure } from './ElementReadError.js';
import { certifyNamedReference, type NameEvidenceSource } from './ElementNameEvidence.js';
import * as path from 'node:path';
import type { IElement } from '../../types/elements/IElement.js';
import { ElementType } from '../../portfolio/types.js';
import { logger } from '../../utils/logger.js';
import type { FileLockManager } from '../../security/fileLockManager.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { sanitizeInput } from '../../security/InputValidator.js';
import { ContentValidator } from '../../security/contentValidator.js';
import { SecurityError, ValidationError } from '../../security/errors.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { contentRejectionIssue, markContentRejection } from '../../security/contentRejection.js';
import { SecureYamlParser, hasFrontmatterFraming, matchFrontmatterFrame } from '../../security/secureYamlParser.js';
import type { FileOperationsService } from '../../services/FileOperationsService.js';
import { ElementTransactionScope } from './ElementTransactionScope.js';
import {
  type DatabaseStorageIdentity,
  type ElementSaveOptions,
  type IStorageLayer,
  type IWritableStorageLayer,
  type StorageCacheVersion,
  isWritableStorageLayer,
} from '../../storage/IStorageLayer.js';
import { getGatekeeperAuthoringErrors, getGatekeeperAuthoringIssues } from '../../handlers/mcp-aql/policies/ElementPolicies.js';
import type { ElementCache, CachePublicationLease } from './ElementCache.js';
import type { ElementEventCoordinator } from './ElementEventCoordinator.js';
import type { ElementLoader, ElementTypeToContext } from './ElementLoader.js';
import type { ElementDeletionTarget } from './ElementDeletion.js';


/**
 * Host interface: the persister calls back into BaseElementManager for
 * methods that subclasses may override (template-method pattern).
 */
export interface ElementPersisterHost<T extends IElement> {
  readonly elementType: ElementType;
  /** The index scan with its diff evicted (the manager's one collection read). */
  scanEvicting(): Promise<void>;
  serializeElement(element: T): Promise<string>;
  /**
   * Validate serialized content before writing.
   * Declared in the host interface so MemoryManager's override (pure-YAML
   * validation) is dispatched correctly via the host reference.
   */
  validateSerializedContent(content: string): void;
  beforeSourceSave?(element: T, filePath: string): Promise<void>;
  beforeSave?(element: T, filePath: string): Promise<void>;
  afterSave?(element: T, filePath: string): Promise<void>;
  /** Storage identity plus the readable database target name; file labels remain unchanged. */
  afterDelete?(filePath: string, displayName?: string): Promise<void>;
  canDelete?(element: T): Promise<{ allowed: boolean; reason?: string }>;
  canDeleteRepair(storageIdentity: string, reason: string, storedName?: string): Promise<{ allowed: boolean; reason?: string }>;
  onSaveError?(element: T, filePath: string, error: unknown): void;
  createBackupBeforeSave(absolutePath: string, allocation?: ElementSaveOptions['generatedMemoryAllocation']): Promise<void>;
  createBackupBeforeDelete(absolutePath: string, onCommitted?: () => void): Promise<boolean>;
  getElementLabel(): string;
  getElementLabelCapitalized(): string;
  getElementFilename(name: string): string;
  scanAndEvict(): Promise<void>;
  extractNameFromPath(relativePath: string): string;
  normalizeReference(filePath: string): { relativePath: string; absolutePath: string };
  validateStoragePath(absolutePath: string, filePath: string): Promise<void>;
  normalizeAndValidatePath(filePath: string): Promise<{ relativePath: string; absolutePath: string }>;
  readonly constructor: { name: string };
}

export interface ElementPersisterDependencies<T extends IElement> {
  readonly host: ElementPersisterHost<T>;
  readonly cache: ElementCache<T>;
  readonly events: ElementEventCoordinator<T>;
  readonly loader: ElementLoader<T>;
  readonly fileLockManager: FileLockManager;
  readonly fileOperations: FileOperationsService;
  readonly storageLayer: IStorageLayer;
  /** The manager's evicting name-evidence source (a collection read never drops its diff). */
  readonly nameEvidence: NameEvidenceSource;
  readonly elementTypeToContext: ElementTypeToContext;
}

const policyRules = new Map([
  ['externalRestrictions', 'externalRestrictions must be nested under gatekeeper.externalRestrictions'],
  ['gatekeeper', 'must be an object'],
  ['gatekeeper.scopeRestrictions', 'scopeRestrictions must be an object'],
  ['gatekeeper.externalRestrictions', 'externalRestrictions must be an object'],
  ['gatekeeper.externalRestrictions.description', 'externalRestrictions.description is required and must be a non-empty string'],
  ['gatekeeper.externalRestrictions.approvalPolicy', 'externalRestrictions.approvalPolicy must be an object'],
  ['gatekeeper.externalRestrictions.approvalPolicy.defaultScope', 'defaultScope must be "single" or "tool_session".'],
  ['gatekeeper.externalRestrictions.approvalPolicy.ttlSeconds', 'ttlSeconds must be a number between 30 and 3600.'],
  ['gatekeeper.externalRestrictions.approvalPolicy.requireApproval', 'externalRestrictions.approvalPolicy.requireApproval must be an array'],
  ['gatekeeper.externalRestrictions.approvalPolicy.requireApproval[]', 'requireApproval entries must be "moderate" or "dangerous".'],
]);

const patternLists = new Set(['externalRestrictions.allowPatterns', 'externalRestrictions.confirmPatterns', 'externalRestrictions.denyPatterns']);
const policyLists = new Set(['allow', 'confirm', 'deny', 'scopeRestrictions.allowedTypes', 'scopeRestrictions.blockedTypes',
  ...patternLists]);

/** Parser diagnostics can include submitted values. Only return known rules. */
export function sourcePolicyMessage(path: string, message: string): string {
  const prefix = 'Invalid gatekeeper policy: ';
  const shape = path.replace(/\[\d+\]$/u, '[]');
  const rule = policyRules.get(shape);
  if (rule) return prefix + rule;
  const field = shape.replace(/^gatekeeper\./u, '').replace(/\[\]$/u, '');
  const neutral = 'Invalid gatekeeper policy.';
  if (!shape.startsWith('gatekeeper.') || !policyLists.has(field)) return neutral;
  const indexed = shape !== path;
  if (shape.endsWith('[]') && !(indexed && patternLists.has(field))) return neutral;
  const constraints = indexed
    ? [' contains an empty pattern string', ' pattern exceeds maximum length of ' + MAX_GLOB_PATTERN_LENGTH + ' characters']
    : [' must be an array', ' must contain only strings'];
  for (const constraint of constraints) {
    const allowed = prefix + field + constraint;
    if (message === allowed) return allowed;
  }
  return neutral;
}

export interface DefinitionSourceFrame {
  metadata: string;
  maxSourceLength: number;
  maxMetadataLength: number;
}

export class ElementPersister<T extends IElement> {
  private readonly host: ElementPersisterHost<T>;
  private readonly cache: ElementCache<T>;
  private readonly events: ElementEventCoordinator<T>;
  private readonly loader: ElementLoader<T>;
  private readonly fileLockManager: FileLockManager;
  private readonly fileOperations: FileOperationsService;
  private readonly storageLayer: IStorageLayer;
  private readonly nameEvidence: NameEvidenceSource;
  private readonly elementTypeToContext: ElementTypeToContext;

  constructor(deps: ElementPersisterDependencies<T>) {
    this.host = deps.host;
    this.cache = deps.cache;
    this.events = deps.events;
    this.loader = deps.loader;
    this.fileLockManager = deps.fileLockManager;
    this.fileOperations = deps.fileOperations;
    this.storageLayer = deps.storageLayer;
    this.nameEvidence = deps.nameEvidence;
    this.elementTypeToContext = deps.elementTypeToContext;
  }

  /** Capture the exact definition and guarded write evidence together. */
  async resolveUpdateTarget(name: string): Promise<{ path: string; content: string; modifiedAt?: Date; options: ElementSaveOptions } | undefined> {
    if (isWritableStorageLayer(this.storageLayer)) {
      const identity = await this.storageLayer.resolveContentIdentity(this.host.elementType, name);
      if (!identity) return undefined;
      if (!this.storageLayer.readContentForUpdate) throw new Error('Storage does not support guarded updates');
      const snapshot = await this.storageLayer.readContentForUpdate(identity.id).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (snapshot?.identity.name !== identity.name) return undefined;
      return { path: snapshot.identity.id, content: snapshot.content, options: {
        expectedIdentity: snapshot.identity, expectedStorageRevision: snapshot.revision,
      } };
    }
    await this.host.scanAndEvict();
    const target = (await certifyNamedReference(this.nameEvidence, name)).path ?? this.host.getElementFilename(name);
    const { absolutePath } = await this.host.normalizeAndValidatePath(target);
    return this.fileLockManager.withLock(`element:${absolutePath}`, async () => {
      try {
        const before = await this.fileOperations.stat(absolutePath);
        const content = await this.fileOperations.readElementFile(absolutePath, this.host.elementType);
        const after = await this.fileOperations.stat(absolutePath);
        if (before.dev !== after.dev || before.ino !== after.ino) {
          throw Object.assign(new Error('Update target changed during observation'), { code: 'ECONTENTCONFLICT' });
        }
        return { path: target, content, modifiedAt: after.mtime, options: { updateOnly: true, expectedFileSnapshot: {
          sha256: createHash('sha256').update(content).digest('hex'), dev: after.dev, ino: after.ino,
        } } };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    });
  }

  /**
   * Save an element to file or database.
   * Identical to the former BaseElementManager.save() body.
   */
  async save(element: T, filePath: string, options?: ElementSaveOptions): Promise<void> {
    const saveAttempt = options?.saveAttempt ?? {};
    // prepareSaveContent checks again under the lock and after beforeSave.
    checkDefinition(element, saveAttempt);
    await this.cache.withDirectoryPin(lease => this.saveAndCache(element, filePath, lease, {...options, saveAttempt}));
  }

  saveSource(element: T, filePath: string, content: string, options?: ElementSaveOptions): Promise<string> {
    return this.cache.withDirectoryPin(lease => this.saveAndCache(element, filePath, lease, options, content));
  }

  private async saveAndCache(element: T, filePath: string, lease: CachePublicationLease, options?: ElementSaveOptions,
    source?: string): Promise<string> {
    this.cache.assertPublicationLease(lease);
    if (options?.updateOnly && options.exclusive) {
      throw new Error('An update-only save cannot also create exclusively');
    }
    const isDbMode = isWritableStorageLayer(this.storageLayer);
    const allocation = !isDbMode && this.host.elementType === ElementType.MEMORY
      ? options?.generatedMemoryAllocation : undefined;
    const { relativePath, absolutePath } = allocation
      ? this.host.normalizeReference(filePath)
      : await this.host.normalizeAndValidatePath(filePath);

    return this.fileLockManager.withLock(`element:${absolutePath}`, async () => {
      const correlationId = randomUUID();
      const transaction = new ElementTransactionScope(this.host.getElementLabel(), correlationId);

      SecurityMonitor.logSecurityEvent({
        type: 'ELEMENT_EDITED',
        severity: 'LOW',
        source: `${this.host.constructor.name}.save`,
        details: `Saving ${this.host.getElementLabel()}: ${element.metadata.name} v${element.metadata.version || 'unknown'}`,
        additionalData: {
          elementId: element.id,
          elementType: this.host.getElementLabel(),
          author: element.metadata.author,
          version: element.metadata.version,
        },
      });

      this.events.eventDispatcher.emit(
        'element:save:start',
        this.events.createEventPayload({ correlationId, filePath: relativePath, element }),
      );

      let savedRelativePath = relativePath;
      // The written file's version, as the write itself observed it; none means the instance is unversioned.
      let writtenVersion: StorageCacheVersion | undefined;

      transaction.addCommit(async () => {
        if (!isDbMode) {
          await this.storageLayer.notifySaved(savedRelativePath, absolutePath);
        }
        if (source === undefined) this.cache.cacheElement(element, savedRelativePath, lease, writtenVersion);
        else this.cache.uncacheByPath(savedRelativePath);
        this.events.eventDispatcher.emitAsync(
          'element:save:success',
          this.events.createEventPayload({ correlationId, filePath: savedRelativePath, element }),
        );
      });

      transaction.addRollback((error) => {
        this.events.eventDispatcher.emitAsync(
          'element:save:error',
          this.events.createEventPayload({ correlationId, filePath: relativePath, element, error }),
        );
        if (this.host.onSaveError) {
          try {
            this.host.onSaveError(element, relativePath, error);
          } catch (hookErr) {
            logger.warn(`onSaveError hook threw (swallowed): ${String(hookErr)}`);
          }
        }
      });

      await transaction.run(async () => {
        const content = await this.prepareSaveContent(element, relativePath, source, options);
        this.cache.assertPublicationLease(lease);

        if (!isDbMode) await this.allocateDirectory(absolutePath, filePath, options, allocation);
        if (isDbMode) {
          const elementId = await this.storageLayer.writeContent(
            this.host.elementType,
            element.metadata.name,
            content,
            source !== undefined ? { author: '', version: '', description: '', tags: [] } : {
              author: element.metadata.author ?? '',
              version: element.metadata.version ?? '1.0.0',
              description: element.metadata.description,
              tags: element.metadata.tags ?? [],
            },
            {
              exclusive: options?.exclusive ?? false,
              importDates: options?.importDates,
              elementLabel: this.host.getElementLabelCapitalized(),
              expectedIdentity: options?.expectedIdentity,
              expectedStorageRevision: options?.expectedStorageRevision,
              saveAttempt: options?.saveAttempt,
            },
          );
          savedRelativePath = elementId;
        } else if (options?.exclusive) {
          // The created file's version, observed at its published destination.
          let createdVersion: StorageCacheVersion | undefined;
          const created = await this.fileOperations.createFileExclusive(absolutePath, content, {
            source: `${this.host.constructor.name}.save`,
            onWritten: version => { createdVersion = version; },
          });
          if (!created) {
            if (options.saveAttempt) options.saveAttempt.refusedBeforeWrite = true;
            throw await this.occupiedFileError(relativePath);
          }
          writtenVersion = createdVersion;
        } else {
          // Under this process-local lock, updateOnly never inserts after deletion.
          // Unguarded updateOnly checks existence only; expectedFileSnapshot also
          // checks content and inode identity. External writers are not coordinated.
          // Preserve the existing atomic temp-file + rename publication.
          await this.verifyFileSnapshot(absolutePath, options);
          // The write's own observation (its temporary file, before the rename); a write that reports
          // none caches the instance unversioned, so the next load reads the file again.
          const written = await this.fileOperations.writeFile(absolutePath, content, { encoding: 'utf-8' });
          writtenVersion = written ?? undefined;
        }

        notifyElementPublished(options, { content, locator: savedRelativePath });
        if (this.host.afterSave) {
          await this.host.afterSave(element, savedRelativePath);
        }
      });

      logger.info(`${this.host.getElementLabelCapitalized()} saved: ${element.metadata.name}`);
      return savedRelativePath;
    });
  }

  private async allocateDirectory(absolutePath: string, filePath: string, options?: ElementSaveOptions,
    allocation?: ElementSaveOptions['generatedMemoryAllocation']): Promise<void> {
    try {
      if (allocation || !options?.updateOnly) await this.fileOperations.createDirectory(path.dirname(absolutePath));
      if (!options?.exclusive && (!allocation || await this.fileOperations.exists(absolutePath))) {
        await this.host.createBackupBeforeSave(absolutePath, allocation);
      }
    } catch (error) {
      if (allocation) allocation.failed = true;
      throw error;
    }
    // A policy-resolved backup can move the referent and leave a dangling link.
    // Check the actual leaf after the move, outside the allocation failure handler.
    if (allocation) await this.host.validateStoragePath(absolutePath, filePath);
  }

  private async prepareSaveContent(element: T, filePath: string, source?: string, options?: ElementSaveOptions): Promise<string> {
    const attempt = options?.saveAttempt ?? {};
    checkDefinition(element, attempt);
    let content: string;
    if (source === undefined) {
      await this.host.beforeSave?.(element, filePath);
      checkDefinition(element, attempt);
      content = await this.host.serializeElement(element);
      checkSerialized(attempt, () => this.host.validateSerializedContent(content));
    } else {
      await this.host.beforeSourceSave?.(element, filePath);
      content = source;
    }
    await admitRead(this.loader, content, filePath, attempt, source !== undefined && this.host.elementType === ElementType.MEMORY);
    return content;
  }

  private async occupiedFileError(reference: string): Promise<NodeJS.ErrnoException> {
    let storedName: string | undefined;
    let unreadable;
    try { storedName = (await this.loader.loadDefinition(reference)).metadata.name; }
    catch (cause) { unreadable = { occupantName: `unreadable definition at ${reference}`, cause }; }
    const occupant = storedName ?? unreadable?.occupantName;
    return new ElementCreateConflict(`${this.host.getElementLabelCapitalized()} '${occupant}' already exists at '${reference}'`,
      storedName, unreadable);
  }

  private async assertFileDeletionIdentity(target: ElementDeletionTarget<T>, reference: string): Promise<void> {
    if (target.kind !== 'element') return;
    const current = await this.loader.loadDefinition(reference);
    if (current.metadata.name !== target.element.metadata.name) {
      throw Object.assign(new Error('Element identity changed before deletion'), { code: 'ECONTENTCONFLICT' });
    }
  }

  private async verifyFileSnapshot(absolutePath: string, options?: ElementSaveOptions): Promise<void> {
    const expected = options?.expectedFileSnapshot;
    if (!expected && !options?.updateOnly) return;
    try {
      const current = await this.fileOperations.stat(absolutePath);
      if (!expected) return;
      const raw = await this.fileOperations.readElementFile(absolutePath, this.host.elementType);
      if (current.dev !== expected.dev || current.ino !== expected.ino ||
        createHash('sha256').update(raw).digest('hex') !== expected.sha256) {
        throw Object.assign(new Error('Element content changed before guarded save'), { code: 'ECONTENTCONFLICT' });
      }
    } catch (error) {
      // This entire check precedes the write, including a vanished/unreadable source.
      if (options?.saveAttempt) options.saveAttempt.refusedBeforeWrite = true;
      throw error;
    }
  }

  /**
   * Delete an element from file or database.
   * Identical to the former BaseElementManager.delete() body.
   */
  async deleteResolved(target: ElementDeletionTarget<T>, onCommitted?: () => void): Promise<void> {
    const filePath = target.storageIdentity;
    const { relativePath, absolutePath } = await this.host.normalizeAndValidatePath(filePath);

    await this.fileLockManager.withLock(`element:${absolutePath}`, async () => {
      SecurityMonitor.logSecurityEvent({
        type: 'ELEMENT_DELETED',
        severity: 'MEDIUM',
        source: `${this.host.constructor.name}.delete`,
        details: `Attempting to delete ${this.host.getElementLabel()}: ${filePath}`,
      });

      const correlationId = randomUUID();
      const transaction = new ElementTransactionScope(this.host.getElementLabel(), correlationId);

      this.events.eventDispatcher.emit(
        'element:delete:start',
        this.events.createEventPayload({ correlationId, filePath: relativePath }),
      );

      const notifyCommitted = () => {
        try {
          onCommitted?.();
        } catch (error) {
          logger.warn('Post-delete commit observer failed', { type: this.host.elementType, name: relativePath, error });
        }
      };
      const isDbMode = isWritableStorageLayer(this.storageLayer);
      let deletedStorageIdentity: string | undefined;

      transaction.addCommit(() => {
        this.cache.uncacheByPath(deletedStorageIdentity ?? relativePath);
        if (deletedStorageIdentity && deletedStorageIdentity !== relativePath) {
          this.cache.uncacheByPath(relativePath);
        }
        if (!isDbMode) {
          this.storageLayer.notifyDeleted(relativePath);
        }
        this.events.eventDispatcher.emitAsync(
          'element:delete:success',
          this.events.createEventPayload({ correlationId, filePath: relativePath }),
        );
      });

      transaction.addRollback((error) => {
        this.events.eventDispatcher.emitAsync(
          'element:delete:error',
          this.events.createEventPayload({ correlationId, filePath: relativePath, error }),
        );
      });

      await transaction.run(async () => {
        if (isDbMode) {
          deletedStorageIdentity = await this.deleteFromDatabase(relativePath, target, notifyCommitted);
        } else {
          if (target.kind === 'repair') {
            await this.assertRepairDeleteAllowed(target);
          } else if (this.host.canDelete) {
            const elementForValidation = await this.loader.loadElementSnapshot(relativePath);
            await this.assertDeleteAllowed(elementForValidation);
          }
          await this.assertFileDeletionIdentity(target, relativePath);
          const movedToBackup = await this.host.createBackupBeforeDelete(absolutePath, notifyCommitted);
          if (!movedToBackup) {
            await this.fileOperations.deleteFile(absolutePath, this.host.elementType, {
              source: `${this.host.constructor.name}.delete`,
            });
            notifyCommitted();
          }
        }

        if (this.host.afterDelete) {
          const displayName = isDbMode && target.kind === 'element' ? target.element.metadata.name : undefined;
          await this.host.afterDelete(relativePath, displayName);
        }
      });

      logger.info(`${this.host.getElementLabelCapitalized()} deleted: ${filePath}`);
    });
  }

  private async deleteFromDatabase(relativePath: string, target: ElementDeletionTarget<T>, onCommitted?: () => void): Promise<string> {
    if (!isWritableStorageLayer(this.storageLayer)) {
      throw new Error('Database deletion requires a writable storage layer');
    }
    const storage = this.storageLayer;
    const requested = target.kind === 'element' ? target.requestedReference ?? relativePath : relativePath;
    // The caller's text was classified at the entry (path syntax never reaches here). Inside the
    // delete it is resolved again, so a competing row inserted during authorization refuses.
    const { identifier: dbIdentifier, identity: resolvedIdentity } = await this.resolveDatabaseIdentity(storage, requested);
    if (resolvedIdentity?.id !== target.storageIdentity) throw this.createNotFoundError(requested);
    const dbId = resolvedIdentity.id;

    if (target.kind === 'repair') {
      await this.assertRepairDeleteAllowed(target, resolvedIdentity.name);
    } else if (this.host.canDelete) {
      const elementForValidation = await this.loader.loadElementSnapshot(dbId);
      await this.assertDeleteAllowed(elementForValidation);
    }

    const deleted = await storage.deleteContentByIdentity(
      this.host.elementType,
      dbIdentifier,
      resolvedIdentity,
    );
    onCommitted?.();
    return deleted.id;
  }

  private async assertDeleteAllowed(element: T): Promise<void> {
    if (!this.host.canDelete) return;
    const decision = await this.host.canDelete(element);
    if (!decision.allowed) {
      throw new Error(decision.reason ?? `Deletion not permitted for ${this.host.getElementLabel()}`);
    }
  }

  private async assertRepairDeleteAllowed(target: Extract<ElementDeletionTarget<T>, { kind: 'repair' }>, storedName?: string): Promise<void> {
    const decision = await this.host.canDeleteRepair(target.storageIdentity, target.reason, storedName);
    if (!decision.allowed) throw new Error(decision.reason ?? 'Repair deletion is not permitted');
  }

  private createNotFoundError(relativePath: string): NodeJS.ErrnoException {
    return new ElementMissingError(relativePath, undefined);
  }

  /**
   * Check if an element exists.
   */
  async exists(filePath: string): Promise<boolean> {
    try {
      if (isWritableStorageLayer(this.storageLayer)) {
        await this.host.scanEvicting();
        // The storage layer's callerNames rank the text as written and its stripped name together.
        return (await certifyNamedReference(this.nameEvidence, filePath)).selected !== undefined;
      }
      const { absolutePath } = await this.host.normalizeAndValidatePath(filePath);
      return await this.fileOperations.exists(absolutePath);
    } catch (cause) {
      // A caller's own reference syntax is refused unwrapped at every entry point; storage failures are classified.
      if (cause instanceof ElementReadError || cause instanceof ValidationError) throw cause;
      throw new ElementUnreadableError('Element existence lookup failed', { cause });
    }
  }

  /**
   * The row caller text the classifier already admitted names. The storage layer resolves it by
   * the shared name rule over its callerNames, inside its transaction, as a read of the text does.
   */
  private async resolveDatabaseIdentity(storage: IWritableStorageLayer, requested: string):
    Promise<{ identifier: string; identity: DatabaseStorageIdentity | undefined }> {
    const identity = await storage.resolveContentIdentity(this.host.elementType, requested)
      .catch(cause => { throw identityResolutionFailure(cause, requested); });
    return { identifier: requested, identity };
  }

  /**
   * Validate a file path (surface-area check before touching disk).
   */
  validatePath(filePath: string): boolean {
    try {
      const sanitized = sanitizeInput(filePath, 255);
      if (!sanitized || path.isAbsolute(sanitized)) return false;
      if (sanitized.includes('..')) return false;
      const ext = path.extname(sanitized).toLowerCase();
      const allowedExtensions = ['.md', '.markdown', '.txt', '.yml', '.yaml'];
      return ext === '' || allowedExtensions.includes(ext);
    } catch {
      return false;
    }
  }

  /** Source-only checks: authored fields must not disappear before validation. */
  validateSourceContent(content: string, frame: DefinitionSourceFrame): Record<string, unknown> {
    if (content.length > frame.maxSourceLength) throw markContentRejection(new SecurityError('Definition source exceeds maximum size', 'medium'), 'content', 'content_too_large');
    const contentContext = this.elementTypeToContext[this.host.elementType];
    if (this.host.elementType === ElementType.MEMORY && hasFrontmatterFraming(content)) {
      SecureYamlParser.checkBody(matchFrontmatterFrame(content)?.body ?? content, 'memory');
    }
    const validation = ContentValidator.validateAndSanitize(content, { contentContext, maxLength: frame.maxSourceLength });
    if (!validation.isValid && validation.severity === 'critical') {
      throw markContentRejection(new SecurityError('Critical security threat in definition source', 'critical'), 'content');
    }
    const raw = frame.metadata.trim() ? SecureYamlParser.parseRawYaml(frame.metadata, {
      maxSize: frame.maxMetadataLength, schema: 'core', contentPolicy: 'structure-only',
    }) : {};
    const nested = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
      ? raw.metadata as Record<string, unknown> : undefined;
    for (const record of [raw, nested]) {
      if (!record) continue;
      SecureYamlParser.assertFieldValues(record);
      const issues = getGatekeeperAuthoringIssues(record).map(({path, message}) => ({
        path: 'metadata.' + path, reason: 'security_content_rejected' as const, message: sourcePolicyMessage(path, message),
      }));
      if (issues.length) throw new ElementRequestValidationError(issues.map(issue => issue.message), issues);
    }
    return raw;
  }

  /**
   * Default implementation of validateSerializedContent used by BaseElementManager.
   * Validates frontmatter-based elements (markdown + YAML frontmatter).
   * MemoryManager overrides validateSerializedContent on the host to handle pure YAML.
   */
  defaultValidateSerializedContent(content: string): void {
    const validateGatekeeperMetadata = (record: Record<string, unknown> | undefined, sourceLabel: string) => {
      const errors = getGatekeeperAuthoringErrors(record);
      if (errors.length > 0) {
        throw markContentRejection(new Error(
          `Invalid gatekeeper policy in serialized ${this.host.getElementLabel()} ${sourceLabel}: ${[...new Set(errors)].join('; ')}`,
        ), 'gatekeeper');
      }
    };

    const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---/;
    const frontmatterMatch = frontmatterRegex.exec(content);

    if (frontmatterMatch) {
      const yamlContent = frontmatterMatch[1];
      const bodyContent = content.substring(frontmatterMatch[0].length);
      const contentContext = this.elementTypeToContext[this.host.elementType];
      const contentPolicy = contentContext === 'skill' || contentContext === 'template' || contentContext === 'agent'
        ? 'structure-only'
        : 'strict';

      if (yamlContent.length > SECURITY_LIMITS.MAX_YAML_LENGTH) {
        throw markContentRejection(new SecurityError('YAML content exceeds maximum allowed size', 'medium'));
      }

      let frontmatterData: Record<string, unknown>;
      try {
        frontmatterData = SecureYamlParser.parseRawYaml(yamlContent, {
          maxSize: SECURITY_LIMITS.MAX_YAML_LENGTH,
          schema: 'core',
          contentPolicy,
          contentContext,
        });
      } catch (error) {
        const issue = contentRejectionIssue(error);
        if (!issue) throw error;
        SecurityMonitor.logSecurityEvent({
          type: 'YAML_INJECTION_ATTEMPT',
          severity: 'CRITICAL',
          source: `${this.host.constructor.name}.validateSerializedContent`,
          details: `Malicious YAML pattern detected in serialized output for ${this.host.getElementLabel()}`,
          metadata: { yamlLength: yamlContent.length },
        });
        throw markContentRejection(new SecurityError(
          `Serialized ${this.host.getElementLabel()} contains malicious YAML patterns — write blocked. ` +
          `Review the element's metadata and instructions for suspicious anchor/alias patterns.`,
          'critical',
        ), issue.path);
      }

      validateGatekeeperMetadata(frontmatterData, 'frontmatter');
      // Write → read symmetry: every non-memory reader applies the parser's field validators.
      SecureYamlParser.assertFieldValues(frontmatterData);

      const bodyValidation = ContentValidator.validateAndSanitize(bodyContent, { contentContext });
      if (!bodyValidation.isValid && bodyValidation.severity === 'critical') {
        throw markContentRejection(new SecurityError(
          `Critical security threat detected in serialized body content: ${bodyValidation.detectedPatterns?.join(', ')}`,
          'critical',
        ), 'content');
      }
    }
  }
}
