import { MEMORY_ENTRY_SYSTEM_FIELDS, indexMemoryEntries, memoryEntrySavedForm, authoredMemoryEntryFields, matchingMemoryEntry, matchesInitialMemoryEntryState, memoryEntryRecord, memorySavedForm, storedMemoryEntries } from '../../elements/memories/memoryEntryAuthoring.js';
/**
 * MemoryElementValidator - Specialized validator for Memory elements
 *
 * Extends GenericElementValidator to add Memory-specific validation:
 * - Storage backend validation
 * - Retention policy validation
 * - Auto-load flag validation
 * - Entry size validation
 */

import { memoryDurationDays, parseMemoryRetentionDays, resolveMemoryStorageBackend } from '../../elements/memories/memoryConfiguration.js';
import { ElementType } from '../../portfolio/types.js';
import { GenericElementValidator } from './GenericElementValidator.js';
import { ValidationResult, ValidatorHelpers, ElementValidationOptions } from './ElementValidator.js';
import { ValidationService } from './ValidationService.js';
import { TriggerValidationService } from './TriggerValidationService.js';
import { MetadataService } from '../MetadataService.js';
import { MEMORY_CONSTANTS } from '../../elements/memories/constants.js';
import { appendMemoryPriorityWarning, memoryErrors, memoryRequestAliases } from '../../elements/memories/memoryValues.js';
import type { ElementRequestIssue } from './ElementRequestValidationError.js';

const VALID_RETENTION_PATTERNS = /^(\d+)([dDwWmMyY])$/; // e.g., "30d", "1y", "6m"

export class MemoryElementValidator extends GenericElementValidator {
  protected override readonly typeControlFields = ['storageBackend', 'privacyLevel', 'privacy_level', 'onFull', 'on_full', 'retentionDays', 'retention_policy.default', 'retention_policy.byTag.*'];
  protected override readonly rawTypeFields = ['entries'];
  protected override readonly typeFieldAliases = {
    ...memoryRequestAliases,
    "auto_load": "autoLoad",
    "retention_policy.by_tag": "retention_policy.byTag"
};
  protected override readonly typeDependencyGroups = [["autoLoad", "priority"]];

  constructor(
    validationService: ValidationService,
    triggerValidationService: TriggerValidationService,
    metadataService: MetadataService
  ) {
    super(ElementType.MEMORY, validationService, triggerValidationService, metadataService);
  }

  // Standalone configuration checks retain the loader's precedence. Writes
  // compare both original declarations against the captured record separately.
  protected override requestTypeVariants(changes: Record<string, unknown>): Record<string, unknown>[] {
    if (!Object.hasOwn(changes, 'storageBackend') || !Object.hasOwn(changes, 'storage_backend')) return super.requestTypeVariants(changes);
    const {storage_backend: _alias, ...canonical} = changes;
    canonical.storageBackend = resolveMemoryStorageBackend(changes);
    return super.requestTypeVariants(canonical);
  }

  /**
   * Override validateCreate to add memory-specific validation
   */
  override async validateCreate(
    data: unknown,
    options?: ElementValidationOptions
  ): Promise<ValidationResult> {
    // First run generic validation
    const baseResult = await super.validateCreate(data, options);
    const suggestions = [...(baseResult.suggestions || [])];

    if (!data || typeof data !== 'object') {
      return baseResult;
    }

    const record = data as Record<string, unknown>;

    // Memory-specific suggestions
    if (!record.storageBackend && !record.storage_backend) {
      suggestions.push(`Consider specifying a storage backend (default: ${MEMORY_CONSTANTS.DEFAULT_STORAGE_BACKEND})`);
    }

    if (!record.retentionDays && !record.retention_days && !record.retention_policy) {
      suggestions.push('Consider setting a retention policy for memory entries');
    }

    baseResult.suggestions = suggestions.length ? suggestions : undefined;
    return baseResult;
  }

  protected override validateTypeFields(record: Record<string, unknown>, errors: string[], warnings: string[], issues: ElementRequestIssue[] = [], element?: Record<string, unknown>, options?: ElementValidationOptions): void {
    this.validateMemorySizes(record, errors, issues);
    this.validateEntryContent(record.entries, errors, issues, storedMemoryEntries(element), options?.preparedMemoryEntries);
    for (const {field, message} of memoryErrors(record)) {
      errors.push(message);
      issues.push({path: field ?? 'metadata', message});
    }

    // Validate retention policy object format
    if (record.retention_policy !== undefined) {
      const policyResult = this.validateRetentionPolicy(record.retention_policy);
      this.appendValidationResult(policyResult, errors, warnings);
    }

    // Validate auto-load flag
    if (record.autoLoad !== undefined || record.auto_load !== undefined) {
      // Use ternary to properly handle false values (|| treats false as falsy)
      const autoLoad = record.autoLoad !== undefined ? record.autoLoad : record.auto_load;
      const autoLoadResult = this.validateAutoLoad(autoLoad);
      this.appendValidationResult(autoLoadResult, errors, warnings);
    }

    appendMemoryPriorityWarning(record, warnings);
  }

  private validateTagRetention(retention: unknown): ValidationResult {
    if (retention === null || retention === undefined) return ValidatorHelpers.pass();
    if (typeof retention === 'number' && Number.isInteger(retention) && retention >= 0) return ValidatorHelpers.pass();
    if (typeof retention === 'string') {
      if (memoryDurationDays(retention) !== undefined) return this.validateTagRetention(parseMemoryRetentionDays(retention));
      const numeric = retention.trim() !== '' && Number.isInteger(Number(retention)) && Number(retention) >= 0;
      if (numeric || VALID_RETENTION_PATTERNS.test(retention)) return ValidatorHelpers.pass();
    }
    return ValidatorHelpers.fail([
      'Use non-negative whole days, "permanent", or a tag duration such as 30d, 2w, 6m or 1y.'
    ]);
  }

