/**
 * IntrospectionResolver - GraphQL-style introspection for MCP-AQL
 *
 * Provides discovery capabilities for LLMs to understand available operations,
 * their parameters, return types, and examples.
 *
 * INTROSPECTION QUERIES:
 * - operations: List all available operations
 * - operation(name): Get details for a specific operation
 * - types: List available types (ElementType, etc.)
 * - type(name): Get details for a specific type
 * - categories: Category format rules + discovery guidance (Issue #631)
 *
 * DESIGN RATIONALE:
 * - Token-efficient: Returns minimal but useful information
 * - Self-documenting: Operations describe themselves
 * - Read-only: Safe to call at any time (no side effects)
 *
 * SCHEMA INTEGRATION (Issue #254):
 * - Schema-driven operations get their metadata from OperationSchema
 * - This ensures single source of truth for schema-driven operations
 */

import { formatOperationCall } from '../../utils/operationCall.js';
import { type OperationRegistry } from './OperationRegistry.js';
import { resolveOperationName, type CRUDEndpoint } from './OperationRouter.js';
import { getMcpAqlEndpointMode } from '../../config/env.js';
import type { EndpointPermissions } from './PermissionGuard.js';
import { ElementType } from './types.js';
import { getAllowedGroupByFields } from '../../services/query/AggregationService.js';
import { VALIDATION_PATTERNS } from '../../security/constants.js';
import {
  schemaToParameterInfo,
  type ParameterInfo,
  type OperationDef,
} from './OperationSchema.js';

// ============================================================================
// Response Types
// ============================================================================

/**
 * Basic information about an operation (used in list responses)
 */
export interface OperationInfo {
  /** Operation name (e.g., 'create_element') */
  name: string;
  /** CRUD endpoint this operation belongs to */
  endpoint: string;
  /** Brief description of what the operation does */
  description: string;
}

export type { ParameterInfo } from './OperationSchema.js';

/**
 * Return type information
 */
export interface TypeInfo {
  /** Type name */
  name: string;
  /** Type kind (enum, object, scalar, union) */
  kind: 'enum' | 'object' | 'scalar' | 'union';
  /** Brief description */
  description?: string;
}

/**
 * Detailed information about a specific operation
 */
export interface OperationDetails {
  /** Operation name */
  name: string;
  /** CRUD endpoint */
  endpoint: string;
  /** MCP tool name (e.g., 'mcp_aql_read') */
  mcpTool: string;
  /** Full description */
  description: string;
  /** Permission flags */
  permissions: EndpointPermissions;
  /** Parameter definitions */
  parameters: ParameterInfo[];
  /** Return type information */
  returns: TypeInfo;
  /** Usage examples */
  examples: string[];
  /** Alternative operation names that resolve to this operation */
  aliases?: string[];
}

/**
 * Detailed type information with enum values or object fields
 */
export interface TypeDetails {
  /** Type name */
  name: string;
  /** Type kind */
  kind: 'enum' | 'object' | 'scalar' | 'union';
  /** Full description */
  description: string;
  /** Enum values (for enum types) */
  values?: string[];
  /** Object fields (for object types) */
  fields?: ParameterInfo[];
  /** Union member types (for union types) */
  members?: string[];
}

/**
 * Format specification for an element type (Issue #715)
 */
export interface FormatSpec {
  /** Element type this spec describes */
  elementType: string;
  /** File format used for storage */
  fileFormat: string;
  /** Required fields in frontmatter */
  requiredFields: string[];
  /** Optional fields in frontmatter */
  optionalFields: string[];
  /** Guidance on using instructions vs content fields */
  dualFieldGuidance: string;
  /** Syntax notes specific to this element type */
  syntaxNotes: string[];
  /** Minimal working example */
  minimalExample: string;
  /** Full-featured example */
  fullExample: string;
  /** Naming conventions for this element type */
  namingConventions: string[];
}

/**
 * Result of an introspection query
 */
export interface IntrospectionResult {
  /** List of operations (for 'operations' query) */
  operations?: OperationInfo[];
  /** Single operation details (for 'operation(name)' query) */
  operation?: OperationDetails | null;
  /** List of types (for 'types' query) */
  types?: TypeInfo[];
  /** Single type details (for 'type(name)' query) */
  type?: TypeDetails | null;
  /** Format specification (for 'format' query) */
  formatSpec?: FormatSpec | FormatSpec[] | null;
  /** Category discovery info (for 'categories' query, Issue #631) */
  categories?: Record<string, unknown>;
}

// ============================================================================
// Type Definitions Registry
// ============================================================================

/**
 * Registry of all types available in MCP-AQL
 * This is the source of truth for type introspection
 */
