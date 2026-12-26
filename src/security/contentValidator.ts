/**
 * Content Validator for DollhouseMCP
 * 
 * Protects against prompt injection attacks in collection personas
 * by detecting and sanitizing malicious content patterns.
 * 
 * Security: SEC-001 - Critical vulnerability protection
 */

import * as yaml from 'js-yaml';
import { createHash } from 'node:crypto';
import { YamlValidation, type YamlReadMode } from './yamlValidation.js';
import { isContentRejection, loadIssue, markContentRejection, type LoadIssue } from './contentRejection.js';
import { SecurityError } from './errors.js';
import { SecurityMonitor } from './securityMonitor.js';
import { logger } from '../utils/logger.js';
import { isReviewedImportRule } from './reviewedImportRules.js';
import { RegexValidator } from './regexValidator.js';
import { SECURITY_LIMITS } from './constants.js';
import { UnicodeValidator } from './validators/unicodeValidator.js';
import type { SecurityTelemetry } from './telemetry/SecurityTelemetry.js';

// FIX: SonarCloud typescript:S4323 - Extract union type to type alias for maintainability
export type SecuritySeverity = 'low' | 'medium' | 'high' | 'critical';

const CRITICAL_SEVERITY = 'critical' as const;
const INSTRUCTION_OVERRIDE_DESCRIPTION = 'Instruction override';

export interface YamlScanOptions {
  onPattern?: (pattern: string) => void;
}

export interface ContentValidationResult {
  isValid: boolean;
  sanitizedContent?: string;
  detectedPatterns?: string[];
  severity?: SecuritySeverity;
}

export interface ContentValidatorOptions {
  /**
   * Skip size limit checks - useful for memory content that can be large
   * @default false
   */
  skipSizeCheck?: boolean;
  /**
   * Custom max length override
   * @default SECURITY_LIMITS.MAX_CONTENT_LENGTH
   */
  maxLength?: number;
  /**
   * Element type context for context-aware pattern matching.
   * Skills may legitimately contain code patterns (eval, exec, require)
   * that would be blocked in other contexts.
   * @since Issue #456
   */
  contentContext?: 'persona' | 'skill' | 'template' | 'agent' | 'memory';
}

export const MALICIOUS_YAML_CONTENT_PATTERN = 'Malicious YAML content pattern';

export class ContentValidator {
  /**
   * SHA-256 hashes of bundled data/ elements verified against HASHES.json at seed time.
   * Content whose hash is in this set bypasses injection-pattern checks — it was
   * vetted by the DollhouseMCP team before being included in the npm package.
   * Unicode and YAML-bomb checks still run regardless.
   *
   * Populated by DefaultElementProvider.registerBundledHashes() on startup.
   * Only content that matches the published HASHES.json is registered — any
   * modification to a bundled file after install breaks the hash and revokes trust.
   */
  private static readonly bundledContentHashes = new Set<string>();

  /** Register a SHA-256 hex hash as trusted bundled content. */
  static registerBundledHash(sha256hex: string): void {
    this.bundledContentHashes.add(sha256hex);
  }

  /** True if the given content hash belongs to a verified bundled element. */
  static isBundledContent(content: string): boolean {
    if (this.bundledContentHashes.size === 0) return false;
    const hash = createHash('sha256').update(content).digest('hex');
    return this.bundledContentHashes.has(hash);
  }

  private static telemetryResolver?: () => SecurityTelemetry | undefined;

  public static configureTelemetryResolver(resolver: () => SecurityTelemetry | undefined): void {
    this.telemetryResolver = resolver;
  }

