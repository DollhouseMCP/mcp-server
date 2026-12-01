import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { LocalHookSessionDirectory, publishLocalHookSession, verifiedHookHost } from '../../../src/utils/localPermissionHookSessions.js';
import { evaluateHookSessions, selectHookSessions, type HookPolicyResult, type VerifiedHookPolicySession } from '../../../src/utils/permissionHookSessions.js';
import type { VerifiedHookCredential } from '../../../src/utils/permissionHookCredentials.js';
import { evaluateHookPeer } from '../../../src/utils/permissionHookPeer.js';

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
  it('accepts only exact trusted platform names or explicit owner configuration', () => {
    expect(verifiedHookHost('codex-mcp-client')).toBe('codex');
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
  it('does not omit live sessions with an expired lease from the strictest union', async () => {
    await publish();
    const root = join(runDir, 'hook-sessions');
    const path = join(root, (await readdir(root))[0]);
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }), { mode: 0o600 });
    await expect(new LocalHookSessionDirectory(runDir).list('claude_code')).rejects.toThrow('unavailable');
  });
});