  /**
   * Validate retention policy object
   */
  private validateRetentionPolicy(policy: unknown): ValidationResult {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      return ValidatorHelpers.fail(['Retention policy must be an object']);
    }

    const policyObj = policy as Record<string, unknown>;
    const warnings: string[] = [];

    // Validate tag-specific retentions
    if (policyObj.byTag !== undefined || policyObj.by_tag !== undefined) {
      const byTag = policyObj.byTag || policyObj.by_tag;
      if (typeof byTag !== 'object' || Array.isArray(byTag)) {
        return ValidatorHelpers.fail(['Retention policy byTag must be an object']);
      }

      for (const [tag, retention] of Object.entries(byTag as Record<string, unknown>)) {
        const tagResult = this.validateTagRetention(retention);
        if (!tagResult.isValid) {
          return ValidatorHelpers.fail([
            `Invalid retention for tag '${tag}': ${tagResult.errors.join(', ')}`
          ]);
        }
        warnings.push(...tagResult.warnings.map(w => `Tag '${tag}': ${w}`));
      }
    }

    return {
      isValid: true,
      errors: [],
      warnings
    };
  }

  /**
   * Validate auto-load flag
   */
  private validateAutoLoad(autoLoad: unknown): ValidationResult {
    if (typeof autoLoad !== 'boolean') {
      return ValidatorHelpers.fail(['Auto-load flag must be a boolean']);
    }

    return ValidatorHelpers.pass();
  }

  /** Only supplied entries are authored; callers omit unchanged stored entries. */
  private validateEntryContent(entries: unknown, errors: string[], issues: ElementRequestIssue[], stored: readonly Record<string, unknown>[], prepared = false): void {
    if (!Array.isArray(entries)) return;
    const storedIndex = indexMemoryEntries(stored);
    entries.forEach((entry: unknown, index) => {
      const path = `entries[${index}]`;
      if (!memoryEntryRecord(entry)) {
        this.validateEntryStrings(entry, path, errors, issues);
        return;
      }
      const previous = matchingMemoryEntry(entry, storedIndex);
      if (!prepared) this.validateEntryAuthority(entry, previous, path, errors, issues);
      if (previous && memoryEntrySavedForm(previous) === memoryEntrySavedForm(entry)) return;
      this.validateEntryStrings(authoredMemoryEntryFields(entry), path, errors, issues);
    });
  }

  private validateEntryAuthority(entry: Record<string, unknown>, previous: Record<string, unknown> | undefined,
    path: string, errors: string[], issues: ElementRequestIssue[]): void {
    for (const field of MEMORY_ENTRY_SYSTEM_FIELDS) {
      if (!Object.hasOwn(entry, field)) continue;
      if (!previous && matchesInitialMemoryEntryState(field, entry[field])) continue;
      if (previous && Object.hasOwn(previous, field) && memorySavedForm(entry[field]) === memorySavedForm(previous[field])) continue;
      const message = `${path}.${field} is system-owned and cannot be authored`;
      errors.push(message);
      issues.push({path: `${path}.${field}`, message, reason: 'system_owned_entry_field'});
    }
  }

  private validateEntryStrings(value: unknown, path: string, errors: string[], issues: ElementRequestIssue[]): void {
    if (typeof value === 'string') {
      // The existing size rule has already refused oversized entry content.
      if (/^entries\[\d+\]\.content$/.test(path) && value.length > MEMORY_CONSTANTS.MAX_ENTRY_SIZE) return;
      const result = this.validateTypeContent(value, path, {
        maxLength: MEMORY_CONSTANTS.MAX_ENTRY_SIZE, contentContext: 'memory',
      });
      if (!result.isValid) for (const message of result.detectedPatterns ?? ['Invalid authored memory entry']) {
        errors.push(message);
        issues.push({path, message, reason: 'security_content_rejected'});
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => this.validateEntryStrings(item, `${path}[${index}]`, errors, issues));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        const fieldPath = `${path}.${key}`;
        this.validateEntryStrings(key, fieldPath, errors, issues);
        this.validateEntryStrings(item, fieldPath, errors, issues);
      }
    }
  }

  /** Entry limits apply to entries; the serialized definition has its own save limit. */
  private validateMemorySizes(record: Record<string, unknown>, errors: string[], issues: ElementRequestIssue[]): void {
    const check = (size: unknown, max: number, path: string) => {
      if (typeof size !== 'number' || size <= max) return;
      const message = `${path} exceeds maximum length of ${max} characters (${size} provided)`;
      errors.push(message);
      issues.push({path, message, reason: 'content_too_large'});
    };
    // Manager-owned projection of the complete serialized candidate, even when
    // console security validation scans only the entries that changed.
    check(record.serializedDefinitionSize, this.getMaxContentLength(), 'content');
    if (Array.isArray(record.entries)) record.entries.forEach((entry: unknown, index) => {
      if (entry && typeof entry === 'object' && 'content' in entry && typeof entry.content === 'string') {
        check(entry.content.length, MEMORY_CONSTANTS.MAX_ENTRY_SIZE, `entries[${index}].content`);
      }
    });
  }

  protected override getMaxContentLength(): number {
    return MEMORY_CONSTANTS.MAX_YAML_SIZE;
  }
}
