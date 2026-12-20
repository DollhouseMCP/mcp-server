import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { isolatedServerEnv } from '../helpers/isolated-server-env.cjs';
/**
 * Integration tests for MCP Protocol Compliance
 * Issue #10: Ensure server adheres to MCP protocol stdout/stderr requirements
 *
 * MCP Protocol Specification:
 * - MCP servers MUST only write JSON-RPC messages to stdout
 * - All other output (logging, debugging, errors) MUST be written to stderr
 *
 * Reference: https://modelcontextprotocol.io/
 */

import { PROTOCOL_TEST_TIMEOUT_MS, startServer } from './startup/spawnedServer.js';
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawn, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';

function checkProtocolOutput(stdout: string): void {
  const lines = stdout.split('\n');
  expect(lines.pop()).toBe('');
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    JSONRPCMessageSchema.parse(JSON.parse(line));
  }
}

describe('MCP Protocol Compliance', () => {
  let testDir: string;
  let portfolioDir: string;

  beforeAll(async () => {
    // Create unique test directories
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-protocol-test-'));
    portfolioDir = path.join(testDir, 'portfolio');
    await fs.mkdir(portfolioDir, { recursive: true });
    await fs.mkdir(path.join(portfolioDir, 'personas'), { recursive: true });
  });

  afterAll(async () => {
    // Cleanup test directory
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it.each([
    ['normal startup', 'false'],
    ['dotenv debug logging', 'true'],
  ])('keeps stdout JSON-RPC only through initialization with %s', async (_label, debug) => {
    const server = await startServer('stdio', {
      DOLLHOUSE_DISABLE_ENCRYPTION: 'true',
      DOTENV_CONFIG_DEBUG: debug,
      DOLLHOUSE_PORTFOLIO_DIR: portfolioDir,
      LOG_LEVEL: 'error',
    });
    try {
      // Wait for READY, send initialize and require its matching stdout response.
      await server.initialize();
    } finally {
      // READY arrives on stderr. Only close guarantees stdout has drained.
      await server.cleanup();
    }
    checkProtocolOutput(server.stdout());
    expect(server.stderr()).not.toContain('DOLLHOUSE_ENCRYPTION_SECRET');
    if (debug === 'true') expect(server.stderr()).toContain('[dotenv@');
  }, PROTOCOL_TEST_TIMEOUT_MS);

  /**
   * Test: Encryption enabled requires secret
   *
   * Verify that when encryption IS enabled, proper error handling occurs
   * Note: Skipped - encryption behavior is tested elsewhere
   */
  it.skip('should require DOLLHOUSE_ENCRYPTION_SECRET when encryption is enabled', async () => {
    const serverPath = path.join(process.cwd(), 'dist', 'index.js');

    const env = {
      ...process.env,
      NODE_ENV: 'production',
      DOLLHOUSE_DISABLE_ENCRYPTION: 'false', // Explicitly enable encryption
      DOLLHOUSE_PORTFOLIO_DIR: portfolioDir,
      HOME: testDir,
      GITHUB_TOKEN: '',
      GITHUB_TEST_TOKEN: '',
      TEST_GITHUB_TOKEN: '',
    };

    // Unset the encryption secret to trigger the error
    delete env.DOLLHOUSE_ENCRYPTION_SECRET;

    let _stderrData = '';
    let hasEncryptionError = false;

    const proc: ChildProcess = spawn('node', [serverPath], {
      env: isolatedServerEnv(testDir, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stderr?.on('data', (data) => {
      const output = data.toString();
      _stderrData += output;

      if (output.includes('DOLLHOUSE_ENCRYPTION_SECRET')) {
        hasEncryptionError = true;
      }
    });

    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        proc.kill();
        resolve();
      }, 5000);

      // Exit early if we detect the error
      const checkInterval = setInterval(() => {
        if (hasEncryptionError) {
          clearTimeout(timeout);
          clearInterval(checkInterval);
          proc.kill();
          resolve();
        }
      }, 100);
    });

    // Should have encryption error when enabled without secret
    expect(hasEncryptionError).toBe(true);
  }, 15000);
});