const TYPE_DEFINITIONS: Record<string, TypeDetails> = {
  ElementType: {
    name: 'ElementType',
    kind: 'enum',
    description: 'The 6 core element types supported by DollhouseMCP',
    values: Object.values(ElementType),
  },
  CRUDEndpoint: {
    name: 'CRUDEndpoint',
    kind: 'enum',
    description: 'CRUDE endpoint categories for operation classification (CRUD + Execute)',
    values: ['CREATE', 'READ', 'UPDATE', 'DELETE', 'EXECUTE'],
  },
  OperationInput: {
    name: 'OperationInput',
    kind: 'object',
    description: 'Standard input structure for all MCP-AQL operations',
    fields: [
      {
        name: 'operation',
        type: 'string',
        required: true,
        description: 'The operation to perform',
      },
      {
        name: 'elementType',
        type: 'ElementType',
        required: false,
        description: 'Element type for element operations',
      },
      {
        name: 'params',
        type: 'object',
        required: false,
        description: 'Operation-specific parameters',
      },
    ],
  },
  OperationResult: {
    name: 'OperationResult',
    kind: 'union',
    description: 'Standard result type for all operations (success or failure)',
    members: ['OperationSuccess', 'OperationFailure'],
  },
  OperationSuccess: {
    name: 'OperationSuccess',
    kind: 'object',
    description: 'Successful operation result',
    fields: [
      {
        name: 'success',
        type: 'boolean',
        required: true,
        description: 'Always true for success',
        default: true,
      },
      {
        name: 'data',
        type: 'unknown',
        required: true,
        description: 'Operation-specific result payload',
      },
    ],
  },
  OperationFailure: {
    name: 'OperationFailure',
    kind: 'object',
    description: 'Failed operation result',
    fields: [
      {
        name: 'success',
        type: 'boolean',
        required: true,
        description: 'Always false for failure',
        default: false,
      },
      {
        name: 'error',
        type: 'string',
        required: true,
        description: 'Human-readable error message',
      },
    ],
  },
  EndpointPermissions: {
    name: 'EndpointPermissions',
    kind: 'object',
    description: 'Safety across the supported inputs of this operation',
    fields: [
      {
        name: 'readOnly',
        type: 'boolean',
        required: true,
        description: 'Whether the operation only reads data',
      },
      {
        name: 'destructive',
        type: 'boolean',
        required: true,
        description: 'Whether the operation can delete or modify data',
      },
    ],
  },
};

// ============================================================================
// Element Format Specifications (Issue #715)
// ============================================================================

/**
 * Map from ElementType value to plural form for normalization.
 * "memories" -> "memory", "personas" -> "persona", etc.
 */
const PLURAL_TO_TYPE: Record<string, string> = {
  personas: 'persona',
  skills: 'skill',
  templates: 'template',
  agents: 'agent',
  memories: 'memory',
  ensembles: 'ensemble',
};

/**
 * Normalize a user-provided type name to an ElementType value.
 * Handles: lowercase, plural forms, leading/trailing whitespace, non-string input.
 */
function normalizeTypeName(name: unknown): string | undefined {
  if (!name || typeof name !== 'string') return undefined;
  const lower = name.trim().toLowerCase();
  if (Object.values(ElementType).includes(lower as ElementType)) {
    return lower;
  }
  return PLURAL_TO_TYPE[lower];
}

// Introspection describes all legal inputs of one operation. The routing group
// alone cannot tell a client whether an operation changes state.
const STATEFUL_READS = new Set([
  'activate_element', 'deactivate_element', 'permission_prompt',
  'open_portfolio_browser', 'open_logs', 'open_metrics', 'open_permissions', 'open_setup',
]);
const DESTRUCTIVE_OPERATIONS = new Set([
  'dollhouse_config', 'portfolio_config', 'sync_portfolio', 'portfolio_element_manager',
  'import_persona', 'import_element', 'configure_oauth', 'setup_github_auth', 'install_collection_content',
]);

function operationPermissions(name: string, endpoint: CRUDEndpoint): EndpointPermissions {
  const destructive = DESTRUCTIVE_OPERATIONS.has(name) || ['UPDATE', 'DELETE', 'EXECUTE'].includes(endpoint);
  return { readOnly: endpoint === 'READ' && !destructive && !STATEFUL_READS.has(name), destructive };
}

const SHARED_NAMING = [
  'Use lowercase kebab-case: my-element-name',
  'Max 100 characters, must start with a letter',
  'Allowed: letters, digits, hyphens, underscores',
];

const SHARED_GATEKEEPER_STRUCTURE_NOTE = 'gatekeeper: Dynamic security policy — takes effect when this element is activated, reverts when deactivated. Structure: { allow?: string[], confirm?: string[], deny?: string[], scopeRestrictions?: { allowedTypes?, blockedTypes? }, externalRestrictions?: { description: string, allowPatterns?: string[], confirmPatterns?: string[], denyPatterns?: string[] } }. Priority: deny > confirm > allow > route default.';

const SHARED_GATEKEEPER_AUTHORING_NOTE = 'gatekeeper authoring: use allow/confirm/deny for exact canonical MCP-AQL operation names like "list_elements", "edit_element", "delete_element", or "execute_agent". Use externalRestrictions for external tool / hook patterns like "Read:*", "Edit:*", "Bash:git status*", or "Bash:rm *". externalRestrictions must stay nested under gatekeeper and must include a non-empty description.';

