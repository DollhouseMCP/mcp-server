// Shared by the stdio server and the dependency-free installed Claude hook.
// Lease keys stay in owner-private files. Authenticate both directions even
// on loopback, where another process could have inherited a stale port.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { HOOK_PLATFORMS, readPrivateJsonFile } from './permission-hook-profile.mjs';

export const MAX_COMPACT_BYTES = 4096;

// The installed hook and the server share a closed vocabulary. A signed reply
// can identify active elements but must never carry free-form transcript text.
export const COMPACT_TEXT = Object.freeze({
  mcpaql: 'Recover instructions with { operation: "get_active_elements", params: { include_instructions: true } }.',
  discrete: 'Recover instructions with get_active_elements({ include_instructions: true }).',
  restricted: 'Summary only. Expanded instruction recovery is restricted by policy.',
  empty: 'No active elements in the permitted scope.',
  omitted: '[Active element list truncated]',
});

export function validCompactIdentity(line) {
  return /^- (?:ensemble|persona|skill|agent|memory|template) id=[a-zA-Z0-9_-]{1,256} version=\d{1,10}\.\d{1,10}\.\d{1,10}(?:[-+][a-zA-Z0-9.+-]{1,48})?$/u.test(line)
    && !/dhh1_[a-zA-Z0-9_-]{43}/u.test(line);
}

export function compactHeader(revision) {
  return `[DollhouseMCP | verified live session | post-compaction | policy_revision=${revision}]\n`;
}

export function compactSessionKey(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/u.test(id)
    ? createHash('sha256').update(id).digest('hex') : undefined;
}

export const PRESENCE_NAME = /^session-[a-f0-9-]{36}\.json$/u;
export function privateEntry(state, directory = false) {
  return (directory ? state.isDirectory() : state.isFile() && state.nlink === 1) &&
    (typeof process.getuid !== 'function' || (Number(state.uid) === process.getuid() && (Number(state.mode) & 0o7777) === (directory ? 0o700 : 0o600)));
}
export function hookPresenceRoot(runDir) { return join(runDir, 'hook-sessions'); }
export async function readPresence(root, name) {
  if (!PRESENCE_NAME.test(name) || !privateEntry(await lstat(root), true)) throw new Error('Unsafe hook presence path');
  return readPrivateJsonFile(join(root, name), 8192);
}
export async function listPresenceNames(root) {
  try {
    if (!privateEntry(await lstat(root), true)) throw new Error('Unsafe hook presence directory');
    const entries = await readdir(root);
    return entries.filter(name => PRESENCE_NAME.test(name)).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
export const LEASE_MS = 15000;
function validPresence(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.version === 1 && entry.id === entry.connectionId &&
    typeof entry.connectionId === 'string' && /^[a-f0-9][a-f0-9-]{35}$/u.test(entry.connectionId) &&
    Object.hasOwn(HOOK_PLATFORMS, entry.hostPlatform) && Number.isSafeInteger(entry.pid) && entry.pid > 0 &&
    Number.isSafeInteger(entry.port) && entry.port > 0 && entry.port <= 65535 &&
    Number.isFinite(entry.expiresAt) && entry.expiresAt > 0 && entry.expiresAt <= Date.now() + LEASE_MS + 1000 &&
    typeof entry.key === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(entry.key);
}

export async function readPeerPresence(root, name) {
  const peer = await readPresence(root, name);
  if (!validPresence(peer) || name !== `session-${peer.connectionId}.json`) throw new Error('Invalid hook presence');
  return peer;
}
export function processExists(pid) {
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw new Error('Hook connection liveness is unknown');
  }
  return true;
}

const MAX_BYTES = 256 * 1024;
export function signature(key, nonce, body) {
  return createHmac('sha256', key).update(nonce).update('\n').update(body).digest('base64url');
}
export function validSignature(key, nonce, body, supplied) {
  if (typeof supplied !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(signature(key, nonce, body)), Buffer.from(supplied));
}
export async function readBody(message) {
  const chunks = []; let bytes = 0;
  for await (const chunk of message) {
    const buffer = Buffer.from(chunk); bytes += buffer.length;
    if (bytes > MAX_BYTES) throw new Error('Oversized hook peer message');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function requestHookPeer(port, key, path, input, signal, timeoutMs) {
  const body = JSON.stringify(input); const nonce = `${Date.now()}.${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method: 'POST', path, signal,
      headers: { 'Content-Type': 'application/json', 'X-Hook-Nonce': nonce, 'X-Hook-Signature': signature(key, nonce, body) } }, async res => {
      try {
        const response = await readBody(res);
        if (res.statusCode !== 200 || !validSignature(key, nonce, response, res.headers['x-hook-signature'])) throw new Error('Unverified hook peer response');
        resolve(JSON.parse(response));
      } catch { reject(new Error('Hook peer evaluation unavailable')); }
    });
    const deadline = setTimeout(() => req.destroy(new Error('Hook peer deadline exceeded')), timeoutMs);
    req.once('close', () => clearTimeout(deadline));
    req.once('error', () => reject(new Error('Hook peer evaluation unavailable')));
    req.end(body);
  });
}
