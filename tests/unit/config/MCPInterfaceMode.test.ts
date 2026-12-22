/**
 * Tests for the removed MCP_INTERFACE_MODE setting and the MCP-AQL endpoint mode.
 *
 * Explicit discrete mode stops startup. Other removed settings produce warnings. MCP_AQL_ENDPOINT_MODE selects 5 CRUDE tools or 1 unified tool.
 */

import { OperationRegistry } from '../../../src/handlers/mcp-aql/OperationRegistry.js';
import { checkInterfaceSettings, REMOVED_AQL_MODE_WARNING, REMOVED_INTERFACE_MODE_WARNING } from '../../../src/config/env.js';
import { describe, it, expect, afterEach, jest } from '@jest/globals';

describe('Removed MCP_INTERFACE_MODE setting', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  it('reports nothing when the setting is absent', () => {
    expect(checkInterfaceSettings({})).toEqual([]);
    expect(checkInterfaceSettings({ MCP_INTERFACE_MODE: undefined })).toEqual([]);
  });

  it.each(['MCP_INTERFACE_MODE', 'MCP_AQL_MODE'])('refuses explicit discrete mode via %s', key => {
    expect(() => checkInterfaceSettings({ [key]: ' Discrete ' })).toThrow(`${key}=discrete`);
    expect(() => checkInterfaceSettings({ [key]: 'discrete' })).toThrow('docs/guides/migration-from-legacy-tools.md');
  });

  it.each(['mcpaql', '', 'x; rm -rf'])('warns once for value %j without echoing it', value => {
    const warnings = checkInterfaceSettings({ MCP_INTERFACE_MODE: value });
    expect(warnings).toEqual([REMOVED_INTERFACE_MODE_WARNING]);
    if (value !== '') {
      expect(warnings.join('\n')).not.toContain(value);
    }
  });

  it('parsing ignores the removed key', async () => {
    process.env.MCP_INTERFACE_MODE = 'discrete';
    delete process.env.MCP_AQL_ENDPOINT_MODE;
    jest.resetModules();

    const { env } = await import('../../../src/config/env.js');
    expect(Object.hasOwn(env, 'MCP_INTERFACE_MODE')).toBe(false);
    expect(env.MCP_AQL_ENDPOINT_MODE).toBe('crude');
  });

  it('getMcpAqlEndpointMode returns the parsed endpoint mode', async () => {
    process.env.MCP_AQL_ENDPOINT_MODE = 'single';
    jest.resetModules();

    const { env, getMcpAqlEndpointMode } = await import('../../../src/config/env.js');
    expect(getMcpAqlEndpointMode()).toBe(env.MCP_AQL_ENDPOINT_MODE);
    expect(getMcpAqlEndpointMode()).toBe('single');
  });
});

describe('MCP-AQL endpoint mode configuration', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  describe('MCP_AQL_ENDPOINT_MODE Configuration', () => {
    it('should default to crud mode when not set', async () => {
      delete process.env.MCP_AQL_ENDPOINT_MODE;
      jest.resetModules();

      const { env } = await import('../../../src/config/env.js');
      expect(env.MCP_AQL_ENDPOINT_MODE).toBe('crude');
    });

    it('should accept single mode', async () => {
      process.env.MCP_AQL_ENDPOINT_MODE = 'single';
      jest.resetModules();

      const { env } = await import('../../../src/config/env.js');
      expect(env.MCP_AQL_ENDPOINT_MODE).toBe('single');
    });

    it('should accept crud mode', async () => {
      process.env.MCP_AQL_ENDPOINT_MODE = 'crude';
      jest.resetModules();

      const { env } = await import('../../../src/config/env.js');
      expect(env.MCP_AQL_ENDPOINT_MODE).toBe('crude');
    });
  });

  describe('Removed MCP_AQL_MODE setting', () => {
    it.each(['single', 'crude', '', 'invalid'])('warns once and ignores %j', async value => {
      process.env.MCP_AQL_MODE = value;
      delete process.env.MCP_AQL_ENDPOINT_MODE;
      jest.resetModules();
      const { env, getMcpAqlEndpointMode } = await import('../../../src/config/env.js');
      expect(Object.hasOwn(env, 'MCP_AQL_MODE')).toBe(false);
      expect(getMcpAqlEndpointMode()).toBe('crude');
      expect(checkInterfaceSettings({ MCP_AQL_MODE: value })).toEqual([REMOVED_AQL_MODE_WARNING]);
      expect(REMOVED_AQL_MODE_WARNING).toContain('Set MCP_AQL_ENDPOINT_MODE');
    });

    it('uses the explicit endpoint mode and reports both removed settings', async () => {
      process.env.MCP_AQL_MODE = 'crude';
      process.env.MCP_AQL_ENDPOINT_MODE = 'single';
      jest.resetModules();
      const { getMcpAqlEndpointMode } = await import('../../../src/config/env.js');
      expect(getMcpAqlEndpointMode()).toBe('single');
      expect(checkInterfaceSettings({ MCP_AQL_MODE: 'crude', MCP_INTERFACE_MODE: 'mcpaql' }))
        .toEqual([REMOVED_INTERFACE_MODE_WARNING, REMOVED_AQL_MODE_WARNING]);
    });
  });
});

