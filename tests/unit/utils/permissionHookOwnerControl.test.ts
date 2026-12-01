import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionHookOwnerControl } from '../../../src/utils/permissionHookOwnerControl.js';
import { ensureHookProfile, hookHandoffActive, hookProfilePath, readHookProfile } from '../../../scripts/permission-hook-profile.mjs';
import { installPermissionHook, reconcilePermissionHookStatus, repairPermissionHooksOnStartup } from '../../../src/utils/permissionHooks.js';

describe('owner-only hook controls and startup credential lifecycle', () => {
  let home: string;
  let runDir: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'owner-hook-')); runDir = join(home, '.dollhouse', 'run'); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  function control(ok: boolean) {
    const verifyTotp = jest.fn<() => Promise<{ ok: boolean }>>().mockResolvedValue({ ok });
    return { verifyTotp, owner: new PermissionHookOwnerControl({ verifyTotp } as any, runDir) };
  }
  it('requires fresh owner proof and never changes server-side authority', async () => {
    await ensureHookProfile(runDir, 'codex');
    await expect(control(false).owner.execute({ type: 'handoff', minutes: 1 }, 'invalid')).rejects.toThrow('verification failed');
    expect(await hookHandoffActive(runDir)).toBe(false);
    await control(true).owner.execute({ type: 'handoff', minutes: 1 }, 'owner-proof');
    expect(await hookHandoffActive(runDir)).toBe(true);
    await expect(readFile(join(runDir, 'permission-authority.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await control(true).owner.execute({ type: 'resume' }, 'owner-proof');
    expect(await hookHandoffActive(runDir)).toBe(false);
  });
  it('validates controls before consuming a one-time owner proof', async () => {
    const { owner, verifyTotp } = control(true);
    await expect(owner.execute({ type: 'handoff', minutes: 16 }, 'proof')).rejects.toThrow();
    await expect(owner.execute({ type: 'pin', platform: '../elsewhere', sessionId: 'id' }, 'proof')).rejects.toThrow();
    await expect(owner.execute({ type: 'pin', platform: 'codex', sessionId: '../bad' }, 'proof')).rejects.toThrow();
    expect(verifyTotp).not.toHaveBeenCalled();
  });
  it('pins, explicitly unpins, revokes and rotates without changing installation identity', async () => {
    const original = await ensureHookProfile(runDir, 'codex');
    const { owner, verifyTotp } = control(true);
    await owner.execute({ type: 'pin', platform: 'codex', sessionId: 'verified-session' }, 'proof');
    expect(await readHookProfile(runDir, 'codex')).toMatchObject({ pinnedSessionId: 'verified-session', bindingMode: 'pinned' });
    await owner.execute({ type: 'mode', platform: 'codex', mode: 'strict-single' }, 'proof');
    expect(await readHookProfile(runDir, 'codex')).not.toHaveProperty('pinnedSessionId');
    await owner.execute({ type: 'revoke', platform: 'codex' }, 'proof');
    expect((await ensureHookProfile(runDir, 'codex')).revoked).toBe(true);
    await owner.execute({ type: 'rotate', platform: 'codex' }, 'proof');
    const next = (await readHookProfile(runDir, 'codex'))!;
    expect(next.installationId).toBe(original.installationId);
    expect(next.token).not.toBe(original.token);
    expect(next.revoked).toBe(false);
    expect(verifyTotp).toHaveBeenCalledTimes(4);
  });
  it('does not replace an issued binding lost from disk during startup repair', async () => {
    await installPermissionHook('codex', { homeDir: home });
    await unlink(hookProfilePath(runDir, 'codex'));
    const result = await reconcilePermissionHookStatus('codex', { homeDir: home, autoRepair: true });
    expect(result.needsRepair).toBe(true);
    expect(result.repairError).toContain('restoration');
    expect(await readHookProfile(runDir, 'codex')).toBeNull();
  });
  it('preserves a pin and revoked credential while refreshing stale installed assets', async () => {
    await installPermissionHook('codex', { homeDir: home });
    await control(true).owner.execute({ type: 'pin', platform: 'codex', sessionId: 'owner-pin' }, 'proof');
    await control(true).owner.execute({ type: 'revoke', platform: 'codex' }, 'proof');
    await repairPermissionHooksOnStartup(home);
    expect(await readHookProfile(runDir, 'codex')).toMatchObject({ revoked: true, pinnedSessionId: 'owner-pin' });
  });
  it('repairs Devin registration alongside legacy Windsurf without deleting user hooks', async () => {
    await installPermissionHook('windsurf', { homeDir: home });
    const path = join(home, '.devin', 'hooks.json');
    await unlink(path);
    const status = await reconcilePermissionHookStatus('windsurf', { homeDir: home, autoRepair: true });
    expect(status.autoRepaired).toBe(true);
    expect(await readFile(path, 'utf8')).toContain('pretooluse-windsurf.sh');
  });
});
