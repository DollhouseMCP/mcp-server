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
import matter, { type FrontmatterOptions, type FrontmatterFile } from './frontmatter.js';
import { assertSupportedFrontmatterLanguage } from './frontmatterLanguage.js';
import { markContentRejection } from './contentRejection.js';
import { SecurityError } from '../errors/SecurityError.js';
import { ContentValidator } from './contentValidator.js';
import { SECURITY_LIMITS } from './constants.js';
import { SecurityMonitor } from './securityMonitor.js';
import { numericReadFidelitySchema } from './numericReadFidelity.js';

export interface SecureParseOptions {
  maxYamlSize?: number;
  maxContentSize?: number;
  allowedKeys?: string[];
  validateContent?: boolean;
  validateFields?: boolean; // Whether to apply field-specific validators (for persona metadata)
  /** Content context for ContentValidator — exempts legitimate patterns (e.g., <script> in templates) */
  contentContext?: 'persona' | 'skill' | 'template' | 'agent' | 'memory';
}

export interface SecureRawYamlParseOptions {
  maxSize?: number;
  schema?: 'core' | 'json' | 'failsafe';
  /** Optional reconciliation eligibility: CORE numeric scalars must be safe integers. */
  numericPolicy?: 'safe-integers' | 'read-fidelity';
  /** Strict scans scalar text; structure-only leaves element content policy to its owner. */
  contentPolicy?: 'strict' | 'structure-only';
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

export class SecureYamlParser {
  private static readonly RAW_YAML_MAX_DEPTH = 64;
  private static readonly RAW_YAML_MAX_EXPANDED_NODES = 100_000;
  private static readonly RAW_YAML_MAX_REFERENCE_REUSE = SECURITY_LIMITS.YAML_BOMB_AMPLIFICATION_THRESHOLD;
  private static readonly RAW_YAML_MAX_TEXT_EXPANSION_RATIO =
    SECURITY_LIMITS.YAML_BOMB_AMPLIFICATION_THRESHOLD + 1;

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
      throw markContentRejection(new SecurityError('Content exceeds maximum allowed size', 'medium'), 'metadata', 'content_too_large');
    }

    // 2. Extract frontmatter boundaries
    // FIX: Support both Unix (\n) and Windows (\r\n) line endings
    const frontmatterMatch = matchFrontmatterFrame(input);
    if (!frontmatterMatch) {
      // No frontmatter, return empty data
      return {
        data: {},
        content: input
      };
    }

    const yamlContent = frontmatterMatch.frontmatter;
    const markdownContent = frontmatterMatch.body;

    // 3. Validate YAML size
    if (yamlContent.length > maxYamlSize) {
      throw markContentRejection(new SecurityError('YAML frontmatter exceeds maximum allowed size', 'medium'), 'metadata', 'metadata_too_large');
    }

    // 4. Pre-parse security validation
    this.validateFrontmatterSecurity(yamlContent, opts);

    // 5. Parse with safe schema
    const data = this.loadFrontmatterYaml(yamlContent);

    this.assertBoundedRawYamlStructure(data, yamlContent.length);

    // 6. Ensure data is an object
    this.assertObjectRoot(data);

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

  private static validateFrontmatterSecurity(
    yamlContent: string,
    options: SecureParseOptions
  ): void {
    // FIX (Issue #1211): Only validate content if validateContent option is true.
    if (!options.validateContent) return;

    const structureOnly = options.contentContext === 'skill'
      || options.contentContext === 'template'
      || options.contentContext === 'agent';
    const yamlIsValid = structureOnly
      ? ContentValidator.validateYamlStructure(yamlContent, options.maxYamlSize)
      : ContentValidator.validateYamlContent(yamlContent, options.maxYamlSize);
    if (yamlIsValid) return;

    SecurityMonitor.logSecurityEvent({
      type: 'YAML_INJECTION_ATTEMPT',
      severity: 'CRITICAL',
      source: 'SecureYamlParser',
      details: 'Malicious YAML pattern detected during parsing'
    });
    throw markContentRejection(new SecurityError('Malicious YAML content detected', 'critical'), 'metadata', {sourceReason: 'malicious_yaml'});
  }

  private static loadFrontmatterYaml(yamlContent: string): unknown {
    try {
      return yaml.load(yamlContent, {
        schema: this.SAFE_SCHEMA,
        json: false,
        onWarning: warning => {
          SecurityMonitor.logSecurityEvent({
            type: 'YAML_PARSING_WARNING',
            severity: 'LOW',
            source: 'SecureYamlParser',
            details: `YAML warning: ${warning.message}`
          });
        }
      });
    } catch (error) {
      // Callback and infrastructure failures are not evidence of invalid YAML.
      if (!(error instanceof yaml.YAMLException)) throw error;
      throw markContentRejection(new SecurityError(`YAML parsing failed: ${error.message}`, 'high'));
    }
  }

  private static loadRawDocument(content: string, options: yaml.LoadOptions): unknown {
    try {
      return yaml.load(content, options);
    } catch (error) {
      if (error instanceof yaml.YAMLException) throw markContentRejection(error);
      throw error;
    }
  }

