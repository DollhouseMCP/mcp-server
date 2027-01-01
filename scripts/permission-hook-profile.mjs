import { constants, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { withRecoverableFileWriteLock } from './recoverable-file-write-lock.mjs';
import { appendPermissionDiagnostic, getPermissionDiagnosticPath } from './permission-hook-diagnostics.mjs';

const TOKEN = /^[A-Za-z0-9._~+/-]+=*$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_PROFILE_BYTES = 16 * 1024;
const MAX_RECOVERY_KEYS = 128;
const pendingClaims = new Map();
export const HOOK_PLATFORMS = Object.freeze({ claude_code: 'claude-code', codex: 'codex', cursor: 'cursor',
  vscode: 'vscode', gemini: 'gemini-cli', windsurf: 'windsurf', antigravity: 'antigravity', custom: 'custom' });

export function resolveHookPlatformAlias(platform) {
  if (platform === 'generic') return 'custom';
  return platform === 'grok-build' || platform === 'grok' ? 'cursor' : platform;
}

function hookPlatformFileSuffix(platform) {
  const canonical = resolveHookPlatformAlias(platform);
  if (!Object.hasOwn(HOOK_PLATFORMS, canonical)) throw new Error('Unsupported permission hook platform');
  return HOOK_PLATFORMS[canonical];
}

export function hookProfilePath(runDir, platform) {
  if (platform === undefined) return join(runDir, 'hook-config.json');
  return join(runDir, `hook-config-${hookPlatformFileSuffix(platform)}.json`);
}

export function isOpaqueHookToken(token) {
  return typeof token === 'string' && token.length >= 1 && token.length <= 4096 && !/\s/u.test(token) && TOKEN.test(token);
}

function readHookBinding(value) {
  const binding = {};
  if (value.revoked !== undefined) {
    if (typeof value.revoked !== 'boolean') throw new Error('Invalid permission hook revocation state');
    binding.revoked = value.revoked;
  }
  if (value.pinnedSessionId !== undefined) {
    if (typeof value.pinnedSessionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value.pinnedSessionId)) {
      throw new Error('Invalid permission hook pin');
    }
    binding.pinnedSessionId = value.pinnedSessionId;
  }
  if (value.bindingMode !== undefined) {
    if (!['pinned', 'host-strictest-union', 'strict-single'].includes(value.bindingMode) ||
        (value.bindingMode === 'pinned' && !binding.pinnedSessionId)) throw new Error('Invalid permission hook binding mode');
    binding.bindingMode = value.bindingMode;
  }
  return binding;
}

export function validateRemoteHookEndpoint(raw) {
  try {
    if (typeof raw !== 'string') throw new Error('Invalid endpoint');
    const endpoint = new URL(raw);
    const secure = endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (secure && !endpoint.username && !endpoint.password && endpoint.href === endpoint.origin + '/hooks/v1/evaluate') {
      return endpoint.href;
    }
  } catch { /* Only the fixed error below may escape target validation. */ }
  throw new Error('Invalid permission hook target');
}

export function validateHookInstallationId(value) {
  if (typeof value !== 'string' || value.length !== 36 || !UUID.test(value)) {
    throw new Error('Invalid permission hook installation ID');
  }
  return value;
}

export function validateHookProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      !isOpaqueHookToken(value.token)) {
    throw new Error('Invalid permission hook profile');
  }
  const installationId = validateHookInstallationId(value.installationId);
  const binding = readHookBinding(value);
  if (value.mode === 'local' && value.endpoint === null) {
    return { version: 1, mode: 'local', endpoint: null, token: value.token, installationId, ...binding };
  }
  if (value.mode === 'remote' && typeof value.endpoint === 'string') {
    return { version: 1, mode: 'remote', endpoint: validateRemoteHookEndpoint(value.endpoint), token: value.token, installationId, ...binding };
  }
  throw new Error('Invalid permission hook target');
}

function verifyPrivateFile(state) {
  if (!state.isFile() || state.nlink !== 1 ||
      (typeof process.getuid === 'function' && (state.uid !== process.getuid() || (state.mode & 0o7777) !== 0o600))) {
    throw new Error('Permission hook profile must be a private regular file');
  }
}

