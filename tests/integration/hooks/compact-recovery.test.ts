import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compactResponse } from '../../../scripts/permission-compact.mjs';
import { compactSessionKey } from '../../../scripts/permission-hook-peer.mjs';
import { updateHookProfile } from '../../../scripts/permission-hook-profile.mjs';
import { DollhouseContainer } from '../../../src/di/Container.js';
import { DollhouseMCPServer } from '../../../src/index.js';
import type { MCPAQLHandler } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { installPermissionHook } from '../../../src/utils/permissionHooks.js';
import { publishLocalHookSession } from '../../../src/utils/localPermissionHookSessions.js';
import { hookPresenceRoot, writePresence, type HookPresence } from '../../../src/utils/permissionHookPresenceFiles.js';
import { generateCompactRecovery } from '../../../src/server/PrescriptiveDigest.js';
import { createPortfolioTestEnvironment, preConfirmAllOperations, type PortfolioTestEnvironment } from '../../helpers/portfolioTestHelper.js';

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const session = randomUUID();
const marker = (id = session) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', sessionId: id, uuid: randomUUID(),
}) + '\n';
const secret = 'private-credential-and-tool-output';
const event = { hook_event_name: 'SessionStart', source: 'compact', session_id: session,
  compact_summary: secret, approvals: [{ grant: 'once-only' }], tool_result: secret };
const parse = (raw: string) => JSON.parse(raw).hookSpecificOutput;

