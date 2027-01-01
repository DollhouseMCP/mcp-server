import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { hostedHookFixture, hookPolicy } from '../../../helpers/hostedHookFixture.js';
import { parseHookCredentialInput, hookTokenId, hookTokenHash } from '../../../../src/web-console/modules/hooks/HookTypes.js';
import { HookRateLimiter } from '../../../../src/web-console/modules/hooks/HookRateLimiter.js';
import { evaluateHostedHookPolicy } from '../../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { ApprovalService } from '../../../../src/web-console/modules/approvals/ApprovalService.js';
import { ConfirmationSessionApprovalStore } from '../../../../src/web-console/modules/approvals/ApprovalStore.js';
import { GhOwnershipResolver } from '../../../../src/handlers/mcp-aql/policies/OwnershipLookup.js';
import { parseHostedHookInput } from '../../../../src/web-console/modules/hooks/HostedHookRouter.js';
import { parseHookDeviceOptions } from '../../../../src/web-console/modules/hooks/HookDeviceProtocol.js';
import { FileConfirmationStore } from '../../../../src/state/FileConfirmationStore.js';
import type { ConsoleRequest } from '../../../../src/web-console/platform/ConsolePlatformTypes.js';

const input = { tool_name: 'Bash', input: { command: 'make deploy PRIVATE_BODY_SENTINEL' } };
describe('hosted verified hook authority and durable approvals', () => {
  let home: string, f: Awaited<ReturnType<typeof hostedHookFixture>>;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'hosted-hook-unit-')); f = await hostedHookFixture(home); });
  afterEach(async () => { jest.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });

  it('issues only hashed opaque credentials, rejects foreign/revoked/expired/disabled credentials', async () => {
    const a = await f.issue(), b = await f.issue();
    expect(a.token).toMatch(/^dhk_[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/u);
    expect(a.credential).not.toHaveProperty('tokenHash');
    expect(JSON.stringify([...f.store.rows.values()])).not.toContain(a.token);
    expect(hookTokenId('Bearer ' + a.token + '\n')).toBeNull();
    expect(hookTokenHash(a.token)).toHaveLength(64);
    expect(await f.store.revoke(b.bound.userId, a.bound.id)).toBe(false);
    expect(await f.store.verify('Bearer ' + a.token + 'x')).toBeNull();
    f.store.rows.get(a.bound.id)!.expiresAt = new Date(0);
    expect(await f.store.verify('Bearer ' + a.token)).toBeNull();
    f.store.disabled.add(b.bound.userId); expect(await f.store.verify('Bearer ' + b.token)).toBeNull();
  });
  it('canonicalizes custom setup and keeps free-form labels out of the credential and evaluation platform', () => {
    const platforms = ['custom', 'generic'];
    expect(parseHookDeviceOptions({ platforms, deviceLabel: ' Café ' })).toEqual({
      platforms: ['custom'], deviceLabel: 'Café', highRiskOnly: false,
    });
    for (const deviceLabel of [' ', 'a'.repeat(121), 'x\ry', 'foo\u202ebar']) {
      expect(() => parseHookDeviceOptions({ platforms, deviceLabel })).toThrow();
    }
    expect(() => parseHookDeviceOptions({ platforms, highRiskOnly: true })).toThrow();
    for (const platform of ['generic', 'unlisted tool', 'custom\n']) {
      expect(() => parseHookCredentialInput({ hostPlatform: platform })).toThrow();
      expect(parseHostedHookInput({ ...input, platform }, 'custom')).toBeNull();
    }
    expect(parseHostedHookInput({ ...input, tool_name: 'x\u202ey' }, 'custom')).toBeNull();
  });
  it('resolves a generic MCP client only for its own custom installation and ignores wrapper metadata', async () => {
    const { bound } = await f.issue(undefined, 'custom');
    await f.connect(randomUUID(), 'generic', 'allow');
    await f.connect(bound.userId, 'generic-agent', 'allow');
    expect(await f.service.presence(bound)).toEqual([]);

    const sessionId = await f.connect(bound.userId, ' Generic ', 'deny');
    const parsed = parseHostedHookInput({
      ...input, platform: 'custom', cwd: '/example', model: 'example', turn_id: 'turn',
      tool_use_id: 'tool', transcript_path: '/example/transcript',
    }, 'custom');
    expect(parsed).toEqual({ native: false, input });
    const result = await f.service.evaluate(bound, input, false);
    expect(result.body.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    expect(f.store.audits).toMatchObject([{ sessionIds: [sessionId] }]);
  });
  it.each(['claude_code', 'codex', 'cursor', 'vscode', 'gemini', 'windsurf', 'antigravity', 'custom'])('%s evaluates its verified host session', async host => {
    const a = await f.issue(undefined, host); await f.connect(a.bound.userId, host);
    const r = await f.service.evaluate(a.bound, input, false); expect(r.status).toBe(200);
    if (host === 'windsurf') expect(r.body.allowed).toBe(false);
    else expect(JSON.stringify(r.body)).toContain('deny');
    expect(r.body._dollhouseHook).toEqual({ version: 1, installationId: a.bound.installationId });
  });
  it('isolates tenants, applies strictest union, explicit pin and strict-single without selecting newest', async () => {
    const a = await f.issue(), b = await f.issue();
    await f.connect(b.bound.userId, 'claude_code', 'allow');
    expect((await f.service.evaluate(a.bound, input, false)).body).toMatchObject({ status: 'outage', code: 'session_unavailable' });
    const denied = await f.connect(a.bound.userId, 'claude_code', 'deny');
    const allowed = await f.connect(a.bound.userId, 'claude_code', 'allow');
    expect(JSON.stringify((await f.service.evaluate(a.bound, input, false)).body)).toContain('deny');
    expect((await f.service.evaluate({ ...a.bound, bindingMode: 'strict-single' }, input, false)).body).toMatchObject({ code: 'session_unavailable' });
    expect(JSON.stringify((await f.service.evaluate({ ...a.bound, pinnedSessionId: allowed }, input, false)).body)).toContain('allow');
    await f.runtime.markPresenceClosing(allowed, new Date());
    expect((await f.service.evaluate({ ...a.bound, pinnedSessionId: allowed }, input, false)).body).toMatchObject({ code: 'session_unavailable' });
    expect((await f.service.evaluate({ ...a.bound, pinnedSessionId: denied }, input, false)).status).toBe(200);
  });
  it('permits an explicit nonempty baseline only for an unpinned zero-session installation', async () => {
    const a = await f.issue(); const c = { ...a.bound, zeroSessionPolicy: 'baseline' as const, baselineElements: [{ type: 'skills' as const, name: 'baseline' }] };
    expect(JSON.stringify((await f.service.evaluate(c, input, false)).body)).toContain('deny');
    expect((await f.service.evaluate({ ...c, pinnedSessionId: randomUUID() }, input, false)).body).toMatchObject({ code: 'session_unavailable' });
    expect(() => parseHookCredentialInput({ hostPlatform: 'codex', zeroSessionPolicy: 'baseline' })).toThrow();
  });
  it('accepts 60 concurrent installation calls, limits the next, isolates users, and recovers the sliding window', async () => {
    let now = Date.now(); const limiter = new HookRateLimiter(f.rateStore, () => now);
    const a = await f.issue(), b = await f.issue();
    expect((await Promise.all(Array.from({ length: 60 }, () => limiter.consume(a.bound)))).every(Boolean)).toBe(true);
    expect(await limiter.consume(a.bound)).toBe(false); expect(await limiter.consume(b.bound)).toBe(true);
    now += 5001; expect(await limiter.consume(a.bound)).toBe(true);
  });
  it('records only metadata/HMAC and fails closed if mandatory audit persistence fails', async () => {
    const a = await f.issue(); await f.connect(a.bound.userId, 'claude_code');
    await f.service.evaluate(a.bound, input, false);
    expect(JSON.stringify(f.store.audits)).not.toContain('PRIVATE_BODY_SENTINEL');
    expect(f.store.audits[0].inputHash).toMatch(/:[a-f0-9]{64}$/u);
    jest.spyOn(f.store, 'audit').mockRejectedValue(new Error('Fixture unavailable'));
    expect((await f.service.evaluate(a.bound, input, false)).status).toBe(503);
  });
  it('ignores native Claude session claims but rejects wrapper/query authority claims and malformed tool input', () => {
    expect(parseHostedHookInput({ hook_event_name: 'PreToolUse', session_id: 'someone-else', tool_name: 'Write', tool_input: { content: 'raw-in-RAM' } }, 'claude_code')).toMatchObject({ native: true, input: { tool_name: 'Write' } });
    expect(parseHostedHookInput({ ...input, session_id: 'someone-else' }, 'claude_code')).toBeNull();
    expect(parseHostedHookInput({ ...input, tool_name: 'bad\nname' }, 'claude_code')).toBeNull();
  });
  it('never executes gh on the hosted ownership path', async () => {
    const lookup = jest.spyOn(GhOwnershipResolver.prototype, 'lookup');
    const policy = hookPolicy('allow'); policy.push({ type: 'skill', name: 'ownership', metadata: { name: 'ownership', gatekeeper: { ownershipPolicy: {} } as any } });
    expect(await evaluateHostedHookPolicy({ tool_name: 'Bash', input: { command: 'gh pr merge 17' } }, policy)).toMatchObject({ decision: 'ask' });
    expect(lookup).not.toHaveBeenCalled();
  });
  it('uses Console approval + retry once, binds exact input/installation/policy and stores no raw command', async () => {
    const a = await f.issue(undefined, 'codex'), sid = await f.connect(a.bound.userId, 'codex', 'ask');
    const result = await f.service.evaluate(a.bound, input, false);
    expect(JSON.stringify(result.body)).toContain('deny');
    const approvals = new ConfirmationSessionApprovalStore(({ userId, sessionId }) => f.confirmationStore(userId, sessionId));
    const pending = (await approvals.list(a.bound.userId, sid))[0]; expect(pending.allowedScopes).toEqual(['single']);
    const req = { consoleAuthentication: { userId: a.bound.userId }, consoleContext: { correlationId: randomUUID() }, body: { scope: 'once' } } as ConsoleRequest;
    const service = new ApprovalService({ runtimeStore: f.runtime, approvalStore: approvals });
    expect((await service.decide(req, sid, pending.requestId, 'approved')).status).toBe(200);
    const accepted = await f.service.evaluate(a.bound, input, false);
    expect(accepted.body).toHaveProperty('_dollhouseHook');
    expect(accepted.body.hookSpecificOutput).toBeUndefined();
    expect(JSON.stringify((await f.service.evaluate(a.bound, input, false)).body)).toContain('deny');
    async function scan(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await scan(path);
        else expect(await readFile(path, 'utf8')).not.toContain('PRIVATE_BODY_SENTINEL');
      }
    }
    await scan(f.stateDir);
    expect(JSON.stringify(f.store.audits)).not.toContain('PRIVATE_BODY_SENTINEL');
  });
  it.each(['grant', 'peer', 'revision', 'unavailable'] as const)('leaves the grant unused when the %s policy changes at redemption', async change => {
    const { bound } = await f.issue(undefined, 'codex');
    const { userId } = bound;
    const sid = await f.connect(userId, 'codex', 'ask');
    const peer = await f.connect(userId, 'codex', 'allow');
    const approvals = new ConfirmationSessionApprovalStore(binding => f.confirmationStore(binding.userId, binding.sessionId));
    const service = new ApprovalService({ runtimeStore: f.runtime, approvalStore: approvals });
    await f.service.evaluate(bound, input, false);
    const [pending] = await approvals.list(userId, sid);
    const req = { consoleAuthentication: { userId }, consoleContext: { correlationId: randomUUID() }, body: { scope: 'once' } } as ConsoleRequest;
    expect((await service.decide(req, sid, pending.requestId, 'approved')).status).toBe(200);

    const claim = f.store.claimApprovals.bind(f.store);
    const redemption = jest.spyOn(f.store, 'claimApprovals').mockImplementationOnce((...args) => {
      const key = userId + ':' + (change === 'peer' ? peer : sid);
      if (change === 'unavailable') f.policy.delete(key);
      else if (change === 'revision') f.policy.get(key)![0].metadata.policyRevision = 2;
      else f.policy.set(key, hookPolicy('deny'));
      return claim(...args);
    });
    expect((await f.service.evaluate(bound, input, false)).status).toBe(503);
    expect(redemption).toHaveBeenCalledTimes(1);
    expect(f.store.claims.size).toBe(0);
    expect(f.store.audits.some(audit => audit.decision === 'allow')).toBe(false);
    expect(f.store.audits.at(-1)).toMatchObject({ decision: 'outage', reasonCode: 'session_unavailable' });
    expect(await approvals.find(userId, sid, pending.requestId)).toMatchObject({ consumed: false });
  });

  it('consumes an approval at most once across concurrent retries and rejects changed input or credential binding', async () => {
    const a = await f.issue(undefined, 'codex'), sid = await f.connect(a.bound.userId, 'codex', 'ask');
    const requested = await f.approvals.prepare(a.bound, sid, input, hookPolicy('ask'));
    const approvals = new ConfirmationSessionApprovalStore(({ userId, sessionId }) => f.confirmationStore(userId, sessionId));
    const service = new ApprovalService({ runtimeStore: f.runtime, approvalStore: approvals });
    const req = { consoleAuthentication: { userId: a.bound.userId }, consoleContext: { correlationId: randomUUID() }, body: { scope: 'once' } } as ConsoleRequest;
    expect((await service.decide(req, sid, requested.approvalId!, 'approved')).status).toBe(200);
    expect((await f.approvals.prepare(a.bound, sid, { ...input, input: { command: 'DIFFERENT' } }, hookPolicy('ask'))).allowed).toBe(false);
    expect((await f.approvals.prepare({ ...a.bound, version: 2 }, sid, input, hookPolicy('ask'))).allowed).toBe(false);
    const prepared = await f.approvals.prepare(a.bound, sid, input, hookPolicy('ask'));
    const check = { snapshots: new Map([[sid, hookPolicy('ask')]]), reader: f.service.options.policy };
    const retried = await Promise.all(Array.from({ length: 4 }, () => f.store.claimApprovals(a.bound, [prepared.grant!], check)));
    expect(retried.filter(Boolean)).toHaveLength(1);
  });
  it.each(['Write', 'Edit', 'NotebookEdit'])('%s approvals persist only HMAC metadata even for native raw file bodies', async tool_name => {
    const a = await f.issue(undefined, 'codex'), sid = await f.connect(a.bound.userId, 'codex', 'ask');
    await f.approvals.prepare(a.bound, sid, { tool_name, input: { file_path: '/tmp/fixture', content: 'PRIVATE_FILE_SENTINEL', old_string: 'PRIVATE_FILE_SENTINEL', new_string: 'PRIVATE_FILE_SENTINEL', new_source: 'PRIVATE_FILE_SENTINEL' } }, []);
    async function scan(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await scan(path); else expect(await readFile(path, 'utf8')).not.toContain('PRIVATE_FILE_SENTINEL');
      }
    }
    await scan(f.stateDir);
  });

  it('retains session A approval while B asks, then spends both only when the entire strictest union allows', async () => {
    const a = await f.issue(undefined, 'codex');
    const left = await f.connect(a.bound.userId, 'codex', 'ask'), right = await f.connect(a.bound.userId, 'codex', 'ask');
    const approvals = new ConfirmationSessionApprovalStore(({ userId, sessionId }) => f.confirmationStore(userId, sessionId));
    const service = new ApprovalService({ runtimeStore: f.runtime, approvalStore: approvals });
    const req = { consoleAuthentication: { userId: a.bound.userId }, consoleContext: { correlationId: randomUUID() }, body: { scope: 'once' } } as ConsoleRequest;
    await f.service.evaluate(a.bound, input, false);
    const l = (await approvals.list(a.bound.userId, left))[0], r = (await approvals.list(a.bound.userId, right))[0];
    await service.decide(req, left, l.requestId, 'approved');
    expect(JSON.stringify((await f.service.evaluate(a.bound, input, false)).body)).toContain('deny');
    expect((await approvals.find(a.bound.userId, left, l.requestId))!.consumed).toBe(false);
    f.policy.set(a.bound.userId + ':' + right, hookPolicy('deny'));
    await f.service.evaluate(a.bound, input, false);
    expect((await approvals.find(a.bound.userId, left, l.requestId))!.consumed).toBe(false);
    f.policy.delete(a.bound.userId + ':' + right);
    expect((await f.service.evaluate(a.bound, input, false)).status).toBe(503);
    expect((await approvals.find(a.bound.userId, left, l.requestId))!.consumed).toBe(false);
    f.policy.set(a.bound.userId + ':' + right, hookPolicy('ask'));
    await service.decide(req, right, r.requestId, 'approved');
    const auditFailure = jest.spyOn(f.store, 'audit').mockRejectedValueOnce(new Error('Fixture audit unavailable'));
    expect((await f.service.evaluate(a.bound, input, false)).status).toBe(503);
    expect((await approvals.find(a.bound.userId, left, l.requestId))!.consumed).toBe(false);
    expect((await approvals.find(a.bound.userId, right, r.requestId))!.consumed).toBe(false);
    auditFailure.mockRestore();
    const allowed = await f.service.evaluate(a.bound, input, false);
    expect(allowed.body.hookSpecificOutput).toBeUndefined(); expect(allowed.body._dollhouseHook).toBeDefined();
    expect((await approvals.find(a.bound.userId, left, l.requestId))!.consumed).toBe(true);
    expect((await approvals.find(a.bound.userId, right, r.requestId))!.consumed).toBe(true);
  });

  it.each(['codex', 'gemini', 'windsurf'])('%s keeps the local ownership-check requirement visible alongside Console approval instructions', async host => {
    const persist = jest.spyOn(FileConfirmationStore.prototype, 'persist');
    const a = await f.issue(undefined, host), sid = await f.connect(a.bound.userId, host, 'allow');
    f.policy.set(a.bound.userId + ':' + sid, [{ type: 'skill', name: 'ownership', metadata: { name: 'ownership', gatekeeper: { ownershipPolicy: {} } as any } }]);
    const r = await f.service.evaluate(a.bound, { tool_name: 'Bash', input: { command: 'gh pr merge 17' } }, false);
    expect(JSON.stringify(r.body)).toContain('local Dollhouse server or policy relay');
    expect(JSON.stringify(r.body)).toContain('Approve request');
    expect(persist).toHaveBeenCalledTimes(1);
  });

});
