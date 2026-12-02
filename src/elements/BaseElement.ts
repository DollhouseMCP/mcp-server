/**
 * Base abstract class implementing IElement interface.
 * Provides common functionality that all element types can extend.
 */

import {
  IElement,
  IElementMetadata,
  ElementStatus,
  ElementRatings,
  Reference,
  ElementValidationResult,
  ValidationError,
  ValidationWarning,
  FeedbackContext,
  UserFeedback
} from '../types/elements/index.js';
import { ElementType } from '../portfolio/types.js';
import { v4 as uuidv4 } from 'uuid';
import * as yaml from 'js-yaml';
import { logger } from '../utils/logger.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { SecureYamlParser } from '../security/secureYamlParser.js';
import { MetadataService } from '../services/MetadataService.js';
import { canonicalElementName, defaultElementName, storedElementName } from '../storage/ElementNameKeys.js';

/** How an element type's name relates to its stored text (see the BaseElement constructor). */
export type ElementNameIdentity = 'canonical' | 'stored';

/**
 * Normalizes version strings to full semver format (X.Y.Z)
 * This helps maintain consistency while accepting flexible input formats
 * 
 * @param version - The version string to normalize
 * @returns Normalized version string in X.Y.Z format with leading zeros removed
 * 
 * @example
 * normalizeVersion("1")        // "1.0.0"
 * normalizeVersion("1.2")      // "1.2.0"
 * normalizeVersion("1.2.3")    // "1.2.3"
 * normalizeVersion("1.0-beta") // "1.0.0-beta"
 * normalizeVersion("01.02.03") // "1.2.3" (strips leading zeros)
 */
export function normalizeVersion(version: string): string {
  // Extract base version and any prerelease/build metadata
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?([-+].+)?$/.exec(version);
  
  if (!match) {
    // Return as-is if not a valid version format
    return version;
  }
  
  const [, major, minor = '0', patch = '0', suffix = ''] = match;
  
  // Strip leading zeros but preserve "0" as valid
  const normalizedMajor = Number.parseInt(major, 10).toString();
  const normalizedMinor = Number.parseInt(minor, 10).toString();
  const normalizedPatch = Number.parseInt(patch, 10).toString();
  
  return `${normalizedMajor}.${normalizedMinor}.${normalizedPatch}${suffix}`;
}

export abstract class BaseElement implements IElement {
  private static readonly TRANSIENT_METADATA_FIELDS = new Set([
    'gatekeeperDiagnostics',
  ]);
  // Identity
  public id: string;
  public type: ElementType;
  public version: string;
  
  // Metadata
  public metadata: IElementMetadata;
  
  // Dual-field semantic architecture (v2.0)
  // All element types inherit these; subclasses may override with richer behavior.
  // - instructions: behavioral directives (command voice, imperatives to follow)
  // - content: reference material (informational data to draw from)
  // Declared as accessor pairs so subclasses (e.g., Memory) can override with custom getters.
  protected _instructions: string = '';
  protected _content: string = '';

  public get instructions(): string { return this._instructions; }
  public set instructions(value: string) { this._instructions = value; }

  public get content(): string { return this._content; }
  public set content(value: string) { this._content = value; }

  // Features
  public references?: Reference[];
  public extensions?: Record<string, any>;

  private definitionExtensions?: Record<string, unknown>;
  private runtimeExtensionDefaults?: Record<string, unknown>;

  /** Capture authored data independently; constructor/computed values retain runtime authority. */
  public importDefinitionExtensions(value: unknown): void {
    this.runtimeExtensionDefaults ??= { ...this.extensions };
    const incoming = value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
    const runtime = Object.fromEntries(Object.entries(this.extensions ?? {}).filter(([key]) =>
      Object.hasOwn(this.runtimeExtensionDefaults!, key) || !Object.hasOwn(this.definitionExtensions ?? {}, key)));
    this.definitionExtensions = incoming === undefined ? undefined : structuredClone(incoming);
    this.extensions = this.effectiveExtensionsOnImport(incoming, this.runtimeExtensionDefaults, runtime);
    delete (this.metadata as IElementMetadata & { extensions?: unknown }).extensions;
  }

