import { checkDefinition } from '../base/definitionAdmission.js';
import type { ElementSaveOptions } from '../../storage/IStorageLayer.js';
import type { CollectionReport } from '../base/CollectionReport.js';
/**
 * TemplateManager - Refactored to extend BaseElementManager, keeping
 * template-specific validation, import/export logic, and analytics helpers.
 */

import * as path from 'node:path';

import { ElementType } from '../../portfolio/types.js';
import { toSingularLabel } from '../../utils/elementTypeNormalization.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { sanitizeInput } from '../../security/InputValidator.js';
import { ELEMENT_FILE_EXTENSIONS, canonicalElementName, defaultElementName } from '../../storage/ElementNameKeys.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { logger } from '../../utils/logger.js';
import { BaseElementManager, type DefinitionIntent, ElementManagerDeps, type MemberActivationFence } from '../base/BaseElementManager.js';
import { Template, TemplateMetadata } from './Template.js';
import { TriggerValidationService } from '../../services/validation/TriggerValidationService.js';
import { ValidationService } from '../../services/validation/ValidationService.js';
import { SerializationService } from '../../services/SerializationService.js';
import { MetadataService } from '../../services/MetadataService.js';
import { sanitizeGatekeeperPolicy } from '../../handlers/mcp-aql/policies/ElementPolicies.js';
import { SECURITY_LIMITS } from '../../security/constants.js';

type TemplateFormat = 'json' | 'yaml' | 'markdown';

export class TemplateManager extends BaseElementManager<Template> {
  private readonly triggerValidationService: TriggerValidationService;
  private readonly validationService: ValidationService;
  private readonly serializationService: SerializationService;
  private readonly metadataService: MetadataService;

  // Preparation has no session activation state to publish.
  override async activateForEnsemble(template: Template, fence: MemberActivationFence) {
    await this.activateResolved(template, fence);
    return {success: true, message: 'Template prepared'};
  }

  constructor(deps: ElementManagerDeps) {
    super(
      ElementType.TEMPLATE,
      deps.portfolioManager,
      deps.fileLockManager,
      {
        eventDispatcher: deps.eventDispatcher,
        fileWatchService: deps.fileWatchService,
        memoryBudget: deps.memoryBudget,
        backupService: deps.backupService,
        backupServiceProvider: deps.backupServiceProvider,
        storageLayerFactory: deps.storageLayerFactory,
        getCurrentUserId: deps.getCurrentUserId,
        publicElementDiscovery: deps.publicElementDiscovery,
      },
      deps.fileOperationsService,
      deps.validationRegistry,
    );
    this.metadataService = deps.metadataService;
    this.triggerValidationService = deps.validationRegistry.getTriggerValidationService();
    this.validationService = deps.validationRegistry.getValidationService();
    this.serializationService = deps.serializationService;
  }

  protected override getElementLabel(): string {
    return 'template';
  }

  /** Every template definition read, by reference or through a name lookup, is audited. */
  protected override async loadStoredReference(reference: string): Promise<Template> {
    const template = await super.loadStoredReference(reference);

    SecurityMonitor.logSecurityEvent({
      type: 'TEMPLATE_LOADED',
      severity: 'LOW',
      source: 'TemplateManager.load',
      details: `Template loaded: ${template.metadata.name} from ${path.basename(reference)}`
    });

    return template;
  }

  override async save(template: Template, filePath: string, options?: ElementSaveOptions): Promise<void> {
    checkDefinition(template, options?.saveAttempt);
    this.prepareDefinitionFields(template);
    await super.save(template, filePath, options);
    this.reportSavedTemplate(template, filePath);
  }

  protected override prepareDefinitionFields(template: Template): void {
    // Auto-derive variables from content (#1896): ensures every {{placeholder}}
    // has a matching schema entry so render() never silently returns unfilled text.
    // Existing entries are never overwritten — user-set descriptions, types, and
    // required flags survive. New entries default to type: 'string', required: false.
    if (template.content) {
      template.metadata.variables = Template.deriveVariablesFromContent(
        template.content,
        template.metadata.variables ?? []
      );
    }

  }

