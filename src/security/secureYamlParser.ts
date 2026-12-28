import { isElementVersion } from '../utils/elementVersion.js';
/**
 * Secure YAML Parser for DollhouseMCP - For Markdown Files with YAML Frontmatter
 * 
 * IMPORTANT: This parser is specifically designed for Markdown files with YAML frontmatter
 * (the format used by personas, skills, templates, and other elements).
 * 
 * USE THIS FOR:
 * - Persona files (e.g., creative-writer.md)
 * - Skill files (e.g., code-review.md)
 * - Template files (e.g., meeting-notes.md)
 * - Any Markdown file with YAML frontmatter between --- markers
 * 
 * For bounded pure-YAML documents, use parseRawYaml() and select the schema
 * required by the data contract. Do not call js-yaml directly at input boundaries.
 * 
 * FILE FORMAT EXPECTED:
 * ```
 * ---
 * name: Element Name
 * description: Element description
 * version: 1.0.0
 * ---
 * 
 * # Markdown content here
 * The actual content/instructions go here...
 * ```
 * 
 * Provides safe YAML parsing that prevents deserialization attacks
 * by using a restricted schema and pre-validation.
 * 
 * Security: SEC-003 - YAML parsing vulnerability protection
 */

import * as yaml from 'js-yaml';
import { YamlValidation, type YamlReadMode } from './yamlValidation.js';
import matter, { type FrontmatterOptions, type FrontmatterFile } from './frontmatter.js';
import { assertSupportedFrontmatterLanguage } from './frontmatterLanguage.js';
import { loadIssue, markContentRejection, type LoadIssue } from './contentRejection.js';
import { SecurityError } from '../errors/SecurityError.js';
import { UnicodeValidator } from './validators/unicodeValidator.js';
import { ContentValidator } from './contentValidator.js';
import { SECURITY_LIMITS } from './constants.js';
import { SecurityMonitor } from './securityMonitor.js';
import { restoreStoredNumbers, numericReadFidelitySchema } from './numericReadFidelity.js';

// Retain only a closed category and a position. YAMLException.mark holds the entire document.
export class YamlSyntaxError extends SecurityError {
  constructor(message: string, readonly reason: string, readonly line?: number) {
    super(message, 'YAML_SYNTAX');
  }
}

export function yamlErrorCategory(error: yaml.YAMLException): string {
  const reason = error.reason;
  if (reason.startsWith('nesting exceeded maxDepth')) return 'maxDepth';
  if (reason.startsWith('merge keys exceeded maxTotalMergeKeys')) return 'maxTotalMergeKeys';
  if (reason.startsWith('duplicated mapping key')) return 'duplicated mapping key';
  if (reason.includes('indent')) return 'indent';
  if (reason.includes('end') || reason.includes('flow')) return 'flow';
  return 'invalid document';
}

export interface SecureParseOptions {
  /** Set by storage readers only, never inferred from validation flags. */
  storedMemory?: boolean;
  maxYamlSize?: number;
  maxContentSize?: number;
  allowedKeys?: string[];
  validateContent?: boolean;
  /** Inspect decoded identity before content sanitization folds look-alikes. */
  checkDecodedName?: (name: string) => void;
  validateFields?: boolean; // Whether to apply field-specific validators (for persona metadata)
  /** Content context for ContentValidator — exempts legitimate patterns (e.g., <script> in templates) */
  contentContext?: 'persona' | 'skill' | 'template' | 'agent' | 'memory';
}

export interface SecureRawYamlParseOptions {
  maxSize?: number;
  schema?: 'core' | 'json' | 'failsafe';
  /** Optional reconciliation eligibility: CORE numeric scalars must be safe integers. */
  numericPolicy?: 'safe-integers' | 'read-fidelity' | 'stored-memory-fidelity';
  /** Strict scans scalar text; structure-only leaves element content policy to its owner. */
  contentPolicy?: YamlReadMode;
  /** When provided, recursively validates parsed scalar values using the element's content policy. */
  contentContext?: NonNullable<SecureParseOptions['contentContext']>;
}

export interface ParsedContent {
  data: Record<string, any>;
  content: string;
  excerpt?: string;
}

/** Decide whether a document follows the frontmatter route, even if its frame is incomplete. */
export function hasFrontmatterFraming(raw: string): boolean {
  return raw.trim().startsWith('---');
}

