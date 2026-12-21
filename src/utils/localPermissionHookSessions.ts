import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { HOOK_PLATFORMS } from '../../scripts/permission-hook-profile.mjs';
import { normalizeHookPlatform } from './hookPlatforms.js';
import { visitSequentially } from './visitSequentially.js';
import { SESSION_ID_PATTERN } from '../services/sessionIdentity.js';
import { evaluateHookPeer, startHookPeer } from './permissionHookPeer.js';
import {
  ensurePresenceRoot, hookPresenceRoot, listPresenceNames, pruneDeadPresence, readPresence,
  removePresence, writePresence, type HookPresence, type HookStartup,
} from './permissionHookPresenceFiles.js';
import type { HookEvaluationInput, HookPolicyResult, HookSessionDirectory, VerifiedHookPolicySession } from './permissionHookSessions.js';

const LEASE_MS = 15000;
function validPresence(value: unknown): value is HookPresence {
  if (!value || typeof value !== 'object') return false;
  const entry = value as HookPresence;
  return entry.version === 1 && typeof entry.id === 'string' && SESSION_ID_PATTERN.test(entry.id) &&
    typeof entry.connectionId === 'string' && /^[a-f0-9-]{36}$/u.test(entry.connectionId) &&
    Object.hasOwn(HOOK_PLATFORMS, entry.hostPlatform) && Number.isSafeInteger(entry.pid) && entry.pid > 0 &&
    Number.isSafeInteger(entry.port) && entry.port > 0 && entry.port <= 65535 &&
    Number.isFinite(entry.expiresAt) && entry.expiresAt > 0 && entry.expiresAt <= Date.now() + LEASE_MS + 1000 &&
    typeof entry.key === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(entry.key);
}
function processExists(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw new Error('Hook connection liveness is unknown');
  }
  return true;
}

// Separate owner-private inventory. Startup records have no peer, key, or
// policy authority and can never be selected by list() as a verified lease.
function startupRoot(runDir: string): string { return join(hookPresenceRoot(runDir), 'initializing'); }

export async function markHookInitializing(runDir: string, hostPlatform: string): Promise<() => Promise<void>> {
  await ensurePresenceRoot(hookPresenceRoot(runDir));
  const root = startupRoot(runDir);
  const connectionId = randomUUID();
  const name = `session-${connectionId}.json`;
  await writePresence(root, name, { connectionId, hostPlatform, pid: process.pid });
  return () => removePresence(root, name, connectionId);
}

async function liveStartup(root: string, name: string, hostPlatform: string): Promise<boolean> {
  try {
    const record = await readPresence(root, name) as HookStartup;
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || name !== `session-${record.connectionId}.json` ||
        !Object.hasOwn(HOOK_PLATFORMS, record.hostPlatform)) throw new Error('Invalid hook startup record');
    if (processExists(record.pid)) return record.hostPlatform === hostPlatform;
    await removePresence(root, name, record.connectionId);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Only initialized MCP connections call this. No HTTP registration route exists. */
export async function publishLocalHookSession(options: {
  runDir: string;
  hostPlatform: string;
  evaluate: (input: HookEvaluationInput) => Promise<HookPolicyResult>;
}) {
  if (!Object.hasOwn(HOOK_PLATFORMS, options.hostPlatform)) throw new Error('Unknown verified hook host');
  const connectionId = randomUUID();
  const root = hookPresenceRoot(options.runDir);
  const name = `session-${connectionId}.json`;
  const key = randomBytes(32).toString('base64url');
  let stopped = false;
  const peer = await startHookPeer(key, input => stopped
    ? Promise.resolve({ status: 'outage', code: 'session_unavailable' }) : options.evaluate(input));
  const entry: HookPresence = { version: 1, id: connectionId, connectionId, hostPlatform: options.hostPlatform,
    pid: process.pid, port: peer.port, key, expiresAt: Date.now() + LEASE_MS };
  try { await writePresence(root, name, entry); }
  catch { await peer.close(); throw new Error('Verified hook session could not publish presence'); }
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(async () => {
      if (stopped) return;
      entry.expiresAt = Date.now() + LEASE_MS;
      await writePresence(root, name, entry);
    }).catch(() => { stopped = true; });
  }, LEASE_MS / 3);
  timer.unref();
  let closePromise: Promise<void> | undefined;
  const close = () => {
    closePromise ??= (async () => {
      stopped = true; clearInterval(timer); await pending;
      await peer.close();
      try { await removePresence(root, name, connectionId); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    })();
    return closePromise;
  };
  return { id: entry.id, connectionId, close };
}