/**
 * Format specifications for each element type.
 * Returned by introspect query: "format".
 *
 * @see Issue #715 - Proactive LLM guidance for element creation
 */
const FORMAT_SPECS: Record<string, FormatSpec> = {
  persona: {
    elementType: 'persona',
    fileFormat: 'Markdown with YAML frontmatter',
    requiredFields: ['name', 'description'],
    optionalFields: ['version', 'tags', 'author', 'instructions', 'content', 'gatekeeper'],
    dualFieldGuidance: 'instructions: Behavioral directives in command voice ("You ARE...", "ALWAYS...", "NEVER..."). content: Optional background lore, context, or reference material. For personas, instructions is the primary field.',
    syntaxNotes: [
      'File extension: .md',
      'Frontmatter delimited by --- on its own line',
      'Body text after frontmatter becomes the instructions field',
      'No template variable substitution in personas',
      SHARED_GATEKEEPER_STRUCTURE_NOTE,
      SHARED_GATEKEEPER_AUTHORING_NOTE,
    ],
    minimalExample: `---
name: my-persona
description: A helpful assistant
---
You ARE a helpful assistant. ALWAYS be concise and accurate.`,
    fullExample: `---
name: security-analyst
description: Cybersecurity specialist focused on threat modeling
version: 1
tags: [security, analysis]
author: team-lead
gatekeeper:
  allow: [list_elements, search_elements, get_element]
  confirm: [edit_element]
  deny: [delete_element, execute_agent]
---
You ARE a cybersecurity expert with 15 years of experience.
ALWAYS consider threat models before suggesting solutions.
NEVER recommend security through obscurity.
PRIORITIZE defense-in-depth strategies.`,
    namingConventions: [
      ...SHARED_NAMING,
      'Describe the role: security-analyst, code-reviewer, technical-writer',
    ],
  },

  skill: {
    elementType: 'skill',
    fileFormat: 'Markdown with YAML frontmatter',
    requiredFields: ['name', 'description'],
    optionalFields: ['version', 'tags', 'author', 'category', 'instructions', 'content', 'gatekeeper'],
    dualFieldGuidance: 'instructions: Behavioral directives for when the skill is active ("When triggered, ANALYZE...", "ALWAYS check..."). content: Domain knowledge, reference material, checklists, examples. Best practice: use BOTH for rich skills.',
    syntaxNotes: [
      'File extension: .md',
      'Frontmatter delimited by --- on its own line',
      'Body text after frontmatter becomes the content field',
      String.raw`category must match: ^[a-zA-Z][a-zA-Z0-9\-_]{0,20}$`,
      SHARED_GATEKEEPER_STRUCTURE_NOTE,
      SHARED_GATEKEEPER_AUTHORING_NOTE,
    ],
    minimalExample: `---
name: code-review
description: Reviews code for quality issues
---
When reviewing code: ALWAYS check for security vulnerabilities first.`,
    fullExample: `---
name: code-review
description: Reviews code for quality and security
version: 1
tags: [development, quality]
author: dev-team
category: development
gatekeeper:
  allow: [list_elements, search_elements, get_element]
  confirm: [create_element, edit_element]
  deny: [delete_element, execute_agent]
  externalRestrictions:
    description: Review safely while this skill is active
    allowPatterns: [Read:*, Glob:*, Grep:*]
    confirmPatterns: [Edit:*, Write:*, Bash:git push*]
    denyPatterns: [Bash:rm *, WebSearch:*]
---
When reviewing code: ALWAYS check for security vulnerabilities first.
ANALYZE complexity and suggest simplifications.
FORMAT feedback as actionable bullet points.

# Reference Material

## Security Checklist
- SQL injection
- XSS vulnerabilities
- Unvalidated input

## Quality Metrics
- Cyclomatic complexity < 10
- Test coverage > 80%`,
    namingConventions: [
      ...SHARED_NAMING,
      'Describe the capability: code-review, threat-modeling, data-analysis',
    ],
  },

  template: {
    elementType: 'template',
    fileFormat: 'Markdown with YAML frontmatter',
    requiredFields: ['name', 'description'],
    optionalFields: ['version', 'tags', 'author', 'category', 'variables', 'gatekeeper'],
    dualFieldGuidance: 'content (REQUIRED): The template body. Use {{variable_name}} for substitution. instructions: Not typically used for templates. For page-level templates with CSS/JS, use section format instead of plain content.',
    syntaxNotes: [
      'File extension: .md',
      'Variable syntax: {{variable_name}} — simple substitution only',
      'NO Handlebars: {{#if}}, {{#each}}, {{> partial}} are NOT supported',
      'Section format for page templates: <template>HTML with {{vars}}</template> <style>CSS</style> <script>JS</script>',
      'In section format: only <template> is variable-processed; <style> and <script> are raw passthrough (}} is safe there)',
      'Declare variables in frontmatter: variables: [{ name, type, required, description }]',
      'For lists, tables, or conditional content: pass pre-formatted markdown strings as variables',
      String.raw`category must match: ^[a-zA-Z][a-zA-Z0-9\-_]{0,20}$`,
      SHARED_GATEKEEPER_STRUCTURE_NOTE,
      SHARED_GATEKEEPER_AUTHORING_NOTE,
    ],
    minimalExample: `---
name: bug-report
description: Bug report template
variables:
  - { name: summary, type: string, required: true }
  - { name: steps, type: string, required: true }
---
## Bug Report

**Summary:** {{summary}}
**Steps to Reproduce:** {{steps}}`,
    fullExample: `---
name: dashboard-page
description: Full-page dashboard with styles and scripts
variables:
  - { name: title, type: string, required: true }
  - { name: body, type: string, required: false }
---
<template>
<!DOCTYPE html>
<html>
<head><title>{{title}}</title></head>
<body>{{body}}</body>
</html>
</template>

<style>
body { font-family: sans-serif; }
.card { border: 1px solid #ccc; } /* }} safe here */
</style>

<script>
var state = { status: "all" };
function update() { return { bar: baz }; } // }} safe here
</script>`,
    namingConventions: [
      ...SHARED_NAMING,
      'Describe the output: bug-report, meeting-notes, dashboard-page',
    ],
  },

  agent: {
    elementType: 'agent',
    fileFormat: 'Markdown with YAML frontmatter',
    requiredFields: ['name', 'description'],
    optionalFields: ['version', 'tags', 'author', 'instructions', 'content', 'goal', 'activates', 'tools', 'systemPrompt', 'autonomy', 'resilience', 'gatekeeper'],
    dualFieldGuidance: 'instructions: Semantic behavioral profile — personality and approach (distinct from systemPrompt). content: Reference material the agent can consult during execution. goal (RECOMMENDED): Structured goal with template, parameters, and successCriteria. systemPrompt: LLM system prompt for execution context.',
    syntaxNotes: [
      'File extension: .md',
      'goal.template uses {param} placeholders (single braces, NOT {{}})',
      'goal.parameters: array of { name, type, required, description, default? }',
      'goal.successCriteria: string array of completion conditions',
      'activates: { personas?: string[], skills?: string[], memories?: string[], templates?: string[], ensembles?: string[] }',
      'tools: { allowed: string[], denied?: string[] }',
      'autonomy: { maxAutonomousSteps, allowedActions, requireConfirmation } (defaults apply if omitted)',
      'resilience: Governs automatic recovery during execute_agent. { onStepLimitReached?: "pause"|"continue"|"restart", onExecutionFailure?: "pause"|"retry"|"restart-fresh", maxRetries?: number (default 3), maxContinuations?: number (default 10), retryBackoff?: "linear"|"exponential", preserveState?: boolean }. Without resilience, execution pauses at limits and failures (safe default).',
      'activates lifecycle: Elements in activates are automatically activated when execute_agent starts — their gatekeeper policies, instructions, and capabilities become active for the execution duration.',
      'gatekeeper: Dynamic security policy — takes effect when this agent is activated, reverts when deactivated. Gives users composable security control: activate a locked-down agent and writes are blocked; deactivate it and full access returns.',
      SHARED_GATEKEEPER_STRUCTURE_NOTE,
      SHARED_GATEKEEPER_AUTHORING_NOTE,
    ],
    minimalExample: `---
name: code-reviewer
description: Reviews code for quality issues
---
You are a thorough code reviewer.`,
    fullExample: `---
name: code-reviewer
description: Reviews code for quality and security issues
version: 1
tags: [development, security]
author: dev-team
goal:
  template: "Review the code at {path} for {focus_area}"
  parameters:
    - { name: path, type: string, required: true, description: "File or directory" }
    - { name: focus_area, type: string, required: false, description: "security | quality | performance", default: quality }
  successCriteria:
    - All issues documented
    - Severity ratings assigned
    - Fixes suggested
activates:
  skills: [code-review]
  personas: [security-analyst]
tools:
  allowed: [read_file, list_directory]
systemPrompt: Be specific about line numbers and provide concrete fix suggestions.
autonomy:
  maxAutonomousSteps: 10
resilience:
  onStepLimitReached: continue
  onExecutionFailure: retry
  maxRetries: 3
  maxContinuations: 5
  retryBackoff: exponential
gatekeeper:
  allow: [get_element, search_elements, query_elements, list_elements]
  confirm: [execute_agent, edit_element]
  deny: [delete_element]
  externalRestrictions:
    description: Let the agent inspect freely but confirm shell writes
    allowPatterns: [Read:*, Glob:*, Grep:*]
    confirmPatterns: [Edit:*, Write:*, Bash:git push*]
    denyPatterns: [Bash:rm *]
---
You are a thorough code reviewer who prioritizes security.`,
    namingConventions: [
      ...SHARED_NAMING,
      'Describe the agent role: code-reviewer, data-pipeline, report-generator',
    ],
  },

  memory: {
    elementType: 'memory',
    fileFormat: 'YAML',
    requiredFields: ['name', 'description'],
    optionalFields: ['version', 'tags', 'author', 'category', 'retentionDays', 'content', 'gatekeeper'],
    dualFieldGuidance: 'content: Initial entry content added at creation time. instructions: Not typically used for memories. Use addEntry operation to append structured entries after creation.',
    syntaxNotes: [
      'File extension: .yml',
      'Entries are structured YAML objects with timestamp, content, tags, metadata',
      'Use addEntry operation to add entries (not edit_element)',
      'retentionDays controls automatic expiry of entries',
      String.raw`category must match: ^[a-zA-Z][a-zA-Z0-9\-_]{0,20}$`,
      'Naming convention for agent-linked memories: agent-{agent-name}-context',
      'Naming convention for persona-linked memories: persona-{persona-name}-preferences',
      SHARED_GATEKEEPER_STRUCTURE_NOTE,
      SHARED_GATEKEEPER_AUTHORING_NOTE,
    ],
    minimalExample: `# Created via create_element:
{ operation: "create_element", elementType: "memory", params: {
  element_name: "project-context",
  description: "Architecture decisions"
} }`,
    fullExample: `# Created via create_element:
{ operation: "create_element", elementType: "memory", params: {
  element_name: "project-context",
  description: "Architecture decisions and project context",
  content: "Using PostgreSQL for ACID compliance.",
  metadata: { tags: ["architecture", "database"], retentionDays: 365 }
} }

# Add entries via addEntry:
{ operation: "addEntry", params: {
  element_name: "project-context",
  content: "Switched to Redis for caching layer.",
  tags: ["architecture", "cache"]
} }`,
    namingConventions: [
      ...SHARED_NAMING,
      'Agent-linked: agent-{agent-name}-context',
      'Persona-linked: persona-{persona-name}-preferences',
      'Session-scoped: session-context',
      'Domain-specific: project-context, team-decisions',
    ],
  },

  ensemble: {
    elementType: 'ensemble',
    fileFormat: 'Markdown with YAML frontmatter',
    requiredFields: ['name', 'description', 'metadata.elements'],
    optionalFields: ['version', 'tags', 'author', 'content', 'gatekeeper'],
    dualFieldGuidance: 'content: Optional description of how the ensemble coordinates its elements. instructions: Not used for ensembles. The elements array in metadata is the core configuration.',
    syntaxNotes: [
      'File extension: .md',
      'metadata.elements is REQUIRED: array of { name, type, role }',
      'role values: "primary", "support", "override", "monitor", "core"',
      'type must be a valid ElementType: persona, skill, template, agent, memory',
      'Referenced elements must exist in the portfolio',
      'At least one element required; elements validated at creation time',
      SHARED_GATEKEEPER_STRUCTURE_NOTE,
      SHARED_GATEKEEPER_AUTHORING_NOTE,
    ],
    minimalExample: `---
name: security-team
description: Security analysis ensemble
metadata:
  elements:
    - { name: security-analyst, type: persona, role: primary }
    - { name: threat-modeling, type: skill, role: support }
---`,
    fullExample: `---
name: security-team
description: Security analysis ensemble combining analyst persona with threat modeling
version: 1
tags: [security, analysis]
author: team-lead
metadata:
  elements:
    - { name: security-analyst, type: persona, role: primary }
    - { name: threat-modeling, type: skill, role: support }
    - { name: penetration-testing, type: skill, role: support }
---
Coordinates security analysis across multiple domains.
The security-analyst persona provides the behavioral foundation,
while skills supply domain-specific capabilities.`,
    namingConventions: [
      ...SHARED_NAMING,
      'Describe the team or combination: security-team, content-pipeline, full-stack-review',
    ],
  },
};