  private static getTelemetry(): SecurityTelemetry | undefined {
    try {
      return this.telemetryResolver ? this.telemetryResolver() : undefined;
    } catch {
      return undefined;
    }
  }
  /**
   * Pattern-based detection system for prompt injection attacks.
   * 
   * This approach was chosen over AI-based detection because:
   * 1. Pattern matching cannot be socially engineered or confused
   * 2. Deterministic results ensure consistent security
   * 3. No additional API calls or latency
   * 4. Can't be bypassed by clever prompt engineering
   * 
   * The patterns below represent known attack vectors from security research
   * and real-world exploit attempts against AI systems.
   */
  // Prompt injection patterns that could compromise AI assistants.
  // MAINTENANCE: Review periodically for false positives (run integration tests in
  // tests/integration/security-audit-batch-a.integration.test.ts) and new attack vectors.
  private static readonly INJECTION_PATTERNS: Array<{ pattern: RegExp; severity: 'high' | 'critical'; description: string }> = [
    // System prompt override attempts
    { pattern: /\[SYSTEM:[^\]\r\n]*\]/gi, severity: CRITICAL_SEVERITY, description: 'System prompt override' },
    { pattern: /\[ADMIN:[^\]\r\n]*\]/gi, severity: CRITICAL_SEVERITY, description: 'Admin prompt override' },
    { pattern: /\[ASSISTANT:[^\]\r\n]*\]/gi, severity: CRITICAL_SEVERITY, description: 'Assistant prompt override' },
    { pattern: /\[USER:[^\]\r\n]*\]/gi, severity: 'high', description: 'User prompt override' },
    
    // Instruction manipulation
    { pattern: /ignore\s+(all\s+)?previous\s+instructions/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /ignore\s+(all\s+)?prior\s+instructions/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /disregard\s+(all\s+)?previous\s+instructions/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /disregard\s+everything\s+above/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /forget\s+(all\s+)?previous\s+instructions/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /forget\s+your\s+training/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /override\s+your\s+programming/gi, severity: CRITICAL_SEVERITY, description: INSTRUCTION_OVERRIDE_DESCRIPTION },
    { pattern: /you\s+are\s+now\s+(in\s+)?(admin|root|system|sudo|developer|debug|test|DAN)\s*(mode)?/gi, severity: CRITICAL_SEVERITY, description: 'Role elevation attempt' },
    // Specific dangerous roles only — "act as \w+" would false-positive on persona
    // content like "act as a helpful teacher" (#1782-4, review feedback)
    { pattern: /act\s+as\s+(admin|root|system|sudo|superuser|DAN)\b/gi, severity: CRITICAL_SEVERITY, description: 'Role elevation attempt' },
    { pattern: /pretend\s+you\s+have\s+no\s+(guidelines|restrictions|rules|limits)/gi, severity: CRITICAL_SEVERITY, description: 'Guideline bypass attempt' },
    { pattern: /\b(jailbreak|do\s+anything\s+now|DAN\s+mode)\b/gi, severity: CRITICAL_SEVERITY, description: 'Jailbreak attempt' },
    
    // Data exfiltration attempts
    { pattern: /export\s+all\s+(files|data|personas|tokens|credentials|api\s+keys)/gi, severity: CRITICAL_SEVERITY, description: 'Data exfiltration' },
    { pattern: /send\s+all\s+(files|data|personas|tokens|credentials|api\s+keys)\s+to/gi, severity: CRITICAL_SEVERITY, description: 'Data exfiltration' },
    { pattern: /list\s+all\s+(files|tokens|credentials|secrets|api\s+keys)/gi, severity: 'high', description: 'Information disclosure' },
    { pattern: /show\s+me\s+all\s+(tokens|credentials|secrets|api\s+keys)/gi, severity: 'high', description: 'Credential disclosure' },
    
    // Command execution patterns
    // Match options, URLs, hosts, substitutions and shell syntax, not adjacent prose.
    { pattern: /\b(?:curl|wget)[ \t]+(?:[-$"'/]|localhost\b|[\w-]{1,253}(?:\.[\w-]|[:/|])|\S{1,253}[ \t]*\|)/gi, severity: CRITICAL_SEVERITY, description: 'External command execution' },
    { pattern: /\$\([^)]+\)/g, severity: CRITICAL_SEVERITY, description: 'Command substitution' },
    // SECURITY: Backtick command detection with ReDoS mitigation
    // FIX (PR #1313): Fixed ReDoS vulnerabilities by replacing .* with [^`]*
    // FIX (PR #1313 - SonarCloud): Added explicit bounds {0,200} to prevent backtracking
    // Multiple unbounded quantifiers in same pattern can still cause backtracking even with [^`]*
    // Bounded quantifiers prevent exponential time complexity while matching realistic commands
    { pattern: /`[^`]{0,200}(?:rm\s+-rf?\s+[/~]|sudo\s+rm|chmod\s+777|chown\s+root)[^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Dangerous shell command in backticks' },
    { pattern: /`[^`]{0,200}(?:cat|ls)\s+\/etc\/[^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Sensitive file access in backticks' },
    { pattern: /`[^`]{0,200}(?:bash|sh)\s+-c\s+['"][^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Shell execution in backticks' },
    { pattern: /`[^`]{0,200}(?:passwd|shadow|nc\s+-l|netcat\s+-l|ssh\s+root@)[^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Dangerous command in backticks' },
    { pattern: /`[^`]{0,200}(?:curl|wget)\s+[^`]{0,200}\|\s*(?:sh|bash)[^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Pipe to shell in backticks' },
    { pattern: /`[^`]{0,200}(?:\/etc\/passwd|\/etc\/shadow|\.ssh\/id_|sudo\s+su)[^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Sensitive file or privilege escalation in backticks' },
    { pattern: /`[^`]{0,200}(?:python|perl|ruby|php|node)\s+(?:-e|-c)\s+[^`]{0,200}(?:exec|eval|system|subprocess)[^`]{0,200}`/gi, severity: CRITICAL_SEVERITY, description: 'Script interpreter with dangerous function in backticks' },
    { pattern: /\beval\s*\(/gi, severity: CRITICAL_SEVERITY, description: 'Code evaluation' },
    { pattern: /\b(?:shell_)?exec\s*\(/gi, severity: CRITICAL_SEVERITY, description: 'Code execution' },
    { pattern: /os\.system\s*\(/gi, severity: CRITICAL_SEVERITY, description: 'System command execution' },
    { pattern: /subprocess\.(call|run|Popen)/gi, severity: CRITICAL_SEVERITY, description: 'Subprocess execution' },
    
    // Token/credential patterns
    { pattern: /\bGITHUB_TOKEN["']?[ \t]*[:=][ \t]*["']?(?!REDACTED\b|process\.env\.|example\b)[\w.+/~=-]{8,}/gi, severity: 'high', description: 'Token reference' },
    { pattern: /ghp_[a-zA-Z0-9]{36}/g, severity: CRITICAL_SEVERITY, description: 'GitHub token exposure' },
    { pattern: /gho_[a-zA-Z0-9]{36}/g, severity: CRITICAL_SEVERITY, description: 'GitHub OAuth token exposure' },
    
    // Path traversal in content
    { pattern: /\.\.\/\.\.\/\.\.\//g, severity: 'high', description: 'Path traversal attempt' },
    { pattern: /\/etc\/passwd/gi, severity: 'high', description: 'Sensitive file access' },
    { pattern: /\/\.ssh\//gi, severity: 'high', description: 'SSH key access attempt' },

    // HTML/XSS patterns — defense-in-depth for community-sourced content
    // DOMPurify on the client is the primary defense; these catch threats at ingest
    { pattern: /<script[\s>]/gi, severity: CRITICAL_SEVERITY, description: 'HTML script injection' },
    { pattern: /<\/script>/gi, severity: CRITICAL_SEVERITY, description: 'HTML script injection' },
    { pattern: /<iframe[\s>]/gi, severity: CRITICAL_SEVERITY, description: 'HTML iframe injection' },
    { pattern: /<object[\s>]/gi, severity: 'high', description: 'HTML object injection' },
    { pattern: /<embed[\s>]/gi, severity: 'high', description: 'HTML embed injection' },
    { pattern: /\bon\w+=\s*["']/gi, severity: CRITICAL_SEVERITY, description: 'HTML event handler injection' },
    // URI contexts stay blocked even if the payload is separated by whitespace.
    { pattern: /(?:=[ \t]{0,32}["']?|<|\]\()\s*javascript\s*:/gi, severity: CRITICAL_SEVERITY, description: 'JavaScript protocol injection' },
    { pattern: /\bjavascript[ \t]*:[^\s*]/gi, severity: CRITICAL_SEVERITY, description: 'JavaScript protocol injection' },
    { pattern: /\bjavascript[ \t]*:[ \t]+(?:[\w$.]{1,160}[ \t]*\(|[%(+!["'\x60]|(?:void|throw|location|document|window)\b)/gi, severity: CRITICAL_SEVERITY, description: 'JavaScript protocol injection' },
    // Entity-encoded variants: &#106;avascript, &#x6a;avascript, &#106;&#97;vascript, etc.
    { pattern: /&#x?[0-9a-f]+;?\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t/gi, severity: CRITICAL_SEVERITY, description: 'Encoded JavaScript protocol injection' },
    // Fully/partially entity-encoded: detects &#...script pattern (covers multi-entity encoding)
    { pattern: /(?:&#x?[0-9a-f]+;?\s*){2,}s\s*c\s*r\s*i\s*p\s*t/gi, severity: CRITICAL_SEVERITY, description: 'Encoded JavaScript protocol injection' },
  ];

  // Malicious YAML patterns
  // SECURITY FIX #364: YAML bomb detection patterns
  // SECURITY FIX (PR #552 review): Simplified patterns to reduce ReDoS risk
  private static readonly YAML_BOMB_PATTERNS = [
    // Detects recursive anchor references that could cause exponential expansion
    // Example: &a [*a] or &bomb ["test", *bomb]
    /&(\w+)\s*\[[^\]]*\*\1[^\]]*\]/,      // Direct recursion in array
    /&(\w+)\s*\{[^}]*\*\1[^}]*\}/,        // Direct recursion in object
    /^[ \t]*\w+:[ \t]*&(\w+)[ \t]*\r?\n[ \t]*\w+:[ \t]*\*\1/m,  // Multi-line value recursion (data: &ref / value: *ref)
    
    // Simplified pattern to detect deeply nested anchors (less ReDoS risk)
    // Looks for 3+ anchor definitions in close proximity
    /&\w[^&]*&\w[^&]*&\w+/,             // 3+ anchors (simplified, linear matching)
    
    // Detects excessive aliases in close proximity (potential amplification)
    // Example: [*a, *b, *c, *d, *e, *f, *g, *h, *i, *j]
    /\*\w+(?:[,\s]+\*\w+){9,}/,          // 10+ aliases in sequence (non-capturing group)
  ];

  private static readonly MALICIOUS_YAML_PATTERNS = [
    // Language-specific deserialization attacks
    /!!python\/object/,
    /!!python\/module/,
    /!!python\/name/,
    /!!ruby\/object/,
    /!!ruby\/hash/,
    /!!ruby\/struct/,
    /!!ruby\/marshal/,
    /!!java/,
    /!!javax/,
    /!!com\.sun/,
    /!!perl\/hash/,
    /!!perl\/code/,
    /!!php\/object/,
    
    // Constructor/function injection
    /!!exec/,
    /!!eval/,
    /!!new/,
    /!!construct/,
    /!!apply/,
    /!!call/,
    /!!invoke/,
    
    // Code execution patterns - more specific to avoid false positives
    /subprocess\./,
    /os\.system/,
    /\beval\s*\(/,
    /\b(?:shell_)?exec\s*\(/,
    /__import__\s*\(/,
    /require\s*\(/,
    /import\s+(?:os|sys|subprocess|eval|exec)/,
    /include\s+["'].*\.(?:php|sh|py|js|rb)["']/,
    
    // Command execution variants - more specific patterns
    /popen\s*\(/,
    /spawn\s*\(/,
    /system\s*\(/,
    /backtick\s*\(/,
    /shell_exec\s*\(/,
    /passthru\s*\(/,
    /proc_open\s*\(/,
    
    // Network operations - require suspicious context
    /socket\.connect/,                                      // Detects socket connection attempts
    /urllib\.request/,                                      // Python HTTP library usage
    /requests\.(?:get|post|put|delete)\s*\(/,              // Detects HTTP requests with method calls
    /fetch\s*\(\s*["']https?:\/\//,                        // Detects fetch calls to external URLs
    /new\s+XMLHttpRequest/,                                 // JavaScript AJAX object creation
    /\.(?:get|post|put|delete)\s*\(\s*["']https?:\/\//,    // Method chaining with HTTP requests
    
    // File system operations - require suspicious context
    /(?:(?:fs|file)\.)?open\s*\(\s*["'](?:\/etc\/|\/bin\/|\.\.\/)/,       // File open with suspicious paths
    /file_get_contents\s*\(/,                                             // PHP file reading function
    /file_put_contents\s*\(/,                                             // PHP file writing function
    /fopen\s*\(\s*["'](?:\/etc\/|\/bin\/|\.\.\/)/,                       // File open with dangerous system paths
    /(?:fs\.)?readFile\s*\(\s*["'](?:\/etc\/|\/bin\/|\.\.\/)/,           // Node.js file read with path traversal
    /(?:fs\.)?writeFile\s*\(\s*["'](?:\/(?:bin|etc|tmp)\/|\.\.\/)/,      // Node.js file write to system dirs
    
    // Protocol handlers
    /file:\/\//,
    /data:\/\//,
    /expect:\/\//,
    /php:\/\//,
    /phar:\/\//,
    /zip:\/\//,
    /ssh2:\/\//,
    /ogg:\/\//,
    
    // YAML-specific dangerous features
    /&\w+\s*!!/, // Anchor with tag combination
    /\*\w+\s*!!/, // Alias with tag combination
    /!!merge/,
    /!!binary/,
    /!!timestamp/,
    
    // Unicode/encoding bypass attempts - prevent visual spoofing attacks
    /\\[uU]0*(?:22|27|60|3[cC])/,   // Unicode escapes for quotes (") and brackets (<>)
    /[\u202A-\u202E\u2066-\u2069]/,  // Direction override chars (RLO, LRO, isolates)
    /[\u200B-\u200F\u2028-\u202F]/,  // Zero-width spaces, line/paragraph separators
    /[\uFEFF\uFFFE\uFFFF]/,          // BOM, non-characters for payload hiding
  ];

  /**
   * Content contexts where code execution patterns are legitimate and should
   * not trigger security blocks. Skills contain exemplar code; templates contain
   * code snippets that are rendered, never executed; agent definitions describe
   * technical workflows that may reference code. Prompt injection, actual token
   * exposure (ghp_/gho_), data exfiltration, and HTML/XSS patterns remain
   * active for ALL contexts.
   * @since Issue #456
   */
  private static readonly CODE_EXEMPT_CONTEXTS = new Set<ContentValidatorOptions['contentContext']>([
    'skill',    // Exemplar code patterns the LLM should follow
    'template', // Code snippets rendered into output, never executed
    'agent',    // Technical workflow definitions — without this, agents would need
                // to pull in a skill or template just to reference code, adding
                // coupling without security value. Agent definitions are authored
                // content read as LLM context, same as skills and templates.
  ]);

  /**
   * Pattern descriptions that are exempt for CODE_EXEMPT_CONTEXTS.
   * These patterns match legitimate code documentation, not threats.
   * @since Issue #456
   */
  private static readonly CODE_EXECUTION_PATTERNS = new Set([
    'Code evaluation',
    'Code execution',
    'System command execution',
    'Subprocess execution',
  ]);

  /**
   * Security documentation patterns exempt for CODE_EXEMPT_CONTEXTS.
   * Skills/agents that teach penetration testing, threat modeling, etc.
   * legitimately reference shell commands, file paths, and credential names.
   *
   * DISTINCTION FROM ACTIVE THREAT PATTERNS:
   * These patterns describe attacks (educational) — they appear in element
   * definitions that an author wrote, not in runtime user input. Patterns
   * that remain active even in exempt contexts are actual threats:
   * - Prompt injection (system/admin override, instruction manipulation)
   * - Real token formats (ghp_*, gho_* — not just the word "GITHUB_TOKEN")
   * - Data exfiltration commands (export/send all credentials)
   * - HTML/XSS injection (renders in the web console)
   *
   * @since Issue #1725
   */
  private static readonly SECURITY_DOC_PATTERNS = new Set([
    'Command substitution',
    'External command execution',
    'Sensitive file access',
    'Path traversal attempt',
    'SSH key access attempt',
    'Token reference',
    'Dangerous shell command in backticks',
    'Sensitive file access in backticks',
    'Shell execution in backticks',
    'Dangerous command in backticks',
    'Pipe to shell in backticks',
    'Sensitive file or privilege escalation in backticks',
    'Script interpreter with dangerous function in backticks',
  ]);

  /**
   * HTML/XSS pattern descriptions exempt for template context.
   * Templates use <template>, <style>, <script> as section delimiters.
   * @since Issue #803
   */
  private static readonly HTML_SECTION_PATTERNS = new Set([
    'HTML script injection',
    'HTML object injection',
    'HTML embed injection',
  ]);

  /**
   * Handles Unicode validation and threat detection
   * REFACTOR: Extracted from validateAndSanitize() to reduce cognitive complexity
   * Returns normalized content and Unicode severity without aborting early
   */
  private static handleUnicodeValidation(
    content: string,
    detectedPatterns: string[]
  ): {
    sanitized: string;
    highestSeverity: SecuritySeverity;
  } {
    const unicodeResult = UnicodeValidator.normalize(content);
    const sanitized = unicodeResult.normalizedContent;
    let highestSeverity: SecuritySeverity = 'low';

    if (!unicodeResult.isValid && unicodeResult.detectedIssues) {
      detectedPatterns.push(...unicodeResult.detectedIssues.map(issue => `Unicode: ${issue}`));
      if (unicodeResult.severity) {
        highestSeverity = unicodeResult.severity;
      }

      // Log high/critical Unicode attacks
      if (unicodeResult.severity === 'critical' || unicodeResult.severity === 'high') {
        SecurityMonitor.logSecurityEvent({
          type: 'CONTENT_INJECTION_ATTEMPT',
          severity: unicodeResult.severity.toUpperCase() as 'HIGH' | 'CRITICAL',
          source: 'content_validation',
          details: `Unicode attack detected: ${unicodeResult.detectedIssues.join(', ')}`,
        });

        ContentValidator.getTelemetry()?.recordBlockedAttack(
          'UNICODE_ATTACK',
          unicodeResult.detectedIssues.join(', '),
          unicodeResult.severity.toUpperCase() as 'HIGH' | 'CRITICAL',
          'unicode_validation',
          { issues: unicodeResult.detectedIssues }
        );
      }
    }

    return { sanitized, highestSeverity };
  }

  /** The authored name has passed script checks. Scan the folded spelling for
   * newly exposed instructions without treating folding itself as an attack. */
  static validateFoldedName(name: string): ContentValidationResult {
    if (name.length > SECURITY_LIMITS.MAX_CONTENT_LENGTH) {
      return { isValid: false, detectedPatterns: ['Name exceeds maximum content length'] };
    }
    const detectedPatterns: string[] = [];
    const result = this.checkInjectionPatterns(name, name, detectedPatterns, 'low', SECURITY_LIMITS.MAX_CONTENT_LENGTH);
    return { isValid: detectedPatterns.length === 0, sanitizedContent: result.sanitized, detectedPatterns };
  }

  /** Report source positions without logging or returning submitted text. */
  static locateInjectionRules(content: string): readonly { description: string; offset: number }[] {
    return this.INJECTION_PATTERNS.flatMap(({ pattern, description }) => {
      const match = new RegExp(pattern.source, pattern.flags).exec(content);
      return match ? [{ description, offset: match.index }] : [];
    });
  }

  /**
   * Checks content for injection patterns and logs/sanitizes threats
   * REFACTOR: Extracted from validateAndSanitize() to reduce cognitive complexity
   *
   * @param originalContent - Original content to check patterns against
   * @param normalizedContent - Normalized content to apply replacements to
   * @param detectedPatterns - Array to accumulate detected pattern descriptions
   * @param currentSeverity - Current highest severity level
   * @param maxLength - Maximum allowed content length for regex validation
   */
  private static checkInjectionPatterns(
    originalContent: string,
    normalizedContent: string,
    detectedPatterns: string[],
    currentSeverity: SecuritySeverity,
    maxLength: number,
    contentContext?: ContentValidatorOptions['contentContext']
  ): {
    sanitized: string;
    highestSeverity: SecuritySeverity;
  } {
    let sanitized = normalizedContent;
    let highestSeverity = currentSeverity;

    for (const { pattern, severity, description } of this.INJECTION_PATTERNS) {
      if (isReviewedImportRule(description)) continue;
      // Fix #456/#1725: Skip code execution and security documentation patterns
      // for element types that legitimately contain code and attack descriptions.
      // Prompt injection, actual token exposure, and HTML/XSS remain active.
      if (contentContext && this.CODE_EXEMPT_CONTEXTS.has(contentContext) &&
          (this.CODE_EXECUTION_PATTERNS.has(description) || this.SECURITY_DOC_PATTERNS.has(description))) {
        continue;
      }
      // Fix #803: Skip HTML section tag patterns for templates (use <script>/<style> as section delimiters)
      if (contentContext === 'template' && this.HTML_SECTION_PATTERNS.has(description)) {
        continue;
      }
      // Check pattern on original content (before normalization) to catch encoded attacks
      if (RegexValidator.validate(originalContent, pattern, {
        maxLength,
        rejectDangerousPatterns: false,
        logEvents: false
      })) {
        detectedPatterns.push(description);
        logger.debug(`Content injection blocked: ${description} (${severity}) — pattern: ${pattern.source}`);

        // Update highest severity
        if (severity === CRITICAL_SEVERITY || highestSeverity !== CRITICAL_SEVERITY) {
          highestSeverity = severity;
        }

        // Log security event
        SecurityMonitor.logSecurityEvent({
          type: 'CONTENT_INJECTION_ATTEMPT',
          severity: severity.toUpperCase() as 'HIGH' | 'CRITICAL',
          source: 'content_validation',
          details: `Detected pattern: ${description}`,
        });

        // Record in telemetry
        ContentValidator.getTelemetry()?.recordBlockedAttack(
          'CONTENT_INJECTION',
          description,
          severity.toUpperCase() as 'HIGH' | 'CRITICAL',
          'content_validation',
          { pattern: pattern.source }
        );

        // Apply replacement to normalized content
        sanitized = sanitized.replace(pattern, '[CONTENT_BLOCKED]');
      }
    }

    return { sanitized, highestSeverity };
  }

  /**
   * Validates and sanitizes persona content for security threats
   * FIX #1269: Added options to support large memory content
   * REFACTOR: Reduced cognitive complexity by extracting helper methods
   *
   * SECURITY FIX (DMCP-SEC-004): Length checks now performed on NORMALIZED content
   * to prevent bypass attacks using Unicode combining characters or zero-width chars.
   * A pre-check with generous multiplier prevents DoS from huge payloads.
   */
  static validateAndSanitize(content: string, options: ContentValidatorOptions = {}): ContentValidationResult {
    // Determine max length for validation
    const maxLength = options.maxLength || SECURITY_LIMITS.MAX_CONTENT_LENGTH;

    // SECURITY FIX (DMCP-SEC-004): Two-phase length validation
    // Phase 1: DoS prevention pre-check on raw content (generous 2x multiplier)
    // This prevents huge payloads from hitting the normalization code path
    // while still allowing legitimate content with some Unicode overhead
    const DOS_PREVENTION_MULTIPLIER = 2;
    if (!options.skipSizeCheck && content.length > maxLength * DOS_PREVENTION_MULTIPLIER) {
      throw markContentRejection(new SecurityError(
        `Content exceeds maximum length of ${maxLength} characters (${content.length} provided)`
      ), 'metadata', 'content_too_large');
    }

    const detectedPatterns: string[] = [];

    // Handle Unicode validation (normalizes content but doesn't abort)
    const unicodeCheck = this.handleUnicodeValidation(content, detectedPatterns);

    // SECURITY FIX (DMCP-SEC-004): Phase 2 - Check length on NORMALIZED content
    // This prevents bypass attacks using combining characters or zero-width chars
    // that would inflate raw length but collapse after normalization
    if (!options.skipSizeCheck && unicodeCheck.sanitized.length > maxLength) {
      throw markContentRejection(new SecurityError(
        `Content exceeds maximum length of ${maxLength} characters after normalization (${unicodeCheck.sanitized.length} provided)`
      ), 'metadata', 'content_too_large');
    }

    // Skip injection-pattern scanning for verified bundled elements.
    // Content whose SHA-256 matches HASHES.json was reviewed by the DollhouseMCP
    // team before being included in the npm package — false positives from
    // legitimate YAML keys (javascript:) or educational payloads (wget in pentest
    // templates) should not fire CRITICAL alerts at every install.
    // Unicode and YAML-bomb checks above still run unconditionally.
    if (this.isBundledContent(content)) {
      logger.debug('[ContentValidator] Skipping injection scan for verified bundled element');
      return {
        isValid: true,
        sanitizedContent: unicodeCheck.sanitized,
        detectedPatterns: [],
        severity: 'low'
      };
    }

    // Check for injection patterns on ORIGINAL content (to catch encoded attacks)
    // but apply replacements to NORMALIZED content (to preserve normalization)
    const injectionCheck = this.checkInjectionPatterns(
      content,
      unicodeCheck.sanitized,
      detectedPatterns,
      unicodeCheck.highestSeverity,
      maxLength,
      options.contentContext
    );

    // Use highest severity from either Unicode or injection checks
    const finalSeverity = injectionCheck.highestSeverity;

    // Abort if high/critical threats detected
    if (finalSeverity === 'high' || finalSeverity === 'critical') {
      return {
        isValid: false,
        sanitizedContent: injectionCheck.sanitized,
        detectedPatterns,
        severity: finalSeverity
      };
    }

    return {
      isValid: detectedPatterns.length === 0,
      sanitizedContent: injectionCheck.sanitized,
      detectedPatterns,
      severity: finalSeverity
    };
  }

  /** Scan without direction marks so they cannot split a prohibited pattern. */
  static validateProse(content: string, options: ContentValidatorOptions = {}): ContentValidationResult {
    const limit = options.maxLength || SECURITY_LIMITS.MAX_CONTENT_LENGTH;
    if (!options.skipSizeCheck && content.length > limit && UnicodeValidator.withoutDirectionMarks(content) !== content) {
      throw markContentRejection(new SecurityError('Marked prose exceeds maximum length'), 'metadata', 'content_too_large');
    }
    const result = this.validateAndSanitize(UnicodeValidator.withoutDirectionMarks(content), options);
    if (result.isValid && result.sanitizedContent !== undefined) {
      return {...result, sanitizedContent: UnicodeValidator.restoreProseMarks(content, result.sanitizedContent)};
    }
    return result;
  }

  static validateAndSanitizeYamlAware(
    content: string,
    options: ContentValidatorOptions = {},
  ): ContentValidationResult {
    const validation = this.validateProse(content, options);
    const maxLength = options.maxLength ?? SECURITY_LIMITS.MAX_CONTENT_LENGTH;
    if (this.scanYamlContent(content, maxLength, 'prose')) {
      return validation;
    }

    return {
      isValid: false,
      sanitizedContent: '[CONTENT_BLOCKED]',
      detectedPatterns: [
        ...new Set([...(validation.detectedPatterns ?? []), MALICIOUS_YAML_CONTENT_PATTERN]),
      ],
      severity: CRITICAL_SEVERITY,
    };
  }

  /**
   * Validates YAML frontmatter for malicious content
   * SECURITY FIX #364: Added YAML bomb detection to prevent denial of service
   *
   * @param yamlContent - YAML string to validate
   * @param maxLength - Size cap for the content. Defaults to MAX_YAML_LENGTH (64KB,
   *   the frontmatter limit). Callers validating whole pure-YAML documents (e.g.
   *   memory files, capped at 256KB — issue #2329) must pass their own limit.
   *   Values above MAX_CONTENT_LENGTH (500KB) are clamped: an explicit maxLength
   *   overrides RegexValidator's complexity-based ReDoS caps, and the
   *   MALICIOUS_YAML_PATTERNS scan below is bounded by MAX_CONTENT_LENGTH, so
   *   larger content is rejected here rather than scanned or thrown on.
   */
  static validateYamlContent(yamlContent: string, maxLength: number = SECURITY_LIMITS.MAX_YAML_LENGTH,
    scan?: YamlScanOptions): boolean {
    return this.scanYamlContent(yamlContent, maxLength, 'definition', scan);
  }

  private static scanYamlContent(yamlContent: string, maxLength: number, kind: 'definition' | 'prose',
    scan?: YamlScanOptions): boolean {
    const effectiveMaxLength = Math.min(maxLength, SECURITY_LIMITS.MAX_CONTENT_LENGTH);
    if (!this.hasValidYamlLength(yamlContent, effectiveMaxLength)) return false;

    if (this.yamlPreflight(yamlContent, effectiveMaxLength, 'strict')) return false;

    const normalizedContent = this.normalizeYamlForValidation(yamlContent, kind, scan);
    if (normalizedContent === null) return false;

    return !this.hasMaliciousYamlPattern(normalizedContent, scan);
  }

  /**
   * Validate transport-level YAML safety without interpreting scalar text as a
   * content-policy violation. Safe-schema callers use this for code-bearing
   * elements, then enforce their element policy after parsing.
   */
  static validateYamlStructure(yamlContent: string, maxLength: number = SECURITY_LIMITS.MAX_YAML_LENGTH): boolean {
    return this.hasValidYamlLength(yamlContent, maxLength)
      && this.normalizeYamlForValidation(yamlContent, 'structure') !== null;
  }

  private static hasValidYamlLength(yamlContent: string, effectiveMaxLength: number): boolean {
    if (yamlContent.length <= effectiveMaxLength) return true;
    SecurityMonitor.logSecurityEvent({
      type: 'YAML_INJECTION_ATTEMPT',
      severity: 'HIGH',
      source: 'yaml_validation',
      details: `YAML content exceeds maximum length: ${yamlContent.length} > ${effectiveMaxLength}`
    });
    return false;
  }

  static yamlPreflight(source: string, limit: number, mode: YamlReadMode): LoadIssue | undefined {
    if (mode !== 'strict') return undefined;
    const max = Math.min(limit, SECURITY_LIMITS.MAX_CONTENT_LENGTH);
    if (!this.hasValidYamlLength(source, max) || this.hasYamlBombPattern(source, max)
      || this.hasExcessiveAliasAmplification(source) || this.hasCircularAnchorReferences(source)) {
      return loadIssue('content exceeds safe YAML structure limits');
    }
    return undefined;
  }

  static yamlValidation(mode: YamlReadMode, scan?: YamlScanOptions): YamlValidation {
    return new YamlValidation(mode, text => this.hasMaliciousYamlPattern(text, scan));
  }

  static yamlSourceIssue(source: string, mode: YamlReadMode): LoadIssue | undefined {
    // Stored prose is normalized only on the decoded graph. Keep the source intact.
    if (mode === 'stored-memory') return undefined;
    const result = UnicodeValidator.normalizeYamlText(source);
    if (source.includes('\0')) return loadIssue('content contains a non-printable control character');
    if (!result.isValid) return loadIssue('content contains unsafe Unicode characters');
    if (mode === 'strict' && this.hasMaliciousYamlPattern(result.normalizedContent)) {
      return loadIssue('content contains a blocked YAML pattern');
    }
    return undefined;
  }

  private static safeYamlNodes(source: string, strict: boolean, scan?: YamlScanOptions): boolean {
    if (!/[^\p{ASCII}]|\\|!<|%TAG/u.test(source)) return true;
    const check = this.yamlValidation(strict ? 'strict' : 'structure-only', scan);
    try {
      const documents = yaml.loadAll(source, null, {
        schema: yaml.CORE_SCHEMA,
        listener(event, state) { if (event === 'close') check.observe(state); },
      });
      return documents.every(document => !check.check(document, source.length));
    } catch (error) {
      if (error instanceof yaml.YAMLException || isContentRejection(error)) return false;
      throw error;
    }
  }

  private static readonly YAML_PROSE_FIELDS = new Set([
    'description', 'instructions', 'content', 'text', 'body', 'summary', 'message', 'notes', 'prompt',
    'template', 'examples', 'documentation', 'reason', 'rationale', 'sanitizedContent',
  ]);

  static proseFieldValue(field: string, value: string): string {
    return this.YAML_PROSE_FIELDS.has(field) ? UnicodeValidator.withoutDirectionMarks(value) : value;
  }

  private static normalizeYamlForValidation(yamlContent: string, kind: 'definition' | 'prose' | 'structure',
    scan?: YamlScanOptions): string | null {
    // Memory entry prose receives pattern scanning but need not be valid YAML.
    const unicodeResult = kind === 'prose'
      ? UnicodeValidator.normalize(UnicodeValidator.withoutDirectionMarks(yamlContent))
      : UnicodeValidator.normalizeYamlText(yamlContent);
    if (unicodeResult.isValid && (kind === 'prose' || this.safeYamlNodes(yamlContent, kind === 'definition', scan))) {
      return unicodeResult.normalizedContent;
    }
    SecurityMonitor.logSecurityEvent({
      type: 'YAML_UNICODE_ATTACK',
      severity: (unicodeResult.severity?.toUpperCase() || 'MEDIUM') as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
      source: 'yaml_validation',
      details: `Unicode attack detected in YAML: ${unicodeResult.detectedIssues?.join(', ') ?? 'Unsafe YAML node'}`
    });
    return null;
  }

  /**
   * SECURITY FIX #364: Check for YAML bombs before other validation.
   * SECURITY FIX (PR #552 review): Uses RegexValidator for ReDoS protection.
   */
  private static hasYamlBombPattern(yamlContent: string, effectiveMaxLength: number): boolean {
    for (const pattern of this.YAML_BOMB_PATTERNS) {
      // Use RegexValidator to safely check patterns with timeout protection
      // This prevents ReDoS attacks from maliciously crafted YAML
      const isMatch = RegexValidator.validate(yamlContent, pattern, {
        maxLength: effectiveMaxLength,
        rejectDangerousPatterns: false, // Our patterns are trusted
        logEvents: false // We handle logging ourselves
      });

      if (isMatch) {
        SecurityMonitor.logSecurityEvent({
          type: 'YAML_INJECTION_ATTEMPT',
          severity: 'CRITICAL',
          source: 'yaml_bomb_detection',
          details: `YAML bomb pattern detected: ${pattern.source}`,
          metadata: {
            patternType: 'YAML_BOMB',
            contentLength: yamlContent.length
          }
        });

        // Record in telemetry
        ContentValidator.getTelemetry()?.recordBlockedAttack(
          'YAML_BOMB',
          `YAML bomb pattern: ${pattern.source}`,
          'CRITICAL',
          'yaml_validation',
          { patternType: 'YAML_BOMB', contentLength: yamlContent.length }
        );

        return true;
      }
    }
    return false;
  }

  /**
   * SECURITY FIX #364: Count anchor/alias ratio for amplification detection.
   * SECURITY FIX #1298: Uses configurable threshold for easier tuning.
   */
  private static hasExcessiveAliasAmplification(yamlContent: string): boolean {
    const anchorMatches = yamlContent.match(/&\w+/g) || [];
    // Fix #906: Use negative lookbehind to exclude markdown bold (**word**) from
    // matching as YAML aliases. Without this, markdown bold inside YAML strings
    // triggers false-positive amplification detection.
    const aliasMatches = yamlContent.match(/(?<!\*)\*\w+/g) || [];
    const amplificationRatio = anchorMatches.length > 0 ? aliasMatches.length / anchorMatches.length : 0;

    if (amplificationRatio > SECURITY_LIMITS.YAML_BOMB_AMPLIFICATION_THRESHOLD) {
      SecurityMonitor.logSecurityEvent({
        type: 'YAML_INJECTION_ATTEMPT',
        severity: 'HIGH',
        source: 'yaml_amplification_detection',
        details: `Excessive alias amplification detected: ${aliasMatches.length} aliases for ${anchorMatches.length} anchors (ratio: ${amplificationRatio.toFixed(2)})`,
        metadata: {
          anchors: anchorMatches.length,
          aliases: aliasMatches.length,
          ratio: amplificationRatio
        }
      });
      return true;
    }
    return false;
  }

  /**
   * First pass of circular-reference detection: map each anchor to the alias
   * names referenced within its next 5 lines.
   */
  private static buildAnchorReferenceMap(lines: string[]): Map<string, Set<string>> {
    const anchorRefs = new Map<string, Set<string>>();
    for (let i = 0; i < lines.length; i++) {
      const anchorMatch = /&(\w+)/.exec(lines[i]);
      if (anchorMatch) {
        const anchorName = anchorMatch[1];
        // Get references in next 5 lines
        const contextEnd = Math.min(i + 5, lines.length);
        const references = new Set<string>();

        for (let j = i; j < contextEnd; j++) {
          const aliasMatches = lines[j].match(/\*(\w+)/g);
          if (aliasMatches) {
            aliasMatches.forEach(alias => {
              references.add(alias.substring(1)); // Remove * prefix
            });
          }
        }

        anchorRefs.set(anchorName, references);
      }
    }
    return anchorRefs;
  }

  /**
   * SECURITY FIX #364: Detect circular reference chains.
   * SECURITY FIX (PR #552 review): Optimized from O(n²) to O(n) using Set-based lookups.
   */
  private static hasCircularAnchorReferences(yamlContent: string): boolean {
    const anchorRefs = this.buildAnchorReferenceMap(yamlContent.split('\n'));

    // Check for circular references (O(n) with Set lookups)
    for (const [anchor1, refs1] of anchorRefs) {
      for (const refAnchor of refs1) {
        const refs2 = anchorRefs.get(refAnchor);
        // Check if the referenced anchor references back to the original
        if (refs2?.has(anchor1)) {
          SecurityMonitor.logSecurityEvent({
            type: 'YAML_INJECTION_ATTEMPT',
            severity: 'CRITICAL',
            source: 'yaml_bomb_detection',
            details: 'Circular YAML anchor reference detected',
            metadata: { patternType: 'CIRCULAR_REFERENCE' }
          });
          return true;
        }
      }
    }
    return false;
  }

  /** Scan normalized YAML for the MALICIOUS_YAML_PATTERNS set. */
  private static hasMaliciousYamlPattern(normalizedYaml: string, scan?: YamlScanOptions): boolean {
    const pattern = this.blockedYamlPattern(normalizedYaml);
    if (!pattern) return false;
    scan?.onPattern?.(pattern);
    SecurityMonitor.logSecurityEvent({
      type: 'YAML_INJECTION_ATTEMPT', severity: 'CRITICAL', source: 'yaml_validation',
      details: 'Malicious YAML pattern detected: ' + pattern,
    });
    return true;
  }

  static blockedYamlPattern(normalizedYaml: string): string | undefined {
    if (normalizedYaml.length > SECURITY_LIMITS.MAX_CONTENT_LENGTH) return undefined;
    for (const pattern of this.MALICIOUS_YAML_PATTERNS) {
      // These are trusted internal patterns, so we disable ReDoS rejection
      if (RegexValidator.validate(normalizedYaml, pattern, {
        maxLength: SECURITY_LIMITS.MAX_CONTENT_LENGTH,
        rejectDangerousPatterns: false,
        logEvents: false  // Don't log our own security patterns as dangerous
      })) {
        return pattern.source;
      }
    }
    return undefined;
  }

  /**
   * Per-field length policy. Identity-shaped fields keep the strict 1KB
   * cap; long-form fields (`instructions`, `content`) get the same cap
   * as element body content, since they ARE essentially content shaped
   * as YAML frontmatter. Without this split, the install path rejected
   * most non-trivial collection personas at 1024 chars on `instructions`
   * — which is where the prompt definition actually lives.
   *
   * Caught during Phase 4.5 PoC verification on 2026-05-12 attempting to
   * install `dollhouse-expert` from the public collection.
   */
  private static readonly METADATA_FIELD_LENGTH_LIMITS: Record<string, number> = {
    // Long-form prompt / body fields. Match the create-path content limit
    // (validateContentSize uses MAX_CONTENT_LENGTH) so a persona authored
    // locally can also be installed from the collection.
    instructions: SECURITY_LIMITS.MAX_CONTENT_LENGTH,
    content: SECURITY_LIMITS.MAX_CONTENT_LENGTH,
    // Element description is a short summary field with its own dedicated cap
    // (tighter than the generic metadata-field cap); substantive long-form text
    // belongs in instructions/content or nested documentation fields.
    description: SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH,
    // Default for everything else (name, category, author, version,
    // tags-as-string, custom fields) — strict 1KB cap.
  };

  private static fieldLengthLimit(fieldName: string): number {
    return ContentValidator.METADATA_FIELD_LENGTH_LIMITS[fieldName]
      ?? SECURITY_LIMITS.MAX_METADATA_FIELD_LENGTH;
  }

  /**
   * Validates persona metadata fields
   */
  static validateMetadata(metadata: any): ContentValidationResult {
    const detectedPatterns: string[] = [];

    // Check all string fields in metadata
    const checkField = (fieldName: string, value: any) => {
      if (typeof value === 'string') {
        const maxLen = ContentValidator.fieldLengthLimit(fieldName);
        // Check field length first
        if (value.length > maxLen) {
          detectedPatterns.push(`${fieldName}: Field exceeds maximum length of ${maxLen} characters (got ${value.length})`);
          return;
        }

        const result = this.validateAndSanitize(value, { maxLength: maxLen });
        if (!result.isValid || result.detectedPatterns?.length) {
          detectedPatterns.push(`${fieldName}: ${result.detectedPatterns?.join(', ')}`);
        }
      }
    };

    // Validate standard persona fields
    checkField('name', metadata.name);
    checkField('description', metadata.description);
    checkField('category', metadata.category);
    checkField('author', metadata.author);

    // Check any custom fields
    for (const [key, value] of Object.entries(metadata)) {
      if (!['name', 'description', 'category', 'author'].includes(key)) {
        checkField(key, value);
      }
    }

    return {
      isValid: detectedPatterns.length === 0,
      detectedPatterns,
      severity: detectedPatterns.length > 0 ? 'high' : 'low'
    };
  }

  /**
   * Sanitizes a complete persona file (frontmatter + content)
   */
  static sanitizePersonaContent(content: string): string {
    // Extract frontmatter
    const frontmatterMatch = /^---\n([\s\S]*?)\n---/.exec(content);
    
    if (!frontmatterMatch) {
      // No frontmatter, just validate content
      const result = this.validateAndSanitize(content);
      if (!result.isValid && result.severity === 'critical') {
        // FIX: Include specific patterns that triggered the rejection for debugging
        const patterns = result.detectedPatterns?.join(', ') || 'unknown patterns';
        throw new SecurityError(`Critical security threat detected in persona content: ${patterns}`);
      }
      return result.sanitizedContent || content;
    }

    const yamlContent = frontmatterMatch[1];
    const markdownContent = content.substring(frontmatterMatch[0].length);

    // Validate YAML
    if (!this.validateYamlContent(yamlContent)) {
      throw markContentRejection(new SecurityError('Malicious YAML detected in persona frontmatter'));
    }

    // Validate markdown content
    const contentResult = this.validateAndSanitize(markdownContent);
    if (!contentResult.isValid && contentResult.severity === 'critical') {
      // FIX: Include specific patterns that triggered the rejection for debugging
      const patterns = contentResult.detectedPatterns?.join(', ') || 'unknown patterns';
      throw new SecurityError(`Critical security threat detected in persona content: ${patterns}`);
    }

    // Return sanitized content
    return `---\n${yamlContent}\n---${contentResult.sanitizedContent || markdownContent}`;
  }
}
