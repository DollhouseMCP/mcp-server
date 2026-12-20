import { getGatekeeperAuthoringIssues } from '../../handlers/mcp-aql/policies/ElementPolicies.js';
/**
 * GenericElementValidator - Default validator implementation for most element types
 *
 * Provides standard validation logic that works for any element type.
 * Uses the existing ValidationService and TriggerValidationService for
 * consistent security-first validation patterns.
 *
 * Element types that need specialized validation (like personas) can
 * extend this class or implement ElementValidator directly.
 */

import { GATEKEEPER_CONTROL_FIELDS, suppliedTypeIssuePaths, canonicalTypeFields, effectiveTypeFields, requestControlNormalizationIssues, typeFieldVariants, type FieldAliases } from './requestTypeFields.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import { ElementType } from '../../portfolio/types.js';
import type {
  ValidationResult as InputValidationResult,
  ValidationService,
} from './ValidationService.js';
import type { TriggerValidationService } from './TriggerValidationService.js';
import type { MetadataService } from '../MetadataService.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { ContentValidator, type ContentValidatorOptions } from '../../security/contentValidator.js';
import type { ElementRequestIssue } from './ElementRequestValidationError.js';
import { contentRejectionIssue, markContentRejection } from '../../security/contentRejection.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { InputNormalizer } from '../../security/InputNormalizer.js';
import type {
  ElementValidationOptions,
  ElementValidator,
  MetadataValidationOptions,
  ValidationReport,
  ValidationResult,
} from './ElementValidator.js';
import { ValidatorHelpers } from './ElementValidator.js';

/**
 * Default validator implementation for most element types
 */
export class GenericElementValidator implements ElementValidator {
  readonly elementType: ElementType;
  /** Control values must retain their exact authored spelling. */
  protected readonly typeControlFields: readonly string[] = [];
  /** Type-owned prose must be checked before normalization erases security evidence. */
  protected readonly rawTypeFields: readonly string[] = [];
  protected readonly typeFieldAliases: FieldAliases = {};
  protected readonly typeDependencyGroups: readonly (readonly string[])[] = [];

  constructor(
    elementType: ElementType,
    protected validationService: ValidationService,
    protected triggerValidationService: TriggerValidationService,
    protected metadataService: MetadataService
  ) {
    this.elementType = elementType;
  }

  /**
   * Validate data for element creation
   *
   * ARCHITECTURE: Input Normalization at Boundary
   * Step 1: Check raw request shape.
   * Step 2: Scan received text and exact control values before normalization.
   * Step 3: Normalize authored fields (Unicode and accepted confusables).
   * Step 4: Apply scalar and type rules to the normalized candidate.
   */
  validateCreate(data: unknown, options?: ElementValidationOptions): Promise<ValidationResult> {
    return this.validateCreateFields(data, options);
  }

  /** Present-field rules shared by create and edit; required-create checks stay separate. */
  protected validateTypeFields(_record: Record<string, unknown>, _errors: string[], _warnings: string[], _issues?: ElementRequestIssue[], _element?: Record<string, unknown>, _options?: ElementValidationOptions): void | Promise<void> {
    // Generic types have no additional present-field rules.
  }

  protected requestShapeIssues(_record: Record<string, unknown>): {path: string; message: string}[] { return []; }

  private validateRawText(record: Record<string, unknown>, gatekeeperBaseline?: Record<string, unknown>, storedRestrictions = false): ValidationResult {
    const shapeIssues = this.requestShapeIssues(record);
    if (shapeIssues.length) return {isValid: false, errors: shapeIssues.map(issue => issue.message), issues: shapeIssues, warnings: []};
    // Memory entries have their own raw string/authority owner, including stored-echo rules.
    const result = validateRawRequestTextFields(Object.fromEntries(Object.entries(record)
      .filter(([field]) => !this.rawTypeFields.includes(field))), this.elementType, gatekeeperBaseline, storedRestrictions);
    if (!result.isValid) return result;
    const issues = requestControlNormalizationIssues(record, this.typeControlFields, this.typeFieldAliases);
    return {...result, isValid: issues.length === 0, errors: issues.map(issue => issue.message), issues};
  }

