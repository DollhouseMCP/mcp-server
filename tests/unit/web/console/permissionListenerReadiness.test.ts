import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { consoleFixture, httpStatus, listenOnFreePort, web } from '../../../helpers/legacyConsoleFixture.js';
import { claimLeadership, createLeaderInfo, deleteLeaderLock, electLeader, forceClaimLeadership, readLeaderLock } from '../../../../src/web/console/LeaderElection.js';
import type { UnifiedConsoleResult } from '../../../../src/web/console/UnifiedConsole.js';
import type { LeaderForwardingLogSink } from '../../../../src/web/console/LeaderForwardingSink.js';

const start = jest.fn<typeof web.startWebServer>();
jest.unstable_mockModule('../../../../src/web/server.js', () => ({ ...web, startWebServer: start }));
const { startUnifiedConsole } = await import('../../../../src/web/console/UnifiedConsole.js');
const { DollhouseContainer } = await import('../../../../src/di/Container.js');

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

let fixture: Awaited<ReturnType<typeof consoleFixture>>;
beforeEach(async () => { fixture = await consoleFixture(); });
afterEach(async () => {
  await deleteLeaderLock();
  await fixture.dispose();
  jest.restoreAllMocks();
});

it('keeps election and forced takeover provisional before binding', async () => {
  expect((await electLeader('candidate', fixture.port)).role).toBe('leader');
  expect(await readLeaderLock()).toBeNull();
  expect((await forceClaimLeadership('candidate', fixture.port)).role).toBe('leader');
  expect(await readLeaderLock()).toBeNull();
});

it('publishes neither lock nor port until the promoted follower serves HTTP', async () => {
  const container = new DollhouseContainer();
  const publish = (result: UnifiedConsoleResult) => container['deferredPermissionServer'](result);
  const portFile = join(fixture.root, 'run', 'permission-server.port');
  const prior = createServer((_req, res) => res.writeHead(200).end('{}'));
  const port = await listenOnFreePort(prior);
  const leader = createLeaderInfo('old-leader', port);
  let sink: LeaderForwardingLogSink | undefined;
  let promoted: UnifiedConsoleResult | undefined;
  const done = barrier();
  const entered = barrier();
  const bind = barrier();
  start.mockImplementationOnce(async options => {
    entered.resolve();
    await bind.promise;
    return web.startWebServer(options);
  });
  try {
    expect(await claimLeadership(leader)).toBe(true);
    const follower = await startUnifiedConsole({
      ...fixture.options, port, sessionId: 'next', stableSessionId: 'stable',
      registerLogSink: value => { sink = value as LeaderForwardingLogSink; },
      wireSSEBroadcasts: jest.fn(),
      onPromoted: async result => { promoted = result; await publish(result); done.resolve(); },
    });
    expect(follower.role).toBe('follower');
    await publish(follower);
    await expect(stat(portFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await new Promise<void>(resolve => prior.close(() => resolve()));
    await deleteLeaderLock();
    expect(sink?.['onLeaderDeath']).toBeDefined();
    sink?.['onLeaderDeath']?.();
    await entered.promise;
    expect(await readLeaderLock()).toBeNull();
    await expect(stat(portFile)).rejects.toMatchObject({ code: 'ENOENT' });
    bind.resolve();
    await done.promise;
    expect(await readLeaderLock()).toMatchObject({ port, sessionId: 'next' });
    expect(await readFile(portFile, 'utf8')).toBe(String(port));
    expect(await httpStatus(port, 'localhost', '/api/evaluate_permission', 'POST')).toBe(200);
  } finally {
    bind.resolve();
    prior.close();
    await promoted?.cleanup();
    await container.dispose();
  }
});
