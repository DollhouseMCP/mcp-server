/**
 * Tool Description ↔ Operation Route Integrity (Issue #535)
 *
 * Cross-validates that operation examples in CRUDE tool descriptions only
 * reference operations belonging to that endpoint per OPERATION_ROUTES.
 *
 * This prevents LLM misrouting caused by misleading examples — e.g., an
 * activate_element example in the CREATE description causes LLMs to call
 * activate_element via mcp_aql_create instead of mcp_aql_read.
 *
 * Intentional cross-references (e.g., "Discover required parameters — use
 * mcp_aql_read: { operation: "introspect" ... }") are exempted when the
 * surrounding text explicitly directs users to the correct endpoint.
 */

import { JSON_SCHEMA, load } from 'js-yaml';
import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import { checkRequestLiterals, findRequestSpans } from '../../../architecture/operation-hints.checks.js';
import { OPERATION_ROUTES, getOperationsForEndpoint } from '../../../../src/handlers/mcp-aql/OperationRouter.js';
import type { CRUDEndpoint } from '../../../../src/handlers/mcp-aql/OperationRouter.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Map from tool name suffix to CRUDE endpoint.
 * mcp_aql_create → CREATE, mcp_aql_read → READ, etc.
 */
const TOOL_ENDPOINT_MAP: Record<string, CRUDEndpoint> = {
  create: 'CREATE',
  read: 'READ',
  update: 'UPDATE',
  delete: 'DELETE',
  execute: 'EXECUTE',
};

type EndpointMode = 'crude' | 'single';

const CRUDE_TOOL_NAMES = ['mcp_aql_create', 'mcp_aql_delete', 'mcp_aql_execute', 'mcp_aql_read', 'mcp_aql_update'];

/** The operations whose quick-start line is rendered from the schema's first example. */
const QUICK_START_OPERATIONS = [
  'approve_cli_permission', 'dollhouse_config', 'get_collection_content', 'import_element',
  'install_collection_content', 'permission_prompt', 'portfolio_element_manager', 'prepare_handoff',
  'resume_from_handoff', 'search_collection_enhanced', 'submit_collection_content',
] as const;

/**
 * The outer operation of every request literal in a description, with ~80
 * characters of context on each side of its `operation: "name"` head for
 * endpoint hints. A nested params.operation is a parameter, not an example.
 */
function extractExampleOperations(description: string): Array<{ operation: string; context: string }> {
  return findRequestSpans(description).flatMap(({ operation, headStart, headEnd }) => operation === undefined ? [] : [{
    operation,
    context: description.slice(Math.max(0, headStart - 80), Math.min(description.length, headEnd + 80)),
  }]);
}

/**
 * Check if an example has an explicit cross-reference hint directing the user
 * to the correct endpoint. E.g., "use mcp_aql_read:" or "via mcp_aql_execute"
 */
function hasExplicitEndpointHint(context: string, correctEndpoint: CRUDEndpoint): boolean {
  const correctToolName = `mcp_aql_${correctEndpoint.toLowerCase()}`;
  // Check for patterns like "use mcp_aql_read", "via mcp_aql_execute"
  return context.includes(correctToolName);
}

/**
 * Request examples in one tool's description whose operation belongs to another
 * endpoint and has no explicit hint naming that endpoint nearby.
 */
