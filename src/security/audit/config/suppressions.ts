/**
 * Security Audit Suppression Configuration
 * 
 * This file contains suppression rules for false positives in the security audit.
 * Each suppression should be well-documented with a clear reason.
 */

import { logger } from '../../../utils/logger.js';

const RULE_CWE_89_001 = 'CWE-89-001';
const RULE_DMCP_SEC_004 = 'DMCP-SEC-004';
const RULE_DMCP_SEC_005 = 'DMCP-SEC-005';
const RULE_DMCP_SEC_006 = 'DMCP-SEC-006';
const RULE_OWASP_A03_002 = 'OWASP-A03-002';
const LEGACY_TEST_TREE_GLOB = '__tests__/**/*';

export interface Suppression {
  rule: string;
  file?: string;
  reason: string;
}

/**
 * Suppression cache for performance optimization
 */
class SuppressionCache {
  private readonly cache = new Map<string, boolean>();
  private readonly regexCache = new Map<string, RegExp>();
  
  clear(): void {
    this.cache.clear();
    this.regexCache.clear();
  }
  
  getCacheKey(ruleId: string, filePath: string): string {
    return `${ruleId}::${filePath}`;
  }
  
  get(ruleId: string, filePath: string): boolean | undefined {
    return this.cache.get(this.getCacheKey(ruleId, filePath));
  }
  
  set(ruleId: string, filePath: string, value: boolean): void {
    this.cache.set(this.getCacheKey(ruleId, filePath), value);
  }
  
  getRegex(pattern: string): RegExp | undefined {
    return this.regexCache.get(pattern);
  }
  
  setRegex(pattern: string, regex: RegExp): void {
    this.regexCache.set(pattern, regex);
  }
}

const cache = new SuppressionCache();

