import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  _resetPermissionHookStartupRepairSummaryForTests,
  getPermissionHookAuditSummary,
  getPermissionHookDiagnosticsPath,
  getLastPermissionHookStartupRepairSummary,
  getPermissionHookScriptPath,
  installPermissionHook,
  readLastPermissionHookDiagnostic,
  reconcilePermissionHookStatus,
  repairPermissionHooksOnStartup,
  summarizePermissionHookHealth,
} from '../../../src/utils/permissionHooks.js';

describe('permissionHooks repair flows', () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'permission-hooks-repair-'));
    _resetPermissionHookStartupRepairSummaryForTests();
  });

  afterEach(async () => {
    _resetPermissionHookStartupRepairSummaryForTests();
    await rm(tempHome, { recursive: true, force: true });
  });

  it('never provisions custom during startup but repairs a previously opted-in wrapper', async () => {
    const wrapper = join(tempHome, '.dollhouse', 'hooks', 'pretooluse-custom.sh');
    const profile = join(tempHome, '.dollhouse', 'run', 'hook-config-custom.json');
    await installPermissionHook('codex', { homeDir: tempHome });
    await repairPermissionHooksOnStartup(tempHome);
    await expect(readFile(wrapper)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(profile)).rejects.toMatchObject({ code: 'ENOENT' });
    const result = await installPermissionHook('generic', { homeDir: tempHome });
    expect(result).toMatchObject({ scriptPath: wrapper, host: 'custom', configured: true });
    const original = await readFile(profile, 'utf8');
    await rm(wrapper);
    await repairPermissionHooksOnStartup(tempHome);
    expect(await readFile(wrapper, 'utf8')).toContain('pretooluse-dollhouse.sh');
    expect(await readFile(profile, 'utf8')).toBe(original);
  });

  it('reconciles stale installed hook assets and rewrites them automatically', async () => {
    await installPermissionHook('codex', { homeDir: tempHome });
    const sharedScriptPath = getPermissionHookScriptPath(tempHome);
    const wrapperScriptPath = join(tempHome, '.dollhouse', 'hooks', 'pretooluse-codex.sh');
    const expectedShared = await readFile(join(process.cwd(), 'scripts', 'pretooluse-dollhouse.sh'), 'utf-8');
    const expectedWrapper = await readFile(join(process.cwd(), 'scripts', 'pretooluse-codex.sh'), 'utf-8');

    await writeFile(sharedScriptPath, '#!/bin/bash\necho stale-shared\n', 'utf-8');
    await writeFile(wrapperScriptPath, '#!/bin/bash\necho stale-wrapper\n', 'utf-8');

    const status = await reconcilePermissionHookStatus('codex', {
      homeDir: tempHome,
      autoRepair: true,
    });

    expect(status.installed).toBe(true);
    expect(status.assetsPrepared).toBe(true);
    expect(status.assetsCurrent).toBe(true);
    expect(status.autoRepaired).toBe(true);
    expect(status.needsRepair).toBe(false);
    expect(await readFile(sharedScriptPath, 'utf-8')).toBe(expectedShared);
    expect(await readFile(wrapperScriptPath, 'utf-8')).toBe(expectedWrapper);
  });

  it('reports when stale hook assets still need repair after a failed reconciliation', async () => {
    await installPermissionHook('codex', { homeDir: tempHome });
    const sharedScriptPath = getPermissionHookScriptPath(tempHome);
    await writeFile(sharedScriptPath, '#!/bin/bash\necho stale-shared\n', 'utf-8');

    const status = await reconcilePermissionHookStatus('codex', {
      homeDir: tempHome,
      autoRepair: true,
      sourceScriptPath: join(tempHome, 'missing-shared-script.sh'),
    });

    expect(status.installed).toBe(true);
    expect(status.assetsCurrent).toBe(false);
    expect(status.autoRepaired).toBe(false);
    expect(status.needsRepair).toBe(true);
    expect(status.repairError).toContain('ENOENT');
  });

  it('defers shared upgrades while a live pre-2.1 leader owns the permission port, then repairs', async () => {
    await installPermissionHook('codex', { homeDir: tempHome });
    const run = join(tempHome, '.dollhouse', 'run');
    const script = getPermissionHookScriptPath(tempHome);
    const lock = join(run, 'console-leader.auth.lock');
    const leader = { pid: process.pid, port: 41715, serverVersion: '2.0.45' };
    await writeFile(lock, JSON.stringify(leader));
    await writeFile(join(run, 'permission-server.port'), '41715\n');
    await writeFile(script, 'legacy');
    const summary = await repairPermissionHooksOnStartup(tempHome);
    expect(summary.deferredReason).toContain('2.0.45');
    expect(summary.repairedCount).toBe(0);
    await reconcilePermissionHookStatus('codex', { homeDir: tempHome, autoRepair: true });
    expect(await readFile(script, 'utf8')).toBe('legacy');
    expect(summarizePermissionHookHealth(await getPermissionHookAuditSummary(tempHome))).toMatchObject({
      status: 'warning', message: expect.stringContaining('Restart older MCP client sessions'),
    });

    await writeFile(lock, JSON.stringify({ ...leader, serverVersion: '2.1.0' }));
    expect((await repairPermissionHooksOnStartup(tempHome)).repairedCount).toBeGreaterThan(0);
    expect(await readFile(script, 'utf8')).not.toBe('legacy');
  });

  it.each([[99999999, 41715], [process.pid, 41716]])('ignores stale or unrelated leader %i on %i', async (pid, port) => {
    const run = join(tempHome, '.dollhouse', 'run');
    await mkdir(run, { recursive: true });
    await writeFile(join(run, 'console-leader.auth.lock'), JSON.stringify({ pid, port, serverVersion: '2.0.45' }));
    await writeFile(join(run, 'permission-server.port'), '41715');
    expect((await repairPermissionHooksOnStartup(tempHome)).deferredReason).toBeUndefined();
  });

  it('repairs previously installed hook assets during startup reconciliation', async () => {
    await installPermissionHook('claude-code', { homeDir: tempHome });
    await writeFile(getPermissionHookScriptPath(tempHome), '#!/bin/bash\necho stale-shared\n', 'utf-8');

    const summary = await repairPermissionHooksOnStartup(tempHome);

    const status = await reconcilePermissionHookStatus('claude-code', { homeDir: tempHome });
    const hostSummary = summary.hostResults.find((result) => result.host === 'claude-code');

    expect(status.assetsCurrent).toBe(true);
    expect(status.needsRepair).toBe(false);
    expect(summary.repairedCount).toBeGreaterThanOrEqual(1);
    expect(hostSummary?.outcome).toBe('repaired');
    expect(getLastPermissionHookStartupRepairSummary()).toEqual(summary);
  });

  it('summarizes installed and repair-needed hook hosts for build info', async () => {
    await installPermissionHook('claude-code', { homeDir: tempHome });
    await installPermissionHook('codex', { homeDir: tempHome });
    await writeFile(getPermissionHookScriptPath(tempHome), '#!/bin/bash\necho stale-shared\n', 'utf-8');
    const logPath = getPermissionHookDiagnosticsPath(tempHome);
    await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
    await writeFile(
      logPath,
      `${JSON.stringify({
        timestamp: '2026-04-22T04:00:00.000Z',
        platform: 'codex',
        stage: 'response_normalized',
        outcome: 'success',
        toolName: 'Bash',
      })}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    await repairPermissionHooksOnStartup(tempHome);

    const summary = await getPermissionHookAuditSummary(tempHome);

    expect(summary.installedHosts).toEqual(expect.arrayContaining(['claude-code', 'codex']));
    expect(summary.currentHosts).toEqual(expect.arrayContaining(['claude-code', 'codex']));
    expect(summary.needsRepairHosts).toEqual([]);
    expect(summary.diagnosticsPath).toBe(getPermissionHookDiagnosticsPath(tempHome));
    expect(summary.lastDiagnostic).toEqual(
      expect.objectContaining({
        stage: 'response_normalized',
        platform: 'codex',
        outcome: 'success',
      }),
    );
    expect(summary.lastStartupRepair).toBeTruthy();
  });

  it('ignores malformed diagnostic JSON entries without throwing', async () => {
    const logPath = getPermissionHookDiagnosticsPath(tempHome);
    await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
    await writeFile(
      logPath,
      '{"timestamp":"2026-04-22T04:00:00.000Z","stage":"response_normalized"\n',
      { encoding: 'utf8', mode: 0o600 },
    );

    await expect(readLastPermissionHookDiagnostic(tempHome)).resolves.toBeNull();

    const summary = await getPermissionHookAuditSummary(tempHome);
    expect(summary.lastDiagnostic).toBeNull();
  });

  it('records startup repair errors with per-host reasons', async () => {
    await installPermissionHook('codex', { homeDir: tempHome });
    await writeFile(getPermissionHookScriptPath(tempHome), '#!/bin/bash\necho stale-shared\n', 'utf-8');

    const failedSummary = await repairPermissionHooksOnStartup(
      tempHome,
      join(tempHome, 'missing-shared-script.sh'),
    );
    const errorHost = failedSummary.hostResults.find((result) => result.host === 'codex');

    expect(failedSummary.needsRepairCount).toBeGreaterThanOrEqual(1);
    expect(errorHost?.outcome).toBe('error');
    expect(errorHost?.repairError).toContain('ENOENT');
  });
});
