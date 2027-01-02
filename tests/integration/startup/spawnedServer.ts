import type { JSONRPCMessage, JSONRPCResponse } from '@modelcontextprotocol/sdk/types.js';
import { expect } from '@jest/globals';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedServerEnv } from '../../helpers/isolated-server-env.cjs';
import { DEFAULT_OPERATOR_CONFIG } from '../../../src/storage/operatorConfig/IOperatorConfigStore.js';

const STARTUP_TIMEOUT_MS = 30_000;
const FORCE_KILL_AFTER_MS = 5_000;
// Leave ten seconds for fixture setup, close and temporary directory removal.
export const PROTOCOL_TEST_TIMEOUT_MS = STARTUP_TIMEOUT_MS + FORCE_KILL_AFTER_MS + 10_000;

export const initializeFrame = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'shutdown-test', version: '1' } },
}) + '\n';

export function responses(stdout: string) {
  // Only parse complete frames. Notifications and server requests carry a method.
  return stdout.split('\n').slice(0, -1)
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as JSONRPCMessage)
    .filter((message): message is JSONRPCResponse => !('method' in message));
}

export function initializeResponse(stdout: string) {
  return responses(stdout).find(message => message.id === 1);
}

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>(done => server.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('No test port');
  return address.port;
}

export async function startServer(mode: 'stdio' | 'http' | 'web', extraEnv: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  const home = await mkdtemp(join(tmpdir(), 'mcp-stdio-shutdown-'));
  // The stdio console reads operator settings before the environment default.
  const state = join(home, 'state');
  await mkdir(join(state, 'operator'), { recursive: true });
  await writeFile(join(state, 'operator', 'operator-config.json'),
    JSON.stringify({ ...DEFAULT_OPERATOR_CONFIG, consoleConfig: { port } }));
  const args = mode === 'stdio' ? [] : [`--${mode}`, `--port=${port}`, '--no-open'];
  const child = spawn(process.execPath, [resolve('dist/index.js'), ...args], {
    cwd: home,
    env: isolatedServerEnv(home, {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'production',
      DOLLHOUSE_STATE_DIR: state, DOLLHOUSE_WEB_CONSOLE_PORT: String(port), DOLLHOUSE_HTTP_WEB_CONSOLE: 'false',
      ...extraEnv,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  // Poll by recursion: each check waits for the previous one.
  const poll = async (ready: () => boolean | Promise<boolean>, deadline: number): Promise<void> => {
    if (await ready()) return;
    if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
      throw new Error(`Server failed to become ready: ${stderr.slice(-500)}`);
    }
    await delay(25);
    return poll(ready, deadline);
  };
  const waitFor = (ready: () => boolean | Promise<boolean>) => poll(ready, Date.now() + STARTUP_TIMEOUT_MS);
  const initialize = async () => {
    // READY and the first response share one budget, even if READY arrives late.
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    await poll(() => stderr.includes('DOLLHOUSEMCP_READY'), deadline);
    child.stdin.write(initializeFrame);
    await poll(() => initializeResponse(stdout) !== undefined, deadline);
    expect(initializeResponse(stdout)).toMatchObject({ id: 1, result: { serverInfo: { name: 'dollhousemcp' } } });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  };
  const waitForExit = (disconnect: () => void, timeoutMs = 5_000) => {
    const result = once(child, 'close', { signal: AbortSignal.timeout(timeoutMs) });
    disconnect();
    return result;
  };
  const cleanup = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), FORCE_KILL_AFTER_MS);
    try { await closed; }
    finally { clearTimeout(force); }
    await rm(home, { recursive: true, force: true });
  };
  return {
    child, port, home, waitForExit, waitFor, initialize, cleanup,
    stdout: () => stdout, stderr: () => stderr, output: () => stderr + stdout,
  };
}

export type SpawnedServer = Awaited<ReturnType<typeof startServer>>;
