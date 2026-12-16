import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