  private normalizeRequestInput(record: Record<string, unknown>) {
    // Raw type-owned fields are judged by their type rule, including stored-echo exemptions.
    return InputNormalizer.normalize(Object.fromEntries(Object.entries(record)
      .filter(([field]) => !this.rawTypeFields.includes(field))
      .map(([field, value]) => [field, typeof value === 'string' ? ContentValidator.proseFieldValue(field, value) : value])));
  }

  private requestTypeInput(normalized: Record<string, unknown>, raw: Record<string, unknown>): Record<string, unknown> {
    return {...normalized, ...Object.fromEntries(this.rawTypeFields
      .filter(field => Object.hasOwn(raw, field)).map(field => [field, raw[field]]))};
  }

  protected requestTypeVariants(changes: Record<string, unknown>): Record<string, unknown>[] {
    return typeFieldVariants(changes, this.typeFieldAliases);
  }

  protected async validateRequestTypeFields(
    changes: Record<string, unknown>, errors: string[], warnings: string[], element?: Record<string, unknown>, issues: ElementRequestIssue[] = [], options?: ElementValidationOptions,
  ): Promise<void> {
    await visitSequentially(this.requestTypeVariants(changes).values(), async variant => {
      const effective = element
        ? effectiveTypeFields(element, variant, this.typeFieldAliases, this.typeDependencyGroups)
        : canonicalTypeFields(variant, this.typeFieldAliases);
      const typeErrors: string[] = [];
      const typeWarnings: string[] = [];
      const typeIssues: ElementRequestIssue[] = [];
      try {
        await this.validateTypeFields(effective, typeErrors, typeWarnings, typeIssues, element, options);
      } catch (error) {
        const issue = contentRejectionIssue(error);
        if (!issue) throw error;
        typeErrors.push(issue.message);
        typeIssues.push({...issue, reason: issue.reason ?? 'security_content_rejected'});
      }
      this.appendTypeIssues(changes, effective, typeErrors, typeIssues, errors, issues);
      warnings.push(...typeWarnings.filter(message => !warnings.includes(message)));
    });
  }

  private appendTypeIssues(changes: Record<string, unknown>, effective: Record<string, unknown>, typeErrors: string[],
    typeIssues: ElementRequestIssue[], errors: string[], issues: ElementRequestIssue[]): void {
    for (const message of typeErrors) {
      if (!errors.includes(message)) errors.push(message);
      const issue = typeIssues.find(item => item.message === message) ?? {path:'metadata',message};
      for (const path of suppliedTypeIssuePaths(issue.path, changes, effective, this.typeFieldAliases)) {
        if (!issues.some(existing => existing.path === path && existing.message === message)) issues.push({...issue, path});
      }
    }
  }

  /** Attribute a known content refusal at its field owner; internal errors stay internal. */
  protected validateTypeContent(content: string, path: string, options: Parameters<ValidationService['validateContent']>[1]) {
    try {
      return this.validationService.validateContent(content, options);
    } catch (error) {
      const issue = contentRejectionIssue(error);
      if (!issue) throw error;
      throw markContentRejection(new Error(issue.message, {cause: error}), path, issue.reason);
    }
  }

