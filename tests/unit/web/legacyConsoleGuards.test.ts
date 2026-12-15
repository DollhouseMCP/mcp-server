import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { access } from 'node:fs/promises';
import { Router } from 'express';
import { consoleFixture, web, httpStatus, rawStatus, browserLaunch, permissionEvaluation } from '../../helpers/legacyConsoleFixture.js';
import { env } from '../../../src/config/env.js';
import { LegacyConsoleUnavailableError } from '../../../src/web/legacyConsoleAvailability.js';

let fixture: Awaited<ReturnType<typeof consoleFixture>>;
beforeEach(async () => { fixture = await consoleFixture(); });
afterEach(async () => { await fixture.dispose(); jest.restoreAllMocks(); });

describe('management console Host policy', () => {
  it('applies before every route mount and preserves allowed requests', async () => {
    const sentinel = jest.fn(); const router = Router();
    router.get('/sentinel', (_req, res) => { sentinel(); res.sendStatus(204); });
    await web.startWebServer({ ...fixture.options, additionalRouters: [router] });
    for (const [path, method] of [['/', 'GET'], ['/styles.css', 'GET'], ['/pages/x', 'GET'],
      ['/api/permissions/status', 'GET'], ['/api/logs/stream', 'GET'], ['/sentinel', 'GET'], ['/api/evaluate_permission', 'POST']]) {
      fixture.handler.handleRead.mockClear(); permissionEvaluation.mockClear(); sentinel.mockClear();
      expect(await httpStatus(fixture.port, 'example.test', path, method)).toBe(403);
      expect(fixture.handler.handleRead).not.toHaveBeenCalled(); expect(permissionEvaluation).not.toHaveBeenCalled(); expect(sentinel).not.toHaveBeenCalled();
      expect(await httpStatus(fixture.port, 'localhost', path, method)).toBeLessThan(400);
      if (path === '/sentinel') expect(sentinel).toHaveBeenCalledTimes(1);
      if (path === '/api/evaluate_permission') expect(permissionEvaluation).toHaveBeenCalledTimes(1);
      if (path === '/api/permissions/status') expect(fixture.handler.handleRead).toHaveBeenCalled();
    }
  });

  it.each(['dollhouse.localhost', 'localhost', '127.0.0.1'])('serves allowed hostname %s with any port and case', async name => {
    await web.startWebServer(fixture.options);
    for (const host of [name, `${name}:${fixture.port}`, `${name}:8123`, name.toUpperCase()]) {
      expect(await httpStatus(fixture.port, host)).toBe(200);
    }
  });

  it.each(['other.localhost', 'dollhouse.localhost.', 'localhost.', '192.168.1.5', '[::1]', 'example.test', 'localhost:nope'])('refuses hostname %s before handlers', async host => {
    await web.startWebServer(fixture.options);
    expect(await httpStatus(fixture.port, host, '/api/permissions/status')).toBe(403);
    expect(fixture.handler.handleRead).not.toHaveBeenCalled();
  });

  it.each(['', 'Host: \r\n'])('refuses absent or empty HTTP/1.0 Host %j in middleware', async header => {
    await web.startWebServer(fixture.options);
    expect(await rawStatus(fixture.port, '1.0', header)).toBe(403);
    expect(fixture.handler.handleRead).not.toHaveBeenCalled();
  });

  it('separately accounts for the HTTP/1.1 parser requirement', async () => {
    await web.startWebServer(fixture.options);
    expect([400, 403]).toContain(await rawStatus(fixture.port, '1.1', ''));
  });
});

function refuse(reason: string) {
  env.DOLLHOUSE_TRANSPORT = 'streamable-http';
  env.DOLLHOUSE_AUTH_ENABLED = true; env.DOLLHOUSE_AUTH_PROVIDER = 'embedded'; env.DOLLHOUSE_AUTH_METHODS = ['github'];
  env.DOLLHOUSE_HTTP_WEB_CONSOLE = reason !== 'setting-off';
}

describe('management console availability at entry', () => {
  it.each(['setting-off', 'multi-user-sign-in'])('refuses direct start for %s before binding', async reason => {
    refuse(reason);
    await expect(web.startWebServer(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
    expect(web.isWebServerRunning()).toBe(false);
    await expect(httpStatus(fixture.port)).rejects.toThrow();
  });

  it.each(['setting-off', 'multi-user-sign-in'])('refuses cold browser start for %s before creating resources', async reason => {
    refuse(reason); const timer = jest.spyOn(globalThis, 'setInterval');
    await expect(web.openPortfolioBrowser(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
    expect(timer).not.toHaveBeenCalled(); expect(browserLaunch).not.toHaveBeenCalled();
    await expect(access(fixture.tokenFile)).rejects.toThrow();
    await expect(httpStatus(fixture.port)).rejects.toThrow();
  });

  it('refuses a warm browser ask without changing the listener', async () => {
    await web.startWebServer(fixture.options); refuse('multi-user-sign-in');
    await expect(web.openPortfolioBrowser(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
    expect(browserLaunch).not.toHaveBeenCalled(); expect(await httpStatus(fixture.port)).toBe(200);
    await expect(web.startWebServer(fixture.options)).rejects.toBeInstanceOf(LegacyConsoleUnavailableError);
  });

  it.each(['stdio', 'single-user', 'sign-in-off'])('serves the %s configuration', async mode => {
    refuse('multi-user-sign-in');
    if (mode === 'stdio') env.DOLLHOUSE_TRANSPORT = 'stdio';
    if (mode === 'single-user') env.DOLLHOUSE_AUTH_METHODS = ['trivial-consent'];
    if (mode === 'sign-in-off') env.DOLLHOUSE_AUTH_ENABLED = false;
    await web.startWebServer(fixture.options);
    expect(await httpStatus(fixture.port)).toBe(200);
  });
});