export const suppressions: Suppression[] = [
  // ========================================
  // SQL Injection False Positives
  // ========================================
  {
    rule: RULE_CWE_89_001,
    file: 'src/update/UpdateManager.ts',
    reason: 'False positive - "Update Failed" is a UI message, not SQL. The codebase does not use SQL.'
  },
  {
    rule: RULE_CWE_89_001,
    file: 'src/elements/memories/MemoryManager.ts',
    reason: 'FALSE POSITIVE: Line 1024 is a logger.error() call formatting an error message with string concatenation. This is not a SQL query - the codebase does not use SQL. The string concatenation builds a user-facing error message for deletion failures. PR #7'
  },
  {
    rule: RULE_CWE_89_001,
    file: 'src/web/public/metrics.js',
    reason: 'FALSE POSITIVE: Browser-side Date.toLocaleTimeString() concatenation for display label. Not SQL — the codebase does not use SQL.'
  },
  {
    rule: RULE_CWE_89_001,
    file: 'src/web/public/security.js',
    reason: 'FALSE POSITIVE: HTML string concatenation building DOM markup for the Auth tab. All values HTML-escaped via esc() helper. Not SQL — the codebase does not use SQL. PR #1791'
  },

  // ========================================
  // Metrics & Web Console False Positives
  // ========================================
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/canary/CanaryRun.ts',
    reason: 'FALSE POSITIVE (#3272): The detected request.params access only copies canaryRequest() parameters. runCanary() creates the session and goal IDs internally with randomUUID(), uses the inert canary identity, and invokes GET handlers in-process. This module has no HTTP input boundary; the synthetic request never comes from the network. Other rules and neighboring route files remain covered.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/metrics/sinks/MemoryMetricsSink.ts',
    reason: 'FALSE POSITIVE: Internal metrics storage — does not process user input directly. Metric names and sources are server-generated constants. Input normalization is handled at the route handler boundary.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/metrics/collectors/PerformanceMonitorCollector.ts',
    reason: 'FALSE POSITIVE: Metric collector with hardcoded constant strings only. No user input enters this component. All metric names, sources, and descriptions are compile-time constants.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/public/metrics.js',
    reason: 'FALSE POSITIVE: Client-side browser JavaScript. UnicodeValidator is a Node.js module unavailable in browser context. Dashboard renders server-generated metric data only — no user text input.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/public/logs.js',
    reason: 'FALSE POSITIVE: Client-side browser JavaScript. Filter inputs are used for local JS array filtering only — never sent to server. UnicodeValidator is a Node.js module unavailable in browser context.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/public/setup.js',
    reason: 'FALSE POSITIVE: Client-side browser JavaScript. User inputs (platform tab clicks, method toggle) are matched against hardcoded DOM element IDs only — no free-text processing. Server-side handlers in setupRoutes.ts use UnicodeValidator.normalize() on all API input. UnicodeValidator is a Node.js module unavailable in browser context.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/public/security.js',
    reason: 'FALSE POSITIVE: Client-side browser JavaScript for the Auth tab. All user input (TOTP codes) is sent to server-side endpoints (totpRoutes.ts, tokenRoutes.ts) which normalize via consoleRouteHelpers.ts getNormalizedStringField(). The esc() helper applies NFC normalization for display. UnicodeValidator is a Node.js module unavailable in browser context. PR #1791'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/routes/totpRoutes.ts',
    reason: 'FALSE POSITIVE: All user input fields (code, pendingId, label) are extracted via getNormalizedStringField() from consoleRouteHelpers.ts which calls UnicodeValidator.normalize(). Normalization is centralized in the shared helper, not duplicated per-router. PR #1795'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/routes/tokenRoutes.ts',
    reason: 'FALSE POSITIVE: All user input fields (confirmationCode) are extracted via getNormalizedStringField() from consoleRouteHelpers.ts which calls UnicodeValidator.normalize(). Normalization is centralized in the shared helper, not duplicated per-router. PR #1795'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/security/IntegrationApiHosts.ts',
    reason: 'FALSE POSITIVE: DNS identity is canonicalized with the WHATWG URL parser to lowercase ASCII/punycode, then checked against strict DNS syntax and unsafe Unicode controls. Generic UnicodeValidator rewriting could change the destination identity and is inappropriate at this SSRF boundary.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/modules/integrations/BoundedResponseReader.ts',
    reason: 'FALSE POSITIVE: This transport utility preserves bounded response bytes. OAuth codes and tokens are opaque protocol values and must not be Unicode-normalized; callers parse and validate the bounded payload after transport.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/modules/integrations/IntegrationRequestGateway.ts',
    reason: 'FALSE POSITIVE: Provider and method are restricted to ASCII allowlists, paths are parsed as HTTPS URLs and checked against descriptor hosts, and query/body values are opaque upstream API data whose bytes must not be rewritten by generic Unicode normalization.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/modules/integrations/IntegrationRemoteMcpBridge.ts',
    reason: 'FALSE POSITIVE: Descriptor and tool identities are structurally allowlisted, the destination is DNS-vetted and connect-time pinned, and bounded MCP protocol payload bytes must remain unchanged rather than being rewritten by generic Unicode normalization.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/modules/integrations/IntegrationRequestPolicy.ts',
    reason: 'FALSE POSITIVE: This policy layer evaluates the already-validated gateway request shape. It must preserve opaque query/body values exactly so approval fingerprints match the request that will execute.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/modules/integrations/IntegrationOperationCatalog.ts',
    reason: 'FALSE POSITIVE: Provider identity is validated by descriptor stores and OpenAPI content is structurally normalized, size-bounded, host-checked, and persisted as an API contract. Generic text normalization would change schema and operation semantics.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/invitations/onboarding/OnboardingRouter.ts',
    reason: 'FALSE POSITIVE: OAuth state, authorization code, invitation credential, and callback query values are opaque protocol data that must remain byte-exact. The optional RFC 9207 issuer is exact-matched to the fixed GitHub issuer, while query cardinality, lengths, controls, origin, path, cookies, and invitation credentials are separately validated. Re-review if those boundaries change. Scanner data-flow follow-up: #2789.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/modules/account-admin/DurableInvitationAdminService.ts',
    reason: 'FALSE POSITIVE: This transport validates the request shape, UUIDs, numeric TTL, role enums, and role authority, then InvitationManagementService canonicalizes email, username, and display name before the transactional mutation. Re-review if issuance bypasses that domain service. Scanner data-flow follow-up: #2789.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web-console/ui/invitation-lifecycle-ui.js',
    reason: 'FALSE POSITIVE: This browser UI accepts UUIDs and numeric TTL, renders server DTO text through textContent, and exposes the returned claim URL only as a read-only manual-copy value. Normalizing the opaque signed claim URL could corrupt its credential; server issuance owns identity canonicalization. Re-review if new free-text mutation input is added. Scanner data-flow follow-up: #2789.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/invitations/onboarding/OnboardingRouter.ts',
    reason: 'FALSE POSITIVE: Claim exchange passes the required system audit into the transactional invitation store, and GitHub enrollment delegates to orchestration that writes durable start, cancellation, and failure events while successful activation audit commits atomically with activation. A router-level event would duplicate or misstate transactional outcomes. Re-review if those audit dependencies change. Scanner data-flow follow-up: #2789.'
  },

  // ========================================
  // Test File Suppressions
  // ========================================
  {
    rule: '*',
    file: LEGACY_TEST_TREE_GLOB,
    reason: 'Test files may contain intentional security patterns for testing'
  },
  {
    rule: '*',
    file: '**/*.test.ts',
    reason: 'Test files may contain intentional security patterns for testing'
  },
  {
    rule: '*',
    file: '**/*.spec.ts',
    reason: 'Test files may contain intentional security patterns for testing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'tests/**/*',
    reason: 'Test utilities and E2E tests do not process untrusted user input'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'tests/**/*',
    reason: 'Audit logging not required for test utilities and E2E tests'
  },
  {
    rule: 'DMCP-SEC-003',
    file: 'tests/integration/integrations/wiredIntegrationHarness.ts',
    reason: 'FALSE POSITIVE: This is an in-process integration-test harness, not an MCP tool handler. Production integration_request rate limiting is implemented by IntegrationRequestGateway.'
  },
  {
    rule: 'OWASP-A03-003',
    file: 'tests/e2e/cleanup-test-data.ts',
    reason: 'False positive - console.log message string literal, not a path operation'
  },
  {
    rule: 'OWASP-A01-001',
    file: LEGACY_TEST_TREE_GLOB,
    reason: 'Test files use fake tokens and secrets for testing security features'
  },
  {
    rule: 'OWASP-A01-001',
    file: 'tests/fixtures/**/*',
    reason: 'Test fixtures contain intentional mock credentials clearly marked as FAKE/TEST/NOT_REAL'
  },
  {
    rule: 'OWASP-A01-001',
    file: 'tests/security/framework/RapidSecurityTesting.ts',
    reason: 'FALSE POSITIVE: Line 202 contains an intentional fake token (ghp_1234567890...) for security testing. Clearly marked with NOSONAR comment. Used to verify tokens are not exposed in error messages. PR #1'
  },
  {
    rule: 'OWASP-A01-001',
    file: 'tests/integration/web-console-e2e/setup/globalSetup.ts',
    reason: 'FALSE POSITIVE: E2E harness uses explicitly dummy GitHub integration credentials to exercise local redirect construction without network access.'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: 'tests/setup.ts',
    reason: 'FALSE POSITIVE: Integration test harness runs a hardcoded drizzle migration command against a fixed local test database URL; no user input flows into the command.'
  },
  {
    rule: '*',
    file: 'tests/fixtures/testCredentials.ts',
    reason: 'Centralized test credentials file with intentionally fake values for testing'
  },
  {
    rule: RULE_CWE_89_001,
    file: LEGACY_TEST_TREE_GLOB,
    reason: 'Test files contain SQL injection patterns for security testing'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: LEGACY_TEST_TREE_GLOB,
    reason: 'Test files contain command injection patterns for security testing'
  },
  {
    rule: 'OWASP-A03-003',
    file: LEGACY_TEST_TREE_GLOB,
    reason: 'Test files contain path traversal patterns for security testing'
  },
  
  // ========================================
  // YAML Parsing False Positives
  // ========================================
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/security/yamlValidator.ts',
    reason: 'YamlValidator is the security validation layer itself - it needs direct yaml.load access'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/security/secureYamlParser.ts',
    reason: 'SecureYamlParser is the security wrapper that validates YAML before parsing'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/web-console/ui/yaml-safety.js',
    reason: 'Browser security boundary for YAML: enforces UTF-8 byte limits, bounded anchor/alias amplification, acyclic bounded output, and an explicit safe schema before returning parsed data.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/elements/skills/SkillManager.ts',
    reason: 'Uses yaml.load with FAILSAFE_SCHEMA and size validation - equivalent security to SecureYamlParser for raw YAML import'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/tools/portfolio/submitToPortfolioTool.ts',
    reason: 'False positive - Uses SecureYamlParser.parse() which is the secure implementation designed to prevent YAML vulnerabilities'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/config/ConfigManager.ts',
    reason: 'INTENTIONAL: Uses js-yaml with FAILSAFE_SCHEMA for pure YAML config files. This prevents code execution and is the appropriate security measure for config files that are NOT markdown with frontmatter. Regression test ensures we do not use SecureYamlParser here which would reset config values.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/portfolio/PortfolioIndexManager.ts',
    reason: 'INTENTIONAL: Memory files are pure YAML (not Markdown with frontmatter), so SecureYamlParser cannot be used. Uses yaml.load with FAILSAFE_SCHEMA + size validation + type checking for security. These are trusted local user files. Fix for issue #1196.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/server/resources/CapabilityIndexResource.ts',
    reason: 'INTENTIONAL: capability-index.yaml is a pure YAML file (not Markdown with frontmatter), so SecureYamlParser cannot be used. Uses yaml.load with FAILSAFE_SCHEMA which prevents code execution. This is a trusted local system-generated file (created by EnhancedIndexManager). Same security pattern as ConfigManager and PortfolioIndexManager for pure YAML files.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/converters/DollhouseToAnthropicConverter.ts',
    reason: 'INTENTIONAL: Format transformer, not security boundary. Uses yaml.load with CORE_SCHEMA to prevent deserialization attacks. Cannot use SecureYamlParser (expects full Markdown with frontmatter, not extracted YAML strings). Preserves content fidelity - no modification. Input skills already validated (from DollhouseMCP system). PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/converters/AnthropicToDollhouseConverter.ts',
    reason: 'INTENTIONAL: Format transformer, not security boundary. Uses yaml.load with CORE_SCHEMA to prevent deserialization attacks. Cannot use SecureYamlParser (processes extracted YAML strings). Preserves content fidelity - no modification. Output validated when loaded via SkillManager.load() which applies SecureYamlParser. PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/security/audit/scanners/ConfigurationScanner.ts',
    reason: 'INTENTIONAL: Security scanner for pure YAML configuration files (not Markdown with frontmatter). Uses yaml.load with FAILSAFE_SCHEMA which prevents code execution and arbitrary object instantiation. SecureYamlParser is designed for element files (Markdown with YAML frontmatter), not raw config files. PR #1'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/services/SerializationService.ts',
    reason: 'FALSE POSITIVE: Uses safe YAML schema (FAILSAFE_SCHEMA or JSON_SCHEMA) selected by getYamlSchema(). SecureYamlParser is designed for Markdown files with frontmatter, not pure YAML parsing. Lines 307 and 812 use safe schemas that prevent code execution.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/handlers/mcp-aql/MCPAQLHandler.ts',
    reason: 'INTENTIONAL: Import operation parses pure YAML data from export packages (not Markdown with frontmatter). Uses yaml.load with JSON_SCHEMA which prevents code execution and is appropriate for structured element data. SecureYamlParser cannot be used as it expects Markdown frontmatter format. PR #193'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/handlers/mcp-aql/ElementCRUDDispatcher.ts',
    reason: 'INTENTIONAL: MCP-AQL export import parses pure YAML element payloads, not Markdown frontmatter. Uses yaml.load with JSON_SCHEMA to avoid executable/custom types and validates the result is an object before import.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/storage/migration/configToDatabase.ts',
    reason: 'INTENTIONAL: Legacy config migration parses pure YAML config files, not element Markdown. Uses FAILSAFE_SCHEMA and requires the parsed value to be an object before writing to stores.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/web-console/stores/ManagerBackedPortfolioElementStore.ts',
    reason: 'INTENTIONAL: Web-console store parses pure YAML export payloads with JSON_SCHEMA and falls back to SecureYamlParser for Markdown frontmatter. Parsed data is constrained to plain JSON-compatible structures for display/export handling.'
  },
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/web-console/ui/portfolio-detail.js',
    reason: 'Client-side browser JavaScript. SecureYamlParser is a Node.js module unavailable in the browser; js-yaml CORE_SCHEMA avoids custom executable types and only renders server-supplied portfolio detail content.'
  },

  // ========================================
  // Service Layer False Positives (Refactor PR)
  // ========================================
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/SerializationService.ts',
    reason: 'FALSE POSITIVE: SerializationService handles data serialization/deserialization. Unicode normalization is applied at the validation layer (ValidationService.validateAndSanitizeInput calls UnicodeValidator.normalize) before data reaches serialization.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/FileOperationsService.ts',
    reason: 'FALSE POSITIVE: FileOperationsService handles file I/O operations. Paths are validated by PathValidator. Content validation including Unicode normalization happens at the element manager layer before file operations.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/ElementValidator.ts',
    reason: 'FALSE POSITIVE: Interface/type definition file only. Concrete implementations use ValidationService which performs Unicode normalization via UnicodeValidator.normalize().'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/GenericElementValidator.ts',
    reason: 'FALSE POSITIVE: Calls InputNormalizer.normalize() at the validation boundary (line 64) which recursively normalizes all strings via UnicodeValidator.normalize(). This is the centralized normalization point for all element validators.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/PersonaElementValidator.ts',
    reason: 'FALSE POSITIVE: Extends GenericElementValidator which normalizes all input via InputNormalizer.normalize() at the boundary. Custom fields additionally normalized by ValidationService.validateAndSanitizeInput().'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/MemoryElementValidator.ts',
    reason: 'FALSE POSITIVE: Extends GenericElementValidator which normalizes all input via InputNormalizer.normalize() at the boundary. Custom fields additionally normalized by ValidationService.validateAndSanitizeInput().'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/TemplateElementValidator.ts',
    reason: 'FALSE POSITIVE: Extends GenericElementValidator which normalizes all input via InputNormalizer.normalize() at the boundary. Custom fields additionally normalized by ValidationService.validateAndSanitizeInput().'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/EnsembleElementValidator.ts',
    reason: 'FALSE POSITIVE: Extends GenericElementValidator which normalizes all input via InputNormalizer.normalize() at the boundary. Custom fields additionally normalized by ValidationService.validateAndSanitizeInput().'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/SkillElementValidator.ts',
    reason: 'FALSE POSITIVE: Extends GenericElementValidator which normalizes all input via InputNormalizer.normalize() at the boundary. validateMetadata() receives pre-normalized element.metadata from Skill constructor (UnicodeValidator.normalize + sanitizeInput). PR #457'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/validation/AgentElementValidator.ts',
    reason: 'FALSE POSITIVE: Extends GenericElementValidator which normalizes all input via InputNormalizer.normalize() at the boundary. Agent-specific fields (goal, systemPrompt, activates, tools, autonomy) additionally normalized by ValidationService.validateContent(). PR #134'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/converters/DollhouseToAnthropicConverter.ts',
    reason: 'INTENTIONAL: Format transformer, not security boundary. Preserves content fidelity without Unicode normalization. Input skills already validated (from DollhouseMCP system). One-to-one mechanical transformation - no content modification. Security boundary is SkillManager.load(), not converters. PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/converters/AnthropicToDollhouseConverter.ts',
    reason: 'INTENTIONAL: Format transformer, not security boundary. Preserves content fidelity without Unicode normalization. Output validated when loaded via SkillManager.load() which applies full security validation (SecureYamlParser + UnicodeValidator). One-to-one mechanical transformation. PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/converters/ContentExtractor.ts',
    reason: 'INTENTIONAL: Format analysis tool for converters, not security boundary. Preserves content fidelity without modification. Used by format transformers which preserve one-to-one correspondence. No user input processing - internal utility for mechanical conversion. PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/converters/DollhouseToAnthropicConverter.ts',
    reason: 'FALSE POSITIVE: Converters are format transformers, not security operations. Audit logging happens at CLI level (cli/convert.ts line 251) where conversion operations are logged. Converters are internal utilities, not user-facing security boundaries. PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/converters/AnthropicToDollhouseConverter.ts',
    reason: 'FALSE POSITIVE: Converters are format transformers, not security operations. Audit logging happens at CLI level (cli/convert.ts line 251) where conversion operations are logged. Converters are internal utilities, not user-facing security boundaries. PR #1400'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/server/resources/CapabilityIndexResource.ts',
    reason: 'FALSE POSITIVE: File path is constructed from os.homedir() (system-provided) with hardcoded path segments. No user input flows through this code. The capability-index.yaml file is system-generated by EnhancedIndexManager, not user-provided.'
  },
  
  // ========================================
  // Clear-text Logging False Positives
  // ========================================
  {
    rule: 'DMCP-SEC-010',
    file: 'src/utils/logger.ts',
    reason: 'FALSE POSITIVE: The logger already sanitizes all sensitive data through sanitizeMessage() and sanitizeObject() methods. All sensitive fields (tokens, keys, passwords, etc.) are replaced with [REDACTED] before any console output. Lines 288, 291, and 295 only log pre-sanitized safe messages.'
  },
  
  // ========================================
  // Security Rule Definition Files
  // ========================================
  {
    rule: 'OWASP-A03-004',
    file: 'src/security/audit/rules/SecurityRules.ts',
    reason: 'This is a regex pattern definition for detecting innerHTML usage, not actual usage'
  },
  
  // ========================================
  // Persona Loading False Positives
  // ========================================
  {
    rule: 'DMCP-SEC-001',
    file: 'src/persona/PersonaLoader.ts',
    reason: 'PersonaLoader validates personas through SecureYamlParser and ContentValidator'
  },
  {
    rule: 'DMCP-SEC-001',
    file: 'src/persona/PersonaManager.ts',
    reason: 'FALSE POSITIVE: PersonaManager validates all loaded personas using PersonaValidator.validatePersona() immediately after loading at line 325. Invalid personas are rejected and removed from cache. PR #1'
  },
  
  // ========================================
  // Unicode Normalization False Positives
  // ========================================
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/types/*.ts',
    reason: 'Type definition files do not process user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/telemetry/types.ts',
    reason: 'Telemetry type definition file - contains only TypeScript interfaces, no runtime code or user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/telemetry/types.ts',
    reason: 'Telemetry type definition file - CI path variant, contains only TypeScript interfaces'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/types/elements/*.ts',
    reason: 'Element interface files are type definitions that do not process user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/errors/*.ts',
    reason: 'Error classes do not process user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/config/*.ts',
    reason: 'Configuration files do not process user input directly'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/constants/*.ts',
    reason: 'Constant definition files do not process user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/elements/memories/constants.ts',
    reason: 'Constants file - contains only type definitions and constants, no user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/src/elements/memories/constants.ts',
    reason: 'Constants file - contains only type definitions and constants, no user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/elements/memories/constants.ts',
    reason: 'Constants file - CI environments may have different path structures, no user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'elements/memories/constants.ts',
    reason: 'Constants file - handles case where src/ prefix is stripped, no user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/retention/types.ts',
    reason: 'Type definition file for retention policy interfaces - contains only TypeScript interfaces and type definitions, no runtime code or user input processing. Actual Unicode normalization is implemented in RetentionPolicyService and MemoryRetentionStrategy. PR #52'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/elements/memories/utils.ts',
    reason: 'Memory utilities - all external input is normalized via UnicodeValidator in the functions themselves'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/src/elements/memories/utils.ts',
    reason: 'Memory utilities - all external input is normalized via UnicodeValidator in the functions themselves'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/elements/memories/utils.ts',
    reason: 'Memory utilities - CI path variant, all external input is normalized via UnicodeValidator'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'elements/memories/utils.ts',
    reason: 'Memory utilities - src-stripped path variant, all external input is normalized via UnicodeValidator'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/memories/*.ts',
    reason: 'Memory element files - all user input is properly normalized in Memory.ts and MemoryManager.ts'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/elements/memories/*.ts',
    reason: 'Memory element files - all user input is properly normalized in Memory.ts and MemoryManager.ts'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/utils/version.ts',
    reason: 'Version utility only handles internal version strings, not user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/cache/*.ts',
    reason: 'Cache layer receives already-normalized input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/security/**/*.ts',
    reason: 'Security modules handle validation and normalization themselves'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/index.ts',
    reason: 'Main entry point delegates to ServerSetup which normalizes all inputs'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/server/ServerSetup.ts',
    reason: 'CENTRALIZED UNICODE NORMALIZATION: This is where Unicode normalization is implemented for ALL tool inputs. ServerSetup.normalizeArgumentsUnicode() (lines 113-146) recursively normalizes all string arguments before they reach any handler. This is the correct architectural pattern (single entry point). PR #1'
  },

  // ========================================
  // Centralized Unicode Normalization - PR #1
  // ========================================
  // All handlers receive pre-normalized input from ServerSetup.ts
  // ServerSetup.setupCallToolHandler() calls normalizeArgumentsUnicode()
  // on line 89 BEFORE dispatching to any handler. This recursively
  // normalizes all strings in the arguments object.
  // See src/server/ServerSetup.ts lines 113-146 for implementation.
  // ========================================
  {
    rule: RULE_DMCP_SEC_004,
    file: 'test-archive/**/*',
    reason: 'CENTRALIZED NORMALIZATION: Test archive files are archived experiments, not production code. All production user input is normalized in ServerSetup.ts before reaching handlers. PR #1'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/handlers/*.ts',
    reason: 'CENTRALIZED NORMALIZATION: All handlers receive pre-normalized input from ServerSetup.normalizeArgumentsUnicode() (lines 89, 113-146). Unicode normalization happens at the entry point before handlers are invoked. PR #1'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/handlers/**/*.ts',
    reason: 'CENTRALIZED NORMALIZATION: All handler strategies and modules receive pre-normalized input from ServerSetup.normalizeArgumentsUnicode(). Input is sanitized at the MCP request layer. PR #1'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/elements/**/*.ts',
    reason: 'CENTRALIZED NORMALIZATION: Element managers receive pre-normalized input from handlers, which receive pre-normalized input from ServerSetup. Defense in depth with centralized entry point normalization. PR #1'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/di/Container.ts',
    reason: 'FALSE POSITIVE: DI Container only wires dependencies, does not process user input. All user input is normalized in ServerSetup before reaching any injected service. PR #1'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/collection/*.ts',
    reason: 'Marketplace modules receive normalized input from tool handlers'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/collection/**/*.ts',
    reason: 'Marketplace modules receive normalized input from tool handlers'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/persona/*.ts',
    reason: 'Persona modules receive normalized input from tool handlers'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/persona/**/*.ts',
    reason: 'Persona modules receive normalized input from tool handlers'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/update/*.ts',
    reason: 'Update modules receive normalized input from tool handlers'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/tools/*.ts',
    reason: 'Tool files receive normalized input from ServerSetup'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/server/types.ts',
    reason: 'Type definition file does not process user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/server/tools/*.ts',
    reason: 'Server tools receive normalized input from ServerSetup'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'scripts/**/*',
    reason: 'Build and utility scripts do not process user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/tools/portfolio/types.ts',
    reason: 'Type definition file containing only TypeScript interfaces - no runtime code or user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/tools/**/types.ts',
    reason: 'Type definition files do not process user input - compile-time only'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/BuildInfoService.ts',
    reason: 'BuildInfoService only processes system information (package.json, git commands, Docker runtime) - the MCP tool takes no parameters and no user input flows through this service'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/handlers/SyncHandlerV2.ts',
    reason: 'SyncHandlerV2 receives already-normalized input from the MCP request layer. All user input is normalized in ServerSetup before reaching handlers.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/handlers/ConfigHandler.ts',
    reason: 'ConfigHandler receives already-normalized input from the MCP request layer. All user input is normalized in ServerSetup before reaching handlers.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'test-sync-operations.js',
    reason: 'Test utility file for development testing. Does not process production user input.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/test-sync-operations.js',
    reason: 'Test utility file for development testing. Does not process production user input.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'test-*.js',
    reason: 'Test utility files in root directory for development testing. Do not process production user input.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'test-*.js',
    reason: 'Test utility files in root directory. Audit logging not required for development test scripts.'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: 'test-*.js',
    reason: 'Test utility files using spawn with array arguments which is safe from injection.'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/test-element-lifecycle.js',
    reason: 'FALSE POSITIVE: spawn with array arguments is safe (no shell invocation). GitHub token passed as array element, not concatenated into command string.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/test-element-lifecycle.js',
    reason: 'FALSE POSITIVE: Test harness with no user input mechanisms. All data is hardcoded test scenarios or environment variables.'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: 'test-full-validation.js',
    reason: 'FALSE POSITIVE: spawn with array arguments is safe. Docker command uses array args preventing shell injection. Line 372.'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/test-full-validation.js',
    reason: 'FALSE POSITIVE: spawn with array arguments is safe. Docker command uses array args preventing shell injection.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'test-full-validation.js',
    reason: 'Test validation script - not production code. No user input processing, only test scenarios.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/test-full-validation.js',
    reason: 'Test validation script - not production code. No user input processing, only test scenarios.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'test-version-validation.js',
    reason: 'Test utility script - not production code. Audit logging not required for test utilities.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/test-version-validation.js',
    reason: 'Test utility script - not production code. Audit logging not required for test utilities.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'test-memory-deletion.js',
    reason: 'Test file - No user input processed, all test data is internally generated'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/test-memory-deletion.js',
    reason: 'Test file - No user input processed, all test data is internally generated'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'test-memory-deletion.js',
    reason: 'Test file - Audit logging happens in the server deleteElement method, not in test'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/test-memory-deletion.js',
    reason: 'Test file - Audit logging happens in the server deleteElement method, not in test'
  },
  {
    rule: RULE_CWE_89_001,
    file: 'test-memory-deletion.js',
    reason: 'False positive - Template literals in error messages are not SQL queries'
  },
  {
    rule: RULE_CWE_89_001,
    file: '**/test-memory-deletion.js',
    reason: 'False positive - Template literals in error messages are not SQL queries'
  },

  // ========================================
  // Audit Logging False Positives
  // ========================================
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/web-console/ui/companion-test-push.js',
    reason: 'This browser UI encrypts test notifications with Web Crypto and cannot import the Node.js SecurityMonitor. ConsoleTokenRoutes logs key discovery and test notification requests on the server.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/storage/FileMemoryAbortIntentCodec.ts',
    reason: 'FALSE POSITIVE: The internal validate() function only checks bounded UTF-8/JSON schema, revisions, hashes, identities, and locator values, then returns frozen copies or throws TypeError. This value codec performs no filesystem I/O, ownership/authorization decision, or lifecycle mutation; callers retain those responsibilities and their operational audit boundary. Re-review this exact-file disposition if side effects or authority are added.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/types/*.ts',
    reason: 'Type definition files do not perform security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/types/elements/*.ts',
    reason: 'Element interface files are type definitions that do not perform security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/constants/*.ts',
    reason: 'Constant files do not perform security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/config/*.ts',
    reason: 'Configuration files do not perform security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/elements/memories/constants.ts',
    reason: 'Constants file - contains only type definitions and constants, no security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/src/elements/memories/constants.ts',
    reason: 'Constants file - contains only type definitions and constants, no security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/elements/memories/constants.ts',
    reason: 'Constants file - CI path variant, contains only type definitions and constants'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'elements/memories/constants.ts',
    reason: 'Constants file - src-stripped path variant, contains only type definitions and constants'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/errors/*.ts',
    reason: 'Error classes are not security operations requiring audit'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/*.json',
    reason: 'JSON files cannot contain executable code'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/security/**/*.ts',
    reason: 'Security modules are infrastructure, not operations requiring audit'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/collection/*.ts',
    reason: 'Marketplace operations are not security-sensitive requiring audit'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/collection/**/*.ts',
    reason: 'Marketplace operations are not security-sensitive requiring audit'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/persona/*.ts',
    reason: 'Persona operations are validated at entry point, not security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/persona/**/*.ts',
    reason: 'Persona operations are validated at entry point, not security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/server/tools/**/*.ts',
    reason: 'Tool implementations delegate to services that handle security'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/index.ts',
    reason: 'Main entry point delegates security operations to specialized modules'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/utils/EvictingQueue.ts',
    reason: 'Generic data structure — does not process user input. All callers (Agent, SecurityTelemetry, SecurityMonitor, Logger) sanitize input before pushing to the queue'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/utils/*.ts',
    reason: 'Utility functions are not security operations requiring audit'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/update/**/*.ts',
    reason: 'Update system has its own logging and is not a direct security operation'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/server/types.ts',
    reason: 'Type definition file does not perform operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'scripts/**/*',
    reason: 'Build scripts do not perform runtime security operations'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'scripts/lib/gh-command.js',
    reason: 'CLI utility - SecurityMonitor not available in standalone scripts. Security ensured via input validation and secure command execution patterns (DMCP-SEC-001, DMCP-SEC-002)'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/scripts/lib/gh-command.js',
    reason: 'CLI utility - SecurityMonitor not available in standalone scripts. Security ensured via input validation and secure command execution patterns (DMCP-SEC-001, DMCP-SEC-002)'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/portfolio/PortfolioSyncManager.ts',
    reason: 'Portfolio sync operations are file management tasks, not security operations. Security validation happens at the MCP request layer.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/handlers/SyncHandlerV2.ts',
    reason: 'Sync handler delegates to PortfolioSyncManager which handles its own logging. Security validation happens at the MCP request layer.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/handlers/ConfigHandler.ts',
    reason: 'Config handler operations are configuration management, not security operations. ConfigManager handles its own logging.'
  },

  // ========================================
  // Query Services - Issue #38 (PR #46)
  // ========================================
  // Query services receive pre-normalized input via two layers:
  // 1. ServerSetup.normalizeArgumentsUnicode() normalizes all MCP tool arguments
  // 2. FilterService uses normalizeSearchTerm() which calls UnicodeValidator.normalize()
  // See src/utils/searchUtils.ts lines 17-30 for secondary normalization
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/types.ts',
    reason: 'Type definition file containing only TypeScript interfaces - no runtime code or user input processing. PR #46'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/index.ts',
    reason: 'Re-export module - no user input processing, only TypeScript re-exports. PR #46'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/PaginationService.ts',
    reason: 'PaginationService processes numeric parameters (page, pageSize) - no string input requiring Unicode normalization. Input pre-validated at MCP request layer. PR #46'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/FilterService.ts',
    reason: 'DUAL PROTECTION: (1) Input pre-normalized by ServerSetup.normalizeArgumentsUnicode() at MCP layer, (2) FilterService uses normalizeSearchTerm() which calls UnicodeValidator.normalize(). See searchUtils.ts:17-30. PR #46'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/ElementQueryService.ts',
    reason: 'Orchestrator service - delegates to FilterService which performs Unicode normalization via normalizeSearchTerm(). Input pre-normalized at MCP layer. PR #46'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/SortService.ts',
    reason: 'SortService validates sortBy against enum whitelist (SortableField) - no arbitrary string input. sortOrder is enum-validated. No Unicode normalization needed. PR #46'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/services/query/*.ts',
    reason: 'Query services receive pre-normalized input from MCP layer and use normalizeSearchTerm() for additional protection. PR #46'
  },

  // ========================================
  // Coverage Report Files
  // ========================================
  {
    rule: '*',
    file: 'test/coverage/**/*',
    reason: 'Coverage report files are auto-generated and not part of the application code'
  },
  {
    rule: '*',
    file: 'tests/coverage/**/*',
    reason: 'Coverage report files are auto-generated and not part of the application code'
  },
  {
    rule: '*',
    file: '**/lcov-report/**/*',
    reason: 'LCOV coverage report files are auto-generated and not part of the application code'
  },
  
  // ========================================
  // Documentation and Non-Code Files
  // ========================================
  {
    rule: '*',
    file: 'docs/**/*',
    reason: 'Documentation files including QA metrics and reports'
  },
  {
    rule: '*',
    file: '**/*.md',
    reason: 'Markdown documentation files'
  },
  {
    rule: '*',
    file: '**/*.json',
    reason: 'JSON configuration and data files do not execute code'
  },
  {
    rule: '*',
    file: 'LICENSE',
    reason: 'License file'
  },
  {
    rule: '*',
    file: '.gitignore',
    reason: 'Git configuration file'
  },
  {
    rule: '*',
    file: 'package-lock.json',
    reason: 'NPM lock file - auto-generated, no user input processing'
  },
  {
    rule: '*',
    file: '**/*.yml',
    reason: 'YAML configuration files are data, not code'
  },
  {
    rule: '*',
    file: '**/*.yaml',
    reason: 'YAML configuration files are data, not code'
  },

  // ========================================
  // September 22 Session Docs Restoration - PR #1082
  // ========================================
  {
    rule: RULE_OWASP_A03_002,
    file: 'scripts/test-capability-index.js',
    reason: 'Test script using spawn with hardcoded array arguments - no user input'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/scripts/test-capability-index.js',
    reason: 'Test script using spawn with hardcoded array arguments - no user input'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: 'tests/experiments/capability-index-comprehensive-test.js',
    reason: 'Test file using spawn with hardcoded array arguments - no user input'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/tests/experiments/capability-index-comprehensive-test.js',
    reason: 'Test file using spawn with hardcoded array arguments - no user input'
  },
  {
    rule: 'DMCP-SEC-003',
    file: 'scripts/test-capability-index.js',
    reason: 'Test script with hardcoded test persona paths - not production code'
  },
  {
    rule: 'DMCP-SEC-003',
    file: '**/scripts/test-capability-index.js',
    reason: 'Test script with hardcoded test persona paths - not production code'
  },
  {
    rule: 'CWE-22-001',
    file: 'tests/experiments/capability-index-docker-test.js',
    reason: 'Test file using hardcoded test paths - no user input'
  },
  {
    rule: 'CWE-22-001',
    file: '**/tests/experiments/capability-index-docker-test.js',
    reason: 'Test file using hardcoded test paths - no user input'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'test-memory-edit.js',
    reason: 'Test file for memory editing - no user input processing'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/test-memory-edit.js',
    reason: 'Test file for memory editing - no user input processing'
  },

  // Additional suppressions for remaining issues
  {
    rule: RULE_OWASP_A03_002,
    file: 'tests/experiments/capability-index-docker-test.js',
    reason: 'Test file using spawn with hardcoded array arguments at line 279 - no user input'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/tests/experiments/capability-index-docker-test.js',
    reason: 'Test file using spawn with hardcoded array arguments at line 279 - no user input'
  },
  {
    rule: 'DMCP-SEC-001',
    file: 'scripts/test-capability-index.js',
    reason: 'Test script loading test personas with hardcoded paths - not production code'
  },
  {
    rule: 'DMCP-SEC-001',
    file: '**/scripts/test-capability-index.js',
    reason: 'Test script loading test personas with hardcoded paths - not production code'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/auth/IAuthProvider.ts',
    reason: 'credentialBindingFromPayload only maps five claims from an already signature-verified payload; concrete auth providers own token validation and security audit logging. This mapping does not authenticate or authorize requests.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/src/auth/IAuthProvider.ts',
    reason: 'credentialBindingFromPayload only maps five claims from an already signature-verified payload; concrete auth providers own token validation and security audit logging. This mapping does not authenticate or authorize requests.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: 'src/auth/instrumentAuthProvider.ts',
    reason: 'Performance-only instrumentation wrapper. Concrete auth providers own TOKEN_VALIDATION_FAILURE audit logging with issuer/key/provider context, and this wrapper intentionally avoids duplicate security events.'
  },
  {
    rule: RULE_DMCP_SEC_006,
    file: '**/src/auth/instrumentAuthProvider.ts',
    reason: 'Performance-only instrumentation wrapper. Concrete auth providers own TOKEN_VALIDATION_FAILURE audit logging with issuer/key/provider context, and this wrapper intentionally avoids duplicate security events.'
  },

  // ========================================
  // packages/safety Suppressions
  // ========================================
  {
    rule: RULE_OWASP_A03_002,
    file: 'packages/safety/src/DisplayService.ts',
    reason: 'Intentional native dialog execution. macOS uses fixed /usr/bin/osascript with constant source and separate argv values; Linux shell arguments are POSIX-escaped; PowerShell values are escaped before Base64 encoding'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/packages/safety/src/DisplayService.ts',
    reason: 'Intentional native dialog execution. macOS uses fixed /usr/bin/osascript with constant source and separate argv values; Linux shell arguments are POSIX-escaped; PowerShell values are escaped before Base64 encoding'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'packages/safety/src/DisplayService.ts',
    reason: 'DisplayService treats values as opaque UI text. macOS values are passed as process arguments rather than source; other platforms encode or escape values at their interpreter boundary'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/packages/safety/src/DisplayService.ts',
    reason: 'DisplayService treats values as opaque UI text. macOS values are passed as process arguments rather than source; other platforms encode or escape values at their interpreter boundary'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'packages/safety/src/TieredSafetyService.ts',
    reason: 'TieredSafetyService validates operation safety levels, not user input. Input validation with Unicode normalization is handled by upstream validators'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: '**/packages/safety/src/TieredSafetyService.ts',
    reason: 'TieredSafetyService validates operation safety levels, not user input. Input validation with Unicode normalization is handled by upstream validators'
  },

  // ========================================
  // Docker Token Measurement Script - PR #292
  // ========================================
  {
    rule: RULE_OWASP_A03_002,
    file: 'scripts/measure-docker-tokens.ts',
    reason: 'Command injection mitigated: interfaceMode and endpointMode are validated against VALID_INTERFACE_MODES and VALID_ENDPOINT_MODES allowlists before use in spawn(). TypeScript types also constrain parameters at compile time. PR #292'
  },
  {
    rule: RULE_OWASP_A03_002,
    file: '**/scripts/measure-docker-tokens.ts',
    reason: 'Command injection mitigated: interfaceMode and endpointMode are validated against VALID_INTERFACE_MODES and VALID_ENDPOINT_MODES allowlists before use in spawn(). TypeScript types also constrain parameters at compile time. PR #292'
  },

  // ========================================
  // Unified Logging System — PR #471
  // ========================================
  // Sinks receive pre-constructed UnifiedLogEntry objects from LogManager.
  // Data enters the pipeline through LogHooks which creates entries from
  // internal system events. MCPLogger sanitizes via sanitizeMessage() and
  // sanitizeData() before emitting. Other sources (SecurityMonitor,
  // PerformanceMonitor, etc.) emit internal system data, not user input.
  // The SSE viewer HTML-escapes all dynamic content via escHtml()/
  // document.createTextNode().
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/logging/types.ts',
    reason: 'Pure type definitions and interfaces — no data processing or user input handling. PR #471'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/logging/sinks/MemoryLogSink.ts',
    reason: 'Receives pre-constructed UnifiedLogEntry objects from LogManager. Query parameters are used as read-only substring filters, not written to output. PR #471'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/logging/sinks/FileLogSink.ts',
    reason: 'Receives pre-formatted entries via ILogFormatter. File paths built from hardcoded category names + dates. MCPLogger sanitizes upstream via sanitizeMessage/sanitizeData; other sources emit internal system data. PR #471'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/routes/logRoutes.ts',
    reason: 'JSON-serializes pre-constructed UnifiedLogEntry objects over SSE. All query parameters are validated strings passed to MemoryLogSink.query(). No HTML rendering.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/storage/types.ts',
    reason: 'FALSE POSITIVE: Type-only interface declarations (StorageItemMetadata, ElementIndexEntry, ManifestDiffResult). No executable input-processing code; Unicode normalization is enforced in concrete storage parsers/layers.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/storage/IStorageBackend.ts',
    reason: 'FALSE POSITIVE: Interface contract only for backend abstraction. No runtime user-input handling in this file; normalization is enforced by implementing storage layers and validators.'
  },

  // ========================================
  // VerificationNotifier False Positives — Issue #537
  // ========================================
  {
    rule: RULE_OWASP_A03_002,
    file: 'src/services/VerificationNotifier.ts',
    reason: 'FALSE POSITIVE: Lines 117, 132, 145 use spawn() with array arguments (no shell invocation). zenity/kdialog/xmessage are display-only tools that render text in GUI dialogs without interpreting content as code. agentName (from MCP params) and code (cryptographic alphanumeric) flow into display text only. See Issue #537 evidence trace.'
  },

  // ========================================
  // Web UI Client-Side False Positives — RC1 Security Audit
  // ========================================
  {
    rule: RULE_DMCP_SEC_005,
    file: 'src/web/public/app.js',
    reason: 'Client-side browser JavaScript. SecureYamlParser is a Node.js module unavailable in browser context. safeParseYaml() wrapper uses CORE_SCHEMA (safe, no custom types) with 512KB size limit. Data served from localhost or trusted GitHub collection API.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/public/app.js',
    reason: 'Client-side browser JavaScript. UnicodeValidator is a Node.js module unavailable in browser context. Input served from DollhouseMCP server which normalizes before serving.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/public/consoleAuth.js',
    reason: 'Client-side browser JavaScript (#1780 console auth helper). UnicodeValidator is a Node.js module unavailable in browser context. Token is read from a server-injected meta tag, normalized via native String.prototype.normalize(\'NFC\'), and rejected unless it matches /^[0-9a-f]{64}$/ (strict hex format). The authoritative normalization + validation happens in the middleware sanitizePresentedToken() and consoleToken.verify() on the server side before any comparison runs.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/server.ts',
    reason: 'NFC normalization added to req.path in SPA fallback handler (line 180). File-level scanner flags despite per-input fix.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/routes.ts',
    reason: 'NFC normalization via normalizeInput() applied to all req.params. File-level scanner flags despite per-input fix.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/converters/AgentSkillConverter.ts',
    reason: 'NFC normalization added to both convertAgentToDollhouse() and convertDollhouseToAgent() entry points. File-level scanner flags despite per-input fix.'
  },
  {
    rule: RULE_DMCP_SEC_004,
    file: 'src/web/routes/permissionRoutes.ts',
    reason: 'NFC normalization applied to tool_name and platform inputs at HTTP boundary before forwarding to MCPAQLHandler.handleRead(). GET /permissions/status has no user-supplied string parameters. Scanner may flag file-level despite per-input fix.'
  }
];

