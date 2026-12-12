import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getAntigravityHookSettingsPath, getPermissionHookStatus, getPermissionHookStatusAsync,
  installPermissionHook, reconcilePermissionHookStatus, uninstallAntigravityPermissionHook,
} from '../../../src/utils/permissionHooks.js';
import { antigravityHookCommand } from '../../../src/utils/antigravityHooks.js';

describe('Antigravity hook installation', () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "antigravity home 'quoted'-")); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  it.each([false, true])('installs the exact named contract (workspace=%s)', async workspace => {
    const workspaceDir = workspace ? join(home, 'project') : undefined;
    const result = await installPermissionHook('antigravity', { homeDir: home, workspaceDir });
    expect(result.settingsPath).toBe(getAntigravityHookSettingsPath(home, workspaceDir));
    expect(JSON.parse(await readFile(result.settingsPath!, 'utf-8'))).toEqual({
      'dollhouse-gatekeeper': { PreToolUse: [{ matcher: '*', hooks: [{
        type: 'command', command: antigravityHookCommand(result.scriptPath!), timeout: 10,
      }] }] },
    });
    const scriptStats = await stat(result.scriptPath!);
    expect(scriptStats.isFile()).toBe(true);
    if (process.platform !== 'win32') expect(scriptStats.mode & 0o111).toBe(0o111);
    expect(getPermissionHookStatus(home, 'antigravity')).toMatchObject({ installed: true, configured: true });
    expect(await getPermissionHookStatusAsync(home, 'antigravity')).toMatchObject({ installed: true });
    expect(await reconcilePermissionHookStatus('antigravity', { homeDir: home })).toMatchObject({ assetsCurrent: true });
  });

  it.each([false, true])('preserves disabled registration and reports it accurately (workspace=%s)', async workspace => {
    const workspaceDir = workspace ? join(home, 'project') : undefined;
    const path = getAntigravityHookSettingsPath(home, workspaceDir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ 'dollhouse-gatekeeper': { enabled: false } }));
    const result = await installPermissionHook('antigravity', { homeDir: home, workspaceDir });
    expect(result).toMatchObject({ supported: true, installed: false, configured: false, assetsPrepared: true });
    expect(result.message).toContain('remains disabled');
    const config = JSON.parse(await readFile(path, 'utf-8'));
    expect(config['dollhouse-gatekeeper'].enabled).toBe(false);
    expect(getPermissionHookStatus(home, 'antigravity')).toMatchObject({ installed: false, configured: false });
    expect(await getPermissionHookStatusAsync(home, 'antigravity')).toMatchObject({ installed: false, configured: false });
    config['dollhouse-gatekeeper'].enabled = true;
    await writeFile(path, JSON.stringify(config));
    expect(getPermissionHookStatus(home, 'antigravity')).toMatchObject({ installed: true, configured: true });
  });

  it('preserves user keys, hooks, events, indentation and CRLF; reinstall is idempotent', async () => {
    const path = getAntigravityHookSettingsPath(home);
    const existing = { custom: { enabled: true }, 'dollhouse-gatekeeper': {
      Stop: [{ custom: 'stop' }], PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'user-check' }] }],
    } };
    const raw = JSON.stringify(existing, null, '\t').replaceAll('\n', '\r\n') + '\r\n';
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, raw);
    await installPermissionHook('antigravity', { homeDir: home });
    const installed = await readFile(path, 'utf-8');
    expect(installed).toContain('\r\n\t"custom"');
    expect(await readFile(path + '.dollhouse.bak', 'utf-8')).toBe(raw);
    const parsed = JSON.parse(installed);
    expect(parsed.custom).toEqual(existing.custom);
    expect(parsed['dollhouse-gatekeeper'].Stop).toEqual(existing['dollhouse-gatekeeper'].Stop);
    expect(parsed['dollhouse-gatekeeper'].PreToolUse[0]).toEqual(existing['dollhouse-gatekeeper'].PreToolUse[0]);
    await installPermissionHook('antigravity', { homeDir: home });
    expect(await readFile(path, 'utf-8')).toBe(installed);
    await uninstallAntigravityPermissionHook({ homeDir: home });
    expect(JSON.parse(await readFile(path, 'utf-8'))).toEqual(existing);
    expect(getPermissionHookStatus(home, 'antigravity').installed).toBe(false);
  });

  it.each(['null', '[]', '{broken', '{"dollhouse-gatekeeper":true}', '{"dollhouse-gatekeeper":{"PreToolUse":{}}}'])('refuses malformed settings without rewriting %s', async raw => {
    const path = getAntigravityHookSettingsPath(home);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, raw);
    await expect(installPermissionHook('antigravity', { homeDir: home })).rejects.toThrow();
    expect(await readFile(path, 'utf-8')).toBe(raw);
    expect(getPermissionHookStatus(home, 'antigravity').installed).toBe(false);
  });

  it.each(['deleted', 'wrong-command', 'wrong-timeout', 'malformed', 'disabled'])('detects configuration drift: %s', async drift => {
    const result = await installPermissionHook('antigravity', { homeDir: home });
    const path = result.settingsPath!;
    const config = JSON.parse(await readFile(path, 'utf-8'));
    if (drift === 'deleted') await rm(path);
    else if (drift === 'malformed') await writeFile(path, '{');
    else {
      const hook = config['dollhouse-gatekeeper'].PreToolUse[0].hooks[0];
      if (drift === 'wrong-command') hook.command = 'unrelated';
      else if (drift === 'disabled') config['dollhouse-gatekeeper'].enabled = false;
      else hook.timeout = 1;
      await writeFile(path, JSON.stringify(config));
    }
    expect(getPermissionHookStatus(home, 'antigravity')).toMatchObject({ installed: false, configured: false, assetsPrepared: true });
    expect(await reconcilePermissionHookStatus('antigravity', { homeDir: home })).toMatchObject({ needsRepair: true });
  });

  it('repairs only the owned timeout and uninstalls only the selected scope', async () => {
    const result = await installPermissionHook('antigravity', { homeDir: home });
    const config = JSON.parse(await readFile(result.settingsPath!, 'utf-8'));
    config['dollhouse-gatekeeper'].PreToolUse[0].hooks[0].timeout = 1;
    await writeFile(result.settingsPath!, JSON.stringify(config));
    await installPermissionHook('antigravity', { homeDir: home });
    expect(getPermissionHookStatus(home, 'antigravity').installed).toBe(true);
    expect(await uninstallAntigravityPermissionHook({ homeDir: home, workspaceDir: join(home, 'other') })).toMatchObject({ removed: false });
    expect(getPermissionHookStatus(home, 'antigravity').installed).toBe(true);
    expect(await uninstallAntigravityPermissionHook({ homeDir: home })).toMatchObject({ removed: true });
    expect(JSON.parse(await readFile(result.settingsPath!, 'utf-8'))).toEqual({});
    expect(await uninstallAntigravityPermissionHook({ homeDir: home })).toMatchObject({ removed: false });
  });

  it.each(['{broken', 'null'])('uninstalls with a corrupt marker retained: %s', async marker => {
    const result = await installPermissionHook('antigravity', { homeDir: home });
    await writeFile(result.markerPath!, marker);
    await expect(uninstallAntigravityPermissionHook({ homeDir: home })).resolves.toMatchObject({ removed: true });
    expect(JSON.parse(await readFile(result.settingsPath!, 'utf-8'))).toEqual({});
    expect(await readFile(result.markerPath!, 'utf-8')).toBe(marker);
  });

  it('does not report an uninstalled host as configured', () => {
    expect(getPermissionHookStatus(home, 'antigravity')).toEqual({ installed: false });
  });
});
