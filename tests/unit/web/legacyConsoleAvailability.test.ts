import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { consoleFixture, web, freePort, httpStatus, listenOnFreePort, browserLaunch } from '../../helpers/legacyConsoleFixture.js';
import { env } from '../../../src/config/env.js';
import { getProcessRunMode, hasHttpRuntimeAdmitted, hasLegacyConsoleAdmitted } from '../../../src/config/transport.js';
import { legacyConsoleRefusal, HttpRuntimeUnavailableError, LegacyConsoleUnavailableError } from '../../../src/web/legacyConsoleAvailability.js';
import { createStreamableHttpRuntime } from '../../../src/server/StreamableHttpServer.js';
import { LifecycleService } from '../../../src/lifecycle/LifecycleService.js';
import { DollhouseContainer } from '../../../src/di/Container.js';
const { startStreamableHttpServer, setHttpModeActive, isHttpModeActive } = await import('../../../src/index.js');

let fixture: Awaited<ReturnType<typeof consoleFixture>>;
const runtimes: Awaited<ReturnType<typeof createStreamableHttpRuntime>>[] = [];
beforeEach(async () => { fixture = await consoleFixture(); });
afterEach(async () => {
  try { for (const runtime of runtimes.splice(0)) await runtime.close(); }
  finally { await fixture.dispose(); setHttpModeActive(false); jest.restoreAllMocks(); }
});
const runtimeOptions = { host: '127.0.0.1', port: 0, sessionPoolSize: 0, sessionIdleTimeoutMs: 0,
  rateLimitMaxRequests: 0, registerSignalHandlers: false };
async function runtime() {
  const handle = await createStreamableHttpRuntime(async () => ({ contextSessionId: 'fixture-session', dispose: async () => {} }), runtimeOptions);
  runtimes.push(handle); return handle;
}
function multiUser() {
  env.DOLLHOUSE_AUTH_ENABLED = true; env.DOLLHOUSE_AUTH_PROVIDER = 'embedded'; env.DOLLHOUSE_AUTH_METHODS = ['github'];
}

describe('process run mode and console policy', () => {
  it.each([
    [['--web'], 'stdio', 'web'], [['--web', '--http'], 'stdio', 'web'],
    [['--web'], 'streamable-http', 'web'], [['--http'], 'stdio', 'streamable-http'],
    [[], 'streamable-http', 'streamable-http'], [[], 'stdio', 'stdio'],
  ] as const)('selects mode from %j and %s', (args, transport, expected) => {
    process.argv = ['node', 'fixture', ...args]; env.DOLLHOUSE_TRANSPORT = transport;
    expect(getProcessRunMode()).toBe(expected);
    multiUser();
    expect(legacyConsoleRefusal()).toBe(expected === 'streamable-http' ? 'multi-user-sign-in' : null);
  });

  it.each(['stdio', 'web', 'streamable-http'] as const)('evaluates the configuration matrix in %s', runMode => {
    for (const setting of [false, true]) for (const enabled of [false, true]) {
      const config = { ...env, DOLLHOUSE_HTTP_WEB_CONSOLE: setting, DOLLHOUSE_AUTH_ENABLED: enabled,
        DOLLHOUSE_AUTH_PROVIDER: 'embedded' as const, DOLLHOUSE_AUTH_METHODS: ['github' as const],
        DOLLHOUSE_HTTP_HOST: '127.0.0.1', DOLLHOUSE_PUBLIC_BASE_URL: undefined };
      const expected = runMode !== 'streamable-http' ? null : !setting ? 'setting-off' : enabled ? 'multi-user-sign-in' : null;
      expect(legacyConsoleRefusal({ runMode, config })).toBe(expected);
    }
  });

  it.each([{ args: [] }, { args: ['--web'] }])('retains real runtime admission after close with args %j', async ({ args }) => {
    process.argv = ['node', 'fixture', ...args]; multiUser();
    expect(legacyConsoleRefusal()).toBeNull();
    const handle = await runtime();
    expect(getProcessRunMode()).toBe('streamable-http');
    expect(legacyConsoleRefusal()).toBe('multi-user-sign-in');
    await handle.close(); runtimes.splice(runtimes.indexOf(handle), 1);
    expect(legacyConsoleRefusal()).toBe('multi-user-sign-in');
  });

  it('retains admission when runtime safety qualification rejects', async () => {
    env.DOLLHOUSE_AUTH_METHODS = ['github']; env.DOLLHOUSE_AUTH_ENABLED = false;
    await expect(createStreamableHttpRuntime(async () => ({ contextSessionId: 'fixture-session', dispose: async () => {} }), { ...runtimeOptions, host: '0.0.0.0' })).rejects.toThrow('Refusing to start');
    expect(hasHttpRuntimeAdmitted()).toBe(true);
    env.DOLLHOUSE_HTTP_WEB_CONSOLE = false;
    expect(legacyConsoleRefusal()).toBe('setting-off');
  });

  it('keeps lifecycle error handling independent of process admission', async () => {
    const lifecycle = new LifecycleService(); multiUser();
    for (const active of [true, false]) {
      lifecycle.setHttpModeActive(active); setHttpModeActive(active);
      expect(legacyConsoleRefusal()).toBeNull();
    }
    await runtime(); lifecycle.setHttpModeActive(false); setHttpModeActive(false);
    expect(legacyConsoleRefusal()).toBe('multi-user-sign-in');
    expect(new LifecycleService().isHttpModeActive()).toBe(false);
  });
});