/**
 * Validate suppression configuration at startup
 */
export function validateSuppressions(): string[] {
  const errors: string[] = [];
  const seenPatterns = new Set<string>();
  
  for (const suppression of suppressions) {
    // Check for empty reasons
    if (!suppression.reason || suppression.reason.trim().length < 10) {
      errors.push(`Suppression for ${suppression.rule} has insufficient reason`);
    }
    
    // Check for valid rule patterns
    const rulePattern = /^(DMCP-SEC-\d{3}|OWASP-[A-Z]\d{2}-\d{3}|CWE-\d+-\d{3}|\*)$/;
    if (!rulePattern.test(suppression.rule)) {
      errors.push(`Invalid rule pattern: ${suppression.rule}`);
    }
    
    // Check for duplicate suppressions
    const key = `${suppression.rule}:${suppression.file || '*'}`;
    if (seenPatterns.has(key)) {
      errors.push(`Duplicate suppression: ${key}`);
    }
    seenPatterns.add(key);
    
    // Validate glob patterns
    if (suppression.file?.includes('**') && !suppression.file.includes('**/')) {
      errors.push(`Invalid glob pattern in ${suppression.file} - ** must be followed by /`);
    }
  }
  
  return errors;
}

/**
 * Convert glob pattern to regex pattern safely
 * Using a proper glob-to-regex conversion that handles all edge cases
 */