  private async validateCreateFields(
    data: unknown,
    options?: ElementValidationOptions
  ): Promise<ValidationResult> {
    const errors: string[] = [];
    const issues: ElementRequestIssue[] = [];
    const warnings: string[] = [];
    const suggestions: string[] = [];

    if (!data || typeof data !== 'object') {
      return ValidatorHelpers.fail(['Data must be a non-null object']);
    }

    const rawSecurity = this.validateRawText(data as Record<string, unknown>, undefined, options?.storedRestrictions);
    if (!rawSecurity.isValid) return rawSecurity;

    // STEP 3: NORMALIZE at the boundary (before value validation)
    const normalized = this.normalizeRequestInput(data as Record<string, unknown>);

    // Fail fast if high or critical Unicode issues detected
    if (normalized.hasHighOrCriticalIssues) {
      return {...ValidatorHelpers.fail(normalized.errors), issues: normalized.errors.map(message => ({path: message.split(':', 1)[0] || 'metadata', message}))};
    }

    // Add normalization warnings to results
    warnings.push(...normalized.warnings);

    // STEP 4: VALIDATE the normalized data
    const record = normalized.data as Record<string, unknown>;

    this.appendRequestResult(await this.validateRequestName(record.name, (data as Record<string, unknown>).name, options), 'name', errors, warnings, issues);
    this.appendRequestResult(this.validateDescription(record.description), 'description', errors, warnings, issues);

    if (!options?.skipContentValidation && record.content === undefined && record.instructions === undefined
      && this.elementType !== ElementType.MEMORY && this.elementType !== ElementType.ENSEMBLE) {
      this.appendRequestResult(this.validateContentCompleteness(undefined), 'content', errors, warnings, issues);
    }
    await this.validateContentFields(record, options, errors, warnings,
      content => this.validateCompleteContent(content, options?.maxContentLength,
        ['content', 'instructions'].some(field => typeof record[field] === 'string' && record[field].trim().length > 0)), issues);

    // Validate triggers if present
    if (record.triggers !== undefined) {
      const elementName = typeof record.name === 'string' ? record.name : 'unknown';
      const triggerResult = this.validateTriggers(
        record.triggers,
        elementName
      );
      this.appendRequestResult(triggerResult, 'triggers', errors, warnings, issues);
    }

    // Add suggestions for missing optional fields
    suggestions.push(...this.buildCreateSuggestions(record));

    await this.validateRequestTypeFields(this.requestTypeInput(record, data as Record<string, unknown>), errors, warnings, undefined, issues, options);

    return {
      isValid: errors.length === 0,
      errors,
      ...(errors.length ? {issues: issues.concat(errors.slice(issues.length).map(message => ({path: 'metadata', message})))} : {}),
      warnings,
      suggestions: suggestions.length > 0 ? suggestions : undefined
    };
  }

  /**
   * Validate changes to an existing element
   *
   * ARCHITECTURE: Input Normalization at Boundary
   * Step 1: Check raw request shape.
   * Step 2: Scan received text and exact control values before normalization.
   * Step 3: Normalize authored changes and prepare the edit projection.
   * Step 4: Apply scalar and type rules with the required stored dependencies.
   */
  async validateEdit(
    element: unknown,
    changes: unknown,
    options?: ElementValidationOptions
  ): Promise<ValidationResult> {
    const errors: string[] = [];
    const issues: ElementRequestIssue[] = [];
    const warnings: string[] = [];

    if (!element || typeof element !== 'object') {
      return ValidatorHelpers.fail(['Element must be a non-null object']);
    }

    if (!changes || typeof changes !== 'object') {
      return ValidatorHelpers.fail(['Changes must be a non-null object']);
    }

    const requestChanges = {...changes as Record<string, unknown>};
    // A repeated stored name is not authored input, including during Unicode normalization.
    if (!isChangedRequestName(element as Record<string, unknown>, requestChanges.name)) delete requestChanges.name;
    const rawSecurity = this.validateRawText(requestChanges, options?.gatekeeperBaseline, options?.storedRestrictions);
    if (!rawSecurity.isValid) return rawSecurity;

    // STEP 3: NORMALIZE only authored changes at the boundary.
    const normalized = this.normalizeRequestInput(requestChanges);

    // Fail fast if high or critical Unicode issues detected
    if (normalized.hasHighOrCriticalIssues) {
      return {...ValidatorHelpers.fail(normalized.errors), issues: normalized.errors.map(message => ({path: message.split(':', 1)[0] || 'metadata', message}))};
    }

    // Add normalization warnings to results
    warnings.push(...normalized.warnings);

    // Project partial collection edits after raw admission and normalization of authored fields.
    // Untouched stored members participate only in structural/dependency validation.
    const authoredChanges = normalized.data as Record<string, unknown>;
    const changeRecord = options?.prepareEditFields ? await options.prepareEditFields(authoredChanges) : authoredChanges;

    // STEP 4: VALIDATE the projected changes

    await this.validateChangedScalarFields(changeRecord, errors, warnings, issues, element as Record<string, unknown>, options, requestChanges.name);
    await this.validateContentFields(changeRecord, options, errors, warnings, undefined, issues);

    if (changeRecord.triggers !== undefined && changeRecord.triggers !== null) {
      const triggerResult = this.validateTriggers(
        changeRecord.triggers,
        this.resolveElementName(element as Record<string, unknown>, changeRecord)
      );
      this.appendRequestResult(triggerResult, 'triggers', errors, warnings, issues);
    }

    await this.validateRequestTypeFields(this.requestTypeInput(changeRecord, requestChanges), errors, warnings, element as Record<string, unknown>, issues, options);
    return {
      isValid: errors.length === 0,
      errors,
      ...(errors.length ? {issues: issues.concat(errors.slice(issues.length).map(message => ({path: 'metadata', message})))} : {}),
      warnings
    };
  }