  protected override async saveDefinitionSource(template: Template, filePath: string, content: string,
    options?: ElementSaveOptions): Promise<string> {
    const locator = await super.saveDefinitionSource(template, filePath, content, options);
    this.reportSavedTemplate(template, filePath);
    return locator;
  }

  private reportSavedTemplate(template: Template, filePath: string): void {
    SecurityMonitor.logSecurityEvent({
      type: 'TEMPLATE_SAVED',
      severity: 'LOW',
      source: 'TemplateManager.save',
      details: `Template saved: ${template.metadata.name} to ${path.basename(filePath)}`
    });

    logger.info(`Template saved: ${template.metadata.name}`);
  }

  protected override afterDelete(filePath: string, displayName?: string): Promise<void> {
    const label = displayName ? `${displayName} (${filePath})` : path.basename(filePath);
    SecurityMonitor.logSecurityEvent({
      type: 'TEMPLATE_DELETED',
      severity: 'MEDIUM',
      source: 'TemplateManager.afterDelete',
      details: `Template deleted: ${label}`
    });

    logger.info(`Template deleted: ${label}`);
    return Promise.resolve();
  }

  async create(data: {
    name: string;
    description: string;
    content?: string;
    instructions?: string;
    metadata?: Partial<TemplateMetadata>;
  }, intent?: DefinitionIntent): Promise<Template> {
    // Use specialized validator for input validation
    const validationResult = await this.validateAuthoredCreate(data, {
      name: data.name,
      description: data.description,
      content: data.content
    }, intent);

    if (!validationResult.isValid) {
      throw new Error(`Validation failed: ${validationResult.errors.join(', ')}`);
    }

    // Log warnings if any
    if (validationResult.warnings && validationResult.warnings.length > 0) {
      logger.warn(`Template creation warnings: ${validationResult.warnings.join(', ')}`);
    }

    // Get sanitized name for file operations (validator already validated)
    const nameInput = data.name || 'new-template';
    const nameResult = this.validationService.validateAndSanitizeInput(nameInput, {
      fieldType: 'name',
      maxLength: SECURITY_LIMITS.MAX_NAME_LENGTH,
      allowSpaces: true
    });
    const sanitizedName = nameResult.sanitizedValue!;

    // Use inherited getElementFilename() for consistent filename normalization
    const filename = this.getElementFilename(sanitizedName);

    const template = await this.saveNewElement(sanitizedName, async options => {
      const metadata = { ...data.metadata };
      delete metadata.unique_id;
      const template = new Template(
        {
          ...metadata,
          name: sanitizedName,
          description: data.description || ''
        },
        data.content || '',
        this.metadataService
      );
      template.instructions = typeof data.instructions === 'string' && data.instructions
        ? data.instructions
        : this.definitionMetadataFields(data.metadata ?? {}).instructions ?? '';
      delete template.metadata.instructions;

      await this.validatePreparedRequest(template, filename, 'metadata.');
      await this.save(template, filename, options);
      return template;
    });
    // Note: No reload() here — save() caches the element correctly.
    // See Issue #491 for why PersonaManager's reload-after-create was removed.

    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'TemplateManager.create',
      details: `Template created: ${template.metadata.name}`
    });

    return template;
  }

  importElement(data: string, format: TemplateFormat = 'markdown'): Promise<Template> {
    return Promise.resolve().then(() => this.importElementSync(data, format));
  }

  private importElementSync(data: string, format: TemplateFormat): Template {
    try {
      let metadata: Partial<TemplateMetadata>;
      let definition: Record<string, any> = {};
      let content = '';

      switch (format) {
        case 'json': {
          const jsonData = this.serializationService.parseJson(data, {
            source: 'TemplateManager.importElement'
          });
          definition = jsonData;
          metadata = this.sanitizeMetadata(jsonData.metadata || {});
          content = jsonData.content || '';
          break;
        }

        case 'yaml': {
          const parsed = this.serializationService.parseFrontmatter(data, {
            maxYamlSize: 64 * 1024,
            validateContent: true,
            source: 'TemplateManager.importElement'
          });

          definition = parsed.data;
          metadata = this.sanitizeMetadata(parsed.data.metadata || parsed.data);
          content = parsed.content || '';
          break;
        }

        case 'markdown': {
          const mdParsed = this.serializationService.parseFrontmatter(data, {
            maxYamlSize: 64 * 1024,
            validateContent: true,
            source: 'TemplateManager.importElement'
          });
          definition = mdParsed.data;
          metadata = this.sanitizeMetadata(mdParsed.data);
          content = mdParsed.content;
          break;
        }

        default:
          throw new Error(`Unsupported import format: ${format}`);
      }

      const sourceMetadata = definition.metadata ?? definition;
      const authored = this.definitionMetadataFields({ ...sourceMetadata,
        instructions: definition.instructions ?? sourceMetadata.instructions });
      const template = new Template({ ...metadata, ...authored }, content, this.metadataService);
      template.instructions = authored.instructions ?? '';
      delete template.metadata.instructions;
      template.importDefinitionExtensions(definition.extensions ?? sourceMetadata.extensions);
      const validation = template.validate();
      if (!validation.valid) {
        throw new Error(`Invalid template: ${validation.errors?.map(e => e.message).join(', ')}`);
      }

      return template;
    } catch (error) {
      logger.error(`Failed to import template: ${error}`);
      throw error;
    }
  }

  exportElement(template: Template, format: TemplateFormat = 'markdown'): Promise<string> {
    return Promise.resolve().then(() => this.exportElementSync(template, format));
  }

  private exportElementSync(template: Template, format: TemplateFormat): string {
    try {
      switch (format) {
        case 'json':
          return JSON.stringify(template.definitionExportData(JSON.parse(template.serializeToJSON())), null, 2);

        case 'yaml': {
          const yamlData = {
            metadata: template.definitionExportData().metadata,
            ...(template.instructions ? { instructions: template.instructions } : {}),
            content: template.content,
            id: template.id,
            version: template.version
          };

          return this.serializationService.dumpYaml(yamlData, {
            schema: 'json',  // Fix #914: standardize on JSON schema across all managers
            noRefs: true,
            sortKeys: true,
            skipInvalid: true
          });
        }

        case 'markdown': {
          const { extensions: _extensions, ...metadata } = template.definitionExportData().metadata as TemplateMetadata & {extensions?: unknown};
          return this.serializationService.createFrontmatter(
            { ...this.serializationService.cleanMetadata(metadata, { strategy: 'remove-both' }),
              ...(template.instructions ? { instructions: template.instructions } : {}),
              ...template.persistedExtensionFields() },
            template.content,
            {
              method: 'manual',
              schema: 'json',  // Fix #914: standardize on JSON schema across all managers
              cleanMetadata: false,
              cleaningStrategy: 'remove-both'  // Fix #913: standardize across all managers
            }
          );
        }

        default:
          throw new Error(`Unsupported export format: ${format}`);
      }
    } catch (error) {
      logger.error(`Failed to export template: ${error}`);
      throw error;
    }
  }

  async findByCategory(category: string): Promise<CollectionReport<Template>> {
    const sanitizedCategory = sanitizeInput(category, 50);
    const report = await this.listReport();
    return { ...report, items: report.items.filter(t => t.metadata.category === sanitizedCategory) };
  }

  async findByTag(tag: string): Promise<CollectionReport<Template>> {
    const sanitizedTag = sanitizeInput(tag, 50);
    const report = await this.listReport();
    return { ...report, items: report.items.filter(t => t.metadata.tags?.includes(sanitizedTag)) };
  }

  async getMostUsed(limit: number = 10): Promise<CollectionReport<Template>> {
    const MIN_LIMIT = 1;
    const MAX_LIMIT = 100;
    const validatedLimit = Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, Math.floor(limit)));

    if (limit !== validatedLimit) {
      logger.warn(`getMostUsed: limit ${limit} adjusted to ${validatedLimit} (valid range: ${MIN_LIMIT}-${MAX_LIMIT})`);
    }

    const report = await this.listReport();
    const templates = report.items;
    templates.sort((a, b) => (b.metadata.usage_count || 0) - (a.metadata.usage_count || 0));
    return { ...report, items: templates.slice(0, validatedLimit) };
  }

  override getFileExtension(): string {
    return ELEMENT_FILE_EXTENSIONS.templates;
  }

  protected override parseMetadata(data: any): Promise<TemplateMetadata> {
    return Promise.resolve().then(() => this.parseMetadataSync(data));
  }

  private definitionMetadataFields(data: {created?: unknown; instructions?: unknown}): Pick<Partial<TemplateMetadata>, 'instructions' | 'created'> {
    return {
      ...(typeof data.created === 'string' ? {created: data.created} : {}),
      ...(typeof data.instructions === 'string' && data.instructions ? {instructions: data.instructions} : {}),
    };
  }

  private parseMetadataSync(data: any): TemplateMetadata {
    const sanitized = { ...this.sanitizeMetadata(data), ...this.definitionMetadataFields(data) };
    // Use Template constructor to ensure required fields are populated
    const tempTemplate = new Template(sanitized, '', this.metadataService);
    return tempTemplate.metadata;
  }

  protected override createElement(metadata: TemplateMetadata, bodyContent: string, options?: {trial?: boolean}): Template {
    // Fix #912: Prefer explicit format_version marker, fall back to instructions-presence check
    const metadataInstructions = this.definitionMetadataFields(metadata).instructions;
    delete (metadata as any).format_version;  // Strip marker from runtime metadata
    const template = new Template(metadata, bodyContent, this.metadataService, options?.trial);
    if (metadataInstructions) {
      template.instructions = metadataInstructions;
      delete template.metadata.instructions;
    }
    return template;
  }

  private buildDefaultBody(template: Template): string {
    const name = (template.metadata.name ?? '').trim();
    const description = (template.metadata.description ?? '').trim();
    const lines: string[] = [];
    if (name) {
      lines.push(`# ${name}`, '');
    }
    if (description) {
      lines.push(description, '');
    }
    // Section format: <template> for Handlebars content, <style>/<script> for raw passthrough.
    // Auto-detection (issue #705): section mode activates when body has a <template> root element.
    lines.push('<template>', '<!-- HTML content with {{variable}} substitution -->', '</template>', '', '<style>', '/* CSS styles (}} is safe here — not Handlebars processed) */', '</style>', '', '<script>', '// JavaScript (}} is safe here — not Handlebars processed)', '</script>');
    return lines.join('\n');
  }

  protected override serializeElement(template: Template): Promise<string> {
    try {
      return Promise.resolve(this.serializeElementSync(template));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private serializeElementSync(template: Template): string {
    // v2.0 format: add instructions to YAML frontmatter if present
    const metadata: Record<string, any> = { ...template.metadata };
    // Issue #755: Serialize type as singular and persist unique_id
    metadata.type = toSingularLabel(ElementType.TEMPLATE);
    metadata.unique_id = template.id;
    // Fix #912: Explicit format marker
    metadata.format_version = 'v2';
    if (template.instructions) {
      metadata.instructions = template.instructions;
    }
    return this.serializationService.createFrontmatter({ ...this.serializationService.cleanMetadata(metadata, { strategy: 'remove-both' }),
        ...template.persistedExtensionFields() },
      template.content || this.buildDefaultBody(template),
      {
        exactBody: true, method: 'manual',
        schema: 'json',  // Fix #914: standardize on JSON schema across all managers
        cleanMetadata: false,
        cleaningStrategy: 'remove-both',  // Fix #913: standardize across all managers
        sortKeys: true,
        lineWidth: 80,
        skipInvalid: true
      }
    );
  }

  private sanitizeCategory(category: string | undefined): string | undefined {
    if (!category) return undefined;
    const result = this.validationService.validateCategory(category);
    return result.isValid && result.sanitizedValue ? result.sanitizedValue : undefined;
  }

  private sanitizeMetadataText(value: unknown, maxLength: number): string {
    return typeof value === 'string' ? sanitizeInput(UnicodeValidator.normalizeProse(value), maxLength) : '';
  }

  private sanitizeMetadata(data: any): Partial<TemplateMetadata> {
    const metadata: Partial<TemplateMetadata> = { unique_id: data.unique_id };

    if (data.name) {
      // The one canonical name (idempotent, so the constructor's own canonicalisation is a no-op).
      metadata.name = canonicalElementName(String(data.name));
    }

    if (data.description) {
      metadata.description = this.sanitizeMetadataText(data.description, SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH);
    }

    metadata.category = this.sanitizeCategory(data.category);

    if (data.output_format) {
      metadata.output_format = sanitizeInput(data.output_format, 20);
    }

    if (Array.isArray(data.tags)) {
      metadata.tags = data.tags.map((tag: any) => sanitizeInput(String(tag), 50));
    }

    if (Array.isArray(data.includes)) {
      metadata.includes = data.includes.map((inc: any) => sanitizeInput(String(inc), 200));
    }

    if (data.triggers && Array.isArray(data.triggers)) {
      const validationResult = this.triggerValidationService.validateTriggers(
        data.triggers,
        ElementType.TEMPLATE,
        metadata.name || 'unknown'
      );
      metadata.triggers = validationResult.validTriggers;
    }

    if (typeof data.usage_count === 'number') {
      metadata.usage_count = Math.max(0, Math.floor(data.usage_count));
    }

    if (data.last_used) {
      metadata.last_used = sanitizeInput(String(data.last_used), 50);
    }

    if (Array.isArray(data.variables)) {
      metadata.variables = data.variables.map((v: any) => ({
        name: sanitizeInput(v.name || '', 50),
        type: sanitizeInput(v.type || 'string', 20),
        description: v.description ? sanitizeInput(v.description, SECURITY_LIMITS.MAX_DOCUMENTATION_FIELD_LENGTH) : undefined,
        required: Boolean(v.required),
        default: v.default,
        validation: v.validation ? sanitizeInput(v.validation, 200) : undefined,
        options: Array.isArray(v.options) ? v.options.map((o: any) => sanitizeInput(String(o), 100)) : undefined,
        format: v.format ? sanitizeInput(v.format, 50) : undefined
      }));
    }

    if (Array.isArray(data.examples)) {
      metadata.examples = data.examples.map((ex: any) => ({
        title: sanitizeInput(ex.title || '', 100),
        description: ex.description ? sanitizeInput(ex.description, SECURITY_LIMITS.MAX_DOCUMENTATION_FIELD_LENGTH) : undefined,
        variables: ex.variables || {},
        output: ex.output ? sanitizeInput(ex.output, 5000) : undefined
      }));
    }

    metadata.author = data.author ? sanitizeInput(data.author, 100) : undefined;
    metadata.version = data.version ? sanitizeInput(data.version, 20) : undefined;

    // Issue #524 — Gatekeeper policy (all element types)
    metadata.gatekeeper = sanitizeGatekeeperPolicy(data.gatekeeper, metadata.name || 'unknown', 'template', metadata as Record<string, unknown>);

    metadata.name = metadata.name ?? defaultElementName(ElementType.TEMPLATE);
    metadata.description = metadata.description ?? '';

    return metadata;
  }
}