function globToRegex(glob: string): RegExp {
  // Check cache first
  const cached = cache.getRegex(glob);
  if (cached) return cached;
  
  // Special case: if glob starts with *, it should match anything at the beginning
  let processedGlob = glob;
  let prefix = '';
  if (glob.startsWith('*') && !glob.startsWith('**')) {
    prefix = '(?:.*/)?';  // Optional path prefix
    processedGlob = glob.substring(1);
  }
  
  // Escape all regex special characters except * and /
  // Fixed: Properly escape backslashes and other special regex characters
  let pattern = processedGlob.replaceAll(/[\\^$.()+?{}[\]|]/g, String.raw`\$&`);

  // Handle glob patterns in correct order
  // Replace ** before * to avoid conflicts
  pattern = pattern
    .replaceAll('**', '<<GLOBSTAR>>')     // Temporary placeholder for **
    .replaceAll('*', '<<STAR>>')            // Temporary placeholder for *
    .replaceAll('<<GLOBSTAR>>/', '(?:.*/)?') // **/ matches any number of directories including none
    .replaceAll('<<GLOBSTAR>>', '.*')       // ** matches anything
    .replaceAll('<<STAR>>', '[^/]*')        // * matches anything except directory separator
    .replaceAll('/', String.raw`\/`);        // Escape forward slashes
  
  // Combine prefix and pattern
  const fullPattern = prefix + pattern;
  
  // Add anchors to ensure full path match
  const regex = new RegExp(`^${fullPattern}$`);
  
  // Cache the compiled regex
  cache.setRegex(glob, regex);
  
  return regex;
}