async function verifyRunDirectory(runDir) {
  const state = await lstat(runDir);
  if (!state.isDirectory() || (typeof process.getuid === 'function' &&
      (state.uid !== process.getuid() || (state.mode & 0o022) !== 0))) {
    throw new Error('Permission hook profile requires an owned runtime directory');
  }
}

/** Never return file contents through an error, diagnostic record or status view. */
export async function readHookProfile(runDir, platform) {
  const path = hookProfilePath(runDir, platform);
  const value = await readPrivateState(runDir, path);
  return value === null ? null : validateHookProfile(value);
}

// POSIX binds the no-follow check to open. Windows needs a separate identity
// check. On either platform a rename can unlink the opened file before stat.
export async function readPrivateJsonFile(path, maxBytes) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = process.platform === 'win32' ? await lstat(path) : undefined;
    if (entry) verifyPrivateFile(entry);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const state = await file.stat();
      if (state.nlink === 0 || (entry && (state.dev !== entry.dev || state.ino !== entry.ino))) continue;
      verifyPrivateFile(state);
      if (state.size > maxBytes) throw new Error('Oversized private hook file');
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maxBytes) throw new Error('Oversized private hook file');
      return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await file.close(); }
  }
  throw new Error('Private hook file changed during read');
}

async function readPrivateState(runDir, path) {
  try {
    await verifyRunDirectory(runDir);
    return await readPrivateJsonFile(path, MAX_PROFILE_BYTES);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('Permission hook profile is unavailable');
  }
}

async function writePrivateState(runDir, path, data) {
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await verifyRunDirectory(runDir);
  const pending = join(runDir, `.hook-state-${randomUUID()}.pending`);
  const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { await file.writeFile(JSON.stringify(data) + '\n'); await file.sync(); }
    finally { await file.close(); }
    await rename(pending, path);
  } finally { await rm(pending, { force: true }); }
}

async function readCompactClaims(runDir, path) {
  const seen = await readPrivateState(runDir, path) ?? [];
  if (!Array.isArray(seen) || seen.length > MAX_RECOVERY_KEYS || !seen.every(key => typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key))) {
    throw new Error('Invalid recovery checkpoint');
  }
  return seen;
}

/** Serialize concurrent hook processes. Store only digests, never context or
 * credentials. An unavailable authority does not consume a delivery. */
export async function claimCompactRecovery(runDir, sessionKey, boundary, revision) {
  if (!/^[a-f0-9]{64}$/u.test(sessionKey)) throw new Error('Invalid compact session');
  const path = join(runDir, `compact-${sessionKey}.json`);
  const digest = createHash('sha256').update(JSON.stringify([sessionKey, boundary, revision])).digest('hex');
  await verifyRunDirectory(runDir);
  // Atomic replacement makes a confirmed duplicate safe to skip even if a
  // writer still holds the lock. Only the locked read may authorize a push.
  if ((await readCompactClaims(runDir, path)).includes(digest)) return false;
  // In-process duplicates can observe the actual commit, even if a slow
  // sync outlasts the lock wait. Never suppress a delivery on a failed write.
  const key = path + ':' + digest;
  const pending = pendingClaims.get(key);
  if (pending) {
    await pending;
    return false;
  }
  const commit = commitCompactClaim(runDir, path, digest);
  pendingClaims.set(key, commit);
  try { return await commit; }
  finally { pendingClaims.delete(key); }
}

async function commitCompactClaim(runDir, path, digest) {
  let acquired = false;
  try {
    return await withRecoverableFileWriteLock(path + '.lock', async () => {
      acquired = true;
      const seen = await readCompactClaims(runDir, path);
      if (seen.includes(digest)) return false;
      await writePrivateState(runDir, path, [...seen, digest].slice(-MAX_RECOVERY_KEYS));
      return true;
    }, 2500);
  } catch (error) {
    // A parallel delivery may have committed while this process was waiting.
    if (!acquired && (await readCompactClaims(runDir, path)).includes(digest)) return false;
    throw error;
  }
}