/** Whether an untrimmed partial read can still begin the parser's strict frame. */
export function canStartFrontmatterFrame(raw: string): boolean {
  return ['---\n', '---\r\n'].some(opening => opening.startsWith(raw) || raw.startsWith(opening));
}

/** Match the parser's strict frontmatter fences without trimming the input. */
export function matchFrontmatterFrame(raw: string): { frontmatter: string; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  return match ? { frontmatter: match[1], body: raw.substring(match[0].length) } : null;
}

const DIAGNOSTIC_FIELDS = new Set(['entries', 'metadata', 'description', 'content', 'name', 'id', 'tags', 'timestamp', 'instructions']);
type DiagnosticPath = readonly (string | number)[];

export class SecureYamlParser {
  private static readonly DEFAULT_OPTIONS: SecureParseOptions = {
    maxYamlSize: SECURITY_LIMITS.MAX_YAML_LENGTH,      // 64KB for YAML
    maxContentSize: 1024 * 1024,  // 1MB for content
    validateContent: true,
    validateFields: true         // By default, apply field validators
  };

  // Allowed YAML types - using CORE_SCHEMA (safe subset with basic types like booleans and integers)
  private static readonly SAFE_SCHEMA = yaml.CORE_SCHEMA;

  // Additional validation for specific persona fields
  private static readonly FIELD_VALIDATORS: Record<string, (value: any) => boolean> = {
    name: (v) => typeof v === 'string' && v.length <= 100,
    description: (v) => typeof v === 'string',
    author: (v) => typeof v === 'string' && v.length <= 100,
    version: isElementVersion,
    category: (v) => typeof v === 'string' && v.length <= 50,
    age_rating: (v) => ['all', '13+', '18+'].includes(v),
    price: (v) => typeof v === 'string' && (v === 'free' || /^\$\d+\.\d{2}$/.test(v)),
    ai_generated: (v) => typeof v === 'boolean' || v === 'true' || v === 'false',
    generation_method: (v) => ['human', 'ChatGPT', 'Claude', 'hybrid', 'manual', 'mcp-aql'].includes(v),
    created_date: (v) => {
      if (typeof v !== 'string') return false;
      
      // More flexible date validation - accept common formats
      // ISO8601, US format, European format, simple dates
      const datePatterns = [
        /^\d{4}-\d{2}-\d{2}$/, // YYYY-MM-DD
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, // ISO8601 with time
        /^\d{1,2}\/\d{1,2}\/\d{4}$/, // MM/DD/YYYY or M/D/YYYY
        /^\d{1,2}-\d{1,2}-\d{4}$/, // MM-DD-YYYY or M-D-YYYY
        /^\d{1,2}\.\d{1,2}\.\d{4}$/, // DD.MM.YYYY (European)
        /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4}$/i // Month DD, YYYY
      ];
      
      // Check if it matches common patterns first
      const matchesPattern = datePatterns.some(pattern => pattern.test(v.trim()));
      if (!matchesPattern) {
        // Fall back to Date.parse for other formats, but be more lenient
        const parsed = Date.parse(v);
        return !Number.isNaN(parsed) && parsed > 0; // Ensure it's a valid positive timestamp
      }
      
      return true;
    },
    triggers: (v) => Array.isArray(v) && v.every(t => typeof t === 'string' && t.length <= 50),
    content_flags: (v) => Array.isArray(v) && v.every(f => typeof f === 'string' && f.length <= 50)
  };

  /**
   * Parse a Markdown file with YAML frontmatter (Securely)
   * 
   * @param input - The full content of a Markdown file with YAML frontmatter
   * @param options - Parsing options for security and validation
   * @returns ParsedContent with separated YAML data and Markdown content
   * 
   * @example
   * ```typescript
   * // For a persona file:
   * const personaFile = `---
   * name: Creative Writer
   * description: A creative writing assistant
   * ---
   * You are a creative writer...`;
   * 
   * const result = SecureYamlParser.parse(personaFile);
   * // result.data = { name: 'Creative Writer', description: '...' }
   * // result.content = 'You are a creative writer...'
   * ```
   */
  static parse(input: string, options: SecureParseOptions = {}): ParsedContent {
    const opts = { ...this.DEFAULT_OPTIONS, ...options };
    const maxContentSize = opts.maxContentSize ?? 1024 * 1024;
    const maxYamlSize = opts.maxYamlSize ?? SECURITY_LIMITS.MAX_YAML_LENGTH;

    // 1. Size validation
    if (input.length > maxContentSize) {
      throw markContentRejection(new SecurityError('Content exceeds maximum allowed size', 'medium'), 'metadata', 'content_too_large', loadIssue('content exceeds the size limit'));
    }

    // 2. Extract frontmatter boundaries
    // FIX: Support both Unix (\n) and Windows (\r\n) line endings
    const frontmatterMatch = matchFrontmatterFrame(input);
    if (!frontmatterMatch) {
      // No frontmatter, return empty data
      return {
        data: {},
        content: opts.storedMemory ? this.validateMarkdownContent(input, opts) : this.checkBody(input, opts.contentContext)
      };
    }

    const yamlContent = frontmatterMatch.frontmatter;
    const markdownContent = frontmatterMatch.body;

    // 3. Validate YAML size
    if (yamlContent.length > maxYamlSize) {
      throw markContentRejection(new SecurityError('YAML frontmatter exceeds maximum allowed size', 'medium'), 'metadata', 'metadata_too_large', loadIssue('metadata exceeds the size limit'));
    }

    const mode = this.frontmatterMode(opts);
    const data = this.checkedDocument(yamlContent, maxYamlSize, mode, {schema: this.SAFE_SCHEMA});

    // 6. Ensure data is an object
    this.assertObjectRoot(data);
    if (typeof data.name === 'string') opts.checkDecodedName?.(data.name);

    // 7. Validate allowed keys if specified
    this.assertAllowedKeys(data, opts.allowedKeys);

    // 8. Validate field types and content
    this.validateParsedFields(data, opts);

    // 9. Validate markdown content if requested
    const finalContent = this.validateMarkdownContent(markdownContent, opts);

    return {
      data,
      content: finalContent
    };
  }

  private static frontmatterMode(options: SecureParseOptions): YamlReadMode {
    if (options.storedMemory) return 'stored-memory';
    return options.validateContent === false || ['skill', 'template', 'agent'].includes(options.contentContext ?? '')
      ? 'structure-only' : 'strict';
  }

  static checkBody(content: string, context: SecureParseOptions['contentContext']): string {
    if (UnicodeValidator.hasBidiFormatting(content)) {
      throw this.yamlRefusal(loadIssue('content contains a hidden text-direction control'));
    }
    if (context === 'memory' && /[^\P{Cc}\t\r\n]|[\u2028\u2029\uFEFF]/u.test(content)) {
      throw markContentRejection(new SecurityError('Unsafe memory body', 'high'), 'content', undefined,
        loadIssue('content contains unsafe Unicode characters'));
    }
    return content;
  }

  private static yamlRefusal(issue: LoadIssue): SecurityError {
    SecurityMonitor.logSecurityEvent({
      type: 'YAML_INJECTION_ATTEMPT', severity: 'CRITICAL', source: 'SecureYamlParser', details: issue.description,
    });
    return markContentRejection(new SecurityError('Malicious YAML content detected', 'critical'), 'metadata',
      { sourceReason: 'malicious_yaml' }, issue);
  }

  private static checkedDocument(source: string, limit: number, mode: YamlReadMode, options: yaml.LoadOptions): unknown {
    const preflight = ContentValidator.yamlPreflight(source, limit, mode);
    if (preflight) throw this.yamlRefusal(preflight);
    const check = ContentValidator.yamlValidation(mode);
    let parsed: unknown;
    try {
      parsed = yaml.load(source, {
        ...options, json: false,
        onWarning: () => SecurityMonitor.logSecurityEvent({
          type: 'YAML_PARSING_WARNING', severity: 'LOW', source: 'SecureYamlParser', details: 'YAML parser warning',
        }),
        listener(event, state) {
          if (event === 'close') check.observe(state);
          options.listener?.call(state, event, state);
        },
      });
    } catch (error) {
      if (!(error instanceof yaml.YAMLException)) throw error;
      // Neither YAMLException nor its mark may cross this boundary. Both retain source bytes.
      throw this.syntaxFailure(error, source, mode);
    }
    try {
      const issue = check.check(parsed, source.length) ?? ContentValidator.yamlSourceIssue(source, mode);
      if (issue) throw this.yamlRefusal(issue);
    } catch (error) {
      if (error instanceof SecurityError && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        throw this.mappingFailure(error, check.rejectedPath);
      }
      throw error;
    }
    return parsed;
  }

  private static syntaxFailure(error: yaml.YAMLException, source: string, mode: YamlReadMode): Error {
    const category = yamlErrorCategory(error);
    const issue = ContentValidator.yamlSourceIssue(source, mode);
    let reason = mode === 'stored-memory' ? 'content is not valid memory YAML' : 'content is not valid YAML';
    if (source.includes('\0')) reason = 'content contains a non-printable control character';
    const failure = issue ? this.yamlRefusal(issue) : markContentRejection(
      new YamlSyntaxError('YAML parsing failed: ' + reason, category, error.mark?.line), 'metadata', undefined, loadIssue(reason));
    return category === 'maxDepth' ? this.mappingFailure(failure) : failure;
  }

  /** SerializationService's unframed mapping contract, including its original schema and key rules. */
  static parseMapping(source: string, limit: number, schema: 'core' | 'json' | 'failsafe' | 'default', mode: YamlReadMode): Record<string, unknown> {
    if (source.length > limit) throw markContentRejection(new SecurityError('YAML content exceeds maximum allowed size'),
      'metadata', 'content_too_large', loadIssue('content exceeds the size limit'));
    if (mode === 'stored-memory') return this.parseRawYaml(source, {maxSize: limit, schema: 'json', contentPolicy: mode});
    const data = this.checkedDocument(source, limit, mode, {
      schema: schema === 'default' ? yaml.DEFAULT_SCHEMA : this.rawYamlSchema(schema),
    });
    this.assertObjectRoot(data);
    this.checkMappingKeys(data);
    return data;
  }

  static checkMappingKeys(parsed: object): void {
    if (Object.keys(parsed).some(key => key.includes('[object Object]') || key.includes('function'))) {
      throw markContentRejection(new SecurityError('Invalid YAML structure detected', 'medium'), 'metadata',
        undefined, loadIssue('metadata contains an invalid mapping key'));
    }
  }

  private static assertObjectRoot(data: unknown, message = 'YAML must contain an object at root level'): asserts data is Record<string, any> {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw markContentRejection(new SecurityError(message, 'medium'), 'metadata', undefined, loadIssue('metadata must be a YAML mapping'));
    }
  }

  private static assertAllowedKeys(
    data: Record<string, any>,
    allowedKeys?: string[]
  ): void {
    if (!allowedKeys) return;

    const invalidKeys = Object.keys(data).filter(key => !allowedKeys.includes(key));
    if (invalidKeys.length > 0) {
      throw markContentRejection(new SecurityError(`Invalid YAML keys detected: ${invalidKeys.join(', ')}`, 'medium'));
    }
  }

  /**
   * Apply the field validators every default-option read applies, so a writer can refuse metadata
   * its own reader would reject instead of persisting a definition that can never load again.
   */
  static assertFieldValues(data: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(data)) this.assertFieldValue(key, value);
  }

  private static assertFieldValue(key: string, value: unknown): void {
    const fieldValidator = Object.hasOwn(this.FIELD_VALIDATORS, key) ? this.FIELD_VALIDATORS[key] : undefined;
    if (typeof fieldValidator === 'function' && !fieldValidator(value)) {
      throw markContentRejection(new SecurityError(`Invalid value for field '${key}'`, 'medium'), key, {sourceReason: 'invalid_yaml_field'}, loadIssue(key + ' has an invalid field value'));
    }
  }

  private static validateParsedFields(
    data: Record<string, any>,
    options: SecureParseOptions
  ): void {
    const visitedValues = new WeakSet<object>();
    for (const [key, value] of Object.entries(data)) {
      if (options.validateFields) this.assertFieldValue(key, value);

      if (options.validateContent) {
        data[key] = this.validateAndSanitizeParsedValue(
          value,
          [key],
          options.contentContext,
          visitedValues,
        );
      }
    }
  }

  private static validateMarkdownContent(
    markdownContent: string,
    options: SecureParseOptions
  ): string {
    markdownContent = options.storedMemory ? UnicodeValidator.normalizeProse(markdownContent) : this.checkBody(markdownContent, options.contentContext);
    if (!options.validateContent) return markdownContent;

    const validation = ContentValidator.validateProse(markdownContent, {
      contentContext: options.contentContext,
    });
    if (!validation.isValid && validation.severity === 'critical') {
      throw markContentRejection(new SecurityError('Security threat detected in content', 'critical'), 'content', undefined, loadIssue('content contains a blocked pattern'));
    }
    return validation.sanitizedContent ?? markdownContent;
  }

  private static validateAndSanitizeParsedValue(
    value: unknown,
    path: DiagnosticPath,
    contentContext: SecureParseOptions['contentContext'],
    visited: WeakSet<object>,
  ): unknown {
    if (typeof value === 'string') {
      const validation = ContentValidator.validateProse(value, { contentContext });
      if (!validation.isValid && validation.severity === 'critical') {
        const field = YamlValidation.displayPath(path);
        throw markContentRejection(new SecurityError("Security threat detected in field '" + field + "'", 'critical'),
          'metadata', undefined, loadIssue(field + ' contains a blocked pattern'));
      }
      return validation.sanitizedContent ?? value;
    }

    if (typeof value !== 'object' || value === null || visited.has(value)) {
      return value;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        value[index] = this.validateAndSanitizeParsedValue(
          value[index],
          [...path, index],
          contentContext,
          visited,
        );
      }
      return value;
    }

    const record = value as Record<string, unknown>;
    for (const [key, child] of Object.entries(record)) {
      record[key] = this.validateAndSanitizeParsedValue(
        child,
        [...path, key],
        contentContext,
        visited,
      );
    }
    return record;
  }

  /**
   * Create a secure gray-matter compatible parser
   */
  static createSecureMatterParser() {
    return {
      parse: (input: string) => {
        const result = this.parse(input);
        return {
          data: result.data,
          content: result.content,
          excerpt: result.excerpt,
          orig: input
        };
      },
      stringify: (content: string, data: any) => {
        // Validate data before stringifying
        const validation = ContentValidator.validateMetadata(data);
        if (!validation.isValid) {
          throw new SecurityError('Cannot stringify content with security threats', 'high');
        }

        // Use safe YAML dump
        const yamlStr = yaml.dump(data, {
          schema: this.SAFE_SCHEMA,
          skipInvalid: true,
          noRefs: true,
          noCompatMode: true
        });

        return `---\n${yamlStr}---\n${content}`;
      }
    };
  }

  /**
   * Safe wrapper for gray-matter with security validations
   */
  static safeMatter(input: string, options?: FrontmatterOptions, secureOptions?: SecureParseOptions): FrontmatterFile {
    // Language selection happens before a YAML engine is invoked, including option aliases.
    assertSupportedFrontmatterLanguage(input, options);
    // First, use our secure parser (for validation)
    this.parse(input, secureOptions);

    // Then unwrap frontmatter with the wrapper-owned safe engines
    return matter(input, {
      ...options,
      // Engine ownership belongs to this secure wrapper, including alias lookups.
      parsers: undefined,
      engines: {
        json: {
          parse: JSON.parse,
          stringify: (obj: any) => JSON.stringify(obj, null, 2)
        },
        yaml: {
          parse: (str: string) => {
            // Use our secure YAML parsing
            const parsed = yaml.load(str, {
              schema: this.SAFE_SCHEMA,
              json: false
            });
            // Ensure it's an object
            if (typeof parsed !== 'object' || parsed === null) {
              return {};
            }
            return parsed;
          },
          stringify: (obj: any) => {
            return yaml.dump(obj, {
              schema: this.SAFE_SCHEMA,
              skipInvalid: true,
              noRefs: true
            });
          }
        }
      }
    });
  }

  /**
   * Parse raw YAML content safely (not frontmatter, just plain YAML)
   *
   * USE THIS FOR:
   * - Export package data fields
   * - Configuration snippets
   * - Any pure YAML string that needs parsing
   *
   * This uses CORE_SCHEMA which only allows safe basic types:
   * - strings, numbers, booleans, null
   * - arrays and objects
   * - NO custom types, functions, or code execution
   *
   * @param yamlContent - Raw YAML string to parse
   * @param maxSize - Maximum allowed size (default 64KB)
   * @returns Parsed object
   * @throws SecurityError if content is too large or contains threats
   */
  static parseRawYaml(
    yamlContent: string,
    maxSizeOrOptions: number | SecureRawYamlParseOptions = 64 * 1024,
  ): Record<string, unknown> {
    const options = typeof maxSizeOrOptions === 'number'
      ? { maxSize: maxSizeOrOptions, schema: 'core' as const, contentPolicy: 'strict' as const, numericPolicy: undefined, contentContext: undefined }
      : {
          maxSize: 64 * 1024,
          schema: 'core' as const,
          contentPolicy: 'strict' as const,
          ...maxSizeOrOptions,
        };

    // Size validation
    if (yamlContent.length > options.maxSize) {
      throw this.mappingFailure(markContentRejection(new SecurityError('YAML content exceeds maximum allowed size', 'medium'),
        'metadata', 'content_too_large', loadIssue('content exceeds the size limit')));
    }

    const numericPolicy = options.numericPolicy;
    if (numericPolicy !== undefined &&
        (!['safe-integers', 'read-fidelity', 'stored-memory-fidelity'].includes(numericPolicy) || options.schema !== 'core')) {
      throw new SecurityError('Unsupported YAML numeric policy or schema', 'YAML_NUMERIC_POLICY', 'medium');
    }
    const legacy = numericPolicy === 'stored-memory-fidelity' ? new Map<object, number>() : undefined;
    let unqualifiedNumber = false;
    const parsed = this.checkedDocument(yamlContent, options.maxSize, options.contentPolicy, {
      schema: numericPolicy === 'read-fidelity' || legacy ? numericReadFidelitySchema(legacy) : this.rawYamlSchema(options.schema),
      json: false,
      listener: numericPolicy === 'safe-integers' ? (event, node) => {
        if (event !== 'close') return;
        // Resolved tag exists in pinned js-yaml; its State type omits it.
        // Numeric values fail closed if that runtime field is absent.
        const tag = (node as yaml.State & { tag?: unknown }).tag;
        if (tag === 'tag:yaml.org,2002:float' || typeof node.result === 'number' &&
          (tag !== 'tag:yaml.org,2002:int' || !Number.isSafeInteger(node.result))) unqualifiedNumber = true;
      } : undefined,
    });
    if (unqualifiedNumber) throw markContentRejection(new SecurityError('YAML numeric scalar must be a safe integer', 'YAML_NUMERIC_PRECISION', 'medium'));

    // Ensure result is an object
    this.assertObjectRoot(parsed, 'YAML content must parse to an object');
    if (legacy?.size) restoreStoredNumbers(parsed, legacy);
    if (options.contentPolicy === 'stored-memory') this.checkStoredMemoryFields(parsed);
    if (options.contentContext) {
      this.validateAndSanitizeParsedValue(
        parsed,
        ['frontmatter'],
        options.contentContext,
        new WeakSet<object>(),
      );
    }

    return parsed as Record<string, unknown>;
  }

  private static checkStoredMemoryFields(parsed: Record<string, unknown>): void {
    this.checkMappingKeys(parsed);
    const fields = (parsed.metadata ?? parsed) as Record<string, unknown>;
    for (const key of ['name', 'description']) {
      // Preserve defaults for absent values and the loader's string length policy.
      if (fields[key] && typeof fields[key] !== 'string') this.assertFieldValue(key, fields[key]);
    }
  }

  private static readonly refusedMappings = new WeakMap<Error, {path: string; entry: boolean}>();

  static rejectedMappingPath(error: unknown): {path: string; entry: boolean} | undefined {
    return error instanceof Error ? this.refusedMappings.get(error) : undefined;
  }

  private static mappingFailure(error: Error, segments: DiagnosticPath = []): Error {
    let path = 'content';
    for (const key of segments) {
      if (typeof key === 'string' && !DIAGNOSTIC_FIELDS.has(key)) break;
      path += typeof key === 'number' ? '[' + key + ']' : '.' + key;
    }
    this.refusedMappings.set(error, {path, entry: segments[0] === 'entries' && typeof segments[1] === 'number'});
    return error;
  }

  static assertBoundedRawYamlStructure(root: unknown, sourceLength: number): void {
    YamlValidation.assertBoundedRawYamlStructure(root, sourceLength);
  }

  private static rawYamlSchema(schema: SecureRawYamlParseOptions['schema']): yaml.Schema {
    switch (schema) {
      case 'failsafe':
        return yaml.FAILSAFE_SCHEMA;
      case 'json':
        return yaml.JSON_SCHEMA;
      case 'core':
      case undefined:
        return this.SAFE_SCHEMA;
    }
  }
}
