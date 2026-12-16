import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface HookStartup {
  hostPlatform: string;
  connectionId: string;
  pid: number;
}
export interface HookPresence extends HookStartup {
  version: 1;
  id: string;
  expiresAt: number;
  port: number;
  key: string;
}
const NAME = /^session-[a-f0-9-]{36}\.json$/u;
function privateEntry(state: Awaited<ReturnType<typeof lstat>>, directory = false): boolean {
  return (directory ? state.isDirectory() : state.isFile() && state.nlink === 1) &&
    (typeof process.getuid !== 'function' || (Number(state.uid) === process.getuid() && (Number(state.mode) & 0o7777) === (directory ? 0o700 : 0o600)));
}
export function hookPresenceRoot(runDir: string): string { return join(runDir, 'hook-sessions'); }
export async function ensurePresenceRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!privateEntry(await lstat(root), true)) throw new Error('Unsafe hook presence directory');
}
export async function readPresence(root: string, name: string): Promise<unknown> {
  if (!NAME.test(name) || !privateEntry(await lstat(root), true)) throw new Error('Unsafe hook presence path');
  const path = join(root, name);
  const entry = await lstat(path);
  if (!privateEntry(entry) || entry.size > 8192) throw new Error('Unsafe hook presence file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const state = await file.stat();
    if (!privateEntry(state) || state.dev !== entry.dev || state.ino !== entry.ino) throw new Error('Hook presence changed');
    const data = Buffer.alloc(8193);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead > 8192) throw new Error('Oversized hook presence');
    return JSON.parse(data.subarray(0, bytesRead).toString('utf8')) as unknown;
  } finally { await file.close(); }
}
export async function listPresenceNames(root: string): Promise<string[]> {
  try {
    if (!privateEntry(await lstat(root), true)) throw new Error('Unsafe hook presence directory');
    const entries = await readdir(root);
    return entries.filter(name => NAME.test(name)).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
export async function writePresence(root: string, name: string, record: HookPresence | HookStartup): Promise<void> {
  if (!NAME.test(name)) throw new Error('Invalid hook presence identity');
  await ensurePresenceRoot(root);
  const pending = join(root, `.pending-${randomUUID()}`);
  const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { await file.writeFile(JSON.stringify(record)); await file.sync(); }
    finally { await file.close(); }
    await rename(pending, join(root, name));
  } finally { await rm(pending, { force: true }); }
}
export async function removePresence(root: string, name: string, connectionId: string): Promise<void> {
  const current = await readPresence(root, name) as Partial<HookPresence>;
  if (current.connectionId !== connectionId) throw new Error('Hook presence ownership changed');
  await rm(join(root, name));
}

/** Reclaim only a still-identical, owner-private record whose process is proven dead. */
export async function pruneDeadPresence(root: string, name: string, expected: HookPresence): Promise<void> {
  const current = await readPresence(root, name) as HookPresence;
  if (current.connectionId !== expected.connectionId || current.pid !== expected.pid ||
      current.key !== expected.key || current.port !== expected.port) throw new Error('Hook presence changed before reclamation');
  try { process.kill(current.pid, 0); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Hook presence liveness is unknown'); }
  await rm(join(root, name));
}