describePosix('Claude SessionStart compact recovery', () => {
  let home: PortfolioTestEnvironment;
  let runDir: string;
  let transcript: string;
  let command: string;
  let presence: HookPresence;
  let name: string;
  const payload = () => ({ ...event, transcript_path: transcript });
  const save = (changes: Partial<HookPresence> = {}) =>
    writePresence(hookPresenceRoot(runDir), name, { ...presence, ...changes });

  beforeEach(async () => {
    home = await createPortfolioTestEnvironment('compact-recovery-');
    runDir = join(home.testDir, 'run');
    jest.replaceProperty(process, 'env', { ...process.env, DOLLHOUSE_RUN_DIR: runDir, CLAUDE_CODE_SESSION_ID: session });
    const result = await installPermissionHook('claude-code', { homeDir: home.testDir });
    const settings = JSON.parse(await readFile(result.settingsPath!, 'utf8'));
    command = settings.hooks.SessionStart[0].hooks[0].command;
    transcript = join(home.testDir, 'session.jsonl');
    await writeFile(transcript, marker() + JSON.stringify({ type: 'user', message: { content: secret } }) + '\n', { mode: 0o600 });
    const id = randomUUID();
    name = `session-${id}.json`;
    presence = { id, connectionId: id, version: 1, pid: process.pid, port: 1234,
      hostPlatform: 'claude_code', compactSession: compactSessionKey(session),
      key: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 15000 };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await home.cleanup();
  });

  it('projects real live activations, deduplicates delivery, then drops a deactivated element', async () => {
    const container = new DollhouseContainer();
    const server = new DollhouseMCPServer(container);
    try {
      await server.listPersonas();
      const gatekeeper = preConfirmAllOperations(container);
      const handler = container.resolve<MCPAQLHandler>('mcpAqlHandler');
      const skill = 'compact-proof';
      await handler.handleCreate({ operation: 'create_element', params: { element_type: 'skill',
        element_name: skill, description: 'Check active recovery', content: secret, instructions: 'Review the text.' } });
      await server.activateElement(skill, 'skill');
      expect((await server.getActiveElements('skill')).content[0].text).toContain(skill);
      await save();
      const enforce = jest.spyOn(gatekeeper, 'enforce');
      const read = jest.spyOn(handler, 'handleRead');
      // Only TCP is replaced. Use the actual server projection and installed state contracts.
      const request = jest.fn(() => handler.recoverAfterCompaction());
      const push = () => compactResponse(payload(), request);
      const first = parse(await push());
      expect(first).toEqual({ hookEventName: 'SessionStart', additionalContext: expect.stringContaining('verified live session') });
      expect(first.additionalContext).toMatch(/skill id=\S+ version=1\.0\.0/u);
      expect(first.additionalContext).toMatch(/policy_revision=[a-f0-9]{64}/u);
      expect(first.additionalContext).toContain('include_instructions: true');
      expect(first.additionalContext).not.toMatch(/once-only|credential|tool-output|Review the text/);
      expect(await push()).toBe('');
      await appendFile(transcript, marker());
      expect(parse(await push())).toEqual(first);
      expect(request).toHaveBeenCalledTimes(3);
      expect(enforce).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      await server.deactivateElement(skill, 'skill');
      const empty = parse(await push()).additionalContext;
      expect(empty).toContain('No active elements');
      expect(empty).not.toContain('skill id=');
      expect(await push()).toBe('');
      const checkpoint = (await readdir(runDir)).find(file => file.startsWith('compact-'))!;
      const seen = JSON.parse(await readFile(join(runDir, checkpoint), 'utf8'));
      expect(seen).toEqual(Array(3).fill(expect.stringMatching(/^[a-f0-9]{64}$/u)));
    } finally { await server.dispose(); }
  });

  it('bounds complete JSON, atomically suppresses concurrent repeats and allows policy changes', async () => {
    await save();
    const elements = Array.from({ length: 64 }, (_, n) => ({ type: 'persona', id: 'persona-'.repeat(17) + n, version: '2.1.0' }));
    const result = generateCompactRecovery({ elements, truncated: true }, [], 'mcpaql');
    const push = () => compactResponse(payload(), async () => result);
    const delivered = (await Promise.all([push(), push(), push()])).filter(Boolean);
    expect(delivered).toHaveLength(1);
    expect(Buffer.byteLength(delivered[0])).toBeLessThanOrEqual(4096);
    expect(parse(delivered[0]).additionalContext).toContain('truncated');
    const changed = generateCompactRecovery({ elements, truncated: true }, [{
      type: 'agent', name: 'policy', metadata: { gatekeeper: { deny: ['edit_element'] } },
    }], 'mcpaql');
    expect(parse(await compactResponse(payload(), async () => changed)).additionalContext).toContain(changed.policyRevision);
    expect(await push()).toBe('');
  });

  it('ignores non-compact and skipped events and rejects uncommitted, nested or foreign markers', async () => {
    await save();
    const read = jest.fn(async () => ({}));
    for (const fields of [{ source: 'fork' }, { source: 'resume' }, { skipped: true }, { committed: false }, { hook_event_name: 'PreCompact' }]) {
      expect(await compactResponse({ ...payload(), ...fields }, read)).toBe('');
    }
    await writeFile(transcript, JSON.stringify({ type: 'user', message: JSON.parse(marker()) }) + '\n' + marker().trim());
    expect(await compactResponse(payload(), read)).toContain('stale context');
    await appendFile(transcript, '\n' + marker(randomUUID()));
    expect(await compactResponse(payload(), read)).toContain('stale context');
    expect(read).not.toHaveBeenCalled();
  });

  it('revalidates the peer, installation and host after forks, resumes and disconnects', async () => {
    const stale = async () => {
      const result = await compactResponse(payload(), read);
      expect(result).toContain('stale context');
      expect(result).not.toContain(secret);
      expect(result.length).toBeLessThan(400);
    };
    const read = jest.fn(async () => {
      await rm(join(hookPresenceRoot(runDir), name));
      return generateCompactRecovery({ elements: [], truncated: false }, [], 'mcpaql');
    });
    await stale();
    await save({ expiresAt: Date.now() - 1 });
    await stale();
    await save({ compactSession: compactSessionKey(randomUUID()) });
    await stale();
    await save();
    expect(await compactResponse({ ...payload(), session_id: randomUUID() }, read)).toContain('stale context');
    expect(read).not.toHaveBeenCalled();
    await stale();
    expect(read).toHaveBeenCalledTimes(1);
    await save();
    await updateHookProfile(runDir, 'claude_code', profile => ({ ...profile, revoked: true }));
    await stale();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('refuses ambiguous peers, honors an owner pin and retries after unusable replies', async () => {
    await save();
    const other = randomUUID();
    await writePresence(hookPresenceRoot(runDir), `session-${other}.json`, { ...presence, id: other, connectionId: other });
    const valid = generateCompactRecovery({ elements: [], truncated: false }, [], 'mcpaql');
    const read = jest.fn(async () => valid);
    expect(await compactResponse(payload(), read)).toContain('stale context');
    expect(read).not.toHaveBeenCalled();
    await updateHookProfile(runDir, 'claude_code', profile => ({ ...profile, pinnedSessionId: presence.id }));
    read.mockRejectedValueOnce(new Error(secret))
      .mockResolvedValueOnce({ ...valid, additionalContext: secret })
      .mockResolvedValueOnce({ ...valid, additionalContext: valid.additionalContext + '⚡'.repeat(1600) });
    for (let i = 0; i < 3; i++) {
      const result = await compactResponse(payload(), read);
      expect(result).toContain('stale context');
      expect(result).not.toContain(secret);
    }
    expect(parse(await compactResponse(payload(), read)).additionalContext).toBe(valid.additionalContext);
  });

  it('runs the installed command without authority and contains all diagnostics', async () => {
    const run = (input = JSON.stringify(payload())) => execFileSync('sh', ['-c', command], { input, env: process.env, encoding: 'utf8' });
    const result = run();
    expect(parse(result).additionalContext).toContain('stale context');
    expect(result).not.toContain(secret);
    expect(run(secret)).toBe(result);
    expect(run(' '.repeat(64 * 1024) + '{}')).toBe(result);
    await save();
    await writeFile(join(hookPresenceRoot(runDir), name), secret);
    expect(run()).toBe(result);
  });

  it('queries the signed loopback peer from the installed process and ignores duplicate delivery', async () => {
    const result = generateCompactRecovery({ elements: [], truncated: false }, [], 'mcpaql');
    const peer = await publishLocalHookSession({ hostPlatform: 'claude_code', runDir,
      evaluate: async () => { throw new Error('Never evaluate a permission'); }, recover: async () => result });
    const push = () => new Promise<string>((resolve, reject) => {
      const child = spawn('sh', ['-c', command], { env: process.env, timeout: 8000 });
      let stdout = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error('Hook failed')));
      child.stdin.end(JSON.stringify(payload()));
    });
    try {
      expect(parse(await push()).additionalContext).toBe(result.additionalContext);
      expect(await push()).toBe('');
    } finally { await peer.close(); }
  });
});
