import { access } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, jest } from '@jest/globals';

import {
  MCP_AQL_CRUDE_TOOLS,
  QA_MODE_CONTRACTS,
  REFUSED_INTERFACE_SETTINGS,
  refusedBeforeStartup,
  REMOVED_DISCRETE_TOOLS,
  buildQaChildEnvironment,
  createIsolatedQaEnvironment,
  forEachSequentially,
  validateExpectedRefusal,
  validateToolCallResult,
  validateToolSurface,
} from '../../../scripts/qa-mcp-mode-contract.js';

function tool(name: string) {
  return { name, inputSchema: { type: 'object' } };
}

describe('MCP QA mode contract', () => {
  it('pins every supported interface configuration', () => {
    expect(QA_MODE_CONTRACTS.map((contract) => contract.id)).toEqual([
      'mcpaql-crude',
      'mcpaql-single',
      'stale-interface-setting',
    ]);
    expect(REMOVED_DISCRETE_TOOLS).toHaveLength(47);
    expect(new Set(REMOVED_DISCRETE_TOOLS)).toHaveProperty('size', 47);
    expect(MCP_AQL_CRUDE_TOOLS).toEqual([
      'mcp_aql_create',
      'mcp_aql_read',
      'mcp_aql_update',
      'mcp_aql_delete',
      'mcp_aql_execute',
    ]);
    expect(QA_MODE_CONTRACTS[0].calls[0]).toMatchObject({
      tool: 'mcp_aql_read',
      arguments: { operation: 'get_build_info' },
    });
  });

  it('sets removed interface settings only in the stale-setting contract', () => {
    for (const contract of QA_MODE_CONTRACTS) {
      const environment: Record<string, string> = contract.environment;
      expect(environment.MCP_AQL_MODE).toBe(contract.id === 'stale-interface-setting' ? 'invalid' : undefined);
      expect(environment.MCP_INTERFACE_MODE).toBe(contract.id === 'stale-interface-setting' ? 'mcpaql' : undefined);
    }
  });

  it.each(['MCP_INTERFACE_MODE', 'MCP_AQL_MODE'])('drops inherited %s from the child environment', key => {
    const original = process.env[key];
    process.env[key] = 'invalid';
    try {
      expect(buildQaChildEnvironment({}, {})).not.toHaveProperty(key);
    } finally {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });

  it('requires a migration diagnostic and refuses any sign of tool publication', () => {
    expect(REFUSED_INTERFACE_SETTINGS).toEqual([{ MCP_INTERFACE_MODE: 'discrete' }, { MCP_AQL_MODE: 'discrete' }]);
    const diagnostic = 'docs/guides/migration-from-legacy-tools.md';
    expect(refusedBeforeStartup(1, '', diagnostic)).toBe(true);
    expect(refusedBeforeStartup(0, '', diagnostic)).toBe(false);
    expect(refusedBeforeStartup(1, '', 'unrelated error')).toBe(false);
    expect(refusedBeforeStartup(1, '{}', diagnostic)).toBe(false);
    expect(refusedBeforeStartup(1, '', 'DOLLHOUSEMCP_READY ' + diagnostic)).toBe(false);
  });

  it('only makes representative calls to required tools', () => {
    for (const contract of QA_MODE_CONTRACTS) {
      for (const call of contract.calls) {
        expect(contract.requiredTools).toContain(call.tool);
        expect(contract.forbiddenTools).not.toContain(call.tool);
      }
      for (const call of contract.refusals) {
        expect(contract.forbiddenTools).toContain(call.tool);
      }
    }
  });

  it('accepts each required surface and additive integration tools unless the list must be exact', () => {
    for (const contract of QA_MODE_CONTRACTS) {
      expect(validateToolSurface(contract, contract.requiredTools.map(tool))).toMatchObject({ success: true, errors: [] });
      const result = validateToolSurface(contract, [
        ...contract.requiredTools.map(tool),
        tool('integration_optional_tool'),
      ]);

      expect(result.success).toBe(!contract.exactTools);
    }
  });

  it('rejects missing, forbidden, duplicate, and malformed tools', () => {
    const contract = QA_MODE_CONTRACTS[0];
    const advertised = contract.requiredTools.slice(1).map(tool);
    advertised.push(tool(contract.requiredTools[1]));
    advertised.push(tool('mcp_aql'));
    advertised.push({ name: 'malformed_tool', inputSchema: { type: 'string' } });

    const result = validateToolSurface(contract, advertised);

    expect(result.success).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('duplicate tool names'),
      expect.stringContaining('missing required tools'),
      expect.stringContaining('wrong interface mode'),
      expect.stringContaining('lack a name or object input schema'),
    ]));
  });

  it('recognizes protocol and MCP-AQL failure results', () => {
    expect(validateToolCallResult(null)).toMatchObject({ success: false });
    expect(validateToolCallResult({ isError: true, content: [{ type: 'text', text: 'failed' }] }))
      .toMatchObject({ success: false });
    expect(validateToolCallResult({ content: [] })).toMatchObject({ success: false });
    expect(validateToolCallResult({
      content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'failed' }) }],
    })).toMatchObject({ success: false, error: 'failed' });
    expect(validateToolCallResult({
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { message: 'denied' } }) }],
    })).toMatchObject({ success: false, error: 'denied' });
    expect(validateToolCallResult({
      content: [{ type: 'text', text: JSON.stringify({ data: { isError: true, error: 'invalid' } }) }],
    })).toMatchObject({ success: false, error: 'invalid' });
    expect(validateToolCallResult({ content: [{ type: 'text', text: 'successful response' }] }))
      .toEqual({ success: true, error: null });
  });

  it('isolates filesystem state and blanks inherited credentials', async () => {
    const isolated = await createIsolatedQaEnvironment(QA_MODE_CONTRACTS[0], 'contract-test');
    try {
      expect(isolated.environment).toMatchObject({
        MCP_AQL_ENDPOINT_MODE: 'crude',
        DOLLHOUSE_ACTIVATION_PERSISTENCE: 'false',
        DOLLHOUSE_STORAGE_BACKEND: 'file',
        DOLLHOUSE_AUTH_STORAGE_BACKEND: 'filesystem',
        GITHUB_TOKEN: '',
        GITHUB_TEST_TOKEN: '',
        GH_TOKEN: '',
        TEST_GITHUB_TOKEN: '',
        DOLLHOUSE_DATABASE_URL: '',
        DOLLHOUSE_MASTER_ENCRYPTION_KEY: '',
      });

      for (const variable of [
        'DOLLHOUSE_HOME_DIR',
        'DOLLHOUSE_PORTFOLIO_DIR',
        'DOLLHOUSE_CACHE_DIR',
        'DOLLHOUSE_STATE_DIR',
        'DOLLHOUSE_RUN_DIR',
        'DOLLHOUSE_LOG_DIR',
        'DOLLHOUSE_SHARED_POOL_DIR',
        'DOLLHOUSE_SHARED_PROVENANCE_DIR',
      ]) {
        const directory = isolated.environment[variable];
        expect(typeof directory).toBe('string');
        expect(path.relative(isolated.root, directory)).not.toMatch(/^\.\.(?:[/\\]|$)/);
        await expect(access(directory)).resolves.toBeUndefined();
      }
    } finally {
      await isolated.dispose();
    }

    await expect(access(isolated.root)).rejects.toThrow();
  });

  describe('forEachSequentially', () => {
    it('starts each visit only after the previous one settles', async () => {
      const log: string[] = [];
      await forEachSequentially([30, 10, 20], async (n: number) => {
        log.push(`start ${n}`);
        await new Promise((resolve) => setTimeout(resolve, n));
        log.push(`end ${n}`);
      });
      expect(log).toEqual(['start 30', 'end 30', 'start 10', 'end 10', 'start 20', 'end 20']);
    });

    it('stops at the first rejection', async () => {
      const seen: number[] = [];
      await expect(forEachSequentially([1, 2, 3], async (n: number) => {
        seen.push(n);
        if (n === 2) throw new Error('boom');
      })).rejects.toThrow('boom');
      expect(seen).toEqual([1, 2]);
    });

    it('resolves without visiting an empty list', async () => {
      const visit = jest.fn(async () => undefined);
      await expect(forEachSequentially([], visit)).resolves.toBeUndefined();
      expect(visit).not.toHaveBeenCalled();
    });
  });

  describe('validateExpectedRefusal', () => {
    const call = { tool: 'list_elements' };
    const MATCH_LINE = 'Failed to call tool list_elements: MCP error -32601: Unknown tool: list_elements';
    const rejected = (code: number, message: string) => ({ kind: 'rejected', error: { code, message } });
    const processed = (overrides: Record<string, unknown>) => ({
      kind: 'process', exitCode: 1, signal: null, timedOut: false, stdout: '', stderr: `${MATCH_LINE}\n`, ...overrides,
    });

    it.each([
      ['SDK match', rejected(-32601, 'MCP error -32601: Unknown tool: list_elements'), true],
      ['SDK double prefix', rejected(-32601, 'MCP error -32601: MCP error -32601: Unknown tool: list_elements'), true],
      ['SDK longer name', rejected(-32601, 'MCP error -32601: Unknown tool: list_elements_extra'), false],
      ['SDK wrong code', rejected(-32602, 'MCP error -32601: Unknown tool: list_elements'), false],
      ['SDK unrelated code in message', rejected(-32601, 'MCP error -32602: Unknown tool: list_elements'), false],
      ['SDK resolved', { kind: 'resolved', result: { content: [] } }, false],
      ['Inspector match', processed({}), true],
      ['Inspector split line', processed({ stderr: 'Failed to call tool list_elements:\nMCP error -32601: Unknown tool: list_elements\n' }), false],
      ['Inspector longer name', processed({ stderr: 'Failed to call tool list_elements: MCP error -32601: Unknown tool: list_elements_extra\n' }), false],
      ['Inspector unrelated code', processed({ stderr: 'Failed to call tool list_elements: MCP error -32602: Unknown tool: list_elements\n' }), false],
      ['Inspector two refusal lines', processed({ stderr: `${MATCH_LINE}\n${MATCH_LINE}\n` }), false],
      ['Inspector success', processed({ exitCode: 0 }), false],
      ['Inspector signal', processed({ exitCode: null, signal: 'SIGKILL' }), false],
      ['Inspector timeout', processed({ timedOut: true }), false],
      ['Launcher failure', { kind: 'launch-error', error: new Error('spawn ENOENT') }, false],
    ] as const)('%s', (_case, outcome, success) => {
      expect(validateExpectedRefusal(call, outcome).success).toBe(success);
    });
  });
});
