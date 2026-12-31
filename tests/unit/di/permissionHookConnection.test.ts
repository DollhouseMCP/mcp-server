import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { compactSessionKey, hookPresenceRoot, listPresenceNames, readPeerPresence, requestHookPeer } from '../../../scripts/permission-hook-peer.mjs';
import { logger } from '../../../src/utils/logger.js';
import { BuildInfoService } from '../../../src/services/BuildInfoService.js';
import type { IFileOperationsService } from '../../../src/services/FileOperationsService.js';
import { attachPermissionHookConnection } from '../../../src/di/permissionHookConnection.js';
import { LocalHookSessionDirectory } from '../../../src/utils/localPermissionHookSessions.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { createStdioSession } from '../../../src/context/StdioSession.js';
import type { MCPAQLHandler } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';

describe('permission hook connection lifecycle', () => {
  let runDir: string;
  let previousHost: string | undefined;
  let dispose: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    runDir = await mkdtemp(join(tmpdir(), 'hook-connection-'));
    previousHost = process.env.DOLLHOUSE_HOOK_HOST; delete process.env.DOLLHOUSE_HOOK_HOST;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await dispose?.(); dispose = undefined;
    if (previousHost === undefined) delete process.env.DOLLHOUSE_HOOK_HOST; else process.env.DOLLHOUSE_HOOK_HOST = previousHost;
    await rm(runDir, { recursive: true, force: true });
  });
  it('cannot publish before MCP initialization and policy readiness, or after close', async () => {
    const server: { getClientVersion(): { name: string }; oninitialized?: () => void; onclose?: () => void } = {
      getClientVersion: () => ({ name: 'claude-code' }),
    };
    let ready: (() => void) | undefined;
    dispose = attachPermissionHookConnection({ server, runDir, tracker: new ContextTracker(), session: createStdioSession(),
      handler: {} as MCPAQLHandler, whenReady: callback => { ready = callback; } });
    const directory = new LocalHookSessionDirectory(runDir);
    expect(await directory.list('claude_code')).toEqual([]);
    expect(ready).toBeUndefined();
    server.oninitialized?.();
    expect(ready).toBeDefined();
    expect(await directory.list('claude_code')).toEqual([]);
    await dispose();
    expect(await directory.isInitializing('claude_code')).toBe(false);
    ready?.();
    expect(await directory.list('claude_code')).toEqual([]);
  });
  it('binds signed recovery to the initialized Claude session without evaluating a permission', async () => {
    const id = randomUUID();
    jest.replaceProperty(process, 'env', { ...process.env, CLAUDE_CODE_SESSION_ID: id });
    const tracker = new ContextTracker();
    const session = createStdioSession();
    const server = { getClientVersion: () => ({ name: 'claude-code' }), oninitialized: () => {} };
    const recoverAfterCompaction = jest.fn(async () => {
      expect(tracker.getContext()?.session).toEqual(session);
      return { policyRevision: 'test', additionalContext: 'verified' };
    });
    const handleRead = jest.fn();
    dispose = attachPermissionHookConnection({ server, runDir, tracker, session,
      handler: { recoverAfterCompaction, handleRead } as unknown as MCPAQLHandler, whenReady: start => start() });
    server.oninitialized();
    const root = hookPresenceRoot(runDir);
    let names = await listPresenceNames(root);
    for (let attempt = 0; !names.length && attempt < 100; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      names = await listPresenceNames(root);
    }
    expect(names).toHaveLength(1);
    const peer = await readPeerPresence(root, names[0]);
    expect(peer.compactSession).toBe(compactSessionKey(id));
    const request = (body: unknown, key = peer.key) => requestHookPeer(peer.port, key, '/compact', body, undefined, 2000);
    const body = { compactSession: peer.compactSession };
    await expect(request(body, 'wrong-key')).rejects.toThrow('unavailable');
    await expect(request({ compactSession: compactSessionKey(randomUUID()) })).rejects.toThrow('unavailable');
    await expect(request({ ...body, tool_name: 'Bash' })).rejects.toThrow('unavailable');
    expect(recoverAfterCompaction).not.toHaveBeenCalled();
    await expect(request(body)).resolves.toMatchObject({ additionalContext: 'verified' });
    expect(recoverAfterCompaction).toHaveBeenCalledTimes(1);
    expect(handleRead).not.toHaveBeenCalled();
  });

  it('never guesses an unknown initialized host from a session id or ambient terminal', async () => {
    const warning = jest.spyOn(logger, 'warn');
    const server = { getClientVersion: () => ({ name: 'unrecognized-client' }), oninitialized: () => {} };
    dispose = attachPermissionHookConnection({ server, runDir, tracker: new ContextTracker(), session: createStdioSession(),
      handler: {} as MCPAQLHandler, whenReady: callback => callback() });
    server.oninitialized();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_HOOK_HOST=<platform>'));
    const service = new BuildInfoService({} as IFileOperationsService);
    const info = await service.getBuildInfo();
    expect(info.permissionHooks?.health.status).toBe('warning');
    expect(service.formatBuildInfo(info)).toContain('DOLLHOUSE_HOOK_HOST=<platform>');
    await dispose();
    expect((await service.getBuildInfo()).permissionHooks?.readinessWarnings).toEqual([]);
    expect(await new LocalHookSessionDirectory(runDir).list('claude_code')).toEqual([]);
  });
});
