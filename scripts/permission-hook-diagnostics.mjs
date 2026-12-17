#!/usr/bin/env node
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withRecoverableFileWriteLock } from './recoverable-file-write-lock.mjs';

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TAIL_BYTES = 8192;
const LOCK_WAIT_MS = 200;
const PRIVATE_FILE = 0o600;
const PRIVATE_DIRECTORY = 0o700;
const FIELD = /^[a-z][a-z_]{0,63}$/u;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/u;
const REASONS = new Set(['session_unavailable', 'rate_limited', 'invalid_request', 'evaluation_failed',
  'invalid_decision', 'port_discovery_failed', 'parse_tool_name_failed', 'response_not_json',
  'response_malformed', 'response_http_error', 'server_outage', 'server_version_mismatch', 'session_initializing', 'curl_attempts_exhausted',
  'curl_retry', 'authority_off', 'response_normalized', 'response_allowed_without_output',
  'owner_handoff', 'recovered']);

export function getPermissionDiagnosticPath(runDir) {
  return join(runDir, 'permission-hook-diagnostics', 'permission-hook-diagnostics.jsonl');
}

function privateOwner(stat, mode) {
  return typeof process.getuid === 'function' && stat.uid === process.getuid() && (stat.mode & 0o7777) === mode;
}

function verifyLog(stat, requirePosixOwner = true) {
  const checkOwner = requirePosixOwner || typeof process.getuid === 'function';
  if (!stat.isFile() || stat.nlink !== 1 || (checkOwner && !privateOwner(stat, PRIVATE_FILE))) {
    throw new Error('Permission hook diagnostics require a private regular file');
  }
}

async function existingLog(path) {
  try {
    const stat = await lstat(path);
    verifyLog(stat);
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function projectRecord(data, timestamp) {
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      ![data.platform, data.stage, data.outcome].every(value => typeof value === 'string' && FIELD.test(value))) return null;

  const compact = { timestamp, platform: data.platform, stage: data.stage, outcome: data.outcome };
  if (typeof data.toolName === 'string' && TOOL_NAME.test(data.toolName)) compact.toolName = data.toolName;
  if (REASONS.has(data.reason)) compact.reason = data.reason;
  for (const key of ['elapsedMs', 'attempt', 'timeoutSeconds', 'curlExit']) {
    if (Number.isSafeInteger(data[key]) && data[key] >= 0) compact[key] = data[key];
  }
  return compact;
}

async function activeLogHasExpired(path, entry) {
  if (entry.size === 0) return false;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const state = await file.stat();
    verifyLog(state);
    if (state.dev !== entry.dev || state.ino !== entry.ino) throw new Error('Permission diagnostic changed');
    const buffer = Buffer.alloc(Math.min(state.size, TAIL_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const newline = text.indexOf('\n');
    if (newline < 0) return true;
    let timestamp;
    try { timestamp = Date.parse(JSON.parse(text.slice(0, newline)).timestamp); }
    catch { return true; } // Retain a corrupt/partial segment instead of extending it.
    const age = Date.now() - timestamp;
    return !Number.isFinite(timestamp) || age < 0 || age >= MAX_AGE_MS;
  } finally {
    await file.close();
  }
}

export async function appendPermissionDiagnostic(path, diagnostic, limit = MAX_BYTES) {
  const record = projectRecord(diagnostic, new Date().toISOString());
  if (!record) return;
  const line = JSON.stringify(record) + '\n';
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY });
  const directoryState = await lstat(directory);
  if (!directoryState.isDirectory() || !privateOwner(directoryState, PRIVATE_DIRECTORY)) return;
  await withRecoverableFileWriteLock(path + '.lock', async () => {
    const current = await existingLog(path);
    if (current && (current.size + Buffer.byteLength(line) > limit || await activeLogHasExpired(path, current))) {
      // A newly created directory gives rename a destination that cannot
      // overwrite an earlier rotation. The validated file keeps its mode.
      const segment = await mkdtemp(join(directory, `rotated-${Date.now()}-`));
      await rename(path, join(segment, basename(path)));
    }
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, PRIVATE_FILE);
    try {
      verifyLog(await file.stat());
      await file.writeFile(line, 'utf8');
    } finally {
      await file.close();
    }
  }, LOCK_WAIT_MS);
}

export async function readLatestPermissionDiagnostic(path) {
  let file;
  try {
    const entry = await lstat(path);
    // The writer requires POSIX permissions. The reader only exposes the
    // projected schema when Windows cannot report POSIX owners.
    verifyLog(entry, false);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    verifyLog(stat, false);
    if (entry.dev !== stat.dev || entry.ino !== stat.ino) return null;
    const tail = Buffer.alloc(Math.min(stat.size, TAIL_BYTES));
    const { bytesRead } = await file.read(tail, 0, tail.length, stat.size - tail.length);
    const raw = tail.subarray(0, bytesRead).toString('utf8');
    const end = raw.lastIndexOf('\n');
    if (end < 0) return null;
    const start = raw.lastIndexOf('\n', end - 1);
    const value = JSON.parse(raw.slice(start + 1, end));
    if (typeof value?.timestamp !== 'string' || !Number.isFinite(Date.parse(value.timestamp))) return null;
    return projectRecord(value, new Date(value.timestamp).toISOString());
  } catch {
    return null;
  } finally {
    await file?.close();
  }
}

function isInvokedDirectly() {
  try {
    return Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

async function cliDiagnosticPath(requestedPath) {
  if (typeof process.getuid !== 'function') return null;
  const runDir = resolve(process.env.DOLLHOUSE_RUN_DIR || join(homedir(), '.dollhouse', 'run'));
  if (typeof requestedPath !== 'string' || resolve(requestedPath) !== getPermissionDiagnosticPath(runDir)) {
    throw new Error('Permission hook diagnostics require the configured private destination');
  }

  const root = await lstat(runDir);
  if (!root.isDirectory() || root.uid !== process.getuid() || (root.mode & 0o022) !== 0) {
    throw new Error('Permission hook diagnostics require an owned runtime directory');
  }
  const canonicalRoot = await realpath(runDir);
  const canonicalState = await lstat(canonicalRoot);
  if (root.dev !== canonicalState.dev || root.ino !== canonicalState.ino) {
    throw new Error('Permission hook diagnostics runtime directory changed');
  }
  // Derive the filesystem target from the configured root, never from argv.
  return getPermissionDiagnosticPath(canonicalRoot);
}

if (isInvokedDirectly()) {
  const [, , requestedPath, platform, stage, outcome, toolName, elapsedMs, attempt, timeoutSeconds, curlExit, reason] = process.argv;
  try {
    const target = await cliDiagnosticPath(requestedPath);
    if (target) {
      await appendPermissionDiagnostic(target, {
        platform, stage, outcome, toolName, reason,
        elapsedMs: Number(elapsedMs), attempt: Number(attempt), timeoutSeconds: Number(timeoutSeconds),
        curlExit: curlExit === '' ? undefined : Number(curlExit),
      });
    }
  } catch {
    process.exitCode = 1;
  }
}
