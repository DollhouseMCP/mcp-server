import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
      handler: {} as MCPAQLHandler, policySessionId: () => 'own-policy', whenReady: callback => { ready = callback; } });
    const directory = new LocalHookSessionDirectory(runDir);
    expect(await directory.list('claude_code')).toEqual([]);
    expect(ready).toBeUndefined();
    server.oninitialized?.();
    expect(ready).toBeDefined();
    expect(await directory.list('claude_code')).toEqual([]);
    await dispose();
    ready?.();
    expect(await directory.list('claude_code')).toEqual([]);
  });
  it('never guesses an unknown initialized host from a session id or ambient terminal', async () => {
    const server = { getClientVersion: () => ({ name: 'unrecognized-client' }), oninitialized: () => {} };
    dispose = attachPermissionHookConnection({ server, runDir, tracker: new ContextTracker(), session: createStdioSession(),
      handler: {} as MCPAQLHandler, policySessionId: () => 'claude-code', whenReady: callback => callback() });
    server.oninitialized();
    expect(await new LocalHookSessionDirectory(runDir).list('claude_code')).toEqual([]);
  });
});
