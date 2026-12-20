import { describe, expect, it } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeFrame, initializeResponse, responses, startServer } from './spawnedServer.js';

async function expectCleanExit(
  server: Awaited<ReturnType<typeof startServer>>,
  disconnect: () => void = () => server.child.stdin.end(),
  timeoutMs = 5_000,
) {
  // Only the test's finally block can send a signal, after this assertion.
  const result = server.waitForExit(disconnect, timeoutMs);
  await expect(result).resolves.toEqual([0, null]);
}

describe('stdio process lifetime (#3496)', () => {
  it('finds the initialize reply among notifications and leaves a partial frame buffered', () => {
    const notification = '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n';
    const reply = '{"jsonrpc":"2.0","id":1,"result":{}}';
    expect(initializeResponse(notification + reply)).toBeUndefined();
    expect(initializeResponse(notification + reply + '\n' + notification + '{')).toEqual(JSON.parse(reply));
  });

  it.each([1, 2, 3])('answers a piped initialize followed by immediate EOF (run %i)', async () => {
    const server = await startServer('stdio', { DOLLHOUSE_WEB_CONSOLE: 'false' });
    try {
      // Include cold startup in the budget. Do not wait for READY or any output.
      await expectCleanExit(server, () => server.child.stdin.end(initializeFrame), 30_000);
      expect(server.stdout().endsWith('\n')).toBe(true);
      expect(initializeResponse(server.stdout())).toMatchObject({
        jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'dollhousemcp' } },
      });
    } finally {
      await server.cleanup();
    }
  }, 40_000);

  it('delivers all 21 replies when a slow reader resumes after EOF', async () => {
    const server = await startServer('stdio', { DOLLHOUSE_WEB_CONSOLE: 'false' });
    try {
      await server.initialize();
      const requests = Array.from({ length: 20 }, (_, i) => ({
        jsonrpc: '2.0', id: i + 2, method: 'tools/list', params: {},
      }));
      server.child.stdout.pause();
      await expectCleanExit(server, () => {
        server.child.stdin.end(requests.map(request => JSON.stringify(request) + '\n').join(''));
        setTimeout(() => server.child.stdout.resume(), 250);
      }, 10_000);
      expect(server.stdout().endsWith('\n')).toBe(true);
      const replies = responses(server.stdout());
      expect(replies).toHaveLength(21);
      for (const { id } of requests) {
        expect(replies.find(reply => reply.id === id)).toMatchObject({ result: { tools: expect.any(Array) } });
      }
    } finally {
      await server.cleanup();
    }
  }, 50_000);

  it('exits on EOF with a live console listener and releases its discovery files', async () => {
    const server = await startServer('stdio');
    try {
      await server.initialize();
      const run = join(server.home, '.dollhouse', 'run');
      const lock = join(run, 'console-leader.auth.lock');
      const pidPort = join(run, `permission-server-${server.child.pid}.port`);
      await server.waitFor(async () => await readFile(pidPort, 'utf8').catch(() => '') === String(server.port));
      expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ pid: server.child.pid, port: server.port });
      await expectCleanExit(server);
      await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(pidPort)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await server.cleanup();
    }
  }, 75_000);

  it('accepts EOF during deferred setup with the console disabled', async () => {
    const server = await startServer('stdio', { DOLLHOUSE_WEB_CONSOLE: 'false', DOLLHOUSE_TEST_DEFERRED_DELAY_MS: '300' });
    try {
      await server.initialize();
      await expectCleanExit(server);
    } finally {
      await server.cleanup();
    }
  }, 75_000);

  it('exits when the reader of stdout disconnects while stdin remains open', async () => {
    const server = await startServer('stdio', { DOLLHOUSE_WEB_CONSOLE: 'false' });
    try {
      await server.initialize();
      await expectCleanExit(server, () => {
        server.child.stdout.destroy();
        server.child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
      });
    } finally {
      await server.cleanup();
    }
  }, 75_000);

  it.each(['http', 'web'] as const)('keeps --%s serving after stdin closes', async mode => {
    const server = await startServer(mode);
    try {
      const isHttp = mode === 'http';
      await server.waitFor(() => server.output().includes(isHttp ? 'Streamable HTTP server listening' : 'Session token:'));
      server.child.stdin.end();
      await delay(300);
      const response = await fetch(`http://127.0.0.1:${server.port}/${isHttp ? 'healthz' : ''}`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(isHttp ? '"ok":true' : 'Dollhouse');
      expect(server.child.exitCode).toBeNull();
    } finally {
      await server.cleanup();
    }
  }, 50_000);
});
