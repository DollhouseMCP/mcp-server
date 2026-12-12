import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { access } from 'node:fs/promises';
import { consoleFixture, web } from '../../helpers/legacyConsoleFixture.js';
import { env } from '../../../src/config/env.js';
import type { DollhouseContainer } from '../../../src/di/Container.js';
const startConsole = jest.fn<typeof web.startWebServer>().mockResolvedValue({});
jest.unstable_mockModule('../../../src/web/server.js', () => ({ ...web, startWebServer: startConsole }));
const { startHttpConsoleIfAllowed } = await import('../../../src/index.js');
let fixture: Awaited<ReturnType<typeof consoleFixture>>;
beforeEach(async () => {
  fixture = await consoleFixture(); startConsole.mockReset().mockResolvedValue({});
  env.DOLLHOUSE_TRANSPORT = 'streamable-http';
});
afterEach(async () => { await fixture.dispose(); jest.restoreAllMocks(); });
const container = { hasRegistration: () => false, resolve: () => { throw new Error('Not registered'); } } as unknown as DollhouseContainer;

describe('HTTP console boot decision', () => {
  it.each(['setting-off', 'multi-user-sign-in'])('skips console setup for %s', async reason => {
    env.DOLLHOUSE_AUTH_ENABLED = true; env.DOLLHOUSE_AUTH_PROVIDER = 'embedded'; env.DOLLHOUSE_AUTH_METHODS = ['github'];
    env.DOLLHOUSE_HTTP_WEB_CONSOLE = reason !== 'setting-off';
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await startHttpConsoleIfAllowed(container)).toBeUndefined();
    expect(startConsole).not.toHaveBeenCalled(); expect(fixture.timerSpy).not.toHaveBeenCalled();
    await expect(access(fixture.tokenFile)).rejects.toThrow();
    if (reason === 'setting-off') expect(log).not.toHaveBeenCalled();
    else { expect(log).toHaveBeenCalledTimes(1); expect(log).toHaveBeenCalledWith('[DollhouseMCP] Management console is unavailable in HTTP mode with multi-user sign-in.'); }
  });

  it('returns ingest routes and announces an allowed console', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const ingest = await startHttpConsoleIfAllowed(container);
    expect(ingest?.registerHttpSession).toBeInstanceOf(Function);
    expect(startConsole).toHaveBeenCalledTimes(1);
    expect(startConsole.mock.calls[0][0].additionalRouters).toContain(ingest?.router);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Management console at'));
  });

  it('reports an allowed startup failure and lets HTTP continue', async () => {
    startConsole.mockRejectedValue(new Error('Fixture startup failure'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await startHttpConsoleIfAllowed(container)).toBeUndefined();
    expect(startConsole).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('HTTP transport will continue'), 'Fixture startup failure');
  });
});
