import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureStandaloneWebPaths } from '../../../src/config/standaloneWebPaths.js';
import { getPermissionAuthorityStatePath } from '../../../src/utils/permissionAuthority.js';
import { canPublishPermissionPort } from '../../../src/utils/permissionHookReadiness.js';
import { antigravityHookCommand } from '../../../src/utils/antigravityHooks.js';
import { auditHookAssets, getGrokHookCommand, getHookWrapperPath } from '../../../src/utils/permissionHookShared.js';
import { ensureClaudeCompactHook } from '../../../src/utils/permissionHookInstallers.js';

// Keep installed wrapper-script expectations in sync with
// docs/architecture/permission-hook-platform-contracts.md.

import {
  ensureClaudePreToolUseHook,
  ensureCodexPreToolUseHook,
  ensureCursorPreToolUseHook,
  ensureGeminiBeforeToolHook,
  ensureVsCodePreToolUseHook,
  ensureWindsurfHooks,
  getCodexConfigPath,
  getCodexHookSettingsPath,
  getCursorHookSettingsPath,
  getGeminiHookSettingsPath,
  getPermissionHookMarkerPath,
  getPermissionHookScriptPath,
  getPermissionHookStatus,
  getVsCodeHookSettingsPath,
  getVsCodeUserSettingsPath,
  getWindsurfHookSettingsPath,
  installPermissionHook,
  uninstallClaudeCodePermissionHook,
  repairPermissionHooksOnStartup,
} from '../../../src/utils/permissionHooks.js';

