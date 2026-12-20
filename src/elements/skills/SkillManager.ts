/**
 * SkillManager - Refactored to extend BaseElementManager for shared CRUD logic.
 * Maintains skill-specific behaviors such as trigger validation, import/export,
 * and creation workflows while eliminating duplicated file handling code.
 */

import type { ActivationMetricsTracker } from '../../metrics/ActivationMetricsTracker.js';
import { ELEMENT_FILE_EXTENSIONS } from '../../storage/ElementNameKeys.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import { BaseElementManager, type DefinitionIntent, type MemberActivationFence, type ActivationPublication, type ElementManagerDeps } from '../base/BaseElementManager.js';
import { Skill } from './Skill.js';
import type { SkillMetadata } from './Skill.js';
import { ElementType } from '../../portfolio/types.js';
import { toSingularLabel } from '../../utils/elementTypeNormalization.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { sanitizeInput } from '../../security/InputValidator.js';
import { logger } from '../../utils/logger.js';
import type { TriggerValidationService } from '../../services/validation/TriggerValidationService.js';
import type { ValidationService } from '../../services/validation/ValidationService.js';
import type { SerializationService } from '../../services/SerializationService.js';
import type { MetadataService } from '../../services/MetadataService.js';
import { ElementMessages } from '../../utils/elementMessages.js';
import { sanitizeGatekeeperPolicy } from '../../handlers/mcp-aql/policies/ElementPolicies.js';
import { SECURITY_LIMITS } from '../../security/constants.js';

// Validation constants for skill triggers
const MAX_TRIGGER_LENGTH = 50;
// Allows alphanumeric, hyphens, underscores, @ (mentions/emails), . (domains)
const TRIGGER_VALIDATION_REGEX = /^[a-zA-Z0-9\-_@.]+$/;

export interface SkillManagerDeps extends ElementManagerDeps {
  activationMetricsTracker: ActivationMetricsTracker;
}

export class SkillManager extends BaseElementManager<Skill> {
  private readonly triggerValidationService: TriggerValidationService;
  private readonly validationService: ValidationService;
  private readonly serializationService: SerializationService;
  private readonly metadataService: MetadataService;
  private readonly activationMetricsTracker: ActivationMetricsTracker;

  constructor(deps: SkillManagerDeps) {
    super(
      ElementType.SKILL,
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
    this.activationMetricsTracker = deps.activationMetricsTracker;
    this.metadataService = deps.metadataService;
    this.triggerValidationService = deps.validationRegistry.getTriggerValidationService();
    this.validationService = deps.validationRegistry.getValidationService();
    this.serializationService = deps.serializationService;
  }

  override activateForEnsemble(element: Skill, fence: MemberActivationFence) { return this.activateResolvedSkill(element, fence.assertCurrent, undefined, fence.onPublished); }

  protected override afterElementDeactivated(key: string, skill?: Skill): void {
    this.activationMetricsTracker.forget('skill', key);
    if (skill && skill.metadata.name !== key) this.activationMetricsTracker.forget('skill', skill.metadata.name);
    logger.info(`Skill deactivated: ${skill?.metadata.name ?? key}`);
  }

  /** Issue #1946: Per-session activation state via base class helper. */
  private getActivationSet(): Set<string> {
    return this.resolveActivationSet('skills');
  }

  protected override getElementLabel(): string {
    return 'skill';
  }

  /**
   * Create a new skill element and persist it to disk.
   * FIX: Issue #20 - Add duplicate name checking
   */
  async create(data: Partial<SkillMetadata> & { content?: string; instructions?: string }, intent?: DefinitionIntent): Promise<Skill> {
    // Use specialized validator for input validation
    const validationResult = await this.validateAuthoredCreate(data, data, intent);

    if (!validationResult.isValid) {
      throw new Error(`Validation failed: ${validationResult.errors.join(', ')}`);
    }

    // Log warnings if any
    if (validationResult.warnings.length > 0) {
      logger.warn(`Skill creation warnings: ${validationResult.warnings.join(', ')}`);
    }

    // Get sanitized values for file operations (validator already validated, we just need sanitized values)
    const nameInput = data.name || 'new-skill';
    const nameResult = this.validationService.validateAndSanitizeInput(nameInput, {
      fieldType: 'name',
      maxLength: SECURITY_LIMITS.MAX_NAME_LENGTH,
      allowSpaces: true
    });
    const sanitizedName = nameResult.sanitizedValue;
    if (!sanitizedName) {
      throw new Error('Skill name validation did not return a sanitized value');
    }

    // Use inherited getElementFilename() for consistent filename normalization
    const filename = this.getElementFilename(sanitizedName);

    const skill = await this.saveNewElement(sanitizedName, async options => {
      const { content, instructions, ...metadata } = data;
      // Creation always assigns a fresh identity; only loading restores one.
      delete metadata.unique_id;
      // Dual-field: instructions = behavioral directives, content = reference material
      // For skills, instructions is the primary field (how to apply the skill)
      const effectiveInstructions = instructions || content || '';
      const effectiveContent = instructions ? (content || '') : '';
      const skill = new Skill(
        {
          ...metadata,
          name: sanitizedName,
          description: data.description || ''
        },
        effectiveInstructions,
        this.metadataService,
        effectiveContent
      );

      await this.validatePreparedRequest(skill, filename, 'metadata.');
      await this.save(skill, filename, options);
      return skill;
    });
    // Note: No reload() here — save() caches the element correctly.
    // See Issue #491 for why PersonaManager's reload-after-create was removed.

    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'SkillManager.create',
      details: `Skill created: ${skill.metadata.name}`
    });

