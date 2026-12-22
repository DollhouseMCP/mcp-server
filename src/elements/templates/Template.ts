/**
 * Template element class implementing IElement interface.
 * Represents reusable content structures with variable substitution and dynamic content.
 * 
 * SECURITY FIXES IMPLEMENTED (Following PR #319 patterns):
 * 1. CRITICAL: Template injection prevention - no eval() or Function() constructor
 * 2. CRITICAL: Path traversal prevention for template includes
 * 3. HIGH: Input validation and sanitization for all template variables
 * 4. MEDIUM: Memory limits to prevent resource exhaustion (100KB templates, 100 variables)
 * 5. MEDIUM: Audit logging for all security operations via SecurityMonitor
 * 6. MEDIUM: Unicode normalization to prevent homograph attacks
 */

import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { BaseElement, normalizeVersion } from '../BaseElement.js';
import { IElement, IElementMetadata, ElementValidationResult, ValidationError, ValidationWarning } from '../../types/elements/index.js';
import { ElementType } from '../../portfolio/types.js';
import { logger } from '../../utils/logger.js';
import { ErrorHandler, ErrorCategory } from '../../utils/ErrorHandler.js';
import { ValidationErrorCodes } from '../../utils/errorCodes.js';
import { sanitizeInput } from '../../security/InputValidator.js';
import { sanitizeProseContent } from '../../security/proseContent.js';
import { inspectTemplate } from './templateLints.js';
import { safeSetProperty } from '../../utils/securityUtils.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { ContentValidator } from '../../security/contentValidator.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import * as path from 'node:path';
import { MetadataService } from '../../services/MetadataService.js';

const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\}\}/g;

// Markdown can embed active HTML. Encode scriptable tags and tags with
// attributes while preserving ordinary comparisons such as A<B>C&D.
const ACTIVE_MARKUP = /<[a-z][\w-]*[\s/]|<\/?(?:script|style|iframe|object|embed)\b/i;

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// JSDOM types expose only the base node location, omitting attribute spans.
interface ElementLocation {
  attrs?: Record<string, { startOffset: number; endOffset: number }>;
}

function isQuotedAttribute(source: string, location: ElementLocation | null | undefined, name: string): boolean {
  const range = location?.attrs?.[name];
  if (!range) return false;
  const attribute = source.slice(range.startOffset, range.endOffset);
  const value = attribute.slice(attribute.indexOf('=') + 1).trimStart();
  return value.startsWith('"') || value.startsWith("'");
}

function rejectUnsafeHtmlContext(): never {
  throw ErrorHandler.createError('Unsafe HTML substitution context', ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_INPUT);
}

function validateHtmlElement(
  element: Element,
  source: string,
  location: ElementLocation | undefined,
  values: ReadonlyMap<string, string>,
  policy: ReturnType<typeof DOMPurify>
): void {
  // Attributed script/style tags are ordinary markup to parseSections().
  // HTML entity escaping is not JavaScript or CSS encoding.
  const executable = element.localName === 'script' || element.localName === 'style';
  if (executable && element.textContent?.search(VARIABLE_PATTERN) !== -1) rejectUnsafeHtmlContext();

  for (const { name, value } of element.attributes) {
    if (name.includes('{{')) rejectUnsafeHtmlContext();
    if (!value.includes('{{')) continue;
    if (executable || !isQuotedAttribute(source, location, name)) rejectUnsafeHtmlContext();
    const complete = value.replaceAll(VARIABLE_PATTERN, (_, key: string) => values.get(key) ?? '');
    if (!policy.isValidAttribute(element.localName, name, complete)) rejectUnsafeHtmlContext();
  }
}

/**
 * Parse only the size-bounded author source, without executing scripts. Text
 * escaping cannot protect unquoted attributes or block an executable URL.
 * Check the complete decoded value, including literal prefixes and other tokens.
 */
