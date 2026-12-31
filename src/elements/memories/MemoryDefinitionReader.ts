import { correctStoredMemory } from './memoryValues.js';
import { parseMemoryRetentionDays, resolveMemoryStorageBackend } from './memoryConfiguration.js';
import { Memory, type MemoryMetadata } from './Memory.js';
import type { ElementManagerDeps } from '../base/BaseElementManager.js';
import type { MemoryManager } from './MemoryManager.js';
import { MEMORY_CONSTANTS, DEFAULT_MEMORY_NAME } from './constants.js';
import { MemoryType } from './types.js';
import { ElementType } from '../../portfolio/types.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { sanitizeInput } from '../../security/InputValidator.js';
import { loadIssue, markContentRejection } from '../../security/contentRejection.js';
import { logger } from '../../utils/logger.js';
import { sanitizeGatekeeperPolicy } from '../../handlers/mcp-aql/policies/ElementPolicies.js';

type ReaderServices = Pick<ElementManagerDeps, 'metadataService' | 'serializationService' | 'validationRegistry'>;
interface ReaderOwner {
  manager: MemoryManager;
  retention(): ElementManagerDeps['memoryRetentionPolicyService'];
  bodyIds: WeakMap<Memory, string>;
}

type ParsedMemoryData = {data: Record<string, any>; content: string};

/** Definition hydration also runs during bootstrap, before a storage owner exists. */
export class MemoryDefinitionReader {
  private readonly validationService;
  private readonly triggerValidationService;
  private readonly metadataService;
  private readonly serializationService;

  constructor(services: ReaderServices, private readonly owner?: ReaderOwner) {
    this.metadataService = services.metadataService;
    this.serializationService = services.serializationService;
    this.validationService = services.validationRegistry.getValidationService();
    this.triggerValidationService = services.validationRegistry.getTriggerValidationService();
  }

  parseContent(content: string): ParsedMemoryData {
    return this.decode(content, false);
  }

  parseStoredContent(content: string): ParsedMemoryData {
    return this.decode(content, true);
  }

  private decode(content: string, stored: boolean): ParsedMemoryData {
    // Older releases wrote up to the recovery limit. Keep oversized files readable
    // for recovery while the stricter save validator prevents writing them back.
    if (content.length > MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE) {
      throw markContentRejection(new Error('Memory exceeds the bounded legacy recovery read limit'));
    }
    if (!content.trim()) return { data: {}, content: '' };

    const parsed = this.serializationService.parseFrontmatter(content, {
      storedMemory: stored,
      contentContext: 'memory',
      maxYamlSize: MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE,
      maxContentSize: MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE,
      validateContent: false,
      source: 'MemoryManager.parseContent',
      schema: 'json',
    });

    if (content.length > MEMORY_CONSTANTS.MAX_YAML_SIZE) {
      this.reportOversizedLegacyMemory(parsed.data as Record<string, unknown>, content.length);
    }

    if (stored) correctStoredMemory(parsed.data as Record<string, unknown>);
    return { data: parsed.data as Record<string, unknown>, content: parsed.content };
  }

  private reportOversizedLegacyMemory(data: Record<string, unknown>, contentLength: number): void {
    const nested = data.metadata && typeof data.metadata === 'object'
      ? (data.metadata as Record<string, unknown>).name
      : undefined;
    const rawName = typeof nested === 'string' ? nested : data.name;
    const name = typeof rawName === 'string' ? sanitizeInput(rawName, 100) : 'unknown';
    const details = `Memory '${name}' is ${contentLength} characters, over the ${MEMORY_CONSTANTS.MAX_YAML_SIZE} limit. ` +
      `Loaded read-only: new entries are rejected until it is split into smaller memories.`;
    logger.warn(`[MemoryManager] ${details}`);
    SecurityMonitor.logSecurityEvent({
      type: 'CONTENT_SIZE_EXCEEDED',
      severity: 'HIGH',
      source: 'MemoryManager.parseContent',
      details,
      metadata: { contentLength, limit: MEMORY_CONSTANTS.MAX_YAML_SIZE },
    });
  }

  migrateMetadataDefaults(data: Record<string, unknown>, _filePath: string): void {
    if (!data.type) {
      data.type = 'memory';
    }
    if (!data.name) {
      data.name = DEFAULT_MEMORY_NAME;
    }
    if (!data.version) {
      data.version = '1.0.0';
    }
  }

  afterLoad(
    memory: Memory,
    filePath: string,
    parsedData?: { data: Record<string, unknown>; content: string },
    options?: { suppressLoadPolicy?: boolean },
  ): Promise<void> {
    this.populateLoadedMemory(memory, parsedData, options);
    const metadata = memory.metadata as MemoryMetadata;
    if (!metadata.memoryType) {
      const folder = filePath.split(/[\\/]/)[0];
      if (folder === 'system') metadata.memoryType = MemoryType.SYSTEM;
      if (folder === 'adapters') metadata.memoryType = MemoryType.ADAPTER;
    }
    return Promise.resolve();
  }

  private populateLoadedMemory(
    memory: Memory,
    parsedData?: { data: Record<string, unknown>; content: string },
    options?: { suppressLoadPolicy?: boolean },
  ): void {
    if (!parsedData) return;

    const rootInstructions = parsedData.data.instructions;
    if (rootInstructions && typeof rootInstructions === 'string') {
      memory.instructions = rootInstructions;
    }

    delete (memory.metadata as any).format_version;

    const entries = parsedData.data.entries;
    if (Array.isArray(entries) && entries.length > 0) {
      const nonfinite = Object.entries(memory.metadata).filter(([, value]) =>
        typeof value === 'number' && !Number.isFinite(value));
      memory.deserializeRuntimeState(JSON.stringify({
        id: memory.id,
        type: memory.type,
        version: memory.version,
        metadata: memory.metadata,
        extensions: memory.extensions,
        entries,
      }), memory, options);
      Object.assign(memory.metadata, Object.fromEntries(nonfinite));
    }

    if (parsedData.content.trim()) {
      this.appendLoadedMarkdownBody(memory, parsedData.content.trim());
    }
  }