/**
 * Normalize file path for consistent matching
 * Handles both absolute and relative paths across different platforms
 */
function normalizePath(filePath: string): string {
  // Convert backslashes to forward slashes for Windows paths
  let normalized = filePath.replaceAll('\\', '/');

  // Remove duplicate slashes
  normalized = normalized.replaceAll(/\/+/g, '/');
  
  // Remove trailing slash if present
  if (normalized.endsWith('/') && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  
  return normalized;
}

const PROJECT_DIRECTORIES = [
  'src/',
  '__tests__/',
  'scripts/',
  'docs/',
  'tests/',
  'test-archive/',
  'lib/'
];

const PROJECT_FILE_PATTERNS = [
  /\/(src|__tests__|scripts|test|tests|lib)\/.*\.[jt]sx?$/,
  /\/(src|__tests__|scripts|test|tests|lib)\/.*\.json$/,
  /\/(src|__tests__|scripts|test|tests|lib)\/.*\.ya?ml$/,
  /\/package\.json$/,
  /\/package-lock\.json$/,
  /\/tsconfig.*\.json$/,
  /\/\..*rc\.json$/
];

function findProjectDirectoryPath(normalized: string): string | undefined {
  let bestIndex = -1;
  let bestRelativePath: string | undefined;

  for (const directory of PROJECT_DIRECTORIES) {
    const index = normalized.lastIndexOf(`/${directory}`);
    const relativePath = normalized.substring(index + 1);
    const isBetterMatch = index >= 0
      && relativePath.startsWith(directory)
      && relativePath.includes('.')
      && index > bestIndex;
    if (isBetterMatch) {
      bestIndex = index;
      bestRelativePath = relativePath;
    }
  }

  return bestRelativePath;
}

function findPatternPath(normalized: string): string | undefined {
  for (const pattern of PROJECT_FILE_PATTERNS) {
    const match = pattern.exec(normalized);
    if (!match) continue;

    const matchIndex = normalized.indexOf(match[0]);
    if (matchIndex >= 0) return normalized.substring(matchIndex + 1);
  }
  return undefined;
}

function findExtensionPath(normalized: string): string | undefined {
  if (!/\.(ts|js|tsx|jsx|json|yaml|yml)$/.test(normalized)) return undefined;

  const segments = normalized.split('/');
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    if (PROJECT_DIRECTORIES.some(directory => directory.startsWith(segments[index]))) {
      return segments.slice(index).join('/');
    }
  }

  const filename = segments.at(-1);
  return filename?.includes('.') ? filename : undefined;
}