  /** Type-owned runtime policy, separate from the exact authored record. */
  protected effectiveExtensionsOnImport(
    incoming: Record<string, unknown> | undefined,
    defaults: Record<string, unknown>,
    runtime: Record<string, unknown>
  ): Record<string, unknown> {
    return { ...incoming, ...defaults, ...runtime, ...this.computedExtensionFields() };
  }

  /** Computed authority must not depend on when the first import happened. */
  protected computedExtensionFields(): Record<string, unknown> {
    return {};
  }

  /** Carry authored provenance through detached persistence/runtime copies. */
  public copyDefinitionExtensionsTo(target: BaseElement): void {
    target.definitionExtensions = this.definitionExtensions === undefined ? undefined : structuredClone(this.definitionExtensions);
    target.runtimeExtensionDefaults = this.runtimeExtensionDefaults && { ...this.runtimeExtensionDefaults };
  }

  /** Internal state is not a definition import, even when it uses the JSON deserializer. */
  public deserializeRuntimeState(data: string, source: BaseElement = this, options?: { suppressLoadPolicy?: boolean }): void {
    const authored = source.definitionExtensions;
    const defaults = source.runtimeExtensionDefaults;
    const effective = source.extensions;
    try {
      this.deserialize(data, options);
    } finally {
      this.definitionExtensions = authored === undefined ? undefined : structuredClone(authored);
      this.runtimeExtensionDefaults = defaults && { ...defaults };
      this.extensions = source === this ? effective : structuredClone(effective);
    }
  }

  /** Emit exactly the authored record, preserving empty versus absent. */
  public persistedExtensionFields(): { extensions?: Record<string, unknown> } {
    return this.definitionExtensions === undefined ? {} : { extensions: structuredClone(this.definitionExtensions) };
  }

  /** Project a public export without promoting runtime extension state to authored data. */
  public definitionExportData(data: Record<string, unknown> = {}): Record<string, unknown> & { metadata: IElementMetadata } {
    const fields = { ...data };
    delete fields.extensions;
    const metadata: IElementMetadata & { extensions?: unknown } = { ...this.metadata };
    delete metadata.extensions;
    const authored = this.persistedExtensionFields();
    return { ...fields, ...this.definitionTextFields(), metadata: { ...metadata, ...authored }, ...authored };
  }

  /** Types opt in only to authored text, never a derived display getter. */
  protected definitionTextFields(): Record<string, unknown> { return {}; }

  /** One definition-write base for serializers and definition-level extension edits. */
  public definitionExtensionsForWrite(): Record<string, unknown> | undefined {
    return this.persistedExtensionFields().extensions;
  }

  public ratings?: ElementRatings;
  
  // Internal state
  protected _status: ElementStatus = ElementStatus.INACTIVE;
  protected _isDirty: boolean = false;
  
  // Constants
  private readonly MAX_FEEDBACK_HISTORY = 100;
  private readonly nameIdentity: ElementNameIdentity;

  /**
   * The name this element carries for a given stored name: the shared stored-name rule for a
   * 'canonical' type, the text as written for a 'stored' one. A blank name stays blank, so
   * validation refuses it as a missing name.
   */
  protected identityName<N>(name: N, type: ElementType): N | string {
    if (typeof name !== 'string' || !name.trim()) return name;
    if (this.nameIdentity === 'canonical') return storedElementName(name, type);
    // A 'stored' name keeps its text, unless nothing of it survives canonicalisation: then it takes
    // the type's one default, the name the index holds it under, as for every type.
    return canonicalElementName(name) === '' ? defaultElementName(type) : name;
  }

  /**
   * Assign a name after construction (an edit, a repair) through the same rule the constructor
   * applies, so the element carries the name the index and the stored definition hold.
   */
  public assignName(name: string): void {
    this.metadata.name = this.identityName(name, this.type);
  }
  
