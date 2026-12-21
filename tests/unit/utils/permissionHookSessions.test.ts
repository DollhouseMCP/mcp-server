import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { visitSequentially } from '../../../src/utils/visitSequentially.js';
import { createServer } from 'node:http';
import { LocalHookSessionDirectory, publishLocalHookSession, verifiedHookHost } from '../../../src/utils/localPermissionHookSessions.js';
import { evaluateHookSessions, selectHookSessions, HookInstallationLimiter, type HookPolicyResult, type VerifiedHookPolicySession } from '../../../src/utils/permissionHookSessions.js';
import type { VerifiedHookCredential } from '../../../src/utils/permissionHookCredentials.js';
import { evaluateHookPeer, startHookPeer } from '../../../src/utils/permissionHookPeer.js';

const principal: VerifiedHookCredential = { installationId: 'fixture', hostPlatform: 'claude_code', bindingMode: 'host-strictest-union', scope: 'permission:evaluate' };
function session(id: string, result: HookPolicyResult, hostPlatform = 'claude_code'): VerifiedHookPolicySession {
  return { id, hostPlatform, connectionId: id, evaluate: async () => result, isActive: async () => true };
}
const input = { tool_name: 'Bash', input: { command: 'git push' } };

describe('verified hook selection and strictest union', () => {
  it('returns no implicit default for zero sessions, and excludes other hosts', () => {
    expect(selectHookSessions(principal, [])).toBeNull();
    expect(selectHookSessions(principal, [session('other', { decision: 'allow' }, 'codex')])).toBeNull();
  });
  it('pins exactly the owner-selected session, independently of ordering and strict-single', () => {
    const selected = session('pinned', { decision: 'deny' });
    expect(selectHookSessions({ ...principal, pinnedSessionId: 'pinned', bindingMode: 'strict-single' },
      [session('newest', { decision: 'allow' }), selected])).toEqual([selected]);
    expect(selectHookSessions({ ...principal, pinnedSessionId: 'gone' }, [selected])).toBeNull();
    expect(selectHookSessions({ ...principal, pinnedSessionId: 'pinned' }, [selected, selected])).toBeNull();
  });
  it('strict-single refuses concurrent sessions while the default includes all', () => {
    const sessions = [session('a', { decision: 'allow' }), session('b', { decision: 'deny' })];
    expect(selectHookSessions(principal, sessions)).toEqual(sessions);
    expect(selectHookSessions({ ...principal, bindingMode: 'strict-single' }, sessions)).toBeNull();
    expect(selectHookSessions({ ...principal, bindingMode: 'strict-single' }, sessions.slice(0, 1))).toHaveLength(1);
  });
  it.each([
    [['allow', 'allow'], 'allow'], [['allow', 'ask'], 'ask'], [['ask', 'deny'], 'deny'], [['deny', 'allow'], 'deny'],
  ] as Array<[Array<'allow' | 'ask' | 'deny'>, string]>)('aggregates %s as %s', async (decisions, expected) => {
    expect(await evaluateHookSessions(decisions.map((decision, i) => session(String(i), { decision })), input)).toEqual({ decision: expected });
  });
  it('does not turn unknown policy or a closing connection into allow', async () => {
    const unavailable = session('a', { status: 'outage', code: 'evaluation_failed' });
    expect(await evaluateHookSessions([unavailable, session('b', { decision: 'allow' })], input)).toHaveProperty('status', 'outage');
    expect(await evaluateHookSessions([unavailable, session('b', { decision: 'deny' })], input)).toHaveProperty('decision', 'deny');
    const closing = session('closing', { decision: 'allow' });
    closing.isActive = jest.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await evaluateHookSessions([closing], input)).toEqual({ status: 'outage', code: 'session_unavailable' });
  });
  it('retains a still-active denial when another selected connection closes', async () => {
    const closing = session('permissive', { decision: 'allow' });
    closing.isActive = jest.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await evaluateHookSessions([session('denying', { decision: 'deny' }), closing], input)).toEqual({ decision: 'deny' });
  });
  it.each(['before', 'after'])('retains a healthy denial when another liveness check throws %s evaluation', async when => {
    const failing = session('failing', { decision: 'allow' });
    failing.isActive = when === 'before' ? async () => { throw new Error('unreadable presence'); }
      : jest.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('expired lease'));
    expect(await evaluateHookSessions([session('denying', { decision: 'deny' }), failing], input)).toEqual({ decision: 'deny' });
  });
  it('does not use a disconnected denial as authority when its own liveness check fails', async () => {
    const gone = session('gone', { decision: 'deny' });
    gone.isActive = jest.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('disconnected'));
    expect(await evaluateHookSessions([gone, session('other', { decision: 'allow' })], input)).toEqual({ status: 'outage', code: 'session_unavailable' });
  });
  it('returns a verified denial before an unrelated slow evaluation and cancels that peer', async () => {
    let release!: (result: HookPolicyResult) => void;
    let cancellation: AbortSignal | undefined;
    const deferred = new Promise<HookPolicyResult>(resolve => { release = resolve; });
    const slow = session('slow', { decision: 'allow' });
    slow.evaluate = async (_input, signal) => { cancellation = signal; return deferred; };
    let answer: HookPolicyResult | undefined;
    const result = evaluateHookSessions([slow, session('denying', { decision: 'deny' })], input).then(value => { answer = value; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(answer).toEqual({ decision: 'deny' });
      expect(cancellation?.aborted).toBe(true);
    } finally { release({ decision: 'allow' }); }
    await result;
  });
  it('scopes quotas to installation identity without relaxing their limit', () => {
    const limiter = new HookInstallationLimiter(2, 60000);
    expect(limiter.tryAcquire('installation-a')).toBe(true);
    expect(limiter.tryAcquire('installation-a')).toBe(true);
    expect(limiter.tryAcquire('installation-a')).toBe(false);
    expect(limiter.tryAcquire('installation-b')).toBe(true);
  });
  it('accepts only exact trusted platform names or explicit owner configuration', () => {
    expect(verifiedHookHost('antigravity-client')).toBe('antigravity');
    expect(verifiedHookHost('generic')).toBe('custom');
    expect(verifiedHookHost('custom\n')).toBeNull();
    expect(verifiedHookHost('custom-tool')).toBeNull();
    expect(verifiedHookHost('Antigravity-CLI')).toBe('antigravity');
    for (const client of ['not-antigravity-cli', 'antigravity-mcp-client', 'google-antigravity', 'codex-cli', 'copilot']) {
      expect(verifiedHookHost(client)).toBeNull();
    }
    expect(verifiedHookHost('codex-mcp-client')).toBe('codex');
    expect(verifiedHookHost('gemini-cli-mcp-client')).toBe('gemini');
    expect(verifiedHookHost('Visual Studio Code')).toBe('vscode');
    expect(verifiedHookHost('Code - OSS')).toBe('vscode');
    expect(verifiedHookHost('grok-build')).toBe('cursor');
    expect(verifiedHookHost('Grok')).toBe('cursor');
    expect(verifiedHookHost('Devin')).toBe('windsurf');
    expect(verifiedHookHost('not-claude-code')).toBeNull();
    expect(verifiedHookHost('unknown', 'claude-code')).toBe('claude_code');
    expect(verifiedHookHost('codex', 'invalid')).toBeNull();
  });
});