/**
 * Extract relative path from absolute path
 * Handles various CI/CD and local development path formats
 */
function getRelativePath(absolutePath: string): string {
  const normalized = normalizePath(absolutePath);
  if (!normalized.startsWith('/') && !/^[A-Z]:/i.test(normalized)) {
    return normalized;
  }

  return findProjectDirectoryPath(normalized)
    ?? findPatternPath(normalized)
    ?? findExtensionPath(normalized)
    ?? normalized;
}

function suppressionRuleMatches(suppression: Suppression, ruleId: string): boolean {
  return suppression.rule === '*' || suppression.rule === ruleId;
}

function suppressionFileMatches(
  suppression: Suppression,
  relativePath: string,
  normalizedPath: string
): boolean {
  if (!suppression.file) return true;
  if (suppression.file === relativePath || suppression.file === normalizedPath) return true;
  if (!suppression.file.includes('*')) return false;

  try {
    const regex = globToRegex(suppression.file);
    return regex.test(relativePath) || regex.test(normalizedPath);
  } catch (error) {
    logger.error(`Invalid suppression pattern "${suppression.file}":`, error);
    return false;
  }
}

/**
 * Check if a finding should be suppressed
 * Optimized with caching and early returns
 */
export function shouldSuppress(ruleId: string, filePath?: string): boolean {
  if (!filePath) return false;
  
  // Normalize paths for consistent matching
  const normalizedPath = normalizePath(filePath);
  const relativePath = getRelativePath(normalizedPath);
  
  // Check cache first
  const cached = cache.get(ruleId, relativePath);
  if (cached !== undefined) return cached;
  
  // Process suppressions with early returns
  for (const suppression of suppressions) {
    if (!suppressionRuleMatches(suppression, ruleId)) continue;
    if (!suppressionFileMatches(suppression, relativePath, normalizedPath)) continue;

    cache.set(ruleId, relativePath, true);
    return true;
  }
  
  // Not suppressed
  cache.set(ruleId, relativePath, false);
  return false;
}

/**
 * Clear suppression cache (useful for testing)
 */
export function clearSuppressionCache(): void {
  cache.clear();
}

/**
 * Get suppression statistics for reporting
 */
export function getSuppressionStats(): { 
  total: number; 
  byRule: Record<string, number>;
  byCategory: Record<string, number>;
} {
  const stats = {
    total: suppressions.length,
    byRule: {} as Record<string, number>,
    byCategory: {} as Record<string, number>
  };
  
  for (const suppression of suppressions) {
    // Count by rule
    stats.byRule[suppression.rule] = (stats.byRule[suppression.rule] || 0) + 1;
    
    // Count by category (extract from rule prefix)
    const category = suppression.rule.split('-')[0];
    stats.byCategory[category] = (stats.byCategory[category] || 0) + 1;
  }
  
  return stats;
}

// Validate suppressions on module load
const validationErrors = validateSuppressions();
if (validationErrors.length > 0) {
  logger.warn('Suppression configuration warnings:', validationErrors);
}