  /**
   * `nameIdentity` declares how the type's name relates to the stored text. 'canonical' (every
   * type but personas): the element carries the one stored name the index holds, through
   * storedElementName (canonicalElementName, or the type's default when it canonicalises to
   * nothing), so a listed name and a lookup agree. A subclass's own one-pass sanitising before
   * this is harmless: the fixed point of its first pass is the fixed point of the raw text.
   * 'stored': the type keeps its name as written; only PersonaElement declares it, until personas
   * share the canonical rule.
   */
  constructor(
    type: ElementType,
    givenMetadata: Partial<IElementMetadata> | undefined,
    metadataService: MetadataService,  // Required injection for DI
    nameIdentity: ElementNameIdentity = 'canonical'
  ) {
    const metadata = givenMetadata ?? {};
    // Normalize common metadata via service (skip type-specific defaults); the id below still
    // follows whether a name was given at all.
    this.nameIdentity = nameIdentity;
    const named = { ...metadata, name: this.identityName(metadata.name, type) };
    const normalized = metadataService.normalizeMetadata(named, type, {
      skipTypeDefaults: true  // Let element-specific classes handle their own defaults
    });

    this.type = type;
    // Use only the supplied identity, not MetadataService's generated default.
    const storedId = metadata.unique_id;
    if (typeof storedId === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(storedId)) {
      this.id = storedId;
    } else {
      this.id = metadata.name ? this.generateId(normalized.name) : uuidv4();
    }
    this.version = normalized.version || '1.0.0';  // Guaranteed by normalizeMetadata, but add fallback for type safety

    // Spread normalized common metadata
    const baseMetadata: any = {
      ...normalized,
      type: this.type  // Ensure type field is set correctly
    };

    // Preserve element-specific fields that MetadataService doesn't handle
    // These are passed through unchanged via the spread operator in MetadataService

    // Preserve triggers (Persona/Memory-specific)
    if ('triggers' in metadata && Array.isArray((metadata as any).triggers)) {
      baseMetadata.triggers = (metadata as any).triggers;
    }

    // FIX #1430: Preserve Memory-specific metadata fields (autoLoad, priority)
    // These are defined in MemoryMetadata but need to be preserved in baseMetadata
    if ('autoLoad' in metadata) {
      baseMetadata.autoLoad = (metadata as any).autoLoad;
    }
    if ('priority' in metadata) {
      baseMetadata.priority = (metadata as any).priority;
    }

    this.metadata = baseMetadata;
    
    // Initialize optional features
    this.references = [];
    this.extensions = {};
    this.ratings = {
      aiRating: 0,
      userRating: undefined,
      ratingCount: 0,
      lastEvaluated: new Date(),
      confidence: 0,
      trend: 'stable',
      feedbackHistory: []
    };
  }
  
  /** Generate a fresh authoring identity using this element type's format. */
  public generateNewId(): string {
    return this.generateId(this.metadata.name);
  }

  /**
   * Generate a unique ID for the element based on its name and type.
   * Format: type_name-slug_timestamp
   */
  protected generateId(name: string): string {
    const typeSlug = this.type.toLowerCase();
    const nameSlug = name
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')  // Replace non-alphanumeric chars with hyphens
      .replaceAll(/(^-)|(-$)/g, '');   // Trim leading/trailing hyphens
    const timestamp = Date.now();
    
    return `${typeSlug}_${nameSlug}_${timestamp}`;
  }
  
  /** Each reference needs a URI; a title is recommended. */
  private validateReferences(errors: ValidationError[], warnings: ValidationWarning[]): void {
    if (this.references) {
      this.references.forEach((ref, index) => {
        if (!ref.uri || ref.uri.trim() === '') {
          errors.push({
            field: `references[${index}].uri`,
            message: 'Reference URI is required'
          });
        }
        if (!ref.title || ref.title.trim() === '') {
          warnings.push({
            field: `references[${index}].title`,
            message: 'Reference title is recommended',
            severity: 'low'
          });
        }
      });
    }
  }