describe('production local hook session presence and authenticated peer', () => {
  let runDir: string;
  const handles: Array<{ close(): Promise<void> }> = [];
  beforeEach(async () => { runDir = await mkdtemp(join(tmpdir(), 'verified-presence-')); });
  afterEach(async () => {
    await Promise.all(handles.splice(0).map(handle => handle.close()));
    await rm(runDir, { recursive: true, force: true });
  });
  async function publish(decision: 'allow' | 'deny' | 'ask' = 'deny') {
    const handle = await publishLocalHookSession({ runDir, hostPlatform: 'claude_code', evaluate: async () => ({ decision }) });
    handles.push(handle); return handle;
  }
  it('evaluates the originating session over authenticated loopback, then removes it on disconnect', async () => {
    const handle = await publish();
    const directory = new LocalHookSessionDirectory(runDir);
    const sessions = await directory.list('claude_code');
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(handle.id);
    expect(await sessions[0].evaluate(input)).toEqual({ decision: 'deny' });
    expect(await directory.list('codex')).toEqual([]);
    await handle.close();
    expect(await sessions[0].isActive()).toBe(false);
    expect(await directory.list('claude_code')).toEqual([]);
  });
  it('detects a concurrently joined session instead of returning a weaker snapshot', async () => {
    await publish('allow');
    const directory = new LocalHookSessionDirectory(runDir);
    const before = await directory.list('claude_code');
    await publish('deny');
    expect(await directory.isCurrent('claude_code', before)).toBe(false);
  });
  it('allows a policy lookup longer than two seconds to return its actual denial', async () => {
    const key = randomBytes(32).toString('base64url');
    const peer = await startHookPeer(key, async () => {
      await new Promise(resolve => setTimeout(resolve, 2200));
      return { decision: 'deny', reason: 'verified ownership policy' };
    });
    handles.push(peer);
    expect(await evaluateHookPeer(peer.port, key, input)).toEqual({ decision: 'deny', reason: 'verified ownership policy' });
  });
  it('refuses unsigned responses from a stale/reused loopback port', async () => {
    const server = createServer((_req, res) => { res.writeHead(200); res.end('{"decision":"allow"}'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test port');
      await expect(evaluateHookPeer(address.port, 'fixture-secret', input)).rejects.toThrow('unavailable');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('refuses wrong peer credentials without executing policy', async () => {
    await publish();
    const root = join(runDir, 'hook-sessions');
    const record = JSON.parse(await readFile(join(root, (await readdir(root))[0]), 'utf8'));
    await expect(evaluateHookPeer(record.port, 'wrong-private-key', input)).rejects.toThrow('unavailable');
    expect(JSON.stringify(record)).not.toContain('Authorization');
  });
  it('reclaims more than 256 proven-dead crash records before bounding live membership', async () => {
    await publish('deny');
    const root = join(runDir, 'hook-sessions');
    const deadPid = 1073741823;
    expect(() => process.kill(deadPid, 0)).toThrow();
    await visitSequentially(Array.from({ length: 300 }).values(), async () => {
      const id = randomUUID();
      await writeFile(join(root, `session-${id}.json`), JSON.stringify({ version: 1, id, connectionId: id,
        hostPlatform: 'claude_code', pid: deadPid, port: 1, key: randomBytes(32).toString('base64url'), expiresAt: Date.now() - 1000 }), { mode: 0o600 });
    });
    const sessions = await new LocalHookSessionDirectory(runDir).list('claude_code');
    expect(sessions).toHaveLength(1);
    expect(await sessions[0].evaluate(input)).toEqual({ decision: 'deny' });
    expect(await readdir(root)).toHaveLength(1);
  });
  it('retains unsafe candidates instead of reclaiming unverified metadata', async () => {
    await publish('deny');
    const root = join(runDir, 'hook-sessions');
    const path = join(root, `session-${randomUUID()}.json`);
    await writeFile(path, '{malformed', { mode: 0o600 });
    await expect(new LocalHookSessionDirectory(runDir).list('claude_code')).rejects.toThrow('unavailable');
    expect(await readFile(path, 'utf8')).toBe('{malformed');
  });
  it('still refuses more than 256 live matching sessions without removing any', async () => {
    const root = join(runDir, 'hook-sessions');
    await mkdir(root, { mode: 0o700 });
    await visitSequentially(Array.from({ length: 257 }).values(), async () => {
      const id = randomUUID();
      await writeFile(join(root, `session-${id}.json`), JSON.stringify({ version: 1, id, connectionId: id,
        hostPlatform: 'claude_code', pid: process.pid, port: 1, key: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 15000 }), { mode: 0o600 });
    });
    await expect(new LocalHookSessionDirectory(runDir).list('claude_code')).rejects.toThrow('exceeds its bound');
    expect(await readdir(root)).toHaveLength(257);
  });
  it('does not omit live sessions with an expired lease from the strictest union', async () => {
    await publish();
    const root = join(runDir, 'hook-sessions');
    const path = join(root, (await readdir(root))[0]);
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }), { mode: 0o600 });
    await expect(new LocalHookSessionDirectory(runDir).list('claude_code')).rejects.toThrow('unavailable');
  });
});