/** Same interface as the future hosted presence/activation adapter. Keys stay server-side. */
export class LocalHookSessionDirectory implements HookSessionDirectory {
  constructor(private readonly runDir: string) {}

  async isInitializing(hostPlatform: string): Promise<boolean> {
    const root = startupRoot(this.runDir);
    const names = await listPresenceNames(root);
    let initializing = false;
    await visitSequentially(names.values(), async name => {
      if (await liveStartup(root, name, hostPlatform)) initializing = true;
    });
    return initializing;
  }

  private async current(name: string, hostPlatform: string): Promise<HookPresence | null> {
    try {
      const value = await readPresence(hookPresenceRoot(this.runDir), name);
      if (!validPresence(value) || value.id !== value.connectionId || name !== `session-${value.connectionId}.json`) throw new Error('Invalid hook presence');
      if (!processExists(value.pid)) {
        await pruneDeadPresence(hookPresenceRoot(this.runDir), name, value);
        return null;
      }
      if (value.hostPlatform !== hostPlatform) return null;
      if (value.expiresAt <= Date.now()) throw new Error('Live hook connection lease is unavailable');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // An unreadable/malformed candidate cannot silently disappear from the union.
      throw new Error('Verified hook session inventory is unavailable');
    }
  }

  async list(hostPlatform: string, pinnedSessionId?: string): Promise<VerifiedHookPolicySession[]> {
    if (pinnedSessionId && !/^[a-f0-9-]{36}$/u.test(pinnedSessionId)) return [];
    const names = pinnedSessionId ? [`session-${pinnedSessionId}.json`] : await listPresenceNames(hookPresenceRoot(this.runDir));
    const records: Array<{ name: string; record: HookPresence }> = [];
    // Reclaim proven-dead history before bounding active membership. Ordered
    // reads avoid an unbounded file-descriptor burst after many crashed sessions.
    await visitSequentially(names.values(), async name => {
      const record = await this.current(name, hostPlatform);
      if (record) records.push({ name, record });
      if (records.length > 256) throw new Error('Verified hook session inventory exceeds its bound');
    });
    const sessions: VerifiedHookPolicySession[] = [];
    for (const { name, record } of records) {
      sessions.push({ id: record.id, hostPlatform, connectionId: record.connectionId,
        evaluate: (input, signal) => evaluateHookPeer(record.port, record.key, input, signal),
        isActive: async () => {
          const current = await this.current(name, hostPlatform);
          return Boolean(current?.connectionId === record.connectionId && current.id === record.id &&
            current.hostPlatform === record.hostPlatform && current.pid === record.pid && current.key === record.key && current.port === record.port);
        } });
    }
    return sessions;
  }

  async isCurrent(hostPlatform: string, selection: VerifiedHookPolicySession[]): Promise<boolean> {
    const current = await this.list(hostPlatform);
    const ids = (sessions: VerifiedHookPolicySession[]) => sessions.map(s => s.connectionId).sort((a, b) => a.localeCompare(b)).join(',');
    return ids(current) === ids(selection);
  }
}

/** Authenticated MCP initialization metadata or explicit owner process configuration only. */
export function verifiedHookHost(clientName: string | undefined, configuredHost?: string): string | null {
  const source = configuredHost ?? clientName;
  const name = typeof source === 'string' ? source.trim().toLowerCase() : undefined;
  // Setup/display aliases are not necessarily MCP client identities. Codex
  // initializes as codex-mcp-client. Keep ambiguous CLI and extension labels out.
  return name === 'copilot' || name === 'codex-cli' ? null : normalizeHookPlatform(source);
}
