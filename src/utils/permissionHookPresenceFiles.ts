import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  PRESENCE_NAME, privateEntry, readPresence, type HookPresence, type HookStartup,
} from '../../scripts/permission-hook-peer.mjs';
export {
  hookPresenceRoot, listPresenceNames, readPresence, type HookPresence, type HookStartup,
} from '../../scripts/permission-hook-peer.mjs';

export async function ensurePresenceRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!privateEntry(await lstat(root), true)) throw new Error('Unsafe hook presence directory');
}
export async function writePresence(root: string, name: string, record: HookPresence | HookStartup): Promise<void> {
  if (!PRESENCE_NAME.test(name)) throw new Error('Invalid hook presence identity');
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