  private static assertObjectRoot(data: unknown): asserts data is Record<string, any> {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw markContentRejection(new SecurityError('YAML must contain an object at root level', 'medium'));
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
      throw markContentRejection(new SecurityError(`Invalid value for field '${key}'`, 'medium'), key, {sourceReason: 'invalid_yaml_field'});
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
          key,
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
    if (!options.validateContent) return markdownContent;

    const validation = ContentValidator.validateAndSanitize(markdownContent, {
      contentContext: options.contentContext,
    });
    if (!validation.isValid && validation.severity === 'critical') {
      throw markContentRejection(new SecurityError('Security threat detected in content', 'critical'));
    }
    return validation.sanitizedContent || markdownContent;
  }

  private static validateAndSanitizeParsedValue(
    value: unknown,
    path: string,
    contentContext: SecureParseOptions['contentContext'],
    visited: WeakSet<object>,
  ): unknown {
    if (typeof value === 'string') {
      const validation = ContentValidator.validateAndSanitize(value, { contentContext });
      if (!validation.isValid && validation.severity === 'critical') {
        throw markContentRejection(new SecurityError(`Security threat detected in field '${path}'`, 'critical'));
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
          `${path}[${index}]`,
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
        `${path}.${key}`,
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
      ? { maxSize: maxSizeOrOptions, schema: 'core' as const, contentPolicy: 'strict' as const }
      : {
          maxSize: 64 * 1024,
          schema: 'core' as const,
          contentPolicy: 'strict' as const,
          ...maxSizeOrOptions,
        };

    // Size validation
    if (yamlContent.length > options.maxSize) {
      throw markContentRejection(new SecurityError('YAML content exceeds maximum allowed size', 'medium'), 'metadata', 'content_too_large');
    }

    // Fix #908: YAML bomb detection — previously skipped, allowing bomb payloads
    // through MCP-AQL create dispatcher and web routes that use parseRawYaml().
    // Issue #2329: pass maxSize through — validateYamlContent's own default cap is
    // 64KB (frontmatter-sized), which rejected larger pure-YAML documents even
    // when the caller allowed them.
    const isValid = options.contentPolicy === 'structure-only'
      ? ContentValidator.validateYamlStructure(yamlContent, options.maxSize)
      : ContentValidator.validateYamlContent(yamlContent, options.maxSize);
    if (!isValid) {
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'CRITICAL',
        source: 'SecureYamlParser.parseRawYaml',
        details: 'Malicious YAML pattern detected in raw YAML content'
      });
      throw markContentRejection(new SecurityError('Malicious YAML content detected', 'critical'), 'metadata', {sourceReason: 'malicious_yaml'});
    }

    const numericPolicy = typeof maxSizeOrOptions === 'number' ? undefined : maxSizeOrOptions.numericPolicy;
    if (numericPolicy !== undefined &&
        (!['safe-integers', 'read-fidelity'].includes(numericPolicy) || options.schema !== 'core')) {
      throw new SecurityError('Unsupported YAML numeric policy or schema', 'YAML_NUMERIC_POLICY', 'medium');
    }
    let unqualifiedNumber = false;
    // Parse only AFTER the same size and structure/content validation above.
    const parsed = this.loadRawDocument(yamlContent, {
      schema: numericPolicy === 'read-fidelity' ? numericReadFidelitySchema() : this.rawYamlSchema(options.schema),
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
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw markContentRejection(new SecurityError('YAML content must parse to an object', 'medium'));
    }
    this.assertBoundedRawYamlStructure(parsed, yamlContent.length);
    if (options.contentContext) {
      this.validateAndSanitizeParsedValue(
        parsed,
        'frontmatter',
        options.contentContext,
        new WeakSet<object>(),
      );
    }

    return parsed as Record<string, unknown>;
  }

  private static assertBoundedRawYamlStructure(root: unknown, sourceLength: number): void {
    const referenceVisits = new WeakMap<object, number>();
    const visiting = new WeakSet<object>();
    const maxExpandedTextCharacters = Math.max(sourceLength, 1) * this.RAW_YAML_MAX_TEXT_EXPANSION_RATIO;
    let nodes = 0;
    let expandedTextCharacters = 0;

    const visit = (value: unknown, depth: number): void => {
      nodes += 1;
      if (nodes > this.RAW_YAML_MAX_EXPANDED_NODES || depth > this.RAW_YAML_MAX_DEPTH) {
        throw markContentRejection(new SecurityError('YAML structure exceeds safe complexity limits', 'high'));
      }
      if (typeof value === 'string') {
        expandedTextCharacters += value.length;
        if (expandedTextCharacters > maxExpandedTextCharacters) {
          throw markContentRejection(new SecurityError('YAML content expansion exceeds safe limits', 'high'));
        }
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const referenceVisitCount = (referenceVisits.get(value) ?? 0) + 1;
      referenceVisits.set(value, referenceVisitCount);
      if (referenceVisitCount - 1 > this.RAW_YAML_MAX_REFERENCE_REUSE) {
        throw markContentRejection(new SecurityError('YAML aliases exceed safe reuse limits', 'high'));
      }
      if (visiting.has(value)) {
        throw markContentRejection(new SecurityError('YAML aliases may not create cyclic data', 'high'));
      }
      visiting.add(value);
      for (const [key, child] of Object.entries(value)) {
        expandedTextCharacters += key.length;
        if (expandedTextCharacters > maxExpandedTextCharacters) {
          throw markContentRejection(new SecurityError('YAML content expansion exceeds safe limits', 'high'));
        }
        visit(child, depth + 1);
      }
      visiting.delete(value);
    };

    visit(root, 0);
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