function findEndpointViolations(description: string, toolName: string, endpoint: CRUDEndpoint): string[] {
  const violations: string[] = [];
  for (const { operation, context } of extractExampleOperations(description)) {
    const route = OPERATION_ROUTES[operation];
    if (!route) {
      violations.push(`Unknown operation "${operation}" in ${toolName} examples`);
    } else if (route.endpoint !== endpoint && !hasExplicitEndpointHint(context, route.endpoint)) {
      violations.push(
        `Operation "${operation}" is a ${route.endpoint} operation but appears as an example ` +
        `in ${toolName} (${endpoint}) without an explicit endpoint hint. ` +
        `Add "use mcp_aql_${route.endpoint.toLowerCase()}" near the example or move it to the correct tool.`
      );
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Dynamically load tool descriptions
// ---------------------------------------------------------------------------

/**
 * Render the tool descriptions for one endpoint mode. The mode is parsed when
 * the config module is imported, so it is set first and the modules are loaded
 * fresh; module state and the environment are restored afterwards.
 */
async function getToolDescriptions(mode: EndpointMode): Promise<Record<string, string>> {
  const originalMode = process.env.MCP_AQL_ENDPOINT_MODE;
  process.env.MCP_AQL_ENDPOINT_MODE = mode;
  jest.resetModules();
  try {
    const { getMCPAQLTools } = await import('../../../../src/server/tools/MCPAQLTools.js');
    const { OperationRegistry } = await import('../../../../src/handlers/mcp-aql/OperationRegistry.js');
    const operations = new OperationRegistry();
    // Only .tool.description is read; no handler is called.
    const mockHandler = new Proxy({}, {
      get: (_target, key) => key === 'operations' ? operations : () => Promise.resolve({ success: true }),
    });
    const descriptions: Record<string, string> = {};
    for (const { tool } of getMCPAQLTools(mockHandler as unknown as Parameters<typeof getMCPAQLTools>[0])) {
      descriptions[tool.name] = tool.description;
    }
    expect(Object.keys(descriptions).sort()).toEqual(mode === 'crude' ? CRUDE_TOOL_NAMES : ['mcp_aql']);
    return descriptions;
  } finally {
    if (originalMode === undefined) {
      delete process.env.MCP_AQL_ENDPOINT_MODE;
    } else {
      process.env.MCP_AQL_ENDPOINT_MODE = originalMode;
    }
    jest.resetModules();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Tool Description ↔ Operation Route Integrity (Issue #535)', () => {
  let toolDescriptions: Record<string, string>;

  beforeAll(async () => {
    toolDescriptions = await getToolDescriptions('crude');
  });

  it('should have descriptions for all 5 CRUDE tools', () => {
    expect(Object.keys(toolDescriptions).sort()).toEqual([
      'mcp_aql_create',
      'mcp_aql_delete',
      'mcp_aql_execute',
      'mcp_aql_read',
      'mcp_aql_update',
    ]);
  });

  describe('Example operations match their tool endpoint', () => {
    for (const [suffix, endpoint] of Object.entries(TOOL_ENDPOINT_MAP)) {
      const toolName = `mcp_aql_${suffix}`;

      it(`${toolName}: all example operations belong to ${endpoint} or have explicit cross-reference hints`, async () => {
        const descriptions = await getToolDescriptions('crude');
        const description = descriptions[toolName];
        expect(description).toBeDefined();

        expect(extractExampleOperations(description).length).toBeGreaterThan(0);
        expect(findEndpointViolations(description, toolName, endpoint)).toEqual([]);
      });
    }
  });

  describe('"Supported operations" line matches OPERATION_ROUTES', () => {
    for (const [suffix, endpoint] of Object.entries(TOOL_ENDPOINT_MAP)) {
      const toolName = `mcp_aql_${suffix}`;

      it(`${toolName}: "Supported operations" lists exactly the ${endpoint} operations from OPERATION_ROUTES`, async () => {
        const descriptions = await getToolDescriptions('crude');
        const description = descriptions[toolName];

        // Extract the "Supported operations: ..." line
        const supportedMatch = description.match(/Supported operations:\s*([^\n]+)/);
        expect(supportedMatch).toBeTruthy();

        const listedOps = supportedMatch![1].split(',').map(s => s.trim()).filter(Boolean).sort();
        const routerOps = getOperationsForEndpoint(endpoint as CRUDEndpoint).sort();

        expect(listedOps).toEqual(routerOps);
      });
    }
  });

  describe('Agent execution guidance remains actionable', () => {
    it('mcp_aql_execute documents the canonical loop and paused-only continue semantics', async () => {
      const descriptions = await getToolDescriptions('crude');
      const description = descriptions.mcp_aql_execute;

      expect(description).toContain('mcp_aql_create');
      expect(description).toContain('record_execution_step');
      expect(description).toContain('complete_execution');
      expect(description).toContain('paused');
      expect(description).toContain('not the normal next call after execute_agent');
      expect(description).toContain('deliverable_path');
    });

    it('mcp_aql_create documents record_execution_step as the normal post-execute call', async () => {
      const descriptions = await getToolDescriptions('crude');
      const description = descriptions.mcp_aql_create;

      expect(description).toContain('normal next lifecycle call after mcp_aql_execute');
      expect(description).toContain('record_execution_step');
    });
  });

  describe('100% operation example coverage', () => {
    for (const [suffix, endpoint] of Object.entries(TOOL_ENDPOINT_MAP)) {
      const toolName = `mcp_aql_${suffix}`;

      it(`${toolName}: every ${endpoint} operation has at least one example`, async () => {
        const descriptions = await getToolDescriptions('crude');
        const description = descriptions[toolName];
        expect(description).toBeDefined();

        // Extract all operation names mentioned in examples
        const examples = extractExampleOperations(description);
        const exampledOps = new Set(
          examples
            .map(e => e.operation)
            .filter(op => {
              // Only count operations that belong to THIS endpoint
              // (cross-references to other endpoints don't count as coverage)
              const route = OPERATION_ROUTES[op];
              return route && route.endpoint === endpoint;
            })
        );

        const requiredOps = getOperationsForEndpoint(endpoint as CRUDEndpoint);
        const missing = requiredOps.filter(op => !exampledOps.has(op));

        expect(missing).toEqual([]);
      });
    }
  });

  describe('Audit: operation endpoint semantic alignment', () => {
    /**
     * Documents operations whose endpoint assignment may seem surprising
     * but is a deliberate design choice. These are NOT tensions — they
     * are intentional trade-offs that should be preserved.
     *
     * If an operation is moved to a different endpoint, update OPERATION_ROUTES
     * and these expectations will automatically enforce the new assignment.
     */
    const DELIBERATE_PLACEMENTS: Record<string, { endpoint: CRUDEndpoint; rationale: string }> = {
      activate_element: {
        endpoint: 'READ',
        rationale: 'Semantically a read: the element file is read and its content consumed into session context. No data is created, modified, or destroyed.',
      },
      deactivate_element: {
        endpoint: 'READ',
        rationale: 'Semantically a read: signals the element content has been consumed and the session no longer needs it. The element file itself is unchanged.',
      },
      record_execution_step: {
        endpoint: 'CREATE',
        rationale: 'Appends step records — semantically additive (like addEntry). Lower friction than EXECUTE (CONFIRM_SESSION vs CONFIRM_SINGLE_USE)',
      },
    };

    it.each(Object.entries(DELIBERATE_PLACEMENTS))(
      '%s is on %s endpoint (deliberate placement)',
      (operation, { endpoint }) => {
        const route = OPERATION_ROUTES[operation];
        expect(route).toBeDefined();
        expect(route.endpoint).toBe(endpoint);
      }
    );

    it('documents all deliberate non-obvious placements', () => {
      // If you add an operation whose endpoint seems surprising,
      // document it here so future developers understand the rationale.
      expect(Object.keys(DELIBERATE_PLACEMENTS).sort()).toEqual([
        'activate_element',
        'deactivate_element',
        'record_execution_step',
      ]);
    });
  });

  it('mcp_aql_read documents get_execution_state name reuse guidance', async () => {
    const descriptions = await getToolDescriptions('crude');
    const description = descriptions.mcp_aql_read;

    expect(description).toContain('{ operation: "get_execution_state", params: { element_name: "code-reviewer" } }');
    expect(description).toContain('reuse the same element_name you passed to execute_agent');
  });

  it('reads only the outer operation of a request with a nested operation parameter', () => {
    const request = '{ operation: "portfolio_element_manager", params: { operation: "download", element_name: "MyPersona", element_type: "persona" } }';
    expect(extractExampleOperations(request)).toEqual([{ operation: 'portfolio_element_manager', context: request.slice(0, 120) }]);
  });

  it('reads a reordered or quoted request and ignores a quoted nested operation key', () => {
    const quoted = '{ "operation": "portfolio_element_manager", "params": { "operation": "download", "element_name": "MyPersona", "element_type": "persona" } }';
    expect(extractExampleOperations(quoted).map(({ operation }) => operation)).toEqual(['portfolio_element_manager']);
    expect(findEndpointViolations(quoted, 'mcp_aql_create', 'CREATE')).toEqual([]);
    const reordered = '{ params: { element_name: "a", element_type: "persona" }, operation: "delete_element" }';
    expect(extractExampleOperations(reordered).map(({ operation }) => operation)).toEqual(['delete_element']);
  });

  it.each([
    ['single-quoted', "{ operation: 'delete_element', params: { element_name: 'a', element_type: 'persona' } }"],
    ['reordered', '{ params: { element_name: "a", element_type: "persona" }, operation: "delete_element" }'],
  ])('flags a %s request on the wrong endpoint', (_form, request) => {
    expect(findEndpointViolations(request, 'mcp_aql_read', 'READ')).toEqual([
      'Operation "delete_element" is a DELETE operation but appears as an example in mcp_aql_read (READ) ' +
      'without an explicit endpoint hint. Add "use mcp_aql_delete" near the example or move it to the correct tool.',
    ]);
  });

  it('renders exactly one tool in single mode', async () => {
    expect(Object.keys(await getToolDescriptions('single'))).toEqual(['mcp_aql']);
  });

  it('includes a named import package with readable element data', async () => {
    const descriptions = await getToolDescriptions('crude');
    const example = findRequestSpans(descriptions.mcp_aql_create).find(span => span.operation === 'import_element');
    const request = load(example!.text, { schema: JSON_SCHEMA }) as {
      params: { data: { elementName: string; data: unknown } };
    };
    const pkg = request.params.data;
    expect(pkg.elementName).toBeTruthy();
    expect(pkg.data).toMatchObject({ name: pkg.elementName, description: expect.any(String), content: expect.any(String) });
  });

  it("quick starts reuse the schema's examples", async () => {
    const { OperationRegistry } = await import('../../../../src/handlers/mcp-aql/OperationRegistry.js');
    const registry = new OperationRegistry();
    const descriptions = await getToolDescriptions('crude');
    for (const operation of QUICK_START_OPERATIONS) {
      const toolName = `mcp_aql_${OPERATION_ROUTES[operation].endpoint.toLowerCase()}`;
      expect(descriptions[toolName]).toContain(registry.getSchema(operation)?.examples?.[0]);
    }
  });

  it.each(['crude', 'single'] as const)('every request example in every %s tool description is complete', async (mode) => {
    const descriptions = await getToolDescriptions(mode);
    for (const description of Object.values(descriptions)) {
      expect(checkRequestLiterals(description)).toEqual([]);
    }
  });

  it.each(['single', 'crude'] as const)('avoids promising Gatekeeper prompts in %s descriptions', async mode => {
    const descriptions = await getToolDescriptions(mode);
    const { BASE_OPERATION_REGISTRY } = await import('../../../../src/handlers/mcp-aql/OperationRegistry.js');
    const operations = Object.values(BASE_OPERATION_REGISTRY.schemas).map(schema => schema.description);
    for (const description of [...Object.values(descriptions), ...operations]) {
      expect(description).not.toMatch(/confirmation prompt|after the user approves|requires user approval|one confirmation covers|confirm only what the user approved|auto-allowing bypasses the per-operation confirmation gate|leaving only element deny policies|primary human review checkpoint is lost/i);
    }
  });

  it('the single-endpoint description names no CRUDE endpoint', async () => {
    const descriptions = await getToolDescriptions('single');
    expect(descriptions.mcp_aql).not.toMatch(/\bmcp_aql_(?:create|read|update|delete|execute)\b/);
  });
});
