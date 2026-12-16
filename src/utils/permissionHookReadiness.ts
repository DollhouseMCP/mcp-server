import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { consoleRunDirectory } from '../config/standaloneWebPaths.js';
import { compareVersions } from './version.js';
import { getPermissionHookRunDir } from './permissionHookShared.js';
import { isProcessAlive, readLeaderLock } from '../web/console/LeaderElection.js';

// Connection-scoped, advisory only. Diagnostics must never authorize a request.
const warnings = new Map<symbol, string>();

export function setHookConnectionWarning(connection: symbol, message?: string): void {
  if (message) warnings.set(connection, message);
  else warnings.delete(connection);
}

export async function hookReadinessWarnings(homeDir: string): Promise<string[]> {
  const legacy = await legacyHookLeaderWarning(homeDir);
  return [...new Set([...warnings.values(), ...(legacy ? [legacy] : [])])];
}

// A second standalone console may serve a different port in the same runtime.
// Neither startup nor a dashboard status refresh may redirect the owner's hooks.
export async function canPublishPermissionPort(): Promise<boolean> {
  if (!process.argv.includes('--web')) return true;
  const existing = await readLeaderLock();
  if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) return false;
  return !await legacyHookLeaderWarning();
}

/** A live owner remains protected even if a busy event loop missed a heartbeat. */
export async function legacyHookLeaderWarning(homeDir = homedir()): Promise<string | undefined> {
  const lock = process.env.DOLLHOUSE_CONSOLE_LEADER_LOCK_FILE ||
    join(consoleRunDirectory(homeDir), 'console-leader.auth.lock');
  const portFile = join(getPermissionHookRunDir(homeDir), 'permission-server.port');
  try {
    const [raw, port] = await Promise.all([readFile(lock, 'utf8'), readFile(portFile, 'utf8')]);
    const leader = JSON.parse(raw);
    if (!Number.isSafeInteger(leader?.pid) || leader.pid <= 0 || !Number.isInteger(leader.port) ||
        leader.port < 1 || leader.port > 65535 || String(leader.port) !== port.trim() || !isProcessAlive(leader.pid)) {
      return undefined;
    }
    const version = typeof leader.serverVersion === 'string' && /^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(leader.serverVersion)
      ? leader.serverVersion : 'unknown';
    if (compareVersions(version, '2.1.0') >= 0) return undefined;
    return `server_version_mismatch: permission server PID ${leader.pid} (version ${version}) on port ${leader.port} ` +
      'cannot verify 2.1 hooks. Shared hook repair deferred. Restart older MCP client sessions.';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return 'Cannot verify permission server version. Shared hook repair deferred. Check the leader lock and port file.';
  }
}
