import { jest } from '@jest/globals';
import * as childProcess from 'node:child_process';
import { createServer, request, Server } from 'node:http';
import { connect } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from '../../src/config/env.js';
import { _resetTransportAdmissions } from '../../src/config/transport.js';
import * as setupRoutes from '../../src/web/routes/setupRoutes.js';
import * as permissionRoutes from '../../src/web/routes/permissionRoutes.js';
import type { MCPAQLHandler } from '../../src/handlers/mcp-aql/MCPAQLHandler.js';

export const browserLaunch = jest.fn((_file: string, _args: unknown, callback: (error: Error | null) => void) => { callback(null); });
export const recoverPort = jest.fn<() => Promise<boolean>>().mockResolvedValue(false);
jest.unstable_mockModule('node:child_process', () => ({ ...childProcess, execFile: browserLaunch }));
jest.unstable_mockModule('../../src/web/routes/setupRoutes.js', () => ({ ...setupRoutes,
  repairNvmLauncherOnStartup: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));
jest.unstable_mockModule('../../src/web/console/StaleProcessRecovery.js', () => ({
  recoverStalePort: recoverPort, findPidOnPort: jest.fn<() => Promise<number | null>>().mockResolvedValue(null),
  killStaleProcess: jest.fn(), killStaleProcessDetailed: jest.fn(),
}));
export const permissionEvaluation = jest.fn<() => Promise<{ decision: 'allow' }>>().mockResolvedValue({ decision: 'allow' });
jest.unstable_mockModule('../../src/web/routes/permissionRoutes.js', () => ({ ...permissionRoutes,
  registerPermissionRoutes: (router: Parameters<typeof permissionRoutes.registerPermissionRoutes>[0], handler: MCPAQLHandler,
    options: Parameters<typeof permissionRoutes.registerPermissionRoutes>[2]) => permissionRoutes.registerPermissionRoutes(router, handler, {
    ...options, autoRepairHookAssets: false,
    verifyHookCredential: () => Promise.resolve({ installationId: 'fixture', hostPlatform: 'claude_code',
      bindingMode: 'host-strictest-union' as const, scope: 'permission:evaluate' as const }),
    hookSessions: { isCurrent: () => Promise.resolve(true), list: () => Promise.resolve([{ id: 'fixture', hostPlatform: 'claude_code',
      connectionId: 'fixture', isActive: () => Promise.resolve(true), evaluate: permissionEvaluation }]) },
  }),
}));

export const web = await import('../../src/web/server.js');
export const { MemoryLogSink } = await import('../../src/logging/sinks/MemoryLogSink.js');
export const { MemoryMetricsSink } = await import('../../src/metrics/sinks/MemoryMetricsSink.js');

export async function listenOnFreePort(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected bound address');
  return address.port;
}

export async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listenOnFreePort(server);
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function consoleFixture() {
  const originalEnv = { ...env }; const originalArgs = process.argv;
  const originalRun = process.env.DOLLHOUSE_RUN_DIR;
  const servers = new Set<Server>();
  const originalListen = Server.prototype.listen;
  const listenSpy = jest.spyOn(Server.prototype, 'listen').mockImplementation(function(this: Server, ...args: Parameters<typeof originalListen>) {
    servers.add(this);
    return originalListen.apply(this, args);
  });
  const timers: NodeJS.Timeout[] = [];
  const originalInterval = globalThis.setInterval;
  const timerSpy = jest.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
    const timer = originalInterval(...args); timers.push(timer); return timer;
  }) as typeof setInterval);
  const root = await mkdtemp(join(tmpdir(), 'management-console-'));
  const portfolioDir = join(root, 'portfolio');
  await mkdir(portfolioDir); await mkdir(join(root, 'pages'));
  await writeFile(join(root, 'pages', 'x'), 'fixture');
  process.argv = ['node', 'fixture'];
  process.env.DOLLHOUSE_RUN_DIR = join(root, 'run');
  Object.assign(env, { DOLLHOUSE_TRANSPORT: 'stdio', DOLLHOUSE_HTTP_WEB_CONSOLE: true,
    DOLLHOUSE_AUTH_ENABLED: false, DOLLHOUSE_WEB_AUTH_ENABLED: false,
    DOLLHOUSE_AUTH_PROVIDER: 'local', DOLLHOUSE_AUTH_METHODS: undefined,
    DOLLHOUSE_CONSOLE_TOKEN_FILE: join(root, 'token.json'), DOLLHOUSE_RUN_DIR: join(root, 'run') });
  web._resetServerState(); _resetTransportAdmissions();
  browserLaunch.mockClear(); permissionEvaluation.mockClear(); recoverPort.mockClear();
  const port = await freePort();
  const handler = { handleRead: jest.fn<() => Promise<unknown>>().mockResolvedValue([{ success: true, data: [] }]) };
  const options = { portfolioDir, port, openBrowser: false, mcpAqlHandler: handler as unknown as MCPAQLHandler,
    memorySink: new MemoryLogSink({ appCapacity: 10, securityCapacity: 10, perfCapacity: 10, telemetryCapacity: 10 }),
    metricsSink: new MemoryMetricsSink(10) };
  return { root, port, options, handler, timerSpy, tokenFile: join(root, 'token.json'), async dispose() {
    for (const timer of timers) clearInterval(timer);
    timerSpy.mockRestore();
    listenSpy.mockRestore();
    await Promise.all([...servers].map(server => {
      server.closeAllConnections();
      if (!server.listening) return Promise.resolve();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }));
    web._resetServerState(); _resetTransportAdmissions();
    Object.assign(env, originalEnv); process.argv = originalArgs;
    if (originalRun === undefined) delete process.env.DOLLHOUSE_RUN_DIR; else process.env.DOLLHOUSE_RUN_DIR = originalRun;
    await rm(root, { recursive: true, force: true });
  } };
}

export function httpStatus(port: number, host = 'localhost', path = '/', method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false,
      headers: { Host: host, 'Content-Type': 'application/json', Authorization: 'Bearer fixture' } }, res => {
      const status = res.statusCode;
      res.destroy(); req.destroy();
      if (status === undefined) reject(new Error('Missing HTTP status')); else resolve(status);
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify({ tool_name: 'Read', input: {} }) : undefined);
  });
}

export function rawStatus(port: number, version: string, header: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(`GET / HTTP/${version}\r\n${header}Connection: close\r\n\r\n`));
    let data = '';
    socket.on('data', chunk => { data += chunk.toString(); });
    socket.on('end', () => { socket.destroy(); resolve(Number(data.split(' ')[1])); });
    socket.on('error', error => { socket.destroy(); reject(error); });
  });
}
