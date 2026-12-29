import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionHookCredentials, ensureHookProfile, hookProfilePath, readHookProfile } from '../../../src/utils/permissionHookCredentials.js';
import { localHookCurlConfig, validateHookProfile } from '../../../scripts/permission-hook-profile.mjs';
import { updateHookProfile } from '../../../scripts/permission-hook-profile.mjs';

describe('permission hook credentials', () => {
  let home: string;
  let runDir: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hook-credential-test-'));
    runDir = join(home, 'run');
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  it('provisions one stable installation without creating a session or port file', async () => {
    const profiles = await Promise.all([ensureHookProfile(runDir), ensureHookProfile(runDir), ensureHookProfile(runDir)]);
    expect(profiles[1]).toEqual(profiles[0]);
    expect(profiles[2]).toEqual(profiles[0]);
    expect(profiles[0]).toMatchObject({ version: 1, mode: 'local', endpoint: null });
    expect(profiles[0].token).toMatch(/^dhh1_[A-Za-z0-9_-]{43}$/);
    const stored = JSON.parse(await readFile(hookProfilePath(runDir), 'utf8'));
    for (const key of ['sessionId', 'session_id', 'pid', 'port']) expect(stored).not.toHaveProperty(key);
    await expect(stat(join(runDir, 'permission-server.port'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (process.platform !== 'win32') expect((await stat(hookProfilePath(runDir))).mode & 0o777).toBe(0o600);
  });

  it('derives host identity only from an owner-private opaque credential', async () => {
    const initial = await ensureHookProfile(runDir, 'claude_code');
    const profile = await updateHookProfile(runDir, 'claude_code', p => ({ ...p, token: 'opaque.fixture+/token==' }));
    const credentials = new PermissionHookCredentials(runDir);
    const verified = await credentials.verify(`Bearer ${profile.token}`);
    expect(verified).toEqual({ scope: 'permission:evaluate', installationId: initial.installationId,
      hostPlatform: 'claude_code', bindingMode: 'host-strictest-union' });
    expect(Object.isFrozen(verified)).toBe(true);
    for (const authorization of [undefined, '', 'Basic fixture', 'Bearer invalid', `Bearer ${'a'.repeat(64)}`,
      `Bearer ${profile.token}\r\ninjected`, `Bearer ${profile.token} extra`, `Bearer ${profile.token}\n`]) {
      expect(await credentials.verify(authorization)).toBeNull();
    }
  });

  it('preserves explicit pins and revocation across provisioning/startup', async () => {
    const profile = await ensureHookProfile(runDir, 'codex');
    await updateHookProfile(runDir, 'codex', p => ({ ...p, pinnedSessionId: 'owner-session', bindingMode: 'strict-single' }));
    const credentials = new PermissionHookCredentials(runDir);
    expect(await credentials.verify(`Bearer ${profile.token}`)).toMatchObject({ pinnedSessionId: 'owner-session', bindingMode: 'pinned' });
    await updateHookProfile(runDir, 'codex', p => ({ ...p, revoked: true }));
    expect((await ensureHookProfile(runDir, 'codex')).revoked).toBe(true);
    expect(await credentials.verify(`Bearer ${profile.token}`)).toBeNull();
  });

  it('refuses an ambiguous token copied across hosts', async () => {
    const profile = await ensureHookProfile(runDir, 'codex');
    await ensureHookProfile(runDir, 'cursor');
    await updateHookProfile(runDir, 'cursor', p => ({ ...p, token: profile.token }));
    expect(await new PermissionHookCredentials(runDir).verify(`Bearer ${profile.token}`)).toBeNull();
  });

  it('produces stdin curl configuration without an environment or argv credential', async () => {
    const profile = await ensureHookProfile(runDir);
    expect(localHookCurlConfig(profile)).toBe(`header = "Authorization: Bearer ${profile.token}"\n`);
    expect(Object.values(process.env).some(value => value === profile.token)).toBe(false);
    expect(process.argv.some(value => value.includes(profile.token))).toBe(false);
  });

  it.each(['http://example.invalid', 'https://user:secret@example.invalid', 'https://example.invalid/#fragment'])(
    'refuses an unsafe future remote target: %s', async endpoint => {
      const profile = await ensureHookProfile(runDir);
      expect(() => validateHookProfile({ ...profile, mode: 'remote', endpoint })).toThrow();
    });

  it('activates validated HTTPS remote profiles without exposing credentials', async () => {
    const profile = validateHookProfile({ ...await ensureHookProfile(runDir), mode: 'remote', endpoint: 'https://example.invalid/hooks/v1/evaluate' });
    expect(localHookCurlConfig(profile)).toContain('Authorization: Bearer ' + profile.token);
  });

  it.each(['invalid\r\nheader', 'invalid"header', 'invalid\\header', 'invalid token', 'invalid\n', 'invalid\r\n'])(
    'rejects curl-config injection in a token', async token => {
      const profile = await ensureHookProfile(runDir);
      expect(() => localHookCurlConfig({ ...profile, token })).toThrow();
    });

  const itPosix = typeof process.getuid === 'function' ? it : it.skip;
  itPosix('keeps an owned 0755 run directory and creates a private custom profile', async () => {
    await mkdir(runDir);
    await chmod(runDir, 0o755);
    const profile = await ensureHookProfile(runDir, 'custom');
    expect((await stat(runDir)).mode & 0o777).toBe(0o755);
    expect((await stat(hookProfilePath(runDir, 'custom'))).mode & 0o777).toBe(0o600);
    await expect(readHookProfile(runDir, 'custom')).resolves.toEqual(profile);
    await chmod(runDir, 0o775);
    await expect(readHookProfile(runDir, 'custom')).rejects.toThrow('unavailable');
  });

  itPosix('refuses unsafe permissions without exposing or replacing existing contents', async () => {
    const profile = await ensureHookProfile(runDir);
    await chmod(hookProfilePath(runDir), 0o644);
    await expect(readHookProfile(runDir)).rejects.toThrow('unavailable');
    await expect(ensureHookProfile(runDir)).rejects.toThrow('unavailable');
    expect(await readFile(hookProfilePath(runDir), 'utf8')).toContain(profile.token);
  });
  itPosix.each(['symlink', 'hardlink'])('refuses a %s credential profile', async kind => {
    await mkdir(runDir, { mode: 0o700 });
    const retained = join(home, 'retained.json');
    await writeFile(retained, 'retained fixture', { mode: 0o600 });
    if (kind === 'symlink') await symlink(retained, hookProfilePath(runDir));
    else await link(retained, hookProfilePath(runDir));
    await expect(ensureHookProfile(runDir)).rejects.toThrow('unavailable');
    expect(await readFile(retained, 'utf8')).toBe('retained fixture');
  });
});
