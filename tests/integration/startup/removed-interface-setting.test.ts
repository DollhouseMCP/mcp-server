import { describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { REMOVED_AQL_MODE_WARNING, REMOVED_INTERFACE_MODE_WARNING } from '../../../src/config/env.js';
import { MCP_AQL_CRUDE_TOOLS, refusalMessagePattern } from '../../../scripts/qa-mcp-mode-contract.js';
import { startServer, type SpawnedServer } from './spawnedServer.js';

function expectWarnings(server: SpawnedServer): void {
  for (const warning of [REMOVED_INTERFACE_MODE_WARNING, REMOVED_AQL_MODE_WARNING]) {
    expect(server.stderr().split(warning)).toHaveLength(2);
    expect(server.stdout()).not.toContain(warning.split(' ')[0]);
  }
}

const SHAPES: ReadonlyArray<readonly [shape: 'crude' | 'single', expected: readonly string[]]> = [
  ['crude', MCP_AQL_CRUDE_TOOLS],
  ['single', ['mcp_aql']],
];

/** The first complete stdout JSON-RPC line answering the given request id. */
async function responseTo(server: SpawnedServer, id: number): Promise<Record<string, any>> {
  const find = () => server.stdout().split('\n').slice(0, -1)
    .map(line => JSON.parse(line) as Record<string, any>)
    .find(message => message.id === id);
  await server.waitFor(() => find() !== undefined);
  return find()!;
}

describe('removed interface settings', () => {
  it.each(['stdio', 'http'] as const)('%s refuses discrete before serving', async transport => {
    const server = await startServer(transport, { MCP_INTERFACE_MODE: ' DisCreTe ', DOLLHOUSE_DEBUG: 'true' });
    try {
      const [code] = await server.waitForExit(() => undefined, 30_000);
      expect(code).toBe(1);
      expect(server.stderr()).toContain('MCP_INTERFACE_MODE=discrete was removed');
      expect(server.stderr()).toContain('migration-from-legacy-tools.md');
      expect(server.output()).not.toMatch(/Management console at|Streamable HTTP server listening|server ready/u);
    } finally {
      await server.cleanup();
    }
  }, 45_000);

  it.each(SHAPES)('stdio %s server warns once per removed setting', async (shape, expected) => {
    const server = await startServer('stdio', {
      MCP_INTERFACE_MODE: 'mcpaql', MCP_AQL_MODE: 'invalid', MCP_AQL_ENDPOINT_MODE: shape, DOLLHOUSE_WEB_CONSOLE: 'false',
    });
    try {
      await server.initialize();
      server.child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
      const listed = await responseTo(server, 2);
      for (const tool of listed.result.tools) {
        expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      }
      expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...expected].sort());

      server.child.stdin.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"execute_agent","arguments":{"element_name":"x","parameters":{}}}}\n');
      const refused = await responseTo(server, 3);
      expect(refused.error.code).toBe(-32601);
      expect(refused.error.message).toMatch(/^(?:MCP error -32601: )*Unknown tool: execute_agent$/u);

      await server.waitForExit(() => server.child.stdin.end(), 10_000);
      expectWarnings(server);
    } finally {
      await server.cleanup();
    }
  }, 75_000);

  it.each(SHAPES)('HTTP %s server warns once per removed setting', async (shape, expected) => {
    const server = await startServer('http', { MCP_INTERFACE_MODE: 'mcpaql', MCP_AQL_MODE: 'invalid', MCP_AQL_ENDPOINT_MODE: shape });
    const clients: Client[] = [];
    try {
      await server.waitFor(() => server.output().includes('Streamable HTTP server listening'));
      for (let session = 0; session < 2; session += 1) {
        const client = new Client({ name: 'removed-setting-test', version: '1' });
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)));
        expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([...expected].sort());
        await expect(client.callTool({ name: 'execute_agent', arguments: { element_name: 'x', parameters: {} } }))
          .rejects.toMatchObject({ code: -32601, message: expect.stringMatching(refusalMessagePattern('execute_agent')) });
        await client.close();
      }

      await server.waitForExit(() => server.child.kill(), 10_000);
      expectWarnings(server);
    } finally {
      await Promise.allSettled(clients.map(client => client.close()));
      await server.cleanup();
    }
  }, 75_000);
});