/** Invoked only by the owner control path after its out-of-band authentication. */
export async function updateHookProfile(runDir, platform, update) {
  const path = hookProfilePath(runDir, platform);
  return withRecoverableFileWriteLock(path + '.lock', async () => {
    const current = await readHookProfile(runDir, platform);
    if (!current) throw new Error('Owner credential restoration is required');
    const next = validateHookProfile(update(current));
    if (next.installationId !== current.installationId) throw new Error('Hook installation identity cannot change');
    await writePrivateState(runDir, path, next);
    return next;
  });
}

/** Explicit owner reprovisioning only; preserve prior credential evidence privately. */
export async function configureRemoteHookProfile(runDir, platform, rawProfile) {
  const profile = validateHookProfile(rawProfile);
  if (profile.mode !== 'remote') throw new Error('Remote profile required');
  const path = hookProfilePath(runDir, platform);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await verifyRunDirectory(runDir);
  return withRecoverableFileWriteLock(path + '.lock', async () => {
    const previous = await readHookProfile(runDir, platform);
    if (previous) await writePrivateState(runDir, join(runDir, '.hook-profile-' + randomUUID() + '.previous'), previous);
    await writePrivateState(runDir, path, profile);
    return profile;
  });
}

const handoffPath = runDir => join(runDir, 'hook-outage-handoff.json');
async function readHookHandoff(runDir) {
  try {
    const state = await readPrivateState(runDir, handoffPath(runDir));
    const now = Date.now();
    const valid = Boolean(state?.version === 1 && typeof state.nonce === 'string' && UUID.test(state.nonce) &&
      Number.isSafeInteger(state.createdAt) && Number.isSafeInteger(state.expiresAt) && state.createdAt <= now &&
      state.expiresAt - state.createdAt > 0 && state.expiresAt - state.createdAt <= 900000);
    return { present: valid, active: valid && state.expiresAt > now };
  } catch { return { present: false, active: false }; }
}
export async function hookHandoffActive(runDir) {
  return (await readHookHandoff(runDir)).active;
}
export async function writeOwnerHookHandoff(runDir, durationMs) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 60000 || durationMs > 900000) throw new Error('Hand-off must last 1 to 15 minutes');
  const createdAt = Date.now();
  await appendPermissionDiagnostic(getPermissionDiagnosticPath(runDir), { platform: 'owner', stage: 'owner_handoff', outcome: 'requested', reason: 'owner_handoff' });
  await writePrivateState(runDir, handoffPath(runDir), { version: 1, nonce: randomUUID(), createdAt, expiresAt: createdAt + durationMs });
}
export async function clearHookHandoff(runDir) {
  const path = handoffPath(runDir);
  await withRecoverableFileWriteLock(path + '.lock', async () => {
    if (await readPrivateState(runDir, path)) await rm(path);
  });
  await appendPermissionDiagnostic(getPermissionDiagnosticPath(runDir), { platform: 'owner', stage: 'owner_handoff', outcome: 'recovered', reason: 'recovered' });
}

/** Provision an unbound installation credential. Only a trusted server context may bind it. */
export async function ensureHookProfile(runDir, platform) {
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await verifyRunDirectory(runDir);
  const path = hookProfilePath(runDir, platform);
  return withRecoverableFileWriteLock(path + '.lock', async () => {
    const existing = await readHookProfile(runDir, platform);
    if (existing) return existing;
    const profile = { version: 1, mode: 'local', endpoint: null,
      token: `dhh1_${randomBytes(32).toString('base64url')}`, installationId: randomUUID() };
    const pending = join(runDir, `.hook-config-${randomUUID()}.pending`);
    let file;
    try {
      file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await file.writeFile(JSON.stringify(profile) + '\n', 'utf8');
      await file.sync();
      await file.close();
      file = undefined;
      await rename(pending, path);
    } finally {
      await file?.close();
      await rm(pending, { force: true });
    }
    return validateHookProfile(profile);
  });
}

/** The credential is emitted only as curl stdin configuration. */
export function localHookCurlConfig(profile) {
  const validated = validateHookProfile(profile);
  if (validated.revoked) throw new Error('Permission hook credential is unavailable');
  // Bearer syntax forbids CR/LF, quote and backslash. JSON quoting additionally
  // protects curl's config syntax; callers send this through stdin, never argv.
  const authorization = `Authorization: Bearer ${validated.token}`;
  return `header = ${JSON.stringify(authorization)}\n`;
}