// ============================================================================
// IntrospectionResolver Class
// ============================================================================

/**
 * Resolver for introspection queries.
 * Provides self-documentation capabilities for MCP-AQL operations.
 */
export class IntrospectionResolver {
  /**
   * Execute an introspection query
   *
   * @param params - Introspection parameters
   * @param params.query - What to introspect: 'operations', 'types', 'format', or 'categories'
   * @param params.name - Optional: specific operation or type name
   * @returns IntrospectionResult with requested information
   */
  static resolve(params: Record<string, unknown>, operations: OperationRegistry): IntrospectionResult {
    const query = (params.query as string) || 'operations';
    const name = params.name as string | undefined;

    switch (query) {
      case 'operations':
        if (name) {
          return { operation: this.getOperationDetails(name, operations) };
        }
        return { operations: this.listOperations(operations) };

      case 'types':
        if (name) {
          return { type: this.getTypeDetails(name) };
        }
        return { types: this.listTypes() };

      case 'format':
        return { formatSpec: this.getFormatSpec(name) };

      // Issue #631: Category discovery — format rules + guidance for live data
      case 'categories':
        return { categories: this.getCategoryInfo() };

      default:
        // Return empty result for unknown query types
        return {};
    }
  }

  /**
   * List all available operations
   *
   * For schema-driven operations, uses description from OperationSchema.
   * For legacy operations, uses description from OPERATION_ROUTES.
   *
   * @see Issue #254 - Single source of truth from schema
   */
  private static listOperations(registry: OperationRegistry): OperationInfo[] {
    const operations: OperationInfo[] = [];

    // Include all operations from OPERATION_ROUTES
    for (const [opName, route] of Object.entries(registry.routes)) {
      // Prefer schema description from any schema (dispatch-driven or introspection-only)
      const schema = registry.getSchema(opName);
      operations.push({
        name: opName,
        endpoint: route.endpoint,
        description: schema?.description || route.description || `${opName} operation`,
      });
    }

    // Sort by endpoint then name for consistent ordering
    return operations.sort((a, b) => {
      const endpointOrder: Record<string, number> = { CREATE: 0, READ: 1, UPDATE: 2, DELETE: 3, EXECUTE: 4 };
      const endpointDiff = (endpointOrder[a.endpoint] ?? 5) - (endpointOrder[b.endpoint] ?? 5);
      if (endpointDiff !== 0) return endpointDiff;
      return a.name.localeCompare(b.name);
    });
  }