  /**
   * Core validation that all elements share.
   * Subclasses should override and call super.validate() first.
   */
  public validate(): ElementValidationResult {
    const errors: ValidationError[] = [];
    const warnings: ValidationWarning[] = [];
    const suggestions: string[] = [];
    
    // Validate required fields
    if (!this.id) {
      errors.push({ field: 'id', message: 'Element ID is required' });
    }
    
    if (!this.metadata.name || this.metadata.name.trim() === '') {
      errors.push({ field: 'metadata.name', message: 'Element name is required' });
    }
    
    if (!this.metadata.description || this.metadata.description.trim() === '') {
      warnings.push({ 
        field: 'metadata.description', 
        message: 'Element description is recommended',
        severity: 'medium'
      });
    }
    
    // Validate version format - more flexible to support LLM-generated content
    // FIX for Issue #935: Allow flexible version formats like "1.0", "1.1", "2.0.0"
    // Previously: Strict semver regex requiring X.Y.Z format caused skills activation failures
    // Now: Accept common version patterns that LLMs and humans naturally use
    // Note: Leading zeros are allowed (e.g., "01.02.03") but will be normalized to "1.2.3"
    // Security: No injection risk as version is just metadata, not executed
    const flexibleVersionRegex = /^\d+(\.\d+)?(\.\d+)?(-[a-zA-Z0-9.-]+)?(\+[a-zA-Z0-9.-]+)?$/;
    if (!flexibleVersionRegex.test(this.version)) {
      errors.push({ 
        field: 'version', 
        message: 'Version must start with numbers in format: MAJOR[.MINOR][.PATCH][-PRERELEASE][+BUILD]. Valid examples: "1", "1.0", "1.0.0", "2.1", "1.0.0-beta", "1.0.0-alpha.1", "1.0.0+build123". The major version is required, minor and patch are optional. Note: Leading zeros (e.g., "01.02") are accepted but will be normalized to "1.2".',
        code: 'INVALID_VERSION_FORMAT'
      });
    }
    
    // Validate references
    this.validateReferences(errors, warnings);

    // Validate ratings if present
    if (this.ratings) {
      if (this.ratings.aiRating < 0 || this.ratings.aiRating > 5) {
        errors.push({ 
          field: 'ratings.aiRating', 
          message: 'AI rating must be between 0 and 5' 
        });
      }
      if (this.ratings.userRating !== undefined && 
          (this.ratings.userRating < 0 || this.ratings.userRating > 5)) {
        errors.push({ 
          field: 'ratings.userRating', 
          message: 'User rating must be between 0 and 5' 
        });
      }
    }
    
    // Add suggestions
    if (!this.metadata.tags || this.metadata.tags.length === 0) {
      suggestions.push('Consider adding tags to improve discoverability');
    }
    
    if (!this.metadata.author) {
      suggestions.push('Consider adding author information');
    }
    
    return {
      valid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
      suggestions: suggestions.length > 0 ? suggestions : undefined
    };
  }
  
  /**
   * Serialize to JSON format for internal use and testing.
   * Maintains backward compatibility with existing tests.
   */
  public serializeToJSON(): string {
    const data = {
      id: this.id,
      type: this.type,
      version: this.version,
      metadata: this.metadata,
      references: this.references,
      extensions: this.extensions,
      ratings: this.ratings
    };
    
    return JSON.stringify(data, null, 2);
  }