function validateHtmlContext(source: string, values: ReadonlyMap<string, string>): void {
  if (!source.includes('<') || values.size === 0) return;
  if (/<\/?[\w:-]*\{\{/.test(source)) rejectUnsafeHtmlContext();
  const dom = new JSDOM(source, { includeNodeLocations: true });
  try {
    const policy = DOMPurify(dom.window);
    const roots: ParentNode[] = [dom.window.document];
    for (const root of roots) {
      for (const element of root.querySelectorAll('*')) {
        if (element instanceof dom.window.HTMLTemplateElement) roots.push(element.content);
        const location = dom.nodeLocation(element) as ElementLocation | undefined;
        validateHtmlElement(element, source, location, values, policy);
      }
    }
  } finally {
    dom.window.close();
  }
}

interface Substitution {
  start: number;
  end: number;
}

// A closing angle bracket inside a quoted attribute is part of its value.
// Scan once, including malformed fragments that run to the end of the text.
function markupEnd(content: string, start: number): number {
  let quote = '';
  for (let index = start + 1; index < content.length; index++) {
    const character = content[index];
    if (quote) {
      if (character === quote) quote = '';
    } else if (character === '>') {
      return index + 1;
    } else if (character === '"' || character === "'") {
      quote = character;
    }
  }
  return content.length;
}

/**
 * Inspect the assembled Markdown so a tag split across placeholders or
 * literal text cannot bypass escaping. Both spans and matches are ordered,
 * so each substitution is visited at most once. Leave author-only tags alone.
 */
function escapeMarkdownMarkup(content: string, substitutions: Substitution[]): string {
  let next = 0;
  let copied = 0;
  let result = '';
  let start = content.indexOf('<');
  while (start !== -1) {
    const end = markupEnd(content, start);
    while (next < substitutions.length && substitutions[next].end <= start) next++;
    const span = substitutions[next];
    if (!span) break;
    const fragment = content.slice(start, end);
    if (span.start < end && ACTIVE_MARKUP.test(fragment)) {
      result += content.slice(copied, start) + escapeHtml(fragment);
      copied = end;
    }
    start = content.indexOf('<', end);
  }
  return result + content.slice(copied);
}

// Extend IElementMetadata with template-specific fields
export interface TemplateMetadata extends IElementMetadata {
  type?: ElementType.TEMPLATE;             // Template type constraint for type safety
  category?: string;              // Template category (documents, emails, code, etc.)
  output_format?: string;         // Output format (markdown, html, json, yaml, etc.)
  variables?: TemplateVariable[]; // Variable definitions
  includes?: string[];            // Other templates to include
  tags?: string[];               // Searchable tags
  usage_count?: number;          // Track popularity
  last_used?: string;            // ISO date string
  examples?: TemplateExample[];   // Usage examples

  /**
   * Action verbs that trigger this template (e.g., "create", "generate", "draft")
   * Used by Enhanced Capability Index for intelligent template suggestions
   * @since v1.9.10
   */
  triggers?: string[];
}

export interface TemplateVariable {
  name: string;                   // Variable name (e.g., "project_name")
  type: 'string' | 'number' | 'boolean' | 'date' | 'array' | 'object';
  description?: string;           // Help text for the variable
  required?: boolean;             // Is this variable required?
  default?: unknown;              // Default value if not provided (type-safe)
  validation?: string;            // Regex pattern for validation (string type only)
  options?: string[];             // For enum-like strings
  format?: string;                // Date format string (date type only)
}

export interface TemplateExample {
  title: string;
  description?: string;
  variables: Record<string, unknown>;
  output?: string;
}

/** Parsed result of a section-format template (issue #705). */
export interface TemplateSections {
  /** True when the content contains at least one bare section tag. */
  isSectionMode: boolean;
  /** Content of the <template> block — the only section that receives variable substitution. */
  templateSection: string;
  /** Raw content of the <style> block — passed through without variable substitution. */
  styleSection: string;
  /** Raw content of the <script> block — passed through without variable substitution. */
  scriptSection: string;
}

export class Template extends BaseElement implements IElement {
  protected override definitionTextFields(): Record<string, unknown> {
    return this.instructions ? { instructions: this.instructions } : {};
  }

  public declare metadata: TemplateMetadata;
  // instructions and content inherited from BaseElement (v2.0 dual-field architecture)
  private compiledTemplate?: CompiledTemplate;
  // Issue #705: Cache parsed sections to avoid re-running regex on every render/validate
  private parsedSections?: TemplateSections;

  public override get content(): string {
    return this._content;
  }

  public override set content(value: string) {
    this._content = value;
    this.compiledTemplate = undefined;
    this.parsedSections = undefined;
  }
  
  // SECURITY FIX #4: Memory management constants
  // Prevents unbounded template size and variable count that could exhaust memory
  private readonly MAX_TEMPLATE_SIZE = 100 * 1024; // 100KB max template size
  private static readonly MAX_VARIABLE_COUNT = 100; // Max variables per template
  private readonly MAX_INCLUDE_DEPTH = 5;          // Prevent infinite include loops
  private readonly MAX_STRING_LENGTH = 10000;      // Max length for string variables

  constructor(metadata: Partial<TemplateMetadata>, givenContent: string | undefined, metadataService: MetadataService) {
    const content = givenContent ?? '';
    // SECURITY FIX #3 & #6: Validate and sanitize ALL metadata fields
    // Unicode normalization prevents homograph attacks
    // Input sanitization prevents XSS and injection attacks
    const sanitizedMetadata = {
      ...metadata,
      name: metadata.name ? sanitizeInput(UnicodeValidator.normalize(metadata.name).normalizedContent, 100) : undefined,
      description: metadata.description ? sanitizeInput(UnicodeValidator.normalize(metadata.description).normalizedContent, SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH) : undefined,
      category: metadata.category ? sanitizeInput(UnicodeValidator.normalize(metadata.category).normalizedContent, 50) : undefined,
      output_format: metadata.output_format ? sanitizeInput(metadata.output_format, 20) : undefined
    };

    super(ElementType.TEMPLATE, sanitizedMetadata, metadataService);
    
    // SECURITY FIX #4: Enforce template size limit
    if (content.length > this.MAX_TEMPLATE_SIZE) {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_SIZE_EXCEEDED',
        severity: 'HIGH',
        source: 'Template.constructor',
        details: `Template size ${content.length} exceeds maximum ${this.MAX_TEMPLATE_SIZE}`
      });
      throw ErrorHandler.createError(`Template content exceeds maximum size of ${this.MAX_TEMPLATE_SIZE} bytes`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.TEMPLATE_TOO_LARGE);
    }
    
    // SECURITY FIX #3: Sanitize template content
    // ContentValidator with contentContext: 'template' allows code patterns (eval, exec, etc.)
    // while still catching prompt injection, credentials, and path traversal.
    const contentValidation = ContentValidator.validateAndSanitize(content, {
      maxLength: this.MAX_TEMPLATE_SIZE,
      contentContext: 'template',
    });
    this.content = contentValidation.sanitizedContent || UnicodeValidator.normalize(content).normalizedContent;
    
    // Ensure template-specific metadata
    this.metadata = {
      ...this.metadata,
      category: sanitizedMetadata.category || 'general',
      output_format: sanitizedMetadata.output_format || 'markdown',
      variables: metadata.variables || [],
      includes: metadata.includes || [],
      tags: metadata.tags || [],
      usage_count: metadata.usage_count || 0,
      examples: metadata.examples || []
    };

    // SECURITY FIX #3 & #4: Validate variables
    if (this.metadata.variables) {
      if (this.metadata.variables.length > Template.MAX_VARIABLE_COUNT) {
        throw ErrorHandler.createError(`Variable count ${this.metadata.variables.length} exceeds maximum ${Template.MAX_VARIABLE_COUNT}`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.TOO_MANY_VARIABLES);
      }
      
      this.metadata.variables = this.metadata.variables.map(variable => ({
        ...variable,
        name: sanitizeInput(UnicodeValidator.normalize(variable.name).normalizedContent, 50),
        description: variable.description
          ? sanitizeInput(UnicodeValidator.normalize(variable.description).normalizedContent, SECURITY_LIMITS.MAX_DOCUMENTATION_FIELD_LENGTH)
          : undefined,
        validation: variable.validation ? sanitizeInput(variable.validation, 200) : undefined
      }));
    }

    if (this.metadata.examples) {
      this.metadata.examples = this.metadata.examples.map(example => ({
        ...example,
        title: sanitizeInput(UnicodeValidator.normalize(example.title).normalizedContent, 100),
        description: example.description
          ? sanitizeInput(UnicodeValidator.normalize(example.description).normalizedContent, SECURITY_LIMITS.MAX_DOCUMENTATION_FIELD_LENGTH)
          : undefined,
        output: example.output ? sanitizeInput(example.output, 5000) : undefined
      }));
    }

    // SECURITY FIX #2: Validate include paths
    if (this.metadata.includes) {
      this.metadata.includes = this.metadata.includes.map(includePath => {
        const normalizedPath = this.normalizeIncludePath(includePath);
        if (normalizedPath === null) {
          const sanitizedPath = sanitizeInput(includePath, 200);
          SecurityMonitor.logSecurityEvent({
            type: 'PATH_TRAVERSAL_ATTEMPT',
            severity: 'CRITICAL',
            source: 'Template.constructor',
            details: `Invalid include path: ${sanitizedPath}`
          });
          throw ErrorHandler.createError(`Invalid include path: ${sanitizedPath}`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_INCLUDE_PATH);
        }
        return normalizedPath;
      });
    }
  }

  /**
   * Validate include paths to prevent directory traversal
   * SECURITY FIX #2: Prevents accessing files outside template directory
   */
  private normalizeIncludePath(includePath: string): string | null {
    const trimmedPath = includePath.trim();
    if (trimmedPath.length === 0 || trimmedPath.length > 200) {
      return null;
    }

    const portablePath = trimmedPath.replaceAll('\\', '/');
    const normalized = path.posix.normalize(portablePath);

    // Reject traversal-shaped input before and after normalization so callers
    // do not store paths that only pass because they collapse to a safe target.
    if (
      trimmedPath.includes('..') ||
      portablePath.includes('~') ||
      normalized.includes('..') ||
      normalized.includes('~') ||
      path.posix.isAbsolute(portablePath) ||
      path.win32.isAbsolute(trimmedPath) ||
      path.posix.isAbsolute(normalized) ||
      path.win32.isAbsolute(normalized)
    ) {
      return null;
    }

    // Store include paths with POSIX separators so metadata is stable across OSes.
    // FIX: Remove unnecessary escape for / (SonarCloud S6535)
    const validPathPattern = /^[a-zA-Z0-9\-_/]+\.md$/;
    return validPathPattern.test(normalized) ? normalized : null;
  }

  /**
   * Compile the template for efficient rendering
   * SECURITY FIX #1: Safe template compilation without eval() or Function()
   * Uses regex-based token replacement instead of dynamic code execution
   */
  /**
   * Parse section-mode content into named sections.
   *
   * Section mode is active when the content contains any <template>, <style>, or
   * <script> block. In section mode only the <template> section is processed by the
   * variable substitution engine; <style> and <script> are raw passthrough so that
   * CSS/JS `}}` characters never trigger unmatched-token errors.
   *
   * @see Issue #705 — structured section support for page templates
   */
  static parseSections(content: string): TemplateSections {
    // Matches bare section tags: <template>, <style>, <script> (no attributes).
    // Tags with attributes (e.g. <template id="x">) are treated as plain HTML,
    // not section markers — this is intentional for forward compatibility.
    const pattern = /<(template|style|script)>([\s\S]*?)<\/\1>/gi;
    const sections: Record<string, string> = {};
    let found = false;
    let match;

    while ((match = pattern.exec(content)) !== null) {
      found = true;
      sections[match[1].toLowerCase()] = match[2];
    }

    // Issue #705 forward-compat: warn when a bare <template> tag appears inside
    // the <template> section — nested section markers aren't supported yet and
    // the lazy regex would silently produce incorrect results.
    const templateSection = sections['template'] ?? '';
    if (found && templateSection && /<template>/i.test(templateSection)) {
      logger.warn(
        'Template section contains a nested bare <template> tag. ' +
        'Nested section markers are not supported — only the outermost ' +
        '<template>...</template> block is rendered. ' +
        'Use <template id="..."> (with an attribute) for inner HTML template elements.'
      );
    }

    return {
      isSectionMode: found,
      templateSection,
      styleSection: sections['style'] ?? '',
      scriptSection: sections['script'] ?? '',
    };
  }

  /**
   * Return the parsed sections for this template's content.
   * Result is cached per-instance and cleared whenever content changes.
   * Used by TemplateRenderer to serve section-specific render results.
   */
  getSections(): TemplateSections {
    this.parsedSections ??= Template.parseSections(this.content);
    return this.parsedSections;
  }

  /**
   * Scan `content` for `{{placeholder}}` patterns and return a merged variable
   * list. Existing entries are preserved unchanged (user-set descriptions,
   * types, required flags, etc.); new placeholders are added with defaults:
   * `type: 'string'`, `required: false`. (#1896)
   *
   * Respects section mode — only the `<template>` section is scanned,
   * matching the substitution engine's scope.
   *
   * **Performance:** Single-pass regex scan — O(n) in content length.
   * Called by `TemplateManager.save()` on every create/edit, so content
   * is already validated and size-bounded (≤ 100 KB) before reaching here.
   *
   * @param content - Raw template content (may include section tags)
   * @param existingVariables - Already-declared variables; never overwritten
   * @returns Merged variable list: existing entries first, new entries appended
   *
   * @example
   * // New template — empty schema gets fully populated
   * deriveVariablesFromContent('Hello {{name}}, score: {{score}}')
   * // → [{ name: 'name', type: 'string', required: false },
   * //    { name: 'score', type: 'string', required: false }]
   *
   * @example
   * // Existing entry preserved; only the missing placeholder is added
   * deriveVariablesFromContent('{{name}} earns {{points}}', [
   *   { name: 'name', type: 'string', required: true, description: 'Display name' }
   * ])
   * // → [{ name: 'name', type: 'string', required: true, description: 'Display name' },
   * //    { name: 'points', type: 'string', required: false }]
   */
  static deriveVariablesFromContent(
    content: string,
    existingVariables: TemplateVariable[] = []
  ): TemplateVariable[] {
    const { isSectionMode, templateSection } = Template.parseSections(content);
    const scanContent = isSectionMode ? templateSection : content;

    const pattern = /\{\{\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\}\}/g;
    const seen = new Set<string>();
    let match;
    while ((match = pattern.exec(scanContent)) !== null) {
      seen.add(match[1]);
    }

    const existingNames = new Set(existingVariables.map(v => v.name));
    const result: TemplateVariable[] = [...existingVariables];

    for (const name of seen) {
      if (!existingNames.has(name)) {
        result.push({ name, type: 'string', required: false });
      }
    }

    // Enforce the same MAX_VARIABLE_COUNT limit as the constructor.
    // When auto-derive would exceed the cap, truncate and surface a structured
    // error so the calling LLM knows to split the content across templates.
    if (result.length > Template.MAX_VARIABLE_COUNT) {
      const overflow = result.splice(Template.MAX_VARIABLE_COUNT);
      const overflowNames = overflow.map(v => v.name).join(', ');
      throw ErrorHandler.createError(
        `Auto-derive reached the ${Template.MAX_VARIABLE_COUNT}-variable limit. ` +
        `${overflow.length} placeholder(s) were not registered: ${overflowNames}. ` +
        `Split this content across multiple templates and combine them in an ensemble.`,
        ErrorCategory.VALIDATION_ERROR,
        ValidationErrorCodes.TOO_MANY_VARIABLES
      );
    }

    return result;
  }

  private compile(): CompiledTemplate {
    if (this.compiledTemplate) {
      return this.compiledTemplate;
    }

    // Issue #705: In section mode, only compile the <template> section.
    // Tokens in <style> and <script> are never substituted.
    // getSections() returns the cached result — no repeated regex execution.
    const { isSectionMode, templateSection } = this.getSections();
    const compileContent = isSectionMode ? templateSection : this.content;

    // Extract all variable tokens from the template
    // FIX: Use \w shorthand instead of [a-zA-Z0-9_] (SonarCloud S6353)
    const tokens: TemplateToken[] = [];
    for (const match of compileContent.matchAll(VARIABLE_PATTERN)) {
      tokens.push({
        token: match[0],
        variable: match[1],
        position: match.index
      });
    }

    this.compiledTemplate = {
      content: compileContent,
      tokens,
      variables: this.metadata.variables || []
    };

    return this.compiledTemplate;
  }

  /**
   * Render the template with provided variables
   * SECURITY FIX #1: Safe rendering without code execution
   * SECURITY FIX #3: All variables are validated and sanitized
   * TYPE SAFETY: Strong typing for variables with runtime validation
   */
  render<T extends Record<string, unknown>>(
    variables: T = {} as T, 
    includeDepth: number = 0
  ): Promise<string> {
    // Rendering itself is synchronous; a refusal is returned as a rejected promise, as before.
    try {
      return Promise.resolve(this.renderNow(variables, includeDepth));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private renderNow(variables: Record<string, unknown>, includeDepth: number): string {
    // SECURITY FIX #4: Prevent infinite include loops
    if (includeDepth > this.MAX_INCLUDE_DEPTH) {
      SecurityMonitor.logSecurityEvent({
        type: 'INCLUDE_DEPTH_EXCEEDED',
        severity: 'HIGH',
        source: 'Template.render',
        details: `Include depth ${includeDepth} exceeds maximum ${this.MAX_INCLUDE_DEPTH}`
      });
      throw ErrorHandler.createError('Maximum template include depth exceeded', ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.MAX_INCLUDE_DEPTH);
    }

    // Compile the template
    const compiled = this.compile();
    
    // Validate and sanitize all provided variables
    const sanitizedVariables = this.validateAndSanitizeVariables(variables);
    
    let rendered = this.substitute(compiled, sanitizedVariables);

    // Process includes if any
    if (this.metadata.includes && this.metadata.includes.length > 0) {
      rendered = this.processIncludes(rendered, includeDepth);
    }
    
    // Update usage statistics
    // NOTE: These updates are not atomic and may have race conditions under concurrent access
    // This is acceptable for usage statistics which don't require perfect accuracy
    // For production systems requiring atomic counters, consider using a database or atomic operations
    this.metadata.usage_count = (this.metadata.usage_count || 0) + 1;
    this.metadata.last_used = new Date().toISOString();
    
    // SECURITY FIX #5: Log template usage for audit trail
    SecurityMonitor.logSecurityEvent({
      type: 'TEMPLATE_RENDERED',
      severity: 'LOW',
      source: 'Template.render',
      details: `Template ${this.metadata.name} rendered with ${Object.keys(sanitizedVariables).length} variables`
    });
    
    return rendered;
  }

  /** Append tokens in source order, without ever reinterpreting inserted text. */
  private substitute(compiled: CompiledTemplate, variables: Record<string, unknown>): string {
    // Section templates contain HTML even when output_format is omitted.
    const format = this.metadata.output_format?.toLowerCase();
    const html = format === 'html' || this.getSections().isSectionMode;
    // Raw script/style bodies in Markdown have the same execution context as
    // HTML, even when neither tag overlaps a placeholder.
    const embeddedCode = format === 'markdown' && /<(?:script|style)\b/i.test(compiled.content);
    const substitutions: Substitution[] = [];
    const attributeValues = new Map<string, string>();
    let rendered = '';
    let offset = 0;

    for (const { position, variable, token } of compiled.tokens) {
      rendered += compiled.content.slice(offset, position);
      const start = rendered.length;
      const formatted = this.formatValue(this.resolveVariable(variable, variables));
      // HTML encoding comes after validation and formatting, including JSON quotes.
      if (html || embeddedCode) attributeValues.set(variable, formatted);
      if (html) {
        rendered += escapeHtml(formatted);
      } else {
        rendered += formatted;
        substitutions.push({ start, end: rendered.length });
      }
      offset = position + token.length;
    }
    rendered += compiled.content.slice(offset);
    if (html || embeddedCode) validateHtmlContext(compiled.content, attributeValues);
    return !html && format === 'markdown' ? escapeMarkdownMarkup(rendered, substitutions) : rendered;
  }

  /**
   * Validate and sanitize variables according to their definitions
   * SECURITY FIX #3: Comprehensive validation of all input variables
   * TYPE SAFETY: Improved type safety for variable validation
   */
  private validateAndSanitizeVariables(
    variables: Record<string, unknown>
  ): Record<string, unknown> {
    const sanitized: Record<string, unknown> = {};
    
    // Defaults and caller-supplied values share the same limits and key guards.
    const definitions = this.metadata.variables ?? [];
    for (const varDef of definitions) {
      const { name } = varDef;
      if (Object.hasOwn(variables, name)) {
        safeSetProperty(sanitized, name, this.sanitizeVariableValue(variables[name], varDef));
      } else if (varDef.default !== undefined) {
        safeSetProperty(sanitized, name, this.sanitizeVariableValue(varDef.default, varDef));
      } else if (varDef.required) {
        throw ErrorHandler.createError(`Required variable '${name}' not provided`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.REQUIRED_VARIABLE);
      }
    }

    for (const name of Object.keys(variables)) {
      if (!Object.hasOwn(sanitized, name)) {
        logger.warn(`Unknown variable '${name}' provided to template`);
      }
    }

    return sanitized;
  }

  /**
   * Sanitize a single variable value according to its definition
   * SECURITY FIX #3 & #6: Type-specific validation and Unicode normalization
   */
  private sanitizeVariableValue(value: any, varDef: TemplateVariable): any {
    switch (varDef.type) {
      case 'string':
        return this.sanitizeStringVariable(value, varDef);

      case 'number': {
        const num = Number(value);
        if (Number.isNaN(num)) {
          throw ErrorHandler.createError(`Variable '${varDef.name}' must be a number`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_NUMBER);
        }
        return num;
      }

      case 'boolean':
        return Boolean(value);

      case 'date': {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
          throw ErrorHandler.createError(`Variable '${varDef.name}' must be a valid date`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_DATE);
        }
        return date;
      }

      case 'array':
        if (!Array.isArray(value)) {
          throw ErrorHandler.createError(`Variable '${varDef.name}' must be an array`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_ARRAY);
        }
        return this.sanitizeObject(value);

      case 'object':
        if (typeof value !== 'object' || value === null) {
          throw ErrorHandler.createError(`Variable '${varDef.name}' must be an object`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_OBJECT);
        }
        // Deep sanitize string values in objects
        return this.sanitizeObject(value);
        
      default:
        return value;
    }
  }

  /** A string variable: Unicode-normalised and sanitised, then checked against its pattern and options. */
  private sanitizeStringVariable(value: unknown, varDef: TemplateVariable): string {
    const stringValue = sanitizeProseContent(String(value), this.MAX_STRING_LENGTH);
    if (varDef.validation) this.assertMatchesValidation(stringValue, varDef, varDef.validation);
    // Check enum options if specified
    if (varDef.options && !varDef.options.includes(stringValue)) {
      throw ErrorHandler.createError(`Variable '${varDef.name}' must be one of: ${varDef.options.join(', ')}`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_OPTIONS);
    }
    return stringValue;
  }

  /**
   * SECURITY FIX: Validate regex complexity to prevent ReDoS attacks
   * Previously: User-provided regex executed without limits
   * Now: Check for dangerous patterns and limit execution time
   */
  private assertMatchesValidation(stringValue: string, varDef: TemplateVariable, pattern: string): void {
    try {
      // Check for dangerous regex patterns
      if (this.isDangerousRegex(pattern)) {
        throw ErrorHandler.createError(`Variable '${varDef.name}' has potentially dangerous validation pattern`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.DANGEROUS_PATTERN);
      }

      const regex = new RegExp(pattern);
      // Use a simple timeout mechanism - in production, consider using a worker thread
      const startTime = Date.now();
      const result = regex.test(stringValue);
      const duration = Date.now() - startTime;

      // If regex takes too long, it might be malicious
      if (duration > 100) { // 100ms threshold
        SecurityMonitor.logSecurityEvent({
          type: 'CONTENT_INJECTION_ATTEMPT',
          severity: 'HIGH',
          source: 'Template.sanitizeVariableValue',
          details: `Regex validation took ${duration}ms for variable '${varDef.name}', possible ReDoS`
        });
        throw ErrorHandler.createError(`Variable '${varDef.name}' validation pattern is too complex`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.PATTERN_TOO_COMPLEX);
      }

      if (!result) {
        throw ErrorHandler.createError(`Variable '${varDef.name}' does not match validation pattern`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.PATTERN_MISMATCH);
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw ErrorHandler.createError(`Variable '${varDef.name}' has invalid validation pattern`, ErrorCategory.VALIDATION_ERROR, ValidationErrorCodes.INVALID_PATTERN);
      }
      throw e;
    }
  }

  /**
   * Recursively sanitize array items and object values with the same limits.
   * SECURITY FIX: Truncate deep nesting instead of throwing to prevent DoS
   */
  private sanitizeObject(obj: any, depth: number = 0): any {
    // SECURITY FIX: Return safe default instead of throwing to prevent DoS attacks
    // Previously: Threw error on deep nesting which could be exploited
    // Now: Returns string representation for excessively nested objects
    if (depth > 10) {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_SIZE_EXCEEDED',
        severity: 'MEDIUM',
        source: 'Template.sanitizeObject',
        details: 'Object nesting depth exceeded, truncating to string representation'
      });
      return '[Object too deeply nested]';
    }
    
    if (typeof obj === 'string') {
      return sanitizeProseContent(obj, 1000);
    }
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }
    
    if (Array.isArray(obj)) {
      // SECURITY FIX: Limit array size to prevent memory exhaustion
      const MAX_ARRAY_SIZE = 1000;
      if (obj.length > MAX_ARRAY_SIZE) {
        SecurityMonitor.logSecurityEvent({
          type: 'CONTENT_SIZE_EXCEEDED',
          severity: 'MEDIUM',
          source: 'Template.sanitizeObject',
          details: `Array size ${obj.length} exceeds maximum ${MAX_ARRAY_SIZE}, truncating`
        });
        obj = obj.slice(0, MAX_ARRAY_SIZE);
      }
      return obj.map((item: any) => this.sanitizeObject(item, depth + 1));
    }
    
    const sanitized: Record<string, any> = {};
    // SECURITY FIX: Limit number of object properties to prevent memory exhaustion
    const MAX_OBJECT_KEYS = 100;
    const entries = Object.entries(obj);
    if (entries.length > MAX_OBJECT_KEYS) {
      SecurityMonitor.logSecurityEvent({
        type: 'CONTENT_SIZE_EXCEEDED',
        severity: 'MEDIUM',
        source: 'Template.sanitizeObject',
        details: `Object has ${entries.length} keys, limiting to ${MAX_OBJECT_KEYS}`
      });
    }
    
    for (let i = 0; i < Math.min(entries.length, MAX_OBJECT_KEYS); i++) {
      const [key, value] = entries[i];
      const sanitizedKey = sanitizeInput(key, 50);
      safeSetProperty(sanitized, sanitizedKey, this.sanitizeObject(value, depth + 1));
    }
    
    return sanitized;
  }

  /**
   * Resolve nested variable paths (e.g., "user.name")
   * TYPE SAFETY: Improved type safety for variable resolution
   */
  private resolveVariable(path: string, variables: Record<string, unknown>): unknown {
    const parts = path.split('.');
    let value: unknown = variables;
    
    for (const part of parts) {
      if (value !== null && typeof value === 'object' && Object.hasOwn(value, part)) {
        // Type assertion with runtime check - safe because we verified the property exists
        value = (value as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    
    return value;
  }

  /**
   * Check if a regex pattern is potentially dangerous (ReDoS)
   * SECURITY FIX: Detect patterns that could cause exponential backtracking
   */
  private isDangerousRegex(pattern: string): boolean {
    // Check for nested quantifiers which can cause exponential backtracking
    // SECURITY FIX: Use safe, specific patterns to detect dangerous regex constructs
    // Previously: Used [^)]* patterns that could cause ReDoS in detection itself
    // Now: Use safer, bounded character classes and specific string checks
    // FIX: Use character class and remove unnecessary escape (SonarCloud S6035, S6535)
    const dangerousPatterns = [
      /[+*]{2,}/,                      // Multiple consecutive quantifiers
      /\(.{0,50}\+\)[+*]/,             // Quantified groups with quantifiers inside (bounded)
      /\[[^\]]{0,20}\+\][+*]/,         // Quantified character classes with quantifiers (bounded)
      /(\\[dws])\1{2,}/,               // Repeated character classes
      /\(\?<[!=][^)]{0,30}\)/,         // Complex lookbehinds (bounded)
    ];

    // String-based checks for common catastrophic patterns (safer than regex)
    const dangerousStringPatterns = [
      '(.+)+',    // (.+)+ catastrophic backtracking
      '(.*)++',   // (.*)++
      '(.*)*',    // (.*)* catastrophic backtracking
      '(.+)*',    // (.+)*
      '(a+)+',    // (a+)+ type patterns
      '(a*)*',    // (a*)* type patterns
      '(a|a)*',   // Overlapping alternation
      '(a|b)*+',  // Possessive quantifiers with alternation
    ];
    
    // Check regex-based dangerous patterns
    for (const dangerous of dangerousPatterns) {
      if (dangerous.test(pattern)) {
        return true;
      }
    }

    // Check string-based dangerous patterns (safer than complex regex)
    for (const dangerousString of dangerousStringPatterns) {
      if (pattern.includes(dangerousString)) {
        return true;
      }
    }

    // Check for excessive backtracking potential
    // Count groups and quantifiers (using safe, simple regex)
    const groups = (pattern.match(/\(/g) || []).length;
    const quantifiers = (pattern.match(/[+*?{]/g) || []).length;

    // If there are many groups and quantifiers, it's potentially dangerous
    if (groups > 5 && quantifiers > 5) {
      return true;
    }
    
    return false;
  }

  /**
   * Format a value for template output
   */
  private formatValue(value: any): string {
    if (value === undefined || value === null) {
      return '';
    }
    
    if (value instanceof Date) {
      return value.toISOString();
    }
    
    if (Array.isArray(value)) {
      return value.join(', ');
    }
    
    if (typeof value === 'object') {
      return JSON.stringify(value, null, 2);
    }
    
    return String(value);
  }

  /**
   * Process template includes
   * SECURITY FIX #2: Safe include processing with path validation
   *
   * Includes are validated and audited, but not rendered: the content is returned unchanged.
   * Loading, rendering and substituting included templates (within the include depth limit) is
   * not implemented.
   */
  private processIncludes(content: string, includeDepth: number): string {
    if (!this.metadata.includes || this.metadata.includes.length === 0) {
      return content;
    }
    
    // Log security event for audit trail
    SecurityMonitor.logSecurityEvent({
      type: 'TEMPLATE_INCLUDE',
      severity: 'LOW',
      source: 'Template.processIncludes',
      details: `Processing ${this.metadata.includes.length} includes at depth ${includeDepth}`
    });
    
    return content;
  }

  /**
   * Template-specific validation
   */
  public override validate(review?: { strict: boolean }): ElementValidationResult {
    const result = super.validate();

    // Capture arrays as locals so TypeScript knows they're always defined
    // and call sites never need ! or inline ??= expressions (S1121, S6606).
    const errors = result.errors ??= [];
    const warnings = result.warnings ??= [];

    // Content validation
    if (!this.content || this.content.trim().length === 0) {
      errors.push({
        field: 'content',
        message: 'Template content cannot be empty',
        code: 'EMPTY_CONTENT'
      });
    }

    // Use the renderer's tokens and section boundaries. Style and script sections are raw passthrough.
    const checks = inspectTemplate(this.compile(), this.metadata);
    if (checks.unmatched) {
      errors.push({
        field: 'content',
        message: 'Template has unmatched variable tokens',
        code: 'UNMATCHED_TOKENS'
      });
    }

    // Validate output format
    const validFormats = ['markdown', 'html', 'json', 'yaml', 'text', 'xml'];
    if (this.metadata.output_format && !validFormats.includes(this.metadata.output_format)) {
      warnings.push({
        field: 'output_format',
        message: `Unknown output format '${this.metadata.output_format}'. Common formats: ${validFormats.join(', ')}`,
        severity: 'low'
      });
    }

    // Validate variables
    if (this.metadata.variables) {
      const variableNames = new Set<string>();

      this.metadata.variables.forEach((variable, index) => {
        // Check for duplicate names
        if (variableNames.has(variable.name)) {
          errors.push({
            field: `variables[${index}].name`,
            message: `Duplicate variable name '${variable.name}'`,
            code: 'DUPLICATE_VARIABLE'
          });
        }
        variableNames.add(variable.name);

        // Validate regex patterns
        if (variable.validation) {
          try {
            new RegExp(variable.validation);
          } catch (e) {
            errors.push({
              field: `variables[${index}].validation`,
              message: `Invalid regex pattern: ${e}`,
              code: 'INVALID_REGEX'
            });
          }
        }
      });
    }

    // Keep legacy templates editable. Explicit reviews enforce parity even in standard mode.
    if (review) {
      this.reviewPlaceholders(checks, errors, warnings);
    } else {
      this.validatePlaceholders(checks, (field, message) => warnings.push({ field, message, severity: 'medium' }));
    }

    // Warnings for best practices
    if (!this.metadata.tags?.length) {
      warnings.push({
        field: 'tags',
        message: 'Consider adding tags for better searchability',
        severity: 'low'
      });
    }

    if (!checks.hasExample) {
      const message = 'Provide at least one worked example with sample variables or output.';
      if (review?.strict) errors.push({ field: 'examples', message, code: 'MISSING_EXAMPLE' });
      else warnings.push({ field: 'examples', message, severity: 'medium' });
    }

    // Update the valid flag based on final errors
    result.valid = errors.length === 0;
    
    return result;
  }

  private validatePlaceholders(
    checks: ReturnType<typeof inspectTemplate>, report: (field: string, message: string, code: string) => void
  ): void {
    if (checks.unsupported) {
      report('content', 'Unsupported template expression. Use {{name}} or {{object.field}}. Handlebars blocks and helpers are not rendered.',
        'UNSUPPORTED_EXPRESSION');
    }
    for (const name of checks.undeclared) {
      report('variables', `Template uses undefined variable '${name}'`, 'UNDECLARED_VARIABLE');
    }
  }

  private reviewPlaceholders(
    checks: ReturnType<typeof inspectTemplate>, errors: ValidationError[], warnings: ValidationWarning[]
  ): void {
    this.validatePlaceholders(checks, (field, message, code) => errors.push({ field, message, code }));
    for (const name of checks.unused) {
      errors.push({ field: 'variables', message: `Required variable '${name}' is never referenced`, code: 'UNUSED_REQUIRED' });
    }
    for (const name of checks.fragile) {
      warnings.push({ field: 'variables', severity: 'medium',
        message: `Multiline variable '${name}' can break a Markdown table cell. Render whole rows or use a single line.` });
    }
  }

  /**
   * Serialize to JSON format for internal use and testing
   */
  public override serializeToJSON(): string {
    const data = {
      id: this.id,
      type: this.type,
      version: this.version,
      metadata: this.metadata,
      content: this.content,
      references: this.references,
      extensions: this.extensions,
      ratings: this.ratings
    };
    return JSON.stringify(data, null, 2);
  }

  /**
   * Get content for serialization
   */
  protected override getContent(): string {
    return this.content;
  }

  /**
   * Serialize template to markdown format with YAML frontmatter
   * FIX: Changed from JSON to markdown for GitHub portfolio compatibility
   */
  public override serialize(): string {
    // Template content is already the main content
    // Just use base class serialize which outputs markdown
    return super.serialize();
  }

  /**
   * Deserialize template from JSON format
   */
  public override deserialize(data: string): void {
    try {
      const parsed = JSON.parse(data);
      
      // Update metadata
      this.metadata = { ...this.metadata, ...parsed.metadata };
      this.assignName(this.metadata.name);
      
      // Update content
      this.content = parsed.content || '';
      
      // Update other properties
      this.references = parsed.references || [];
      this.importDefinitionExtensions(parsed.extensions);
      this.ratings = parsed.ratings || this.ratings;
      
      // Update ID and version if provided
      if (parsed.id) this.id = parsed.id;
      if (parsed.version != null) this.version = normalizeVersion(String(parsed.version));
      
      // Clear compiled template and section caches (content changed)
      this.compiledTemplate = undefined;
      this.parsedSections = undefined;

      this._isDirty = true;
      logger.debug(`Deserialized template: ${this.metadata.name}`);
      
    } catch (error) {
      logger.error(`Failed to deserialize template: ${error}`);
      throw ErrorHandler.wrapError(error, 'Template deserialization failed', ErrorCategory.SYSTEM_ERROR);
    }
  }

  /**
   * Get a preview of the template with sample data
   */
  async preview(): Promise<string> {
    const sampleVars: Record<string, any> = {};
    
    // Generate sample data for each variable
    for (const varDef of this.metadata.variables || []) {
      switch (varDef.type) {
        case 'string':
          sampleVars[varDef.name] = varDef.default || `[${varDef.name}]`;
          break;
        case 'number':
          sampleVars[varDef.name] = varDef.default || 42;
          break;
        case 'boolean':
          sampleVars[varDef.name] = varDef.default || true;
          break;
        case 'date':
          sampleVars[varDef.name] = varDef.default || new Date();
          break;
        case 'array':
          sampleVars[varDef.name] = varDef.default || ['item1', 'item2'];
          break;
        case 'object':
          sampleVars[varDef.name] = varDef.default || { key: 'value' };
          break;
      }
    }
    
    return this.render(sampleVars);
  }

  /**
   * Template activation lifecycle
   */
  public override async activate(): Promise<void> {
    logger.info(`Activating template: ${this.metadata.name} (${this.id})`);
    
    // Compile the template to check for errors
    this.compile();
    
    await super.activate?.();
  }

  /**
   * Template deactivation lifecycle
   */
  public override async deactivate(): Promise<void> {
    logger.info(`Deactivating template: ${this.metadata.name} (${this.id})`);
    
    // Clear compiled template and section caches
    this.compiledTemplate = undefined;
    this.parsedSections = undefined;

    await super.deactivate?.();
  }
}

// Internal types for template compilation
export interface CompiledTemplate {
  content: string;
  tokens: TemplateToken[];
  variables: TemplateVariable[];
}

interface TemplateToken {
  token: string;      // The full token including braces (e.g., "{{ name }}")
  variable: string;   // The variable path (e.g., "user.name")
  position: number;   // Position in the template string
}