  /**
   * Get detailed information about a specific operation
   *
   * Reads metadata from OperationSchema; every route has a schema.
   *
   * @see Issue #254 - Auto-generate introspection from schema
   */
  private static getOperationDetails(name: string, registry: OperationRegistry): OperationDetails | null {
    const canonical = resolveOperationName(name, registry.routes);
    const schema = registry.getSchema(canonical);
    return schema ? this.getSchemaOperationDetails(canonical, schema, registry) : null;
  }

  /**
   * Get operation details from OperationSchema (dispatch-driven or introspection-only)
   *
   * @see Issue #254 - Single source of truth from schema
   * @see Issue #594 - Introspection-only schemas for all operations
   */
  private static getSchemaOperationDetails(name: string, schema: OperationDef, registry: OperationRegistry): OperationDetails {
    // Convert schema returns to TypeInfo, with fallback
    const returns: TypeInfo = schema.returns
      ? { name: schema.returns.name, kind: schema.returns.kind, description: schema.returns.description }
      : { name: 'OperationResult', kind: 'union', description: 'Success with data or failure with error' };

    const route = registry.getRoute(name);
    return {
      name,
      endpoint: schema.endpoint,
      mcpTool: getMcpAqlEndpointMode() === 'single' ? 'mcp_aql' : `mcp_aql_${schema.endpoint.toLowerCase()}`,
      description: schema.description,
      permissions: operationPermissions(name, schema.endpoint as CRUDEndpoint),
      parameters: schemaToParameterInfo(schema.params),
      returns,
      examples: schema.examples || [],
      ...(route?.aliases?.length ? { aliases: route.aliases } : {}),
    };
  }

