import { visitSequentially } from '../../utils/visitSequentially.js';
import { ConnectError } from './errors.js';
import { constants } from 'node:fs';
import { withRecoverableFileWriteLock } from '../../../scripts/recoverable-file-write-lock.mjs';
import { lstat, mkdir, open, rename, unlink, realpath } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface LocalFile { relative: string; before?: Buffer; mode?: number; after?: Buffer; private?: boolean; executable?: boolean }
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
/** Paths come only from the client catalog / the staged install, never a server response. */
export function beneath(home: string, name: string): string {
  const path = join(home, name), rel = relative(home, path);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new ConnectError('Setup path escaped its home directory.');
  return path;
}
async function parents(home: string, path: string, create: boolean): Promise<void> {
  const parts = relative(home, dirname(path)).split(sep).filter(Boolean);
  let current = home;
  await visitSequentially(parts.values(), async part => {
    current = join(current, part);
    if (create) await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    try {
      const stat = await lstat(current);
      if (!stat.isDirectory() || typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)) throw new ConnectError('Setup requires owner-controlled directories without symlinks.');
    } catch (error) {
      if (!create && absent(error)) return;
      throw error;
    }
  });
}
export async function readLocalFile(home: string, name: string): Promise<LocalFile> {
  const path = beneath(home, name);
  await parents(home, path, false);
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const [stat, link] = await Promise.all([handle.stat(), lstat(path)]);
      if (!stat.isFile() || stat.nlink !== 1 || link.isSymbolicLink() || stat.ino !== link.ino || stat.dev !== link.dev ||
          typeof process.getuid === 'function' && stat.uid !== process.getuid() || stat.size > 2_097_152) throw new ConnectError('Setup requires small regular owner files without links.');
      return { relative: name, before: await handle.readFile(), mode: stat.mode & 0o777 };
    } finally { await handle.close(); }
  } catch (error) {
    if (absent(error)) return { relative: name };
    throw error;
  }
}
function equal(a: Buffer | undefined, b: Buffer | undefined): boolean { return a === undefined ? b === undefined : b !== undefined && a.equals(b); }
async function replace(home: string, file: LocalFile, bytes: Buffer, mode: number): Promise<void> {
  const path = beneath(home, file.relative);
  await parents(home, path, true);
  const temp = join(dirname(path), '.dollhouse-connect-' + randomUUID());
  const handle = await open(temp, 'wx', mode);
  try {
    try { await handle.writeFile(bytes); await handle.chmod(mode); await handle.sync(); }
    finally { await handle.close(); }
    const current = await readLocalFile(home, file.relative);
    if (!equal(current.before, file.before) || current.mode !== file.mode) throw new ConnectError('A config changed during setup. No concurrent changes will be overwritten.');
    await rename(temp, path);
  } finally { await unlink(temp).catch(error => { if (!absent(error)) throw error; }); }
}
/** Per-file atomic replacement with guarded compensation on a later failure.
 * This is not a cross-file filesystem transaction or an ancestor-race guarantee. */
export async function commitLocalFiles(rawHome: string, files: LocalFile[]): Promise<void> {
  const home = await realpath(rawHome);
  const state = await lstat(home);
  if (typeof process.getuid === 'function' && (state.uid !== process.getuid() || (state.mode & 0o022) !== 0)) throw new ConnectError('Setup requires an owner-controlled home directory.');
  await withRecoverableFileWriteLock(join(home, '.dollhouse-connect.lock'), () => commitUnderLock(home, files), 5000);
}
async function commitUnderLock(home: string, files: LocalFile[]): Promise<void> {
  const written: LocalFile[] = [];
  try {
    await visitSequentially(files.values(), async file => {
      if (file.after === undefined || equal(file.before, file.after) && (!file.private || file.mode === 0o600)) return;
      const defaultMode = file.executable ? 0o700 : 0o600;
      const mode = file.private ? 0o600 : file.mode ?? defaultMode;
      await replace(home, file, file.after, mode);
      written.push(file);
    });
  } catch {
    let restored = true;
    written.reverse();
    await visitSequentially(written.values(), async file => {
      try {
        const current = await readLocalFile(home, file.relative);
        if (!equal(current.before, file.after)) throw new ConnectError('Concurrent change');
        if (file.before === undefined) await unlink(beneath(home, file.relative));
        else await replace(home, current, file.before, file.mode ?? 0o600);
      } catch { restored = false; }
    });
    throw new ConnectError(restored ? 'Local setup failed; earlier file changes were restored.' : 'Local setup failed; a concurrent change prevented complete restoration. Review client settings before continuing.');
  }
}
