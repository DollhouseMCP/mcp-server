import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { configureRemoteHookProfile, ensureHookProfile, readHookProfile, remoteHookCooldown, validateHookProfile } from '../../../scripts/permission-hook-profile.mjs';
import { repairPermissionHooksOnStartup, installPermissionHook } from '../../../src/utils/permissionHooks.js';
import { installRemotePermissionHook, nativeClaudeHttpHookSettings, HOSTED_HIGH_RISK_MATCHER } from '../../../src/utils/remotePermissionHooks.js';

const profile = () => ({ version: 1 as const, mode: 'remote' as const, endpoint: 'https://hooks.example.test/hooks/v1/evaluate', token: 'opaque-fixture-token', installationId: randomUUID() });
describe('remote hook owner provisioning and connection cooldown', () => {
  let home: string, run: string, old: string | undefined;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "remote hook owner's ")); run = join(home, '.dollhouse', 'run'); old = process.env.DOLLHOUSE_RUN_DIR; process.env.DOLLHOUSE_RUN_DIR = run; });
  afterEach(async () => { jest.restoreAllMocks(); if (old === undefined) delete process.env.DOLLHOUSE_RUN_DIR; else process.env.DOLLHOUSE_RUN_DIR = old; await rm(home, { recursive: true, force: true }); });
  it.each(['http://example.test/hooks/v1/evaluate', 'https://u:p@example.test/hooks/v1/evaluate', 'https://example.test/other', 'https://example.test/hooks/v1/evaluate?token=x'])('refuses unsafe target %s', endpoint => {
    expect(() => validateHookProfile({ ...profile(), endpoint })).toThrow();
  });
  it('preserves the previous profile privately and scopes a 20-second cooldown to the exact credential/target', async () => {
    const previous = await ensureHookProfile(run, 'codex'); const next = profile();
    await configureRemoteHookProfile(run, 'codex', next);
    const backup = (await readdir(run)).find(name => name.endsWith('.previous'))!;
    expect(JSON.parse(await readFile(join(run, backup), 'utf8'))).toEqual(previous);
    if (process.platform !== 'win32') expect((await stat(join(run, backup))).mode & 0o777).toBe(0o600);
    const clock = jest.spyOn(Date, 'now'); clock.mockReturnValue(1000000);
    expect(await remoteHookCooldown(run, 'codex', 'record')).toBe(true);
    expect(await remoteHookCooldown(run, 'codex')).toBe(true);
    const state = await readFile(join(run, 'hook-connect-cooldown-codex.json'), 'utf8'); expect(state).not.toContain(next.token);
    clock.mockReturnValue(1020001); expect(await remoteHookCooldown(run, 'codex')).toBe(false);
    clock.mockReturnValue(1000000); await configureRemoteHookProfile(run, 'codex', { ...next, token: 'rotated-fixture' });
    expect(await remoteHookCooldown(run, 'codex')).toBe(false);
    await remoteHookCooldown(run, 'codex', 'record'); await remoteHookCooldown(run, 'codex', 'clear');
    expect(await remoteHookCooldown(run, 'codex')).toBe(false);
  });
  it('quotes managed paths containing apostrophes and preserves unrelated hooks/presets without putting tokens in settings', async () => {
    await mkdir(join(home, '.claude'), { recursive: true });
    const settings = join(home, '.claude', 'settings.json');
    await writeFile(settings, JSON.stringify({ other: true, hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'user-owned-hook' }] }] } }));
    const next = profile(); await installRemotePermissionHook('claude-code', next, { homeDir: home, highRiskOnly: true });
    const parsed = JSON.parse(await readFile(settings, 'utf8'));
    expect(parsed.other).toBe(true); expect(parsed.hooks.PreToolUse).toContainEqual({ matcher: 'Read', hooks: [{ type: 'command', command: 'user-owned-hook' }] });
    const managed = parsed.hooks.PreToolUse.find((e: any) => e.matcher === HOSTED_HIGH_RISK_MATCHER);
    expect(managed.hooks[0].command).toContain(String.raw`'\''`);
    expect(JSON.stringify(parsed)).not.toContain(next.token);
    expect((await readHookProfile(run, 'claude_code'))?.mode).toBe('remote');
    await installRemotePermissionHook('claude-code', profile(), { homeDir: home, highRiskOnly: false });
    const reset = JSON.parse(await readFile(settings, 'utf8'));
    expect(reset.hooks.PreToolUse).toHaveLength(2);
    expect(reset.hooks.PreToolUse).toContainEqual({
      matcher: 'Read', hooks: [{ type: 'command', command: 'user-owned-hook' }],
    });
    expect(reset.hooks.PreToolUse).not.toContainEqual(expect.objectContaining({ matcher: HOSTED_HIGH_RISK_MATCHER }));
  });
  it('makes native HTTP configuration an explicit credential-bearing private fragment with exact URL allowlist and block-on-failure', () => {
    const p = profile(), native = nativeClaudeHttpHookSettings(p, true);
    expect(native.allowedHttpHookUrls).toEqual([p.endpoint]);
    expect(native.hooks.PreToolUse[0]).toMatchObject({ matcher: HOSTED_HIGH_RISK_MATCHER, hooks: [{ type: 'http', onFailure: 'block', headers: { Authorization: 'Bearer ' + p.token } }] });
  });
  it('upgrades an existing local Windsurf hook once and startup repair preserves the remote registration', async () => {
    await installPermissionHook('windsurf', { homeDir: home });
    const p = profile(); await installRemotePermissionHook('windsurf', p, { homeDir: home });
    await installRemotePermissionHook('windsurf', p, { homeDir: home });
    await repairPermissionHooksOnStartup(home);
    const settings = JSON.parse(await readFile(join(home, '.devin', 'hooks.json'), 'utf8'));
    expect(settings.hooks.pre_run_command).toHaveLength(1);
    expect(settings.hooks.pre_mcp_tool_use).toHaveLength(1);
    expect(settings.hooks.pre_run_command[0].command).toContain(String.raw`'\''`);
    expect((await readHookProfile(run, 'windsurf'))?.token).toBe(p.token);
  });

});