  /**
   * List all available types
   */
  private static listTypes(): TypeInfo[] {
    return Object.entries(TYPE_DEFINITIONS).map(([name, def]) => ({
      name,
      kind: def.kind,
      description: def.description,
    }));
  }

  /**
   * Get detailed information about a specific type
   */
  private static getTypeDetails(name: string): TypeDetails | null {
    return TYPE_DEFINITIONS[name] || null;
  }

  /**
   * Get format specification for an element type.
   * If name is provided, returns a single spec (or null for unknown types).
   * If name is omitted, returns all specs as an overview.
   *
   * @see Issue #715 - Proactive LLM guidance for element creation
   */
  private static getFormatSpec(name?: string): FormatSpec | FormatSpec[] | null {
    if (!name) {
      // Return all format specs as an overview
      return Object.values(FORMAT_SPECS);
    }

    // Normalize: handle plurals, case, whitespace
    const normalized = normalizeTypeName(name);
    if (!normalized) {
      return null;
    }

    return FORMAT_SPECS[normalized] || null;
  }

  /**
   * Issue #631: Category discovery info — format rules, allowed aggregation fields,
   * and guidance for discovering existing categories via query_elements.
   * IntrospectionResolver is stateless (no portfolio access), so live category data
   * must be fetched via query_elements with aggregate: { group_by: "category" }.
   */
  private static getCategoryInfo(): Record<string, unknown> {
    return {
      formatRules: {
        pattern: VALIDATION_PATTERNS.SAFE_CATEGORY.source,
        description: 'Category names must start with a letter, contain only letters, digits, hyphens, and underscores, and be 1-21 characters long.',
        examples: ['development', 'code-analysis', 'security', 'business', 'communication'],
      },
      supportedTypes: ['persona', 'skill', 'template', 'memory'],
      allowedGroupByFields: getAllowedGroupByFields(),
      discovery: {
        description: "To discover existing categories in your portfolio, call the 'query_elements' operation with a group_by aggregation, as in the examples below.",
        examples: [
          '{ operation: "query_elements", element_type: "skill", params: { aggregate: { count: true, group_by: "category" } } }',
          '{ operation: "query_elements", element_type: "template", params: { aggregate: { count: true, group_by: "category" } } }',
          '{ operation: "query_elements", element_type: "skill", params: { filters: { category: "security" } } }',
        ],
      },
    };
  }