  /**
   * Default serialization to markdown with YAML frontmatter.
   * Uses js-yaml for secure YAML generation to prevent injection attacks.
   * FIX: Changed from JSON to proper markdown format for GitHub portfolio storage.
   * This ensures elements are readable on GitHub and compatible with collection workflow.
   */
  public serialize(): string {
    // Build YAML frontmatter starting with all metadata fields
    // This ensures subclasses can add their own fields
    const frontmatter: Record<string, any> = {
      ...this.metadata,  // Include all metadata fields
      type: this.type,
      version: this.version
    };
    
    // Note: metadata already includes name, description, author, created, modified
    // and any additional fields added by subclasses
    if (this.references && this.references.length > 0) {
      frontmatter.references = this.references.map(ref => ({
        type: ref.type,
        uri: ref.uri,
        title: ref.title
      }));
    }
    if (this.ratings && this.ratings.aiRating > 0) {
      frontmatter.ratings = {
        aiRating: this.ratings.aiRating,
        userRating: this.ratings.userRating,
        ratingCount: this.ratings.ratingCount
      };
    }
    
    // Remove undefined/null values recursively
    const cleanFrontmatter = this.deepCleanObject(frontmatter);
    
    // Use js-yaml for secure YAML generation
    // This prevents YAML injection attacks and handles special characters properly
    let yamlFrontmatter: string;
    try {
      yamlFrontmatter = yaml.dump(cleanFrontmatter, {
        noRefs: true,          // Don't use YAML references
        sortKeys: false,       // Keep our order
        lineWidth: -1,         // Don't wrap lines
        quotingType: '"',      // Use double quotes when needed
        forceQuotes: false,    // Only quote when necessary
        skipInvalid: false     // Don't skip invalid values
      });
    } catch (error) {
      // If YAML generation fails, log and throw a more informative error
      logger.error('Failed to generate YAML frontmatter', { error, frontmatter: cleanFrontmatter });
      throw new Error(`Failed to serialize element metadata to YAML: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
    
    // Validate the generated YAML can be parsed back using SecureYamlParser
    // HIGH SEVERITY FIX: Use SecureYamlParser instead of yaml.load to prevent code execution
    try {
      SecureYamlParser.parse(yamlFrontmatter, {
        maxYamlSize: 64 * 1024, // 64KB limit for frontmatter
        validateContent: true
      });
    } catch (error) {
      logger.error('Generated invalid YAML', { error, yaml: yamlFrontmatter });
      throw new Error(`Generated YAML is invalid: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
    
    // Get content - subclasses should override this to provide actual content
    const content = this.getContent ? this.getContent() : `# ${this.metadata.name}\n\n${this.metadata.description || ''}`;
    
    // Trim the YAML to remove trailing newline that yaml.dump adds
    return `---\n${yamlFrontmatter.trim()}\n---\n\n${content}`;
  }
  
  /**
   * Get element content for serialization.
   * Subclasses should override this to provide their specific content.
   */
  protected getContent?(): string;

  /**
   * Recursively remove undefined and null values from an object.
   * This ensures YAML serialization doesn't fail on undefined values.
   */
  private deepCleanObject(obj: any): any {
    if (obj === null || obj === undefined) {
      return undefined;
    }

    if (Array.isArray(obj)) {
      return obj
        .map(item => this.deepCleanObject(item))
        .filter(item => item !== undefined);
    }

    if (typeof obj === 'object') {
      const cleaned: any = {};
      for (const [key, value] of Object.entries(obj)) {
        if (BaseElement.TRANSIENT_METADATA_FIELDS.has(key)) {
          continue;
        }

        const cleanedValue = this.deepCleanObject(value);
        if (cleanedValue !== undefined) {
          cleaned[key] = cleanedValue;
        }
      }
      return cleaned;
    }

    return obj;
  }

  /**
   * Default deserialization from JSON.
   * Subclasses can override for custom formats.
   */
  public deserialize(data: string, _options?: { suppressLoadPolicy?: boolean }): void {
    try {
      // Normalize Unicode input before parsing
      const validationResult = UnicodeValidator.normalize(data);
      const parsed = JSON.parse(validationResult.normalizedContent);
      
      // Validate required fields
      if (!parsed.id || !parsed.type || !parsed.metadata) {
        throw new Error('Invalid element data: missing required fields');
      }
      
      // Update properties
      this.id = parsed.id;
      this.type = parsed.type;
      this.version = normalizeVersion(String(parsed.version ?? '1.0.0'));
      this.metadata = { ...parsed.metadata, name: this.identityName(parsed.metadata.name, parsed.type) };
      this.references = parsed.references || [];
      this.importDefinitionExtensions(parsed.extensions);
      this.ratings = parsed.ratings;
      
      this._isDirty = false;
    } catch (error) {
      // Enhanced error context preservation
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      
      logger.error('Failed to deserialize element', { 
        error: errorMessage,
        stack: errorStack,
        dataPreview: data.substring(0, 200), // First 200 chars for context
        elementType: this.type
      });
      
      // Create new error with original as cause
      const deserializeError = new Error(`BaseElement deserialization failed: ${errorMessage}`);
      if (error instanceof Error) {
        deserializeError.cause = error;
      }
      throw deserializeError;
    }
  }
  
  /**
   * Process user feedback and update ratings.
   */
  public receiveFeedback(feedback: string, context?: FeedbackContext): void {
    // Normalize Unicode input to prevent security issues
    const validationResult = UnicodeValidator.normalize(feedback);
    const normalizedFeedback = validationResult.normalizedContent;
    
    // Log security event for feedback processing
    SecurityMonitor.logSecurityEvent({
      type: 'CONTENT_INJECTION_ATTEMPT',
      severity: 'LOW',
      source: 'BaseElement.receiveFeedback',
      details: `Feedback processed for element ${this.type}:${this.id}`,
      additionalData: { 
        elementType: this.type, 
        elementId: this.id,
        feedbackLength: feedback.length,
        hasUnicodeIssues: !validationResult.isValid
      }
    });
    
    this.ratings ??= {
      aiRating: 0,
      userRating: undefined,
      ratingCount: 0,
      lastEvaluated: new Date(),
      confidence: 0,
      trend: 'stable',
      feedbackHistory: []
    };
    
    // Create feedback entry with normalized content
    const userFeedback: UserFeedback = {
      timestamp: new Date(),
      feedback: normalizedFeedback,
      sentiment: this.analyzeSentiment(normalizedFeedback),
      inferredRating: this.inferRating(normalizedFeedback),
      context,
      elementVersion: this.version
    };
    
    // Add to history with bounds checking
    this.ratings.feedbackHistory ??= [];
    this.ratings.feedbackHistory.push(userFeedback);
    
    // Prevent unbounded growth
    if (this.ratings.feedbackHistory.length > this.MAX_FEEDBACK_HISTORY) {
      this.ratings.feedbackHistory = this.ratings.feedbackHistory.slice(-this.MAX_FEEDBACK_HISTORY);
      logger.debug(`Feedback history trimmed to ${this.MAX_FEEDBACK_HISTORY} entries for element ${this.id}`);
    }
    
    // Update user rating if we inferred one
    if (userFeedback.inferredRating !== undefined) {
      this.updateUserRating(userFeedback.inferredRating);
    }
    
    this._isDirty = true;
  }
  
  /**
   * Simple sentiment analysis.
   * Subclasses can override for more sophisticated analysis.
   */
  protected analyzeSentiment(feedback: string): 'positive' | 'negative' | 'neutral' {
    const lower = feedback.toLowerCase();
    
    const positiveWords = ['excellent', 'great', 'good', 'helpful', 'useful', 'perfect', 'amazing', 'love'];
    const negativeWords = ['bad', 'poor', 'terrible', 'useless', 'broken', 'hate', 'awful', 'disappointing'];
    
    const positiveCount = positiveWords.filter(word => lower.includes(word)).length;
    const negativeCount = negativeWords.filter(word => lower.includes(word)).length;
    
    if (positiveCount > negativeCount) return 'positive';
    if (negativeCount > positiveCount) return 'negative';
    return 'neutral';
  }
  
  /**
   * Simple rating inference from feedback.
   * Subclasses can override for more sophisticated inference.
   */
  protected inferRating(feedback: string): number | undefined {
    const sentiment = this.analyzeSentiment(feedback);
    const lower = feedback.toLowerCase();
    
    // Look for explicit ratings
    // The lookbehind makes the whole digit run the rating ('1000 stars' is not 0).
    const ratingMatch = /(?<!\d)(\d+)\s*(stars?|\/5|out of 5)/.exec(lower);
    if (ratingMatch) {
      const rating = Number.parseInt(ratingMatch[1]);
      if (rating >= 1 && rating <= 5) return rating;
    }
    
    // Infer from sentiment
    if (sentiment === 'positive') {
      if (lower.includes('perfect') || lower.includes('excellent')) return 5;
      if (lower.includes('great') || lower.includes('very good')) return 4;
      return 4;
    } else if (sentiment === 'negative') {
      if (lower.includes('terrible') || lower.includes('awful')) return 1;
      if (lower.includes('poor') || lower.includes('bad')) return 2;
      return 2;
    }
    
    return 3; // Neutral
  }
  
  /**
   * Update user rating with a new value.
   */
  protected updateUserRating(newRating: number): void {
    if (!this.ratings) return;
    
    if (this.ratings.userRating === undefined) {
      this.ratings.userRating = newRating;
      this.ratings.ratingCount = 1;
    } else {
      // Calculate running average
      const totalRating = this.ratings.userRating * this.ratings.ratingCount + newRating;
      this.ratings.ratingCount++;
      this.ratings.userRating = totalRating / this.ratings.ratingCount;
    }
    
    // Update delta and trend
    this.ratings.ratingDelta = this.ratings.userRating - this.ratings.aiRating;
    
    // Simple trend calculation based on recent feedback
    const recentFeedback = this.ratings.feedbackHistory?.slice(-5) || [];
    const recentSentiments = recentFeedback.map(f => f.sentiment);
    const positiveCount = recentSentiments.filter(s => s === 'positive').length;
    const negativeCount = recentSentiments.filter(s => s === 'negative').length;
    
    if (positiveCount > negativeCount + 1) {
      this.ratings.trend = 'improving';
    } else if (negativeCount > positiveCount + 1) {
      this.ratings.trend = 'declining';
    } else {
      this.ratings.trend = 'stable';
    }
  }
  
  /**
   * Get current element status.
   */
  public getStatus(): ElementStatus {
    return this._status;
  }

  /**
   * Status property getter for convenient access.
   */
  public get status(): ElementStatus {
    return this._status;
  }

  /**
   * Default lifecycle methods - subclasses should override as needed.
   */
  public beforeActivate(): Promise<void> {
    logger.debug(`Preparing to activate ${this.type} element: ${this.metadata.name}`);
    this._status = ElementStatus.ACTIVATING;
    return Promise.resolve();
  }
  
  public activate(): Promise<void> {
    if (this._status !== ElementStatus.ACTIVE) {
      logger.info(`Activating ${this.type} element: ${this.metadata.name}`);
    }
    // Re-activations of the same element are silent — no value in logging
    this._status = ElementStatus.ACTIVE;
    return Promise.resolve();
  }
  
  public afterActivate(): Promise<void> {
    logger.debug(`Completed activation of ${this.type} element: ${this.metadata.name}`);
    return Promise.resolve();
  }
  
  public deactivate(): Promise<void> {
    logger.info(`Deactivating ${this.type} element: ${this.metadata.name}`);
    this._status = ElementStatus.DEACTIVATING;
    // Subclasses should implement cleanup logic
    this._status = ElementStatus.INACTIVE;
    return Promise.resolve();
  }
  
  /**
   * Mark element as modified.
   */
  protected markDirty(): void {
    this._isDirty = true;
    this.metadata.modified = new Date().toISOString();
  }
  
  /**
   * Check if element has unsaved changes.
   */
  public isDirty(): boolean {
    return this._isDirty;
  }
  
  /**
   * Mark element as saved.
   */
  public markClean(): void {
    this._isDirty = false;
  }
}