describe('synchronous runtime and console admission', () => {
  it('refuses a runtime while the console serves and leaves it serving', async () => {
    multiUser(); await web.startWebServer(fixture.options);
    const port = await freePort();
    await expect(createStreamableHttpRuntime(async () => ({ contextSessionId: 'fixture-session', dispose: async () => {} }), { ...runtimeOptions, port })).rejects.toBeInstanceOf(HttpRuntimeUnavailableError);
    expect(hasHttpRuntimeAdmitted()).toBe(false);
    await expect(httpStatus(port)).rejects.toThrow(); expect(await httpStatus(fixture.port)).toBe(200);
  });

  it('admits console startup before the first awaited setup', async () => {
    multiUser(); const start = web.startWebServer(fixture.options);
    await expect(runtime()).rejects.toBeInstanceOf(HttpRuntimeUnavailableError);
    await start; expect(await httpStatus(fixture.port)).toBe(200);
  });

  it('admits a cold browser call before pending setup and refuses the runtime', async () => {
    multiUser();
    expect(getProcessRunMode()).toBe('stdio');
    const pending = web.openPortfolioBrowser(fixture.options);
    try {
      expect(existsSync(fixture.tokenFile)).toBe(false);
      await expect(runtime()).rejects.toBeInstanceOf(HttpRuntimeUnavailableError);
      expect(hasLegacyConsoleAdmitted()).toBe(true);
      expect(hasHttpRuntimeAdmitted()).toBe(false);
      expect((await pending).alreadyRunning).toBe(false);
      expect(await httpStatus(fixture.port)).toBe(200);
    } finally { await pending.catch(() => undefined); }
  });

  it('refuses a cold browser call after runtime admission without allocating resources', async () => {
    multiUser(); await runtime();
    fixture.timerSpy.mockClear();
    await expect(web.openPortfolioBrowser(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
    expect(hasLegacyConsoleAdmitted()).toBe(false);
    expect(existsSync(fixture.tokenFile)).toBe(false);
    expect(fixture.timerSpy).not.toHaveBeenCalled();
    expect(browserLaunch).not.toHaveBeenCalled();
  });

  it('retains console admission after shutdown and state reset', async () => {
    multiUser(); await web.startWebServer(fixture.options); web.shutdownWebServer(); web._resetServerState();
    await expect(runtime()).rejects.toBeInstanceOf(HttpRuntimeUnavailableError);
    expect(hasHttpRuntimeAdmitted()).toBe(false);
  });

  it('retains admission when a start targets a port in use alongside another start', async () => {
    multiUser(); const occupied = createServer();
    const port = await listenOnFreePort(occupied);
    try {
      const servingPort = await freePort();
      const occupiedStart = web.startWebServer({ ...fixture.options, port });
      const serving = web.startWebServer({ ...fixture.options, port: servingPort });
      await Promise.all([occupiedStart, serving]);
      expect(hasLegacyConsoleAdmitted()).toBe(true);
      await expect(runtime()).rejects.toBeInstanceOf(HttpRuntimeUnavailableError);
      expect(hasHttpRuntimeAdmitted()).toBe(false);
      expect(await httpStatus(servingPort)).toBe(200);
    } finally { await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve())); }
  });

  it('retains admission when a start targets a port already in use', async () => {
    multiUser(); const occupied = createServer(); const port = await listenOnFreePort(occupied);
    try {
      await web.startWebServer({ ...fixture.options, port });
      expect(hasLegacyConsoleAdmitted()).toBe(true);
      await expect(runtime()).rejects.toBeInstanceOf(HttpRuntimeUnavailableError);
      expect(hasHttpRuntimeAdmitted()).toBe(false);
    } finally { await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve())); }
  });

  it('allows both listeners under the single-user configuration', async () => {
    await web.startWebServer(fixture.options); await runtime();
    expect(hasHttpRuntimeAdmitted()).toBe(true); expect(await httpStatus(fixture.port)).toBe(200);
  });

  it('refuses a console after real runtime admission', async () => {
    multiUser(); await runtime();
    await expect(web.startWebServer(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
    await expect(httpStatus(fixture.port)).rejects.toThrow();
  });

  it.each([false, true])('refuses overlapping public wrappers before bootstrap without changing error mode %s', async active => {
    multiUser(); await web.startWebServer(fixture.options); setHttpModeActive(active);
    const unexpectedContainers: DollhouseContainer[] = [];
    const bootstrap = jest.spyOn(DollhouseContainer.prototype, 'preparePortfolio').mockImplementation(function(this: DollhouseContainer) {
      unexpectedContainers.push(this);
      return Promise.reject(new Error('Unexpected fixture bootstrap'));
    });
    try {
      const results = await Promise.allSettled([startStreamableHttpServer(), startStreamableHttpServer()]);
      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(HttpRuntimeUnavailableError);
      }
      expect(bootstrap).not.toHaveBeenCalled(); expect(isHttpModeActive()).toBe(active);
      expect(hasHttpRuntimeAdmitted()).toBe(false); expect(await httpStatus(fixture.port)).toBe(200);
    } finally {
      for (const container of unexpectedContainers) await container.dispose();
    }
  });

  it('admits the wrapper before awaited setup and completes with no console admission', async () => {
    multiUser();
    const container = { hasRegistration: () => false, resolve: () => undefined, register: jest.fn() } as unknown as DollhouseContainer;
    const pending = startStreamableHttpServer(runtimeOptions, { container });
    try {
      expect(hasHttpRuntimeAdmitted()).toBe(true);
      await expect(web.startWebServer(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
      const handle = await pending;
      expect(handle.url).toContain('127.0.0.1');
    } finally {
      const handle = await pending;
      await handle.close();
    }
  });
});