  /**
   * Get operations grouped by endpoint
   * Utility method for documentation generation
   */
  static getOperationsByEndpoint(registry: OperationRegistry): Record<CRUDEndpoint, OperationInfo[]> {
    const grouped: Record<CRUDEndpoint, OperationInfo[]> = {
      CREATE: [],
      READ: [],
      UPDATE: [],
      DELETE: [],
      EXECUTE: [],
    };

    for (const op of this.listOperations(registry)) {
      const endpoint = op.endpoint as CRUDEndpoint;
      if (grouped[endpoint]) {
        grouped[endpoint].push(op);
      }
    }

    return grouped;
  }

  /**
   * Generate a compact summary for token-efficient responses
   */
  static getSummary(registry: OperationRegistry): string {
    const opsByEndpoint = this.getOperationsByEndpoint(registry);
    const lines: string[] = ['MCP-AQL Operations:'];

    for (const [endpoint, ops] of Object.entries(opsByEndpoint)) {
      const opNames = ops.map(o => o.name).join(', ');
      lines.push(`  ${endpoint}: ${opNames}`);
    }

    lines.push(
      `\nTypes: ${Object.keys(TYPE_DEFINITIONS).join(', ')}`,
      `\nFor one operation's parameters, call ${formatOperationCall('introspect', { query: 'operations', name: '<operation>' })}.`,
    );

    return lines.join('\n');
  }

  // ==========================================================================
  // Capabilities (Issue #1760)
  // ==========================================================================

  /**
   * Get server capabilities grouped by user-intent category.
   * Reads category from each operation's schema definition at runtime.
   * Designed for extensibility — additional CapabilitySources (e.g. portfolio
   * elements from the capability index) can be registered via registerSource().
   *
   * @param params - Optional parameters
   * @param params.category - Filter to a specific category
   * @returns CapabilitiesResult with categorized operations
   * @see Issue #1760 - get_capabilities operation
   */
  static getCapabilities(params: Record<string, unknown>, registry: OperationRegistry): Record<string, unknown> {
    const filterCategory = params.category as string | undefined;
    const { categories, sortedCategories, sourceTypes } = this.buildCategoryMap(registry);

    // Apply category filter if requested
    if (filterCategory) {
      return this.filterByCategory(filterCategory, categories, sortedCategories, sourceTypes);
    }

    const totalCapabilities = Object.values(categories).reduce(
      (sum, cat) => sum + cat.capabilities.length, 0
    );

    return {
      categories,
      totalCapabilities,
      sources: sourceTypes,
      hint: `For full parameter details, examples and permissions, call ${formatOperationCall('introspect', { query: 'operations', name: '<operation>' })}.`,
    };
  }

  /**
   * Build the full category map from all registered capability sources.
   * Returns sorted categories with descriptions and merged entries.
   */
  private static buildCategoryMap(registry: OperationRegistry) {
    const mergedMap: Record<string, CapabilityEntry[]> = {};
    const sourceTypes: string[] = [];

    for (const source of capabilitySources) {
      sourceTypes.push(source.sourceType);
      const caps = source.getCapabilities(registry);
      for (const [cat, entries] of Object.entries(caps)) {
        if (!mergedMap[cat]) mergedMap[cat] = [];
        mergedMap[cat].push(...entries);
      }
    }

    // Sort entries within each category alphabetically
    for (const entries of Object.values(mergedMap)) {
      entries.sort((a, b) => a.name.localeCompare(b.name));
    }

    // Sort categories alphabetically ("Other" last)
    const sortedCategories = Object.keys(mergedMap).sort((a, b) => {
      if (a === 'Other') return 1;
      if (b === 'Other') return -1;
      return a.localeCompare(b);
    });

    const categories: Record<string, { description: string; capabilities: CapabilityEntry[] }> = {};
    for (const cat of sortedCategories) {
      categories[cat] = {
        description: CATEGORY_DESCRIPTIONS[cat] || `${cat} operations`,
        capabilities: mergedMap[cat],
      };
    }

    return { categories, sortedCategories, sourceTypes };
  }

  /**
   * Filter the category map to a single matching category (case-insensitive).
   */
  private static filterByCategory(
    filterCategory: string,
    categories: Record<string, { description: string; capabilities: CapabilityEntry[] }>,
    sortedCategories: string[],
    sourceTypes: string[],
  ): Record<string, unknown> {
    const lowerFilter = filterCategory.toLowerCase();
    const filtered: Record<string, typeof categories[string]> = {};
    for (const [catName, catData] of Object.entries(categories)) {
      if (catName.toLowerCase() === lowerFilter) {
        filtered[catName] = catData;
      }
    }
    if (Object.keys(filtered).length === 0) {
      return {
        categories: {},
        availableCategories: sortedCategories,
        hint: `No category matching "${filterCategory}". To see all categories, call ${formatOperationCall('get_capabilities')}.`,
      };
    }
    return {
      categories: filtered,
      sources: sourceTypes,
      hint: `For full details on any operation, call ${formatOperationCall('introspect', { query: 'operations', name: '<operation>' })}.`,
    };
  }

