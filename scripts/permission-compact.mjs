#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const STALE = '[DollhouseMCP | stale context] Active instructions could not be verified after compaction. Recheck the live session. Do not reuse prior approvals.';
const platform = 'claude_code';
const PEER_TIMEOUT_MS = 3500;

function output(additionalContext) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } });
}

async function input() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('Oversized session event');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readPresenceOrMissing(root, name, readPeerPresence) {
  try {
    return await readPeerPresence(root, name);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Read the next file only after the previous peer's liveness and lease checks.
async function* readPresenceEntries(root, names, readPeerPresence) {
  for (const name of names) yield readPresenceOrMissing(root, name, readPeerPresence);
}

function matchesAuthorityPeer(peer, profile, session, processExists) {
  if (peer === undefined || peer.hostPlatform !== platform || !processExists(peer.pid)) return false;
  if (profile.pinnedSessionId && profile.pinnedSessionId !== peer.id) return false;
  return peer.compactSession === session || profile.bindingMode === 'strict-single';
}

// A permission credential only authorizes permission checks. Never send it,
// the host session ID, transcript, or recovery data to a hosted endpoint.
async function authority(runDir, session) {
  const { readHookProfile } = await import('./permission-hook-profile.mjs');
  const { hookPresenceRoot, listPresenceNames, readPeerPresence, processExists } =
    await import('./permission-hook-peer.mjs');
  const profile = await readHookProfile(runDir, platform);
  if (!profile || profile.revoked) throw new Error('Unbound installation');
  const root = hookPresenceRoot(runDir);
  const names = await listPresenceNames(root);
  if (names.length > 256) throw new Error('Oversized inventory');
  let selected;
  for await (const peer of readPresenceEntries(root, names, readPeerPresence)) {
    if (!matchesAuthorityPeer(peer, profile, session, processExists)) continue;
    if (selected || peer.expiresAt <= Date.now()) throw new Error('Session unavailable');
    selected = peer;
  }
  if (selected?.compactSession !== session) throw new Error('No verified session');
  return { ...selected, installation: profile.installationId };
}

async function validProjection({ policyRevision, additionalContext }) {
  const { compactHeader, COMPACT_TEXT, MAX_COMPACT_BYTES, validCompactIdentity } = await import('./permission-hook-peer.mjs');
  if (typeof policyRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(policyRevision) ||
      typeof additionalContext !== 'string' || Buffer.byteLength(output(additionalContext)) > MAX_COMPACT_BYTES) return false;
  const header = compactHeader(policyRevision);
  if (!additionalContext.startsWith(header)) return false;
  const [directive, ...lines] = additionalContext.slice(header.length).split('\n');
  if (directive === COMPACT_TEXT.empty) return lines.length === 0;
  if (![COMPACT_TEXT.instructions, COMPACT_TEXT.restricted].includes(directive) || !lines.length) return false;
  if (lines.at(-1) === COMPACT_TEXT.omitted) lines.pop();
  return lines.length <= 64 && lines.every(validCompactIdentity);
}

async function recover(event, requestPeer) {
  if (event?.hook_event_name !== 'SessionStart' || event.source !== 'compact' ||
      event.committed === false || event.skipped === true) return '';
  const { compactSessionKey, requestHookPeer } = await import('./permission-hook-peer.mjs');
  const { latestCompactBoundary } = await import('./permission-integrity.mjs');
  const { claimCompactRecovery } = await import('./permission-hook-profile.mjs');
  const compactSession = compactSessionKey(process.env.CLAUDE_CODE_SESSION_ID);
  if (!compactSession || compactSession !== compactSessionKey(event.session_id)) return output(STALE);
  const boundary = await latestCompactBoundary(event.transcript_path, event.session_id);
  if (!boundary) return output(STALE);
  const runDir = process.env.DOLLHOUSE_RUN_DIR || join(homedir(), '.dollhouse', 'run');
  const peer = await authority(runDir, compactSession);
  const projection = await (requestPeer ?? requestHookPeer)(peer.port, peer.key, '/compact', { compactSession }, undefined, PEER_TIMEOUT_MS);
  if (!await validProjection(projection)) return output(STALE);
  // Revalidate after the peer round trip. Keep the session inventory and
  // transcript reads out of the lock shared with concurrent deliveries.
  const [current, latest] = await Promise.all([
    authority(runDir, compactSession), latestCompactBoundary(event.transcript_path, event.session_id),
  ]);
  if (boundary !== latest || peer.id !== current.id || peer.key !== current.key || peer.pid !== current.pid ||
      peer.port !== current.port || peer.installation !== current.installation) return output(STALE);
  const claimed = await claimCompactRecovery(runDir, compactSession, boundary, projection.policyRevision);
  return claimed ? output(projection.additionalContext) : '';
}

export async function compactResponse(event, requestPeer) {
  try { return await recover(await event, requestPeer); }
  catch {
    // Private paths, tool data and credential errors must never reach Claude.
    return output(STALE);
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  let response;
  try {
    const event = await input();
    response = await compactResponse(event);
  } catch {
    // Malformed or oversized stdin must not expose the event in a diagnostic.
    response = output(STALE);
  }
  process.stdout.write(response);
}