  /**
   * Validate element metadata
   */
  validateMetadata(
    metadata: unknown,
    options?: MetadataValidationOptions
  ): Promise<ValidationResult> {
    try {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!metadata || typeof metadata !== 'object') {
      return Promise.resolve(ValidatorHelpers.fail(['Metadata must be a non-null object']));
    }

    const record = metadata as Record<string, unknown>;

    this.collectRequiredFieldErrors(record, options?.requiredFields ?? ['name'], errors);
    this.collectFormatErrors(record, options?.formatFields, errors);
    this.collectMaxLengthErrors(record, options?.maxLengths, errors);

    // Standard field validations
    if (record.name) {
      this.appendValidationResult(this.validateName(record.name), errors, warnings);
    }

    return Promise.resolve({
      isValid: errors.length === 0,
      errors,
      warnings
    });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  protected appendValidationResult(
    result: ValidationResult,
    errors: string[],
    warnings: string[]
  ): void {
    if (!result.isValid) errors.push(...result.errors);
    warnings.push(...result.warnings);
  }

  private appendRequestResult(result: ValidationResult, path: string, errors: string[], warnings: string[], issues: ElementRequestIssue[]): void {
    this.appendValidationResult(result, errors, warnings);
    if (!result.isValid) issues.push(...result.errors.map(message => ({path, message})));
  }

  private async validateContentFields(
    record: Record<string, unknown>,
    options: ElementValidationOptions | undefined,
    errors: string[],
    warnings: string[],
    validateField: (content: unknown) => Promise<ValidationResult> =
      content => this.validateContentSecurity(content, options?.maxContentLength),
    issues: ElementRequestIssue[] = []
  ): Promise<void> {
    if (options?.skipContentValidation) return;

    await visitSequentially(['content', 'instructions'].values(), async field => {
      if (record[field] === undefined) return;
      const result = await validateField(record[field]);
      this.appendRequestResult(result, field, errors, warnings, issues);
    });
  }

  private async validateCompleteContent(content: unknown, maxLength?: number, hasBody = false): Promise<ValidationResult> {
    const complete = content === '' && hasBody ? ValidatorHelpers.pass() : this.validateContentCompleteness(content);
    if (!complete.isValid) return complete;
    const security = await this.validateContentSecurity(content, maxLength);
    this.appendValidationResult(security, complete.errors, complete.warnings);
    complete.isValid = complete.errors.length === 0;
    return complete;
  }

  private buildCreateSuggestions(record: Record<string, unknown>): string[] {
    const suggestions: string[] = [];
    if (!record.triggers || (Array.isArray(record.triggers) && record.triggers.length === 0)) {
      suggestions.push('Add trigger keywords to improve discoverability');
    }
    if (!record.author) suggestions.push('Add an author field for proper attribution');
    if (!record.version) suggestions.push('Add a version number for tracking updates');
    return suggestions;
  }

  private async validateChangedScalarFields(
    changes: Record<string, unknown>,
    errors: string[],
    warnings: string[],
    issues: ElementRequestIssue[],
    element: Record<string, unknown>, options?: ElementValidationOptions, authoredName?: unknown
  ): Promise<void> {
    if (isChangedRequestName(element, changes.name)) {
      this.appendRequestResult(await this.validateRequestName(changes.name, authoredName, options), 'name', errors, warnings, issues);
    }
    if (changes.description !== undefined && changes.description !== null) {
      this.appendRequestResult(this.validateDescription(changes.description), 'description', errors, warnings, issues);
    }
  }

  private resolveElementName(
    element: Record<string, unknown>,
    changes: Record<string, unknown>
  ): string {
    if (typeof element.name === 'string') return element.name;
    return typeof changes.name === 'string' ? changes.name : 'unknown';
  }

  private collectRequiredFieldErrors(
    record: Record<string, unknown>,
    requiredFields: string[],
    errors: string[]
  ): void {
    for (const field of requiredFields) {
      if (!record[field]) errors.push(`Required field '${field}' is missing or empty`);
    }
  }

  private collectFormatErrors(
    record: Record<string, unknown>,
    formatFields: Record<string, RegExp> | undefined,
    errors: string[]
  ): void {
    if (!formatFields) return;

    for (const [field, pattern] of Object.entries(formatFields)) {
      const value = record[field];
      if (value && typeof value === 'string' && !pattern.test(value)) {
        errors.push(`Field '${field}' has invalid format`);
      }
    }
  }

  private collectMaxLengthErrors(
    record: Record<string, unknown>,
    maxLengths: Record<string, number> | undefined,
    errors: string[]
  ): void {
    if (!maxLengths) return;

    for (const [field, maxLength] of Object.entries(maxLengths)) {
      const value = record[field];
      if (value && typeof value === 'string' && value.length > maxLength) {
        errors.push(`Field '${field}' exceeds maximum length of ${maxLength} characters`);
      }
    }
  }

  /** Preserve content precedence while keeping malformed values out of text metrics. */
  protected getContentText(record: Record<string, unknown>): string {
    const content = record.content || record.instructions || '';
    return typeof content === 'string' ? content : '';
  }

  /**
   * Generate a comprehensive validation report
   */
  async generateReport(element: unknown): Promise<ValidationReport> {
    const details: string[] = [];
    let status: 'pass' | 'fail' | 'warning' = 'pass';

    if (!element || typeof element !== 'object') {
      return {
        status: 'fail',
        summary: 'Invalid element: must be a non-null object',
        details: ['Element validation failed - invalid input type'],
        timestamp: new Date()
      };
    }

    const record = element as Record<string, unknown>;
    const metadata = (record.metadata || record) as Record<string, unknown>;
    const rawContent = record.content || record.instructions || '';
    const content = this.getContentText(record);

    // Validate all fields
    const createResult = await this.validateCreate({
      name: metadata.name,
      description: metadata.description,
      content: rawContent,
      triggers: metadata.triggers,
      author: metadata.author,
      version: metadata.version
    });

    // Process validation results
    if (createResult.errors.length > 0) {
      status = 'fail';
      details.push('Errors:');
      createResult.errors.forEach((error, i) => {
        details.push(`  ${i + 1}. ${error}`);
      });
    }

    if (createResult.warnings.length > 0) {
      if (status === 'pass') {
        status = 'warning';
      }
      details.push('Warnings:');
      createResult.warnings.forEach((warning, i) => {
        details.push(`  ${i + 1}. ${warning}`);
      });
    }

    if (createResult.suggestions && createResult.suggestions.length > 0) {
      details.push('Suggestions:');
      createResult.suggestions.forEach((suggestion, i) => {
        details.push(`  ${i + 1}. ${suggestion}`);
      });
    }

    // Calculate metrics
    const triggerCount = Array.isArray(metadata.triggers) ? metadata.triggers.length : 0;
    const contentLength = content.length;

    // Generate summary
    let summary: string;
    if (status === 'pass') {
      summary = `${this.getElementLabel()} validation passed with no issues`;
    } else if (status === 'warning') {
      summary = `${this.getElementLabel()} is valid but has ${createResult.warnings.length} warning(s)`;
    } else {
      summary = `${this.getElementLabel()} validation failed with ${createResult.errors.length} error(s)`;
    }

    return {
      status,
      summary,
      details,
      timestamp: new Date(),
      metrics: {
        contentLength,
        triggerCount,
        qualityScore: this.calculateQualityScore(metadata, content)
      }
    };
  }

  /**
   * Validate element name
   */
  private validateRequestName(name: unknown, authoredName: unknown, options?: ElementValidationOptions): Promise<ValidationResult> {
    if (options?.namePolicy !== 'round-trip') return Promise.resolve(this.validateName(name));
    // The raw request already passed script checks. Folding alone can mix
    // scripts, so check the resulting name for newly exposed instructions.
    if (typeof name === 'string' && typeof authoredName === 'string' && !UnicodeValidator.hasMixedScripts(authoredName)
      && UnicodeValidator.foldLetters(authoredName) === name && UnicodeValidator.hasMixedScripts(name)) {
      const result = ContentValidator.validateFoldedName(name);
      return Promise.resolve(result.isValid ? ValidatorHelpers.pass() : ValidatorHelpers.fail(result.detectedPatterns ?? []));
    }
    return this.validateContentSecurity(name);
  }

  protected validateName(name: unknown): ValidationResult {
    if (!name || typeof name !== 'string') {
      return ValidatorHelpers.fail(["Name is required and must be a string"]);
    }

    const result = this.validationService.validateAndSanitizeInput(name, {
      maxLength: SECURITY_LIMITS.MAX_NAME_LENGTH,
      allowSpaces: true,
      fieldType: 'name'
    });

    if (!result.isValid) {
      return ValidatorHelpers.fail(result.errors || ['Invalid name']);
    }

    const warnings: string[] = [];
    if (name.length > 50) {
      warnings.push('Name is very long - consider shortening for better display');
    }

    return {
      isValid: true,
      errors: [],
      warnings
    };
  }

  /**
   * Validate element description
   */
  protected validateDescription(description: unknown): ValidationResult {
    const warnings: string[] = [];

    if (!description) {
      return ValidatorHelpers.fail(["Description is required"]);
    }

    if (typeof description !== 'string') {
      return ValidatorHelpers.fail(["Description must be a string"]);
    }

    if (description.length > SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH) {
      return ValidatorHelpers.fail([
        `Description exceeds maximum length of ${SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH} characters ` +
        '(frontmatter overhead reserved)'
      ]);
    }

    const result = this.sanitizeDescriptionInput(description);

    if (!result.isValid) {
      return ValidatorHelpers.fail(result.errors || ['Invalid description']);
    }

    if (description.length > 200) {
      warnings.push('Description is very long - consider keeping it under 200 characters');
    }

    return {
      isValid: true,
      errors: [],
      warnings
    };
  }

  private sanitizeDescriptionInput(description: string): InputValidationResult {
    return this.validationService.validateAndSanitizeInput(description, {
      maxLength: SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH,
      allowSpaces: true,
      fieldType: 'description'
    });
  }

  /**
   * Validate element content
   */
  protected getMaxContentLength(): number {
    return SECURITY_LIMITS.MAX_CONTENT_LENGTH;
  }

  protected validateContentCompleteness(content: unknown): ValidationResult {
    if (!content) return ValidatorHelpers.fail(['Content is required']);
    if (typeof content === 'string' && content.trim().length < 10) {
      return ValidatorHelpers.fail(['Content is too short (minimum 10 characters)']);
    }
    return ValidatorHelpers.pass();
  }

  protected validateContentSecurity(
    content: unknown,
    maxLength?: number
  ): Promise<ValidationResult> {
    try {
      const warnings: string[] = [];
      const max = maxLength || this.getMaxContentLength();

      if (typeof content !== 'string') {
        return Promise.resolve(ValidatorHelpers.fail(['Content must be a string']));
      }

      // Use ValidationService for content validation
      const result = this.validationService.validateContent(content, {
        maxLength: max,
        contentContext: requestContentContext(this.elementType),
      });

      if (!result.isValid) {
        return Promise.resolve(ValidatorHelpers.fail(
          result.detectedPatterns || ['Content validation failed']
        ));
      }

      // Content quality warnings
      if (content.length > 5000) {
        warnings.push('Content is very long - consider breaking it into sections');
      }

      return Promise.resolve({
        isValid: true,
        errors: [],
        warnings
      });
    } catch (error) {
      const issue = contentRejectionIssue(error);
      return issue ? Promise.resolve(ValidatorHelpers.fail([issue.message])) : Promise.reject(error);
    }
  }


  /**
   * Validate triggers array
   */
  protected validateTriggers(triggers: unknown, elementName: string): ValidationResult {
    if (!Array.isArray(triggers)) {
      return ValidatorHelpers.fail(['Triggers must be an array']);
    }

    const result = this.triggerValidationService.validateTriggers(
      triggers,
      this.elementType,
      elementName
    );

    const errors: string[] = [];
    const warnings: string[] = [...result.warnings];

    if (result.hasRejections) {
      result.rejectedTriggers.forEach(rejected => {
        warnings.push(`Trigger "${rejected.original}" rejected: ${rejected.reason}`);
      });
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings
    };
  }

  /**
   * Calculate a quality score for the element (0-100)
   */
  protected calculateQualityScore(
    metadata: Record<string, unknown>,
    content: string
  ): number {
    const score = this.textQualityScore(metadata.name, 3, 50)
      + this.textQualityScore(metadata.description, 20, 200)
      + this.contentQualityScore(content)
      + this.metadataCompletenessScore(metadata)
      + this.triggerQualityScore(metadata.triggers);
    return Math.min(100, score);
  }

  private textQualityScore(value: unknown, minimum: number, maximum: number): number {
    if (!value || typeof value !== 'string') return 0;
    return value.length >= minimum && value.length <= maximum ? 15 : 10;
  }

  private contentQualityScore(content: string): number {
    if (!content) return 0;
    let score = 15;
    if (content.length >= 50) score += 10;
    if (content.length <= 5000) score += 5;
    return score;
  }

  private metadataCompletenessScore(metadata: Record<string, unknown>): number {
    return ['author', 'version', 'category', 'created']
      .filter(field => Boolean(metadata[field]))
      .length * 5;
  }

  private triggerQualityScore(value: unknown): number {
    if (!Array.isArray(value)) return 0;
    let score = 0;
    if (value.length > 0) score += 10;
    if (value.length >= 3) score += 5;
    if (value.length <= 10) score += 5;
    return score;
  }

  /**
   * Get human-readable label for this element type
   */
  protected getElementLabel(): string {
    const labels: Record<ElementType, string> = {
      [ElementType.PERSONA]: 'Persona',
      [ElementType.SKILL]: 'Skill',
      [ElementType.TEMPLATE]: 'Template',
      [ElementType.AGENT]: 'Agent',
      [ElementType.MEMORY]: 'Memory',
      [ElementType.ENSEMBLE]: 'Ensemble'
    };
    return labels[this.elementType] || this.elementType;
  }
}

function isChangedRequestName(element: Record<string, unknown>, name: unknown): boolean {
  const storedName = (element.metadata as Record<string, unknown> | undefined)?.name ?? element.name;
  return name !== undefined && name !== storedName;
}

function asMetadataRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function collectGatekeeperAuthoringIssues(input: Record<string, unknown> | undefined, metadata?: unknown, baseline?: Record<string, unknown>, storedRestrictions = false): {path: string; message: string}[] {
  return [
    ...requestControlNormalizationIssues(input ?? {}, GATEKEEPER_CONTROL_FIELDS),
    ...requestControlNormalizationIssues(asMetadataRecord(metadata) ?? {}, GATEKEEPER_CONTROL_FIELDS).map(issue => ({...issue, path: `metadata.${issue.path}`})),
    ...getGatekeeperAuthoringIssues(baseline ? effectiveTypeFields(baseline, input ?? {}, {}, []) : input, storedRestrictions ? undefined : input),
    ...getGatekeeperAuthoringIssues(baseline ? effectiveTypeFields(baseline, asMetadataRecord(metadata) ?? {}, {}, []) : asMetadataRecord(metadata), storedRestrictions ? undefined : asMetadataRecord(metadata)).map(issue => ({...issue, path:`metadata.${issue.path}`})),
  ].map(issue => ({...issue, message:issue.message.replace(/^Invalid gatekeeper policy:\s*/, '').trim()}));
}

/** Scan every received string key and value, excluding synthetic array index keys. */
export function validateRawRequestTextFields(record: Record<string, unknown>, type: ElementType, gatekeeperBaseline?: Record<string, unknown>, storedRestrictions = false): ValidationResult {
  const issues: ElementRequestIssue[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, path: string, field = ''): void => {
    if (typeof value === 'string') {
      issues.push(...rawTextIssues(ContentValidator.proseFieldValue(field, value), path, type));
    } else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      const array = Array.isArray(value);
      for (const [key, child] of Object.entries(value)) {
        const propertyPath = path ? `${path}.${key}` : key;
        const childPath = array ? `${path}[${key}]` : propertyPath;
        if (!array) issues.push(...rawTextIssues(key, childPath, type));
        visit(child, childPath, key);
      }
    }
  };
  visit(record, '');
  if (issues.length === 0) {
    issues.push(...requestControlNormalizationIssues(record, ['version']),
      ...collectGatekeeperAuthoringIssues(record, record.metadata, gatekeeperBaseline, storedRestrictions));
  }
  return {isValid: issues.length === 0, errors: issues.map(issue => issue.message), warnings: [], ...(issues.length ? {issues} : {})};
}