function cooldownPath(runDir, platform) {
  return join(runDir, 'hook-connect-cooldown-' + hookPlatformFileSuffix(platform) + '.json');
}
function targetHash(profile) {
  return createHash('sha256').update(profile.installationId).update('\0').update(profile.endpoint ?? '').update('\0').update(profile.token).digest('hex');
}
export async function remoteHookCooldown(runDir, platform, action = 'read') {
  const profile = await readHookProfile(runDir, platform);
  if (profile?.mode !== 'remote' || profile.revoked) return false;
  const path = cooldownPath(runDir, platform), hash = targetHash(profile), now = Date.now();
  return withRecoverableFileWriteLock(path + '.lock', async () => {
    const current = await readPrivateState(runDir, path);
    if (action === 'record') {
      await writePrivateState(runDir, path, { version: 1, targetHash: hash, createdAt: now, expiresAt: now + 20000 });
      return true;
    }
    if (action === 'clear') {
      if (current?.targetHash === hash) await rm(path);
      return false;
    }
    return Boolean(current?.version === 1 && current.targetHash === hash && Number.isFinite(current.createdAt) &&
      Number.isFinite(current.expiresAt) && current.createdAt <= now && current.expiresAt > now && current.expiresAt <= current.createdAt + 20000);
  });
}

function isInvokedDirectly() {
  try { return Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; }
  catch { return false; }
}

// Reuse the profile process and read only the local metadata frame from jq.
async function collectFrame(delivery) {
  const platform = process.env.DOLLHOUSE_HOOK_PLATFORM || 'claude_code';
  if (platform !== 'claude_code') return;
  const frame = readFileSync(0, 'utf8').trim();
  if (!frame) return;
  const { collectIntegrity } = await import('./permission-integrity.mjs');
  await collectIntegrity(platform, JSON.parse(frame), undefined, delivery);
}

function startIntegrity() {
  let send;
  const frame = new Promise(resolve => { send = resolve; });
  const delivery = { expired: false, send };
  void collectFrame(delivery).then(() => send(null), () => send(null));
  return async () => {
    // Bash can consume the NUL-framed response while pending I/O finishes.
    const timer = setTimeout(() => { delivery.expired = true; send(null); }, 3);
    const report = await frame;
    clearTimeout(timer);
    return report ? JSON.stringify(report) : '';
  };
}

if (isInvokedDirectly()) {
  try {
    const runDir = process.env.DOLLHOUSE_RUN_DIR || join(homedir(), '.dollhouse', 'run');
    if (process.argv[2] === 'remote-connect-failed') await remoteHookCooldown(runDir, process.env.DOLLHOUSE_HOOK_PLATFORM || 'claude_code', 'record');
    else if (process.argv[2] === 'remote-recovered') await remoteHookCooldown(runDir, process.env.DOLLHOUSE_HOOK_PLATFORM || 'claude_code', 'clear');
    else if (process.argv[2] === 'clear-handoff') await clearHookHandoff(runDir);
    else if (process.argv[2] === 'curl-config') {
      const integrityFrame = process.argv[3] === 'integrity' ? startIntegrity() : null;
      let config = '', installationId = '', endpoint = '', cooldown = false;
      try {
        const profile = await readHookProfile(runDir, process.env.DOLLHOUSE_HOOK_PLATFORM || 'claude_code');
        if (profile) { config = localHookCurlConfig(profile); installationId = profile.installationId;
          if (profile.mode === 'remote') { endpoint = profile.endpoint; cooldown = await remoteHookCooldown(runDir, process.env.DOLLHOUSE_HOOK_PLATFORM || 'claude_code'); } }
      } catch { /* Missing/unsafe credentials cannot enable evaluation. */ }
      const handoff = await readHookHandoff(runDir);
      const integrity = integrityFrame ? await integrityFrame() : '';
      process.stdout.write(config + '\0' + installationId + '\0' + String(handoff.active) + '\0' + String(handoff.present) + '\0' + endpoint + '\0' + String(cooldown) + '\0' + integrity + '\0');
    } else throw new Error('Unsupported hook profile action');
  } catch {
    // No exception object, token, endpoint or raw profile is written to diagnostics.
    process.exitCode = 1;
  }
}