describe('Tool Registration by Endpoint Mode', () => {
  describe('MCP-AQL Mode Tool Registration', () => {
    it('should return 4 CRUD tools when endpoint mode is crud', async () => {
      process.env.MCP_AQL_ENDPOINT_MODE = 'crude';
      jest.resetModules();

      const { getMCPAQLTools } = await import('../../../src/server/tools/MCPAQLTools.js');

      // Create a mock handler
      const mockHandler = {
        operations: new OperationRegistry(),
        handleCreate: jest.fn(),
        handleRead: jest.fn(),
        handleUpdate: jest.fn(),
        handleDelete: jest.fn(),
        handleExecute: jest.fn(),
      } as any;

      const tools = getMCPAQLTools(mockHandler);

      // Issue #244: Added EXECUTE endpoint making 5 CRUDE tools
      expect(tools).toHaveLength(5);
      expect(tools.map(t => t.tool.name)).toEqual([
        'mcp_aql_create',
        'mcp_aql_read',
        'mcp_aql_update',
        'mcp_aql_delete',
        'mcp_aql_execute',
      ]);
    });

    it('should return 1 unified tool when endpoint mode is single', async () => {
      process.env.MCP_AQL_ENDPOINT_MODE = 'single';
      jest.resetModules();

      const { getMCPAQLTools } = await import('../../../src/server/tools/MCPAQLTools.js');

      // Create a mock handler
      const mockHandler = {
        operations: new OperationRegistry(),
        handleCreate: jest.fn(),
        handleRead: jest.fn(),
        handleUpdate: jest.fn(),
        handleDelete: jest.fn(),
        handleExecute: jest.fn(),
      } as any;

      const tools = getMCPAQLTools(mockHandler);

      expect(tools).toHaveLength(1);
      expect(tools[0].tool.name).toBe('mcp_aql');
    });

    // Issue #244: Renamed to CRUDE to include EXECUTE
    it('should include correct annotations for CRUDE tools', async () => {
      process.env.MCP_AQL_ENDPOINT_MODE = 'crude';
      jest.resetModules();

      const { getMCPAQLTools } = await import('../../../src/server/tools/MCPAQLTools.js');

      const mockHandler = {
        operations: new OperationRegistry(),
        handleCreate: jest.fn(),
        handleRead: jest.fn(),
        handleUpdate: jest.fn(),
        handleDelete: jest.fn(),
        handleExecute: jest.fn(),
      } as any;

      const tools = getMCPAQLTools(mockHandler);
      const toolMap = new Map(tools.map(t => [t.tool.name, t.tool]));

      // CREATE: additive, non-destructive
      expect(toolMap.get('mcp_aql_create')?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
      });

      // READ: safe, read-only
      expect(toolMap.get('mcp_aql_read')?.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
      });

      // UPDATE: modifying, destructive
      expect(toolMap.get('mcp_aql_update')?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
      });

      // DELETE: destructive
      expect(toolMap.get('mcp_aql_delete')?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
      });

      // EXECUTE: potentially destructive - agents can perform any action (Issue #244)
      expect(toolMap.get('mcp_aql_execute')?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
      });
    });
  });
});