  private appendLoadedMarkdownBody(memory: Memory, content: string): void {
    const existingIds = new Set(memory.getEntries().keys());
    memory.appendLoadedMarkdownBody(content);
    const appended = [...memory.getEntries().values()].filter(entry => !existingIds.has(entry.id));
    if (appended.length === 1) this.owner?.bodyIds.set(memory, appended[0].id);
  }

  parseMetadata(data: any): Promise<MemoryMetadata> {
    try {
      return Promise.resolve(this.parseMemoryFile({ data, content: '' }).metadata);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  createElement(metadata: MemoryMetadata, _content: string, options?: { quietMemory?: boolean; trial?: boolean }): Memory {
    const memory = new Memory(metadata, this.metadataService, this.owner?.manager, this.owner?.retention(), options?.quietMemory, options?.trial);
    if (metadata.instructions) {
      memory.instructions = metadata.instructions;
      delete metadata.instructions;
    }
    return memory;
  }

  /** The loader's name rule: the sanitized name, or the refusal saying why the name was refused. */
  validateMemoryName(input: string): { name: string } | { refusal: Error } {
    const result = this.validationService.validateAndSanitizeInput(input, {
      maxLength: SECURITY_LIMITS.MAX_NAME_LENGTH, allowSpaces: true,
    });
    if (result.isValid && result.sanitizedValue !== undefined) return { name: result.sanitizedValue };
    const error = new Error(`Invalid memory name: ${result.errors?.join(', ')}`);
    return { refusal: markContentRejection(error, 'name', undefined, loadIssue('name has an invalid field value')) };
  }

  private parseMemoryFile(parsed: ParsedMemoryData): { metadata: MemoryMetadata; content: string } {

    const yamlData = parsed.data;

    const metadataSource = yamlData.metadata || yamlData;

    // Validate original fields before sanitizing so normalization cannot mask invalid input.
    const nameInput = metadataSource.name || DEFAULT_MEMORY_NAME;
    const checkedName = this.validateMemoryName(nameInput);
    if ('refusal' in checkedName) throw checkedName.refusal;
    const sanitizedName = checkedName.name;

    let sanitizedDescription = '';
    if (metadataSource.description) {
      const descResult = this.validationService.validateAndSanitizeInput(metadataSource.description, {
        maxLength: SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH,
        allowSpaces: true,
        fieldType: 'description'
      });
      const sanitizedDescriptionValue = descResult.sanitizedValue;
      if (!descResult.isValid || sanitizedDescriptionValue === undefined) {
        throw markContentRejection(new Error(`Invalid memory description: ${descResult.errors?.join(', ')}`), 'description',
          undefined, loadIssue('description has an invalid field value'));
      }
      sanitizedDescription = sanitizedDescriptionValue;
    }

    const metadata: MemoryMetadata = {
      unique_id: metadataSource.unique_id,
      name: sanitizedName,
      description: sanitizedDescription,
      version: metadataSource.version || '1.0.0',
      // Preserve an absent author so a read never invents attribution.
      author: metadataSource.author,
      created: metadataSource.created,
      modified: metadataSource.modified || new Date().toISOString(),
      tags: Array.isArray(metadataSource.tags) ?
        metadataSource.tags.map((tag: string) => sanitizeInput(tag, MEMORY_CONSTANTS.MAX_TAG_LENGTH)) :
        [],
      triggers: [],
      storageBackend: resolveMemoryStorageBackend<MemoryMetadata['storageBackend']>(metadataSource),
      ...(metadataSource.retention_policy === undefined ? {} : {retention_policy: metadataSource.retention_policy}),
      retentionDays: metadataSource.retention_policy?.default ?
        this.parseRetentionDays(metadataSource.retention_policy.default) :
        (metadataSource.retentionDays ?? MEMORY_CONSTANTS.DEFAULT_RETENTION_DAYS),
      privacyLevel: metadataSource.privacy_level || metadataSource.privacyLevel || MEMORY_CONSTANTS.DEFAULT_PRIVACY_LEVEL,
      searchable: metadataSource.searchable !== false,
      ...(metadataSource.retentionPolicy === undefined ? {} : {retentionPolicy: metadataSource.retentionPolicy}),
      maxEntries: metadataSource.maxEntries ?? MEMORY_CONSTANTS.MAX_ENTRIES_DEFAULT,
      // Even an invalid or null camelCase value must win over the alias and eviction default.
      onFull: Object.hasOwn(metadataSource, 'onFull')
        ? metadataSource.onFull
        : metadataSource.on_full,
      autoLoad: metadataSource.autoLoad,
      priority: metadataSource.priority,
      memoryType: metadataSource.memoryType,
      gatekeeper: sanitizeGatekeeperPolicy(metadataSource.gatekeeper, sanitizedName, 'memory', metadataSource as Record<string, unknown>),
    };

    // Use memory-specific diagnostics. Triggers can be dates, semantic markers or
    // recall phrases rather than technical skill terms or persona names.
    if (Array.isArray(metadataSource.triggers)) {
      const validationResult = this.triggerValidationService.validateTriggers(
        metadataSource.triggers,
        ElementType.MEMORY,
        metadata.name || 'unknown'
      );
      metadata.triggers = validationResult.validTriggers;
    }

    const content = parsed.content || '';

    return { metadata, content };
  }

  private parseRetentionDays(retention: string | number): number {
    return parseMemoryRetentionDays(retention);
  }
}
