import { constants, renameSync } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { initialState, observe, summary, validCheckpoint } from './permission-integrity-signals.mjs';

const adapter = { provider: 'anthropic', load: () => import('./permission-integrity-claude.mjs') };
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CHUNK = 64 * 1024;

async function withTranscript(path, callback) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return null;
  const file = await open(path, READ_FLAGS);
  try {
    const info = await file.stat();
    return info.isFile() ? await callback(file, info) : null;
  } finally { await file.close(); }
}

function consume(bytes, state, parse) {
  try { observe(state, parse(bytes)); }
  catch { /* Ignore a malformed record without logging any of its contents. */ }
}

// SessionStart supplies a transcript path, but no compaction sequence number.
// Read a bounded tail independently of the integrity collector's cursor.
export async function latestCompactBoundary(path, sessionId) {
  return withTranscript(path, async (file, info) => {
    if (info.nlink !== 1) return null;
    if (typeof process.getuid === 'function' && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0)) return null;
    const bytes = Buffer.alloc(Math.min(info.size, 16 * CHUNK));
    const offset = info.size - bytes.length;
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    if (bytesRead !== bytes.length || bytes.at(-1) !== 10) return null;
    const { compactBoundary } = await adapter.load();
    let end = bytes.length - 1;
    while (end > 0) {
      const start = bytes.lastIndexOf(10, end - 1) + 1;
      if (!start && offset) break;
      const line = bytes.subarray(start, end);
      if (line.includes('compact_boundary')) {
        const id = compactBoundary(line, sessionId);
        if (id) return id;
      }
      end = start - 1;
    }
    return null;
  });
}

async function completeLines(bytes, state, live, parse) {
  let until = performance.now() + 1.5;
  let start = 0, lines = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    if (end < 0) break;
    if (!state.skipping) consume(bytes.subarray(start, end), state, parse);
    state.skipping = false;
    start = end + 1;
    if (live && ++lines >= 32) break;
    // Give the hook's deadline timer a turn without changing which complete
    // records enter the checkpoint when the machine is busy.
    if (live && performance.now() >= until) {
      await setImmediate();
      until = performance.now() + 1.5;
    }
  }
  return start;
}

async function scan(file, size, state, live) {
  const capacity = live ? CHUNK : 16 * CHUNK;
  const bytes = Buffer.allocUnsafe(Math.min(capacity, size - state.offset));
  const [{ bytesRead }, { claudeEvent }] = await Promise.all([
    file.read(bytes, 0, bytes.length, state.offset), adapter.load(),
  ]);
  let start = await completeLines(bytes.subarray(0, bytesRead), state, live, claudeEvent);
  // Re-read an unterminated tail next time. For oversized records, advance
  // through bounded chunks until a newline, without parsing a suffix as JSON.
  if (!start && bytesRead === capacity) {
    state.skipping = true;
    start = bytesRead;
  }
  state.offset += start;
  return start;
}

// Live checkpoints require POSIX ownership and modes. Offline audits do not.
function privateMode(info, mode) {
  return info.uid === process.getuid?.() && (info.mode & 0o7777) === mode;
}

async function load(path) {
  let file;
  try {
    file = await open(path, READ_FLAGS);
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !privateMode(info, 0o600) || info.size > CHUNK) {
      throw new Error('Unsafe or oversized integrity checkpoint');
    }
    const state = JSON.parse(await file.readFile('utf8'));
    if (validCheckpoint(state)) return state;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  } finally { await file?.close(); }
  return initialState();
}

async function tail(path, file, info) {
  const identity = String(info.dev) + ':' + info.ino;
  let state = await load(path);
  if (state.identity !== identity || info.size < state.offset) {
    // Reset baselines on rotation, retain once-per-session warning keys.
    state = { ...initialState(), identity, warned: state.warned, unsent: state.unsent };
  }
  const before = state.unsent ?? state.warned.length;
  // Drain deferred notifications before loading a parser or reading another
  // chunk. Otherwise a consistently busy transcript could starve delivery.
  const advanced = before === state.warned.length && info.size > state.offset && await scan(file, info.size, state, true);
  if (!advanced && before === state.warned.length) return null;
  delete state.unsent;
  const report = before < state.warned.length
    ? { provider: adapter.provider, reqs: state.reqs, anomalies: state.warned.slice(before) } : null;
  return { state, report, before };
}

// The exclusive temp file doubles as a lease. Never wait on parallel tools.
async function acquire(tmp) {
  try { return await open(tmp, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST' || Date.now() - (await lstat(tmp)).mtimeMs < 30_000) return null;
    await unlink(tmp);
    return open(tmp, 'wx', 0o600);
  }
}

async function prepareDirectory(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const owner = await lstat(dir);
  return owner.isDirectory() && privateMode(owner, 0o700);
}

async function checkpoint(dir, id, file, info, deliver) {
  const path = join(dir, createHash('sha256').update(id).digest('hex') + '.json');
  const tmp = path + '.pending';
  const lease = await acquire(tmp);
  if (!lease) return null;
  let committed = false;
  try {
    const update = await tail(path, file, info);
    if (!update) return null;
    const { state, report, before } = update;
    if (report && deliver?.expired) state.unsent = before;
    const data = JSON.stringify(state);
    if (Buffer.byteLength(data) > CHUNK) return null;
    await lease.writeFile(data);
    // Preserve the notification even if the timer fired during the write.
    // Adding the cursor always makes this second encoding longer.
    if (report && deliver?.expired && state.unsent === undefined) {
      await lease.write(JSON.stringify({ ...state, unsent: before }), 0, 'utf8');
    }
    renameSync(tmp, path);
    committed = true;
    if (report && !deliver?.expired) deliver?.send(report);
    return report;
  } finally {
    await lease.close();
    if (!committed) await unlink(tmp);
  }
}

export async function collectIntegrity(platform, context, stateDir, deliver) {
  if (!process.getuid) return null;
  try {
    const id = context?.session_id;
    if (platform !== 'claude_code' || typeof id !== 'string' || !id.length || id.length > 256) return null;
    const dir = stateDir ?? process.env.DOLLHOUSE_INTEGRITY_STATE_DIR ?? join(homedir(), '.dollhouse', 'state', 'model-integrity');
    const path = context.transcript_path;
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || !(await lstat(path)).isFile()) return null;
    const ready = prepareDirectory(dir).catch(() => false);
    return await withTranscript(path, async (file, info) =>
      await ready ? checkpoint(dir, id, file, info, deliver) : null);
  } catch { return null; }
}

// Offline audit runs independently and cannot consume or reset live alerts.
export function auditTranscript(path) {
  return withTranscript(path, async (file, info) => {
    const state = initialState();
    while (state.offset < info.size && await scan(file, info.size, state, false)) { /* advance by complete lines */ }
    return summary(state);
  });
}