describe('Token Estimation', () => {
  it('should estimate token count for registered tools', async () => {
    process.env.MCP_AQL_ENDPOINT_MODE = 'crude';
    jest.resetModules();

    const { getMCPAQLTools } = await import('../../../src/server/tools/MCPAQLTools.js');
    const { ToolRegistry } = await import('../../../src/handlers/ToolRegistry.js');

    const mockHandler = {
        operations: new OperationRegistry(),
      handleCreate: jest.fn(),
      handleRead: jest.fn(),
      handleUpdate: jest.fn(),
      handleDelete: jest.fn(),
    } as any;

    // Create a registry and register MCP-AQL tools
    const registry = new ToolRegistry();
    const tools = getMCPAQLTools(mockHandler);
    registry.registerMany(tools);

    // Token estimate should be reasonable (> 0, < 10000 for 4 tools)
    const tokenEstimate = registry.getToolTokenEstimate();
    expect(tokenEstimate).toBeGreaterThan(0);
    expect(tokenEstimate).toBeLessThan(10000);
  });

  it('should return detailed token stats per tool', async () => {
    process.env.MCP_AQL_ENDPOINT_MODE = 'crude';
    jest.resetModules();

    const { getMCPAQLTools } = await import('../../../src/server/tools/MCPAQLTools.js');
    const { ToolRegistry } = await import('../../../src/handlers/ToolRegistry.js');

    const mockHandler = {
        operations: new OperationRegistry(),
      handleCreate: jest.fn(),
      handleRead: jest.fn(),
      handleUpdate: jest.fn(),
      handleDelete: jest.fn(),
      handleExecute: jest.fn(),
    } as any;

    const registry = new ToolRegistry();
    const tools = getMCPAQLTools(mockHandler);
    registry.registerMany(tools);

    const stats = registry.getToolTokenStats();

    // Issue #244: Added EXECUTE endpoint making 5 CRUDE tools
    expect(stats.count).toBe(5);
    expect(stats.tools).toHaveLength(5);
    expect(stats.total).toBeGreaterThan(0);

    // Each tool should have a name and positive token count
    stats.tools.forEach(tool => {
      expect(tool.name).toBeTruthy();
      expect(tool.tokens).toBeGreaterThan(0);
    });

    // Total should equal sum of individual tool tokens
    const calculatedTotal = stats.tools.reduce((sum, t) => sum + t.tokens, 0);
    expect(stats.total).toBe(calculatedTotal);
  });

  it('keeps the CRUDE tool set within its token budget', async () => {
    jest.resetModules();

    const { getMCPAQLTools } = await import('../../../src/server/tools/MCPAQLTools.js');
    const { ToolRegistry } = await import('../../../src/handlers/ToolRegistry.js');

    const mockHandler = {
        operations: new OperationRegistry(),
      handleCreate: jest.fn(),
      handleRead: jest.fn(),
      handleUpdate: jest.fn(),
      handleDelete: jest.fn(),
    } as any;

    // Get MCP-AQL CRUD tools token count
    const mcpAqlRegistry = new ToolRegistry();
    const mcpAqlTools = getMCPAQLTools(mockHandler);
    mcpAqlRegistry.registerMany(mcpAqlTools);
    const mcpAqlTokens = mcpAqlRegistry.getToolTokenEstimate();

    // MCP-AQL should use reasonable tokens (< 5500 for 5 CRUDE tools)
    // Issue #249: Increased slightly after adding abort_execution
    // Increased to 2800 after documenting record_execution_step response shape (notifications)
    // Increased to 3200 after adding handoff lifecycle bullets and READ category summary (Issue #594)
    // Increased to 3300 after moving activate/deactivate examples to READ and adding endpoint hints
    // Increased to 5500 after adding 100% operation example coverage — every operation has at least
    // one compact example in its endpoint's tool description for unambiguous LLM routing
    expect(mcpAqlTokens).toBeLessThan(5500);

    // Issue #244: Added EXECUTE endpoint making 5 tools (CRUDE)
    expect(mcpAqlRegistry.getToolCount()).toBe(5);
  });
});