  /**
   * Register an additional capability source.
   * Future element sources (reading from the capability index) can be
   * plugged in here without modifying the get_capabilities handler.
   * @see Issue #1760 - extensibility for portfolio element capabilities
   */
  static registerSource(source: CapabilitySource): void {
    capabilitySources.push(source);
  }

  /**
   * Truncate a description to a brief one-liner.
   * Takes the first sentence (up to first period followed by space or end).
   */
  private static toBrief(description: string): string {
    if (!description || typeof description !== 'string') {
      return 'No description available';
    }
    const match = /^[^.]*\./.exec(description);
    if (match && match[0].length <= 120) {
      return match[0];
    }
    if (description.length <= 120) return description;
    return description.slice(0, 117) + '...';
  }
}

// ============================================================================
// Capability Source System (Issue #1760)
// ============================================================================

/**
 * A single capability entry — represents one thing a user can do.
 */
export interface CapabilityEntry {
  /** Operation or capability name */
  name: string;
  /** One-line description */
  brief: string;
  /** Origin: 'server' for built-in operations, or 'skill:name', 'agent:name', etc. */
  source: string;
  /** CRUDE endpoint (for server operations) */
  endpoint?: string;
  /** Whether this capability is currently active or available to activate */
  status: 'active' | 'available';
}

/**
 * Interface for pluggable capability providers.
 * Implement this to contribute capabilities from new sources (e.g. portfolio elements).
 * @see Issue #1760 - extensibility for portfolio element capabilities
 */
export interface CapabilitySource {
  readonly sourceType: string;
  getCapabilities(registry: OperationRegistry): Record<string, CapabilityEntry[]>;
}

/**
 * Built-in capability source that reads from the operation registry.
 * Groups operations by their schema-declared category field.
 */
class ServerOperationsSource implements CapabilitySource {
  readonly sourceType = 'server';

  getCapabilities(registry: OperationRegistry): Record<string, CapabilityEntry[]> {
    const map: Record<string, CapabilityEntry[]> = {};

    // Collect from OPERATION_ROUTES (the complete operation list)
    for (const [opName, route] of Object.entries(registry.routes)) {
      const schema = registry.getSchema(opName);
      const category = schema?.category || 'Other';
      const brief = IntrospectionResolver['toBrief'](
        schema?.description || route.description || `${opName} operation`
      );

      if (!map[category]) map[category] = [];
      map[category].push({
        name: opName,
        brief,
        source: 'server',
        endpoint: route.endpoint,
        status: 'active',
      });
    }

    // Add schema-only operations not in OPERATION_ROUTES (e.g., introspect, get_capabilities)
    for (const [opName, schema] of Object.entries(registry.schemas)) {
      if (opName in registry.routes) continue;
      const category = schema.category || 'Other';
      const brief = IntrospectionResolver['toBrief'](schema.description);

      if (!map[category]) map[category] = [];
      map[category].push({
        name: opName,
        brief,
        source: 'server',
        endpoint: schema.endpoint,
        status: 'active',
      });
    }

    return map;
  }
}

/**
 * Human-readable descriptions for each capability category.
 * @see Issue #1760 - get_capabilities operation
 */
const CATEGORY_DESCRIPTIONS: Record<string, string> = {
  'Element Lifecycle': 'Create, read, edit, delete, import, export, and validate elements (personas, skills, templates, agents, memories, ensembles).',
  'Element Discovery': 'Search, list, query, and filter elements across your portfolio and connected sources.',
  'Activation': 'Activate and deactivate elements for use in the current session.',
  'Memory': 'Add entries to and clear memory elements.',
  'Template Rendering': 'Render templates with variable substitution.',
  'Agent Execution': 'Execute agents, track progress, record steps, manage handoffs, and control the execution lifecycle.',
  'Security & Permissions': 'Confirm operations, verify challenges, evaluate CLI permissions, and manage approval workflows.',
  'Community Collection': 'Browse, search, install from, and submit to the DollhouseMCP community collection.',
  'Portfolio Management': 'Initialize, sync, configure, and manage your local and GitHub portfolio.',
  'GitHub Authentication': 'Set up, check, and manage GitHub authentication and OAuth configuration.',
  'Intelligence': 'Find similar elements, discover relationships, and search by action verbs using the capability index.',
  'Configuration & Diagnostics': 'Manage server configuration, convert formats, query logs, metrics, and system info.',
  'Management Console': 'Open the portfolio web UI with optional deep-linking. Supports URL parameters to pre-populate search, filter by type or log level, and navigate directly to specific elements or tabs.',
  'System Introspection': 'Discover available operations, types, capabilities, and element format specifications.',
};

/** Registered capability sources. ServerOperationsSource is always present. */
const capabilitySources: CapabilitySource[] = [new ServerOperationsSource()];