    return skill;
  }

  /**
   * Import a skill from Markdown/YAML frontmatter or JSON input formats.
   */
  async importElement(data: string, format: 'yaml' | 'json' | 'markdown' = 'yaml'): Promise<Skill> {
    await Promise.resolve();
    try {
      let metadata: any;
      let instructions: string;
      let extensions: Record<string, unknown> | undefined;
      let content = '';

      if (format === 'yaml' || format === 'markdown') {
        // Use SerializationService for YAML frontmatter parsing
        const result = this.serializationService.parseFrontmatter(data, {
          maxYamlSize: 64 * 1024,
          validateContent: true,
          source: 'SkillManager.importElement'
        });

        metadata = result.data.metadata ?? result.data;
        extensions = result.data.extensions ?? metadata.extensions;
        const explicitInstructions = result.data.instructions ?? metadata.instructions;
        const isV2 = typeof explicitInstructions === 'string';
        instructions = isV2 ? (explicitInstructions ?? '') : (result.content || '');
        content = isV2 ? result.content : '';
        delete metadata.instructions;
      } else {
        // Use SerializationService for JSON parsing
        const parsed = this.serializationService.parseJson(data, {
          source: 'SkillManager.importElement'
        });

        extensions = parsed.extensions ?? parsed.metadata?.extensions;
        if (typeof parsed.content === 'string') content = parsed.content;
        if (parsed.metadata) {
          metadata = parsed.metadata;
          instructions = parsed.instructions || '';
        } else {
          metadata = parsed;
          instructions = parsed.instructions || '';
          delete metadata.instructions;
        }
      }

      const skill = new Skill(metadata, instructions, this.metadataService, content);
      skill.importDefinitionExtensions(extensions);
      return skill;
    } catch (error) {
      logger.error('Failed to import skill:', error);
      throw error;
    }
  }

  /**
   * Export a skill to Markdown/YAML frontmatter, YAML, or JSON.
   */
  async exportElement(element: Skill, format: 'yaml' | 'json' | 'markdown' = 'yaml'): Promise<string> {
    if (format === 'markdown') {
      return this.serializeElement(element);
    }

    if (format === 'yaml') {
      const data = {
        metadata: element.definitionExportData().metadata,
        instructions: element.instructions,
        parameters: Object.fromEntries(element.parameters)
      };

      return this.serializationService.dumpYaml(data, {
        schema: 'json',  // Fix #914: failsafe corrupts booleans/numbers to strings
        noRefs: true,
        skipInvalid: true
      });
    }

    // For JSON, spread metadata properties directly (maintain backward compatibility)
    const data = {
      ...element.definitionExportData().metadata,
      instructions: element.instructions,
      parameters: Object.fromEntries(element.parameters)
    };

    return this.serializationService.stringifyJson(data, {
      pretty: true,
      indent: 2
    });
  }

  getFileExtension(): string {
    return ELEMENT_FILE_EXTENSIONS.skills;
  }

  /**
   * Validate and normalize metadata parsed from frontmatter.
   */
  protected parseMetadata(data: any): Promise<SkillMetadata> {
    const metadata = { ...(data as SkillMetadata) };

    if (Array.isArray(data?.triggers)) metadata.triggers = this.storedTriggers(data.triggers, metadata.name);

    // Issue #676: Sanitize gatekeeper policy on load to prevent prompt-injection attacks
    // Malformed policies are stripped and logged as security events (never reach enforcement)
    if (metadata.gatekeeper) {
      metadata.gatekeeper = sanitizeGatekeeperPolicy(metadata.gatekeeper, metadata.name || 'unknown', 'skill', metadata);
    }

    return Promise.resolve(metadata);
  }

  /**
   * A skill is stored with the triggers its reader keeps, so the saved instance the cache publishes
   * is the definition every later read of it returns.
   */
  protected override beforeSave(element: Skill): Promise<void> {
    if (Array.isArray(element.metadata.triggers)) {
      element.metadata.triggers = this.storedTriggers(element.metadata.triggers, element.metadata.name);
    }
    return Promise.resolve();
  }

  /** The one trigger rule for skills, applied when a definition is read and when it is written. */
  private storedTriggers(triggers: string[], name: string | undefined): string[] {
    return this.triggerValidationService.validateTriggers(triggers, ElementType.SKILL, name || 'unknown').validTriggers;
  }

  /**
   * Create skill instance from metadata/content.
   * Dual-field: detects v2 format (instructions in YAML frontmatter) vs v1 (body = instructions).
   */
  protected createElement(metadata: SkillMetadata, bodyContent: string): Skill {
    // An explicit instructions field (including empty) separates reference content.
    // Legacy v2 files without that field still use their body as instructions.
    const isV2 = typeof metadata.instructions === 'string';
    delete (metadata as any).format_version;  // Strip marker from runtime metadata
    const metadataInstructions = metadata.instructions;
    let instructions: string;
    let content: string;

    if (isV2) {
      // v2 format: instructions from YAML, body is reference content
      instructions = metadataInstructions ?? '';
      content = bodyContent;
      delete metadata.instructions;
    } else {
      // v1 format: body text is instructions
      instructions = bodyContent;
      content = '';
    }

    return new Skill(metadata, instructions, this.metadataService, content);
  }

  /**
   * Serialize a skill to markdown with frontmatter.
   * v2.0 format: instructions in YAML frontmatter, content as body.
   */
  protected serializeElement(element: Skill): Promise<string> {
    // Prepare metadata with version and instructions
    const metadata: Record<string, any> = { ...element.metadata };
    // Issue #755: Serialize type as singular and persist unique_id
    metadata.type = toSingularLabel(ElementType.SKILL);
    metadata.unique_id = element.id;
    if (element.version) {
      metadata.version = element.version;
    }
    // Mark the dual-field serialization format.
    metadata.format_version = 'v2';
    // Write instructions to YAML frontmatter (v2.0 dual-field format)
    metadata.instructions = element.instructions;

    // Body is the reference content
    const body = element.content || this.buildDefaultBody(element);

    return Promise.resolve(this.serializationService.createFrontmatter({ ...this.serializationService.cleanMetadata(metadata, { strategy: 'remove-both' }),
        ...element.persistedExtensionFields() }, body, {
      method: 'matter',
      cleanMetadata: false,
      cleaningStrategy: 'remove-both',  // Fix #913: standardize across all managers
      schema: 'json'  // Fix #914: failsafe corrupts booleans/numbers to strings
    }));
  }

  private buildDefaultBody(skill: Skill): string {
    const metadata = skill.metadata as Partial<SkillMetadata>;
    const name = (metadata.name ?? '').trim();
    const description = (metadata.description ?? '').trim();
    const lines: string[] = [];
    if (name) {
      lines.push(`# ${name}`, '');
    }
    if (description) {
      lines.push(description);
    }
    return lines.join('\n');
  }

  /**
   * Apply listed active status to skills
   */
  protected override async decorateListed(skills: Skill[]): Promise<void> {
    // Apply active status to skills that are in the active set (by name)
    await visitSequentially(skills[Symbol.iterator](), async (skill) => {
      if (this.getActivationSet().has(skill.metadata.name)) {
        // Access the protected _status field and set to ACTIVE (value 2)
        await skill.activate();
      }
    });
  }

  /**
   * Activate a skill by name or identifier
   *
   * Issue #24 (LOW PRIORITY): Performance optimization using findByName()
   * Issue #24 (LOW PRIORITY): Consistent error messages using ElementMessages
   * Issue #24 (LOW PRIORITY): Report pressure and retained references at the activation threshold
   */
  async activateSkill(identifier: string, assertCurrent?: () => void): Promise<{ success: boolean; message: string; skill?: Skill; notices?: string[] }> {
    // PERFORMANCE FIX: Use findByName() instead of list() to avoid loading all skills
    // This provides O(1) or O(log n) lookup instead of O(n) for large portfolios
    const notices = await this.reportActiveSetPressure();
    const skill = await this.findByName(identifier);

    if (!skill) {
      return {
        success: false,
        // CONSISTENCY FIX: Use standardized error message format
        message: ElementMessages.notFound(ElementType.SKILL, identifier)
      };
    }

    return this.activateResolvedSkill(skill, assertCurrent, notices);
  }

  private async activateResolvedSkill(skill: Skill, assertCurrent?: () => void, notices?: string[], onPublished?: (publication: ActivationPublication) => void) {
    await this.activateResolved(skill, {assertCurrent, onPublished}, async () => {
      notices ??= await this.reportActiveSetPressure();
    });

    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'SkillManager.activateSkill',
      details: `Skill activated: ${skill.metadata.name}`
    });

    logger.info(`Skill activated: ${skill.metadata.name}`);

    return {
      success: true,
      // CONSISTENCY FIX: Use standardized success message format
      message: [ElementMessages.activated(ElementType.SKILL, skill.metadata.name), ...notices ?? []].join("\n"),
      notices,
      skill
    };
  }

  /**
   * Deactivate a skill by name or identifier
   *
   * Issue #24 (LOW PRIORITY): Performance optimization using findByName()
   * Issue #24 (LOW PRIORITY): Consistent error messages using ElementMessages
   */
  async deactivateSkill(identifier: string): Promise<{ success: boolean; message: string; lookupFailed?: boolean }> {
    // PERFORMANCE FIX: Use findByName() instead of list()
    const { element: skill, lookupFailed } = await this.findForDeactivation(identifier);

    if (!skill) {
      if ((await this.releaseThenFinish(identifier)).success) {
        return { success: true, message: ElementMessages.deactivated(ElementType.SKILL, identifier) };
      }
      return {
        success: false, lookupFailed,
        // CONSISTENCY FIX: Use standardized error message format
        message: lookupFailed ? `${JSON.stringify(identifier)} could not be loaded (storage or definition error)`
          : ElementMessages.notFound(ElementType.SKILL, identifier)
      };
    }

    await this.releaseThenFinish(skill.metadata.name, skill);

    return {
      success: true,
      // CONSISTENCY FIX: Use standardized success message format
      message: ElementMessages.deactivated(ElementType.SKILL, skill.metadata.name)
    };
  }

  /**
   * Get all active skills
   */
  async getActiveSkills(): Promise<Skill[]> {
    return this.resolveActiveReferences();
  }

  /** Report pressure and await retained-reference notices only at the cleanup threshold. */
  private reportActiveSetPressure(): Promise<string[]> {
    return this.reportActivationPressure('skills', 'SkillManager.reportActiveSetPressure', () => this.collectRetainedReferenceNotices());
  }

  /** A failed or empty lookup is uncertainty, never authority to deactivate a reference. */
  private collectRetainedReferenceNotices(): Promise<string[]> {
    return this.retainedReferenceNotices('skill', async key => !!await this.findByName(key), this.activationMetricsTracker,
      'While it fails to load, policy evaluation is unavailable.');
  }

  /**
   * Normalize and validate skill triggers.
   */
  private validateAndProcessTriggers(triggers: any[], skillName: string): string[] {
    const validTriggers: string[] = [];
    const rejectedTriggers: string[] = [];
    const rawTriggers = triggers.slice(0, 20);

    // SECURITY: Validate BEFORE sanitization to reject invalid characters
    // This prevents 'bad!trigger' from becoming 'badtrigger' and passing
    for (const raw of rawTriggers) {
      const rawTrigger = String(raw).trim();

      // Check if empty
      if (!rawTrigger) {
        rejectedTriggers.push(`"${raw}" (empty)`);
        continue;
      }

      // SECURITY: Validate format BEFORE sanitization
      if (!TRIGGER_VALIDATION_REGEX.test(rawTrigger)) {
        rejectedTriggers.push(
          `"${raw}" (invalid format - allowed: letters, numbers, hyphens, underscores, @ and .)`
        );
        continue;
      }

      // Only sanitize AFTER validation passes (for length limits)
      const sanitized = sanitizeInput(rawTrigger, MAX_TRIGGER_LENGTH);
      if (sanitized) {
        validTriggers.push(sanitized);
      }
    }

    if (rejectedTriggers.length > 0) {
      logger.warn(`Skill "${skillName}": Rejected ${rejectedTriggers.length} invalid trigger(s)`, {
        skillName,
        rejectedTriggers,
        acceptedCount: validTriggers.length
      });
    }

    if (triggers.length > 20) {
      logger.warn(`Skill "${skillName}": Trigger limit exceeded`, {
        skillName,
        providedCount: triggers.length,
        limit: 20,
        truncated: triggers.length - 20
      });
    }

    return validTriggers;
  }
}