function rawTextIssues(value: string, path: string, type: ElementType): ElementRequestIssue[] {
  try {
    const result = ContentValidator.validateAndSanitize(value, {contentContext: requestContentContext(type)});
    // Keep accepted confusable normalization (Greek/fullwidth); invisible and threat evidence is refused.
    const threats = result.detectedPatterns?.filter(pattern => pattern !== 'Unicode: Confusable Unicode characters detected and normalized');
    if (!result.isValid && (threats === undefined || threats.length > 0)) {
      return (threats ?? ['Invalid authored text']).map(message => ({path, message, reason: 'security_content_rejected'}));
    }
  } catch (cause) {
    const issue = contentRejectionIssue(cause);
    if (!issue) throw cause;
    return [{...issue, path, reason: issue.reason ?? 'security_content_rejected'}];
  }
  return [];
}

export function requestContentContext(type: ElementType): ContentValidatorOptions['contentContext'] {
    switch (type) {
      case ElementType.PERSONA:
        return 'persona';
      case ElementType.SKILL:
        return 'skill';
      case ElementType.TEMPLATE:
        return 'template';
      case ElementType.AGENT:
        return 'agent';
      case ElementType.MEMORY:
        return 'memory';
      case ElementType.ENSEMBLE:
        return undefined;
    }
  }