describe('permissionHooks', () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'permission-hooks-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(tempHome, { recursive: true, force: true });
  });

  it('keeps client settings in HOME and standalone hook assets in the explicit state root', async () => {
    const home = join(tempHome, 'home');
    const state = join(tempHome, 'state');
    jest.replaceProperty(process, 'argv', [process.execPath, 'index.js', '--web']);
    jest.replaceProperty(process, 'env', { DOLLHOUSE_STATE_DIR: state });
    configureStandaloneWebPaths();

    const result = await installPermissionHook('claude-code', { homeDir: home });
    const settingsPath = join(home, '.claude', 'settings.json');
    const scriptPath = join(state, 'hooks', 'pretooluse-dollhouse.sh');
    expect(result).toMatchObject({ configured: true, scriptPath, settingsPath });
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    const runDir = join(state, 'run');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(`DOLLHOUSE_RUN_DIR='${runDir}' bash '${scriptPath}'`);
    expect(antigravityHookCommand(scriptPath)).toBe(`DOLLHOUSE_RUN_DIR='${runDir}' '${scriptPath}'`);
    expect(getGrokHookCommand(home)).toContain(`DOLLHOUSE_RUN_DIR='${runDir}' bash '${scriptPath}'`);
    expect((await stat(scriptPath)).isFile()).toBe(true);
    expect(getHookWrapperPath('codex', home)).toBe(join(state, 'hooks', 'pretooluse-codex.sh'));
    expect(getPermissionAuthorityStatePath(home)).toBe(join(state, 'run', 'permission-authority.json'));
    expect(getPermissionHookStatus(home)).toMatchObject({ installed: true, settingsPath });
    await expect(stat(join(home, '.dollhouse'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('defers repair for a live older leader in the selected standalone runtime', async () => {
    const home = join(tempHome, 'home');
    const state = join(tempHome, 'state');
    jest.replaceProperty(process, 'argv', [process.execPath, 'index.js', '--web']);
    jest.replaceProperty(process, 'env', { DOLLHOUSE_STATE_DIR: state });
    configureStandaloneWebPaths();
    const run = join(state, 'run');
    await mkdir(run, { recursive: true });
    await writeFile(join(run, 'console-leader.auth.lock'), JSON.stringify({
      pid: process.pid, port: 51001, serverVersion: '2.0.45',
    }));
    await writeFile(join(run, 'permission-server.port'), '51001');
    expect(await canPublishPermissionPort()).toBe(false);
    expect((await repairPermissionHooksOnStartup(home)).deferredReason).toContain('2.0.45');
  });

  it.each([false, true])('a separate client inherits the installed runtime path (custom run dir = %s)', async custom => {
    if (process.platform === 'win32') return;
    const home = join(tempHome, 'client');
    const state = join(tempHome, "user's state");
    const run = custom ? join(tempHome, "user's custom runtime") : join(state, 'run');
    const sourceScriptPath = join(tempHome, 'show-directory.sh');
    await writeFile(sourceScriptPath, `#!/bin/bash\nprintf '%s' "$DOLLHOUSE_RUN_DIR"\n`);
    const env = { HOME: home, PATH: process.env.PATH };
    jest.replaceProperty(process, 'argv', [process.execPath, 'index.js', '--web']);
    jest.replaceProperty(process, 'env', { DOLLHOUSE_STATE_DIR: state, ...(custom && { DOLLHOUSE_RUN_DIR: run }) });
    configureStandaloneWebPaths();
    await installPermissionHook('claude-code', { homeDir: home, sourceScriptPath });
    const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
    const command = settings.hooks.PreToolUse[0].hooks[0].command;
    const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command], { env });
    expect(stdout).toBe(run);
  });

  describe('ensureClaudePreToolUseHook', () => {
    it('adds a PreToolUse command hook when missing', () => {
      const parsed = { hooks: {} } as Record<string, unknown>;

      const result = ensureClaudePreToolUseHook(parsed, 'bash ~/.dollhouse/hooks/pretooluse-dollhouse.sh');

      expect(result.changed).toBe(true);
      expect(result.parsed).toEqual({
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: 'bash ~/.dollhouse/hooks/pretooluse-dollhouse.sh',
                },
              ],
            },
          ],
        },
      });
    });

    it('is idempotent when the same command hook already exists', () => {
      const parsed = {
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: 'bash ~/.dollhouse/hooks/pretooluse-dollhouse.sh',
                },
              ],
            },
          ],
        },
      } as Record<string, unknown>;

      const result = ensureClaudePreToolUseHook(parsed, 'bash ~/.dollhouse/hooks/pretooluse-dollhouse.sh');

      expect(result.changed).toBe(false);
    });
  });

  describe('ensureGeminiBeforeToolHook', () => {
    it('adds a BeforeTool command hook when missing', () => {
      const parsed = { hooks: {} } as Record<string, unknown>;

      const result = ensureGeminiBeforeToolHook(parsed, 'bash ~/.dollhouse/hooks/pretooluse-gemini.sh');

      expect(result.changed).toBe(true);
      expect(result.parsed).toEqual({
        hooks: {
          BeforeTool: [
            {
              matcher: '.*',
              hooks: [
                {
                  type: 'command',
                  command: 'bash ~/.dollhouse/hooks/pretooluse-gemini.sh',
                },
              ],
            },
          ],
        },
      });
    });
  });

  describe('ensureVsCodePreToolUseHook', () => {
    it('adds a PreToolUse command hook when missing', () => {
      const parsed = { hooks: {} } as Record<string, unknown>;

      const result = ensureVsCodePreToolUseHook(parsed, 'bash ~/.dollhouse/hooks/pretooluse-vscode.sh');

      expect(result.changed).toBe(true);
      expect(result.parsed).toEqual({
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: 'bash ~/.dollhouse/hooks/pretooluse-vscode.sh',
                },
              ],
            },
          ],
        },
      });
    });
  });

  describe('ensureCodexPreToolUseHook', () => {
    it('adds a Bash-only PreToolUse command hook when missing', () => {
      const parsed = { hooks: {} } as Record<string, unknown>;

      const result = ensureCodexPreToolUseHook(parsed, 'bash ~/.dollhouse/hooks/pretooluse-codex.sh');

      expect(result.changed).toBe(true);
      expect(result.parsed).toEqual({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: 'bash ~/.dollhouse/hooks/pretooluse-codex.sh',
                  statusMessage: 'Checking Bash permissions',
                },
              ],
            },
          ],
        },
      });
    });
  });

  describe('ensureCursorPreToolUseHook', () => {
    it('adds a preToolUse command hook when missing', () => {
      const parsed = { version: 1, hooks: {} } as Record<string, unknown>;

      const result = ensureCursorPreToolUseHook(parsed, 'bash ~/.dollhouse/hooks/pretooluse-cursor.sh');

      expect(result.changed).toBe(true);
      expect(result.parsed).toEqual({
        version: 1,
        hooks: {
          preToolUse: [
            {
              type: 'command',
              command: 'bash ~/.dollhouse/hooks/pretooluse-cursor.sh',
              matcher: '.*',
            },
          ],
        },
      });
    });
  });

  describe('ensureWindsurfHooks', () => {
    it('adds pre_run_command and pre_mcp_tool_use hooks when missing', () => {
      const parsed = { hooks: {} } as Record<string, unknown>;

      const result = ensureWindsurfHooks(parsed, 'bash ~/.dollhouse/hooks/pretooluse-windsurf.sh');

      expect(result.changed).toBe(true);
      expect(result.parsed).toEqual({
        hooks: {
          pre_run_command: [
            {
              type: 'command',
              command: 'bash ~/.dollhouse/hooks/pretooluse-windsurf.sh',
            },
          ],
          pre_mcp_tool_use: [
            {
              type: 'command',
              command: 'bash ~/.dollhouse/hooks/pretooluse-windsurf.sh',
            },
          ],
        },
      });
    });
  });

  describe('installPermissionHook', () => {
    it('normalizes altered compact hooks while accepting an explicit synchronous command', () => {
      const command = 'permission-compact.mjs';
      const canonical = { type: 'command', command, timeout: 6 };
      const user = { type: 'command', command: 'echo user', async: true };
      for (const extra of [{ disabled: true }, { if: 'never' }, { async: true }, { async: null }, { type: 'prompt' }]) {
        const settings = { hooks: { SessionStart: [{ matcher: 'compact', hooks: [user, { ...canonical, ...extra }] }] } };
        expect(ensureClaudeCompactHook(settings, command)).toBe(true);
        expect(settings.hooks.SessionStart).toEqual([
          { matcher: 'compact', hooks: [user] }, { matcher: 'compact', hooks: [canonical] },
        ]);
        expect(ensureClaudeCompactHook(settings, command)).toBe(false);
      }
      const settings = { hooks: { SessionStart: [{ matcher: 'compact', hooks: [{ ...canonical, async: false }] }] } };
      expect(ensureClaudeCompactHook(settings, command)).toBe(false);
    });

    const itPosix = process.platform === 'win32' ? it.skip : it;
    itPosix('rejects a byte-identical hook symlink and replaces it without changing its referent', async () => {
      const options = { homeDir: tempHome };
      await installPermissionHook('claude-code', options);
      const script = join(tempHome, '.dollhouse', 'hooks', 'permission-compact.mjs');
      const outside = join(tempHome, 'outside');
      const contents = await readFile(script);
      await writeFile(outside, contents, { mode: 0o700 });
      await rm(script);
      await symlink(outside, script);
      const audit = await auditHookAssets('claude-code', tempHome);
      expect(audit.assetsCurrent).toBe(false);
      expect(audit.staleAssets).toEqual([expect.objectContaining({ targetPath: script })]);
      await writeFile(outside, 'unrelated data');
      await installPermissionHook('claude-code', options);
      expect((await lstat(script)).isFile()).toBe(true);
      expect((await stat(script)).mode & 0o777).toBe(0o700);
      expect(await readFile(script)).toEqual(contents);
      expect(await readFile(outside, 'utf8')).toBe('unrelated data');
      expect((await stat(outside)).mode & 0o777).toBe(0o700);
      expect((await auditHookAssets('claude-code', tempHome)).assetsCurrent).toBe(true);
    });

    it('cleans up the temporary asset if a directory blocks publication', async () => {
      const directory = join(tempHome, '.dollhouse', 'hooks');
      await mkdir(join(directory, 'permission-compact.mjs'), { recursive: true });
      await expect(installPermissionHook('claude-code', { homeDir: tempHome })).rejects.toThrow();
      expect((await readdir(directory)).filter(file => file.endsWith('.pending'))).toEqual([]);
    });

    it('upgrades a managed Claude install once and preserves mixed user hooks through removal', async () => {
      const settings = join(tempHome, '.claude', 'settings.json');
      const user = { type: 'command', command: 'echo user', timeout: 10 };
      const original = { theme: 'dark', hooks: {
        PreToolUse: [{ matcher: '*', hooks: [user] }],
        SessionStart: [{ hooks: [user] }, { matcher: 'resume|startup', hooks: [user] }, { matcher: 'compact', hooks: [user] }],
        UserPromptSubmit: [{ hooks: [user] }],
      } };
      await mkdir(join(tempHome, '.claude'));
      await writeFile(settings, JSON.stringify(original));
      const options = { homeDir: tempHome };
      await installPermissionHook('claude-code', options);
      const installed = await readFile(settings, 'utf8');
      const parsed = JSON.parse(installed);
      const managed = parsed.hooks.SessionStart.pop();
      expect(managed).toMatchObject({ matcher: 'compact', hooks: [{ type: 'command', command: expect.stringContaining('permission-compact.mjs') }] });
      expect(parsed.hooks.SessionStart).toEqual(original.hooks.SessionStart);
      expect((await installPermissionHook('claude-code', options)).backupPath).toBeUndefined();
      expect(await readFile(settings, 'utf8')).toBe(installed);

      // Simulate an older PreToolUse-only installation, then a duplicate registration.
      await writeFile(settings, JSON.stringify(parsed));
      const script = join(tempHome, '.dollhouse', 'hooks', 'permission-compact.mjs');
      await writeFile(script, 'outdated');
      await repairPermissionHooksOnStartup(tempHome);
      expect(await readFile(script, 'utf8')).toBe(await readFile(join(process.cwd(), 'scripts', 'permission-compact.mjs'), 'utf8'));
      expect(await readFile(settings, 'utf8')).toBe(installed);
      parsed.hooks.SessionStart[0].hooks.push(...managed.hooks);
      parsed.hooks.SessionStart.push(managed);
      await writeFile(settings, JSON.stringify(parsed));
      await installPermissionHook('claude-code', options);
      expect(await readFile(settings, 'utf8')).toBe(installed);
      expect((await uninstallClaudeCodePermissionHook(options)).removed).toBe(true);
      expect((await uninstallClaudeCodePermissionHook(options)).removed).toBe(false);
      await repairPermissionHooksOnStartup(tempHome);
      expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual(original);
      expect(getPermissionHookStatus(tempHome, 'claude-code').installed).toBe(false);
    });

    it('uninstalls Claude hooks and preserves a corrupt legacy marker', async () => {
      const options = { homeDir: tempHome };
      const { settingsPath, markerPath } = await installPermissionHook('claude-code', options);
      const legacy = getPermissionHookMarkerPath(tempHome);
      await writeFile(legacy, '{"host":');

      await expect(uninstallClaudeCodePermissionHook(options)).resolves.toEqual({ removed: true, settingsPath });
      expect(JSON.parse(await readFile(settingsPath!, 'utf8')).hooks).toEqual({});
      await expect(stat(markerPath!)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(legacy, 'utf8')).toBe('{"host":');
    });

    it('repairs a non-executable compact command and a shortened timeout without duplicating hooks', async () => {
      const { settingsPath } = await installPermissionHook('claude-code', { homeDir: tempHome });
      const installed = await readFile(settingsPath!, 'utf8');
      const settings = JSON.parse(installed);
      settings.hooks.SessionStart[0].hooks[0].timeout = 1;
      await writeFile(settingsPath!, JSON.stringify(settings));
      const script = join(tempHome, '.dollhouse', 'hooks', 'permission-compact.mjs');
      await chmod(script, 0o644);
      await repairPermissionHooksOnStartup(tempHome);
      if (process.platform !== 'win32') expect((await stat(script)).mode & 0o100).toBe(0o100);
      expect(await readFile(settingsPath!, 'utf8')).toBe(installed);
    });

    it('leaves unsupported Claude hook structures untouched', async () => {
      const settings = join(tempHome, '.claude', 'settings.json');
      const original = JSON.stringify({ hooks: { SessionStart: { command: 'custom' } } });
      await mkdir(join(tempHome, '.claude'));
      await writeFile(settings, original);
      await expect(installPermissionHook('claude-code', { homeDir: tempHome })).rejects.toThrow('SessionStart');
      expect(await readFile(settings, 'utf8')).toBe(original);
    });

    it('installs the Claude Code hook script, updates settings, and writes a marker', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');

      const result = await installPermissionHook('claude-code', {
        homeDir: tempHome,
        sourceScriptPath: sourceScript,
        now: new Date('2026-04-14T12:00:00.000Z'),
      });

      expect(result.supported).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.scriptPath).toBe(getPermissionHookScriptPath(tempHome));
      expect(result.settingsPath).toBe(join(tempHome, '.claude', 'settings.json'));

      const settingsRaw = await readFile(join(tempHome, '.claude', 'settings.json'), 'utf-8');
      const settings = JSON.parse(settingsRaw);
      expect(settings.hooks.PreToolUse).toEqual([
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `bash ${getPermissionHookScriptPath(tempHome)}`,
            },
          ],
        },
      ]);

      const markerRaw = await readFile(getPermissionHookMarkerPath(tempHome, 'claude-code'), 'utf-8');
      expect(JSON.parse(markerRaw)).toEqual({
        credentialProfileVersion: 1,
        host: 'claude-code',
        scriptPath: getPermissionHookScriptPath(tempHome),
        settingsPath: join(tempHome, '.claude', 'settings.json'),
        configured: true,
        assetsPrepared: true,
        installedAt: '2026-04-14T12:00:00.000Z',
      });

      const scriptStats = await stat(getPermissionHookScriptPath(tempHome));
      expect(scriptStats.isFile()).toBe(true);
    });

    it('installs Gemini CLI hook settings and writes a host-specific marker', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');

      const result = await installPermissionHook('gemini-cli', {
        homeDir: tempHome,
        sourceScriptPath: sourceScript,
        now: new Date('2026-04-14T12:30:00.000Z'),
      });

      expect(result.supported).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.scriptPath).toBe(join(tempHome, '.dollhouse', 'hooks', 'pretooluse-gemini.sh'));
      expect(result.settingsPath).toBe(getGeminiHookSettingsPath(tempHome));

      const settingsRaw = await readFile(getGeminiHookSettingsPath(tempHome), 'utf-8');
      const settings = JSON.parse(settingsRaw);
      expect(settings.hooks.BeforeTool).toEqual([
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: `bash ${join(tempHome, '.dollhouse', 'hooks', 'pretooluse-gemini.sh')}`,
            },
          ],
        },
      ]);

      expect(getPermissionHookStatus(tempHome, 'gemini-cli')).toEqual({
        installed: true,
        configured: true,
        assetsPrepared: true,
        host: 'gemini-cli',
        scriptPath: join(tempHome, '.dollhouse', 'hooks', 'pretooluse-gemini.sh'),
        settingsPath: getGeminiHookSettingsPath(tempHome),
      });
    });

    it('installs VS Code hook settings and updates chat.hookFilesLocations', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');

      const result = await installPermissionHook('vscode', {
        homeDir: tempHome,
        sourceScriptPath: sourceScript,
        now: new Date('2026-04-14T12:15:00.000Z'),
      });

      expect(result.supported).toBe(true);
      expect(result.installed).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.assetsPrepared).toBe(true);
      expect(result.scriptPath).toBe(join(tempHome, '.dollhouse', 'hooks', 'pretooluse-vscode.sh'));
      expect(result.settingsPath).toBe(getVsCodeHookSettingsPath(tempHome));
      expect(result.additionalPaths).toEqual([getVsCodeUserSettingsPath(tempHome)]);

      const hooksRaw = await readFile(getVsCodeHookSettingsPath(tempHome), 'utf-8');
      const hooks = JSON.parse(hooksRaw);
      expect(hooks.hooks.PreToolUse).toEqual([
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `bash ${join(tempHome, '.dollhouse', 'hooks', 'pretooluse-vscode.sh')}`,
            },
          ],
        },
      ]);

      const userSettingsRaw = await readFile(getVsCodeUserSettingsPath(tempHome), 'utf-8');
      const userSettings = JSON.parse(userSettingsRaw);
      expect(userSettings['chat.hookFilesLocations']).toEqual({
        '~/.copilot/hooks': true,
      });

      expect(getPermissionHookStatus(tempHome, 'vscode')).toEqual({
        installed: true,
        configured: true,
        assetsPrepared: true,
        host: 'vscode',
        scriptPath: join(tempHome, '.dollhouse', 'hooks', 'pretooluse-vscode.sh'),
        settingsPath: getVsCodeHookSettingsPath(tempHome),
        additionalPaths: [getVsCodeUserSettingsPath(tempHome)],
      });
    });

    it('installs the Agents Window hook and preserves legacy Cursor settings when using the Grok alias', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');
      const legacyHooks = [{ command: 'bash /path/to/legacy-hook.sh' }];
      await mkdir(join(tempHome, '.cursor'));
      await writeFile(getCursorHookSettingsPath(tempHome), JSON.stringify({
        version: 1, hooks: { beforeShellExecution: legacyHooks },
      }));

      const result = await installPermissionHook('grok-build', {
        homeDir: tempHome,
        sourceScriptPath: sourceScript,
        now: new Date('2026-04-14T12:20:00.000Z'),
      });

      expect(result.supported).toBe(true);
      expect(result.installed).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.assetsPrepared).toBe(true);
      expect(result.scriptPath).toBe(join(tempHome, '.dollhouse', 'hooks', 'pretooluse-cursor.sh'));
      expect(result.settingsPath).toBe(getCursorHookSettingsPath(tempHome));

      const settingsRaw = await readFile(getCursorHookSettingsPath(tempHome), 'utf-8');
      const settings = JSON.parse(settingsRaw);
      expect(settings).toEqual({
        version: 1,
        hooks: {
          beforeShellExecution: legacyHooks,
          preToolUse: [
            {
              type: 'command',
              command: `bash ${join(tempHome, '.dollhouse', 'hooks', 'pretooluse-cursor.sh')}`,
              matcher: '.*',
            },
          ],
        },
      });

      expect(getPermissionHookStatus(tempHome, 'cursor')).toEqual({
        installed: true,
        configured: true,
        assetsPrepared: true,
        host: 'cursor',
        scriptPath: join(tempHome, '.dollhouse', 'hooks', 'pretooluse-cursor.sh'),
        settingsPath: getCursorHookSettingsPath(tempHome),
      });
    });

    it('installs Windsurf hook settings and writes a host-specific marker', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');

      const result = await installPermissionHook('windsurf', {
        homeDir: tempHome,
        sourceScriptPath: sourceScript,
        now: new Date('2026-04-14T12:25:00.000Z'),
      });

      expect(result.supported).toBe(true);
      expect(result.installed).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.assetsPrepared).toBe(true);
      expect(result.scriptPath).toBe(join(tempHome, '.dollhouse', 'hooks', 'pretooluse-windsurf.sh'));
      expect(result.settingsPath).toBe(getWindsurfHookSettingsPath(tempHome));

      const settingsRaw = await readFile(getWindsurfHookSettingsPath(tempHome), 'utf-8');
      const settings = JSON.parse(settingsRaw);
      expect(settings).toEqual({
        hooks: {
          pre_run_command: [
            {
              type: 'command',
              command: `bash ${join(tempHome, '.dollhouse', 'hooks', 'pretooluse-windsurf.sh')}`,
            },
          ],
          pre_mcp_tool_use: [
            {
              type: 'command',
              command: `bash ${join(tempHome, '.dollhouse', 'hooks', 'pretooluse-windsurf.sh')}`,
            },
          ],
        },
      });

      expect(getPermissionHookStatus(tempHome, 'windsurf')).toEqual({
        installed: true,
        configured: true,
        assetsPrepared: true,
        host: 'windsurf',
        scriptPath: join(tempHome, '.dollhouse', 'hooks', 'pretooluse-windsurf.sh'),
        settingsPath: getWindsurfHookSettingsPath(tempHome),
        additionalPaths: [join(tempHome, '.windsurf', 'hooks.json'), join(tempHome, '.devin', 'hooks.json')],
      });
    });

    it('installs the Codex Bash hook, writes hooks.json, and enables codex_hooks', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');

      const result = await installPermissionHook('codex', { homeDir: tempHome, sourceScriptPath: sourceScript });

      expect(result.supported).toBe(true);
      expect(result.installed).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.assetsPrepared).toBe(true);
      expect(result.scriptPath).toBe(join(tempHome, '.dollhouse', 'hooks', 'pretooluse-codex.sh'));
      expect(result.settingsPath).toBe(getCodexHookSettingsPath(tempHome));
      expect(result.additionalPaths).toEqual([getCodexConfigPath(tempHome)]);

      const hooksRaw = await readFile(getCodexHookSettingsPath(tempHome), 'utf-8');
      const hooks = JSON.parse(hooksRaw);
      expect(hooks.hooks.PreToolUse).toEqual([
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: `bash ${join(tempHome, '.dollhouse', 'hooks', 'pretooluse-codex.sh')}`,
              statusMessage: 'Checking Bash permissions',
            },
          ],
        },
      ]);

      const configRaw = await readFile(getCodexConfigPath(tempHome), 'utf-8');
      expect(configRaw).toContain('[features]');
      expect(configRaw).toContain('codex_hooks = true');

      expect(getPermissionHookStatus(tempHome, 'codex')).toEqual({
        installed: true,
        configured: true,
        assetsPrepared: true,
        host: 'codex',
        scriptPath: join(tempHome, '.dollhouse', 'hooks', 'pretooluse-codex.sh'),
        settingsPath: getCodexHookSettingsPath(tempHome),
        additionalPaths: [getCodexConfigPath(tempHome)],
      });
    });

    it('updates an existing Codex features block without duplicating it', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');
      await mkdir(join(tempHome, '.codex'), { recursive: true });
      await writeFile(getCodexConfigPath(tempHome), '[model]\nname = "gpt-5-codex"\n\n[features]\ncodex_hooks = false\n', 'utf-8');

      await installPermissionHook('codex', { homeDir: tempHome, sourceScriptPath: sourceScript });
      await installPermissionHook('codex', { homeDir: tempHome, sourceScriptPath: sourceScript });

      const configRaw = await readFile(getCodexConfigPath(tempHome), 'utf-8');
      expect((configRaw.match(/\[features\]/g) || [])).toHaveLength(1);
      expect(configRaw).toContain('codex_hooks = true');
      expect(configRaw).toContain('[model]');
    });

    it('normalizes Unicode client names before installing hook assets', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');

      const result = await installPermissionHook('Co\u0064e\u0078', {
        homeDir: tempHome,
        sourceScriptPath: sourceScript,
      });

      expect(result.host).toBe('codex');
      expect(result.settingsPath).toBe(getCodexHookSettingsPath(tempHome));
      expect(getPermissionHookStatus(tempHome, 'codex').configured).toBe(true);
    });

    it('rejects malformed existing Codex hooks configuration files', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');
      await mkdir(join(tempHome, '.codex'), { recursive: true });
      await writeFile(getCodexHookSettingsPath(tempHome), '{not-json}\n', 'utf-8');

      await expect(
        installPermissionHook('codex', { homeDir: tempHome, sourceScriptPath: sourceScript }),
      ).rejects.toThrow();
    });

    it('rejects malformed existing Claude settings files instead of silently overwriting them', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');
      await mkdir(join(tempHome, '.claude'), { recursive: true });
      await writeFile(join(tempHome, '.claude', 'settings.json'), '{not-json}\n', 'utf-8');

      await expect(
        installPermissionHook('claude-code', {
          homeDir: tempHome,
          sourceScriptPath: sourceScript,
        }),
      ).rejects.toThrow();
    });

    it('reports hook installation status from the marker file', async () => {
      const sourceScript = join(tempHome, 'pretooluse-dollhouse.sh');
      await writeFile(sourceScript, '#!/bin/bash\necho ok\n', 'utf-8');
      await installPermissionHook('claude-code', { homeDir: tempHome, sourceScriptPath: sourceScript });

      expect(getPermissionHookStatus(tempHome)).toEqual({
        installed: true,
        configured: true,
        assetsPrepared: true,
        host: 'claude-code',
        scriptPath: getPermissionHookScriptPath(tempHome),
        settingsPath: join(tempHome, '.claude', 'settings.json'),
      });
    });

    it('treats malformed hook markers as uninstalled', async () => {
      await mkdir(join(tempHome, '.dollhouse', 'run'), { recursive: true });
      await writeFile(getPermissionHookMarkerPath(tempHome, 'codex'), '{bad-json}\n', 'utf-8');

      expect(getPermissionHookStatus(tempHome, 'codex')).toEqual({ installed: false });
    });
  });
});
