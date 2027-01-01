import { antigravityHookCommand, ensureAntigravityPreToolUseHook, hasAntigravityHook, removeAntigravityHook } from './antigravityHooks.js';
import { dirname } from 'node:path';
import { hookScriptCommand } from './hookScriptCommand.js';
import { homedir } from 'node:os';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import {
  type InstallPermissionHookOptions,
  type InstallPermissionHookResult,
  detectIndent,
  ensureCommandHook,
  getAntigravityHookSettingsPath,
  getPermissionHookMarkerPath,
  getPrimaryHookScriptPath,
  getInstalledHookCommand,
  getClaudeCompactCommand,
  getClaudeHookSettingsPath,
  getCodexConfigPath,
  getCodexHookSettingsPath,
  getCursorHookSettingsPath,
  getGrokHookCommand,
  getGrokHookSettingsPath,
  getGeminiHookSettingsPath,
  getHookWrapperBasename,
  getHookWrapperPath,
  normalizeHooksRoot,
  getVsCodeHookSettingsPath,
  getVsCodeUserSettingsPath,
  getWindsurfHookSettingsPath,
  getWindsurfHookSettingsPaths,
  installHookAssetsForHost,
  normalizeHookHost,
  hasGrokHome,
  readOptionalUtf8,
  writeHookMarker,
  writeBackupIfPresent,
} from './permissionHookShared.js';

export function ensureClaudePreToolUseHook(
  parsed: Record<string, unknown>,
  command: string,
): { changed: boolean; parsed: Record<string, unknown> } {
  return ensureCommandHook(parsed, 'PreToolUse', command, '*');
}

export function ensureVsCodePreToolUseHook(
  parsed: Record<string, unknown>,
  command: string,
): { changed: boolean; parsed: Record<string, unknown> } {
  return ensureCommandHook(parsed, 'PreToolUse', command, '*');
}

export function ensureGeminiBeforeToolHook(
  parsed: Record<string, unknown>,
  command: string,
): { changed: boolean; parsed: Record<string, unknown> } {
  return ensureCommandHook(parsed, 'BeforeTool', command, '.*');
}

export function ensureCodexPreToolUseHook(
  parsed: Record<string, unknown>,
  command: string,
): { changed: boolean; parsed: Record<string, unknown> } {
  return ensureCommandHook(parsed, 'PreToolUse', command, 'Bash', {
    statusMessage: 'Checking Bash permissions',
  });
}

export function ensureCursorPreToolUseHook(
  parsed: Record<string, unknown>,
  command: string,
): { changed: boolean; parsed: Record<string, unknown> } {
  if (parsed.version !== 1) {
    parsed.version = 1;
  }
  const hooksRoot = normalizeHooksRoot(parsed);
  const existingEntries: Array<Record<string, unknown>> = Array.isArray(hooksRoot.preToolUse)
    ? hooksRoot.preToolUse.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
    : [];
  hooksRoot.preToolUse = existingEntries;

  const commandExists = existingEntries.some((entry) =>
    entry.command === command
    && (entry.type === 'command' || entry.type === undefined),
  );
  if (commandExists) {
    return { changed: false, parsed };
  }

  existingEntries.push({
    type: 'command',
    command,
    matcher: '.*',
  });

  return { changed: true, parsed };
}

export function ensureWindsurfHooks(
  parsed: Record<string, unknown>,
  command: string,
): { changed: boolean; parsed: Record<string, unknown> } {
  const hooksRoot = normalizeHooksRoot(parsed);
  let changed = false;

  const ensureEventHook = (eventName: string) => {
    const existingEntries: Array<Record<string, unknown>> = Array.isArray(hooksRoot[eventName])
      ? hooksRoot[eventName].filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
      : [];
    hooksRoot[eventName] = existingEntries;

    const commandExists = existingEntries.some((entry) =>
      entry.command === command && (entry.type === 'command' || entry.type === undefined),
    );
    if (commandExists) {
      return;
    }

    existingEntries.push({
      type: 'command',
      command,
    });
    changed = true;
  };

  ensureEventHook('pre_run_command');
  ensureEventHook('pre_mcp_tool_use');

  return { changed, parsed };
}

type HookEntry = Record<string, unknown>;
const COMPACT_TIMEOUT_SECONDS = 6;
const COMPACT_HOOK_KEYS = new Set(['type', 'command', 'timeout', 'async']);

function isEntry(value: unknown): value is HookEntry {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function claudeEntries(root: Record<string, unknown[]>, event: string): HookEntry[] {
  const entries = root[event] ?? [];
  if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error(`Invalid Claude ${event} hook settings`);
  return entries;
}

/** Never merge compact into a matcher-less SessionStart group. Only touch
 * exact managed commands, even when a group also contains user hooks. */
function removeCommands(root: Record<string, unknown[]>, event: string, commands: Set<string>): boolean {
  const entries = claudeEntries(root, event);
  let changed = false;
  const remaining = entries.filter(entry => {
    if (!Array.isArray(entry.hooks)) return true;
    // The dedicated compact command also identifies a registration whose type was changed.
    const kept = entry.hooks.filter(hook => !commands.has(hook?.command) ||
      (event !== 'SessionStart' && hook.type !== 'command'));
    if (kept.length === entry.hooks.length) return true;
    changed = true;
    entry.hooks = kept;
    return kept.length > 0;
  });
  if (changed && remaining.length) root[event] = remaining;
  else if (changed) delete root[event];
  return changed;
}

export function ensureClaudeCompactHook(parsed: HookEntry, command: string): boolean {
  const root = normalizeHooksRoot(parsed);
  const entries = claudeEntries(root, 'SessionStart');
  const matches = entries.flatMap(entry => Array.isArray(entry.hooks)
    ? entry.hooks.filter(hook => hook?.command === command)
      .map(hook => entry.matcher === 'compact' && hook.type === 'command' && hook.timeout === COMPACT_TIMEOUT_SECONDS &&
        (!Object.hasOwn(hook, 'async') || hook.async === false) &&
        Object.keys(hook).every(key => COMPACT_HOOK_KEYS.has(key)))
    : []);
  if (matches.length === 1 && matches[0]) return false;
  removeCommands(root, 'SessionStart', new Set([command]));
  root.SessionStart ??= [];
  root.SessionStart.push({ matcher: 'compact', hooks: [{ type: 'command', command, timeout: COMPACT_TIMEOUT_SECONDS }] });
  return true;
}

type ClaudeAction = 'install' | 'upgrade' | 'uninstall';

async function updateClaudeHooks(parsed: HookEntry, home: string, action: ClaudeAction): Promise<boolean> {
  if (!isEntry(parsed) || (parsed.hooks !== undefined && !isEntry(parsed.hooks))) throw new Error('Invalid Claude settings');
  const root = normalizeHooksRoot(parsed);
  claudeEntries(root, 'PreToolUse');
  const compact = getClaudeCompactCommand(home);
  const script = getPrimaryHookScriptPath('claude-code', home);
  if (action === 'uninstall') {
    const removed = removeCommands(root, 'PreToolUse', new Set([script, hookScriptCommand(script, 'bash'), hookScriptCommand(script, 'quoted-bash')]));
    return removeCommands(root, 'SessionStart', new Set([compact])) || removed;
  }
  const preTool = ensureClaudePreToolUseHook(parsed, await getInstalledHookCommand('claude-code', home, script));
  if (action === 'upgrade' && preTool.changed) return false;
  return ensureClaudeCompactHook(parsed, compact) || preTool.changed;
}

async function mergeClaudeSettings(home: string, action: ClaudeAction): Promise<{ changed: boolean; backupPath?: string }> {
  const settingsPath = getClaudeHookSettingsPath(home);
  if (action === 'install') await mkdir(dirname(settingsPath), { recursive: true });

  const raw = await readOptionalUtf8(settingsPath, '{}\n');

  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  if (!await updateClaudeHooks(parsed, home, action)) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(settingsPath, raw);

  await writeFile(settingsPath, JSON.stringify(parsed, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

export async function repairClaudeHookRegistration(home: string): Promise<boolean> {
  return (await mergeClaudeSettings(home, 'upgrade')).changed;
}

export async function uninstallClaudeCodePermissionHook(options: InstallPermissionHookOptions = {}) {
  const home = options.homeDir ?? homedir();
  const settingsPath = getClaudeHookSettingsPath(home);
  const { changed } = await mergeClaudeSettings(home, 'uninstall');
  await rm(getPermissionHookMarkerPath(home, 'claude-code'), { force: true });
  const legacy = getPermissionHookMarkerPath(home);
  const raw = await readOptionalUtf8(legacy, '{}');
  let marker: unknown;
  try {
    marker = JSON.parse(raw);
  } catch {
    // Keep a corrupt marker since we cannot verify which installation owns it.
    return { removed: changed, settingsPath };
  }
  if (isEntry(marker) && marker.host === 'claude-code' && marker.settingsPath === settingsPath) await rm(legacy, { force: true });
  return { removed: changed, settingsPath };
}

async function mergePreToolUseSettings(settingsPath: string, command: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(settingsPath), { recursive: true });

  const raw = await readOptionalUtf8(settingsPath, '{}\n');

  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  const { changed, parsed: updated } = ensureVsCodePreToolUseHook(parsed, command);
  if (!changed) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(settingsPath, raw);

  await writeFile(settingsPath, JSON.stringify(updated, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

export function hasVsCodeHookLocation(settings: Record<string, unknown>): boolean {
  const locations = settings['chat.hookFilesLocations'];
  return Boolean(locations && typeof locations === 'object' && '~/.copilot/hooks' in locations &&
    locations['~/.copilot/hooks'] === true);
}

async function mergeVsCodeUserSettings(settingsPath: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(settingsPath), { recursive: true });

  const raw = await readOptionalUtf8(settingsPath, '{}\n');
  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  const current = parsed['chat.hookFilesLocations'];
  const locations = (current && typeof current === 'object' && !Array.isArray(current))
    ? { ...(current as Record<string, unknown>) }
    : {};

  if (hasVsCodeHookLocation(parsed)) {
    return { changed: false };
  }

  locations['~/.copilot/hooks'] = true;
  parsed['chat.hookFilesLocations'] = locations;

  const backupPath = await writeBackupIfPresent(settingsPath, raw);
  await writeFile(settingsPath, JSON.stringify(parsed, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

async function mergeGeminiSettings(settingsPath: string, command: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(settingsPath), { recursive: true });

  const raw = await readOptionalUtf8(settingsPath, '{}\n');

  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  const { changed, parsed: updated } = ensureGeminiBeforeToolHook(parsed, command);
  if (!changed) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(settingsPath, raw);

  await writeFile(settingsPath, JSON.stringify(updated, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

async function mergeCursorHooks(settingsPath: string, command: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(settingsPath), { recursive: true });

  const raw = await readOptionalUtf8(settingsPath, '{\n  "version": 1,\n  "hooks": {}\n}\n');

  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  const { changed, parsed: updated } = ensureCursorPreToolUseHook(parsed, command);
  if (!changed) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(settingsPath, raw);

  await writeFile(settingsPath, JSON.stringify(updated, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

async function mergeWindsurfHooks(settingsPath: string, command: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(settingsPath), { recursive: true });

  const raw = await readOptionalUtf8(settingsPath, '{\n  "hooks": {}\n}\n');

  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  const { changed, parsed: updated } = ensureWindsurfHooks(parsed, command);
  if (!changed) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(settingsPath, raw);

  await writeFile(settingsPath, JSON.stringify(updated, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

async function mergeCodexHooks(hooksPath: string, command: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(hooksPath), { recursive: true });

  const raw = await readOptionalUtf8(hooksPath, '{}\n');

  const indent = detectIndent(raw);
  const parsed = raw.trim().length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
  const { changed, parsed: updated } = ensureCodexPreToolUseHook(parsed, command);
  if (!changed) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(hooksPath, raw);

  await writeFile(hooksPath, JSON.stringify(updated, null, indent) + '\n', 'utf-8');
  return { changed: true, backupPath };
}

function getTomlLineContent(line: string): string {
  const commentIndex = line.indexOf('#');
  return (commentIndex >= 0 ? line.slice(0, commentIndex) : line).trim();
}

function isTomlSectionLine(line: string, section: string): boolean {
  return getTomlLineContent(line) === `[${section}]`;
}

function parseTomlBooleanAssignment(line: string, key: string): boolean | null {
  const content = getTomlLineContent(line);
  if (!content.startsWith(`${key} = `)) {
    return null;
  }
  const value = content.slice(`${key} = `.length).trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function updateTomlBooleanAssignment(line: string, key: string, nextValue: boolean): string {
  const commentIndex = line.indexOf('#');
  const commentSuffix = commentIndex >= 0 ? line.slice(commentIndex) : '';
  let prefixLength = 0;
  while (prefixLength < line.length && /\s/.test(line.charAt(prefixLength))) {
    prefixLength += 1;
  }
  const prefix = line.slice(0, prefixLength);
  const assignment = `${prefix}${key} = ${nextValue ? 'true' : 'false'}`;
  const trimmedCommentSuffix = commentSuffix.trimStart();
  const suffix = trimmedCommentSuffix.length > 0 ? ` ${trimmedCommentSuffix}` : '';
  return `${assignment}${suffix}`.trimEnd();
}

function stripTrailingNewlines(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === '\n') {
    end -= 1;
  }
  return value.slice(0, end);
}

export function ensureCodexHooksEnabled(raw: string): { changed: boolean; content: string } {
  const lines = raw.length > 0 ? raw.split('\n') : [];
  const dottedIndex = lines.findIndex((line) => parseTomlBooleanAssignment(line, 'features.codex_hooks') !== null);
  if (dottedIndex >= 0) {
    if (parseTomlBooleanAssignment(lines[dottedIndex], 'features.codex_hooks') === true) {
      return { changed: false, content: raw };
    }
    const updatedLines = [...lines];
    updatedLines[dottedIndex] = updateTomlBooleanAssignment(updatedLines[dottedIndex], 'features.codex_hooks', true);
    return { changed: true, content: `${stripTrailingNewlines(updatedLines.join('\n'))}\n` };
  }

  const sectionIndex = lines.findIndex((line) => isTomlSectionLine(line, 'features'));
  if (sectionIndex >= 0) {
    const nextSectionIndex = lines.findIndex((line, index) => index > sectionIndex && getTomlLineContent(line).startsWith('[') && getTomlLineContent(line).endsWith(']'));
    const sectionEnd = nextSectionIndex >= 0 ? nextSectionIndex : lines.length;
    const keyIndex = lines.findIndex((line, index) => index > sectionIndex && index < sectionEnd && parseTomlBooleanAssignment(line, 'codex_hooks') !== null);

    if (keyIndex >= 0) {
      if (parseTomlBooleanAssignment(lines[keyIndex], 'codex_hooks') === true) {
        return { changed: false, content: raw };
      }
      const updatedLines = [...lines];
      updatedLines[keyIndex] = updateTomlBooleanAssignment(updatedLines[keyIndex], 'codex_hooks', true);
      return { changed: true, content: `${stripTrailingNewlines(updatedLines.join('\n'))}\n` };
    }

    const updatedLines = [...lines];
    updatedLines.splice(sectionIndex + 1, 0, 'codex_hooks = true');
    return { changed: true, content: `${stripTrailingNewlines(updatedLines.join('\n'))}\n` };
  }

  const prefix = raw.trim().length > 0 ? `${stripTrailingNewlines(raw)}\n\n` : '';
  return {
    changed: true,
    content: `${prefix}[features]\ncodex_hooks = true\n`,
  };
}

async function mergeCodexConfig(configPath: string): Promise<{ changed: boolean; backupPath?: string }> {
  await mkdir(dirname(configPath), { recursive: true });

  const raw = await readOptionalUtf8(configPath, '');

  const { changed, content } = ensureCodexHooksEnabled(raw);
  if (!changed) {
    return { changed: false };
  }

  const backupPath = await writeBackupIfPresent(configPath, raw);

  await writeFile(configPath, content, 'utf-8');
  return { changed: true, backupPath };
}

function printAntigravitySettings(parsed: Record<string, unknown>, raw: string): string {
  const text = JSON.stringify(parsed, null, detectIndent(raw)) + '\n';
  return raw.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text;
}

async function installAntigravityPermissionHook(options: InstallPermissionHookOptions): Promise<InstallPermissionHookResult> {
  const homeDir = options.homeDir ?? homedir();
  const settingsPath = getAntigravityHookSettingsPath(homeDir, options.workspaceDir);
  const raw = await readOptionalUtf8(settingsPath, '{}\n');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const scriptPath = getPrimaryHookScriptPath('antigravity', homeDir);
  const changed = ensureAntigravityPreToolUseHook(parsed, antigravityHookCommand(scriptPath));
  await installHookAssetsForHost('antigravity', homeDir, options.sourceScriptPath);
  let backupPath: string | undefined;
  if (changed) {
    await mkdir(dirname(settingsPath), { recursive: true });
    backupPath = await writeBackupIfPresent(settingsPath, raw);
    await writeFile(settingsPath, printAntigravitySettings(parsed, raw), 'utf-8');
  }
  const configured = hasAntigravityHook(parsed, antigravityHookCommand(scriptPath));
  // Status probes hooks.json so an operator's later enable/disable change is visible.
  const markerPath = await writeHookMarker(homeDir, {
    host: 'antigravity', scriptPath, settingsPath, assetsPrepared: true,
    installedAt: (options.now ?? new Date()).toISOString(),
  });
  return { supported: true, installed: configured, configured, assetsPrepared: true,
    host: 'antigravity', scriptPath, settingsPath, markerPath, backupPath,
    message: configured ? 'Installed Antigravity PreToolUse hook in hooks.json.'
      : 'Prepared Antigravity hook assets; dollhouse-gatekeeper remains disabled in hooks.json.' };
}

/** Leaves shared assets and every other user hook intact. Scope matches install. */
export async function uninstallAntigravityPermissionHook(options: InstallPermissionHookOptions = {}): Promise<{ removed: boolean; settingsPath: string }> {
  const homeDir = options.homeDir ?? homedir();
  const settingsPath = getAntigravityHookSettingsPath(homeDir, options.workspaceDir);
  const raw = await readOptionalUtf8(settingsPath, '{}\n');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const removed = removeAntigravityHook(parsed, antigravityHookCommand(getPrimaryHookScriptPath('antigravity', homeDir)));
  if (removed) {
    await writeBackupIfPresent(settingsPath, raw);
    await writeFile(settingsPath, printAntigravitySettings(parsed, raw), 'utf-8');
  }
  const markerPath = getPermissionHookMarkerPath(homeDir, 'antigravity');
  let marker: { settingsPath?: string } | null;
  try {
    marker = JSON.parse(await readOptionalUtf8(markerPath, '{}')) as { settingsPath?: string } | null;
  } catch {
    // A corrupt marker cannot undo hook removal; retain it for diagnosis.
    return { removed, settingsPath };
  }
  if (marker?.settingsPath === settingsPath) await rm(markerPath, { force: true });
  return { removed, settingsPath };
}

async function installClaudeCodePermissionHook(
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const host = 'claude-code';
  const { scriptPath } = await installHookAssetsForHost(host, homeDir, sourceScriptPath);
  const settingsPath = getClaudeHookSettingsPath(homeDir);
  const settingsResult = await mergeClaudeSettings(homeDir, 'install');
  const markerPath = await writeHookMarker(homeDir, {
    host,
    scriptPath,
    settingsPath,
    configured: true,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured: true,
    assetsPrepared: true,
    host,
    scriptPath,
    settingsPath,
    markerPath,
    backupPath: settingsResult.backupPath,
    message: 'Installed Claude Code permission hook and updated settings.json.',
  };
}

async function installVsCodePermissionHook(
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const host = 'vscode';
  const { scriptPath } = await installHookAssetsForHost(host, homeDir, sourceScriptPath);
  const settingsPath = getVsCodeHookSettingsPath(homeDir);
  const userSettingsPath = getVsCodeUserSettingsPath(homeDir);
  const hookResult = await mergePreToolUseSettings(settingsPath, await getInstalledHookCommand(host, homeDir, scriptPath));
  const userSettingsResult = await mergeVsCodeUserSettings(userSettingsPath);
  const markerPath = await writeHookMarker(homeDir, {
    host,
    scriptPath,
    settingsPath,
    additionalPaths: [userSettingsPath],
    configured: true,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured: true,
    assetsPrepared: true,
    host,
    scriptPath,
    settingsPath,
    additionalPaths: [userSettingsPath],
    markerPath,
    backupPath: hookResult.backupPath ?? userSettingsResult.backupPath,
    message: 'Installed VS Code permission hook and enabled chat.hookFilesLocations for ~/.copilot/hooks.',
  };
}

async function installGeminiCliPermissionHook(
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const host = 'gemini-cli';
  const { scriptPath } = await installHookAssetsForHost(host, homeDir, sourceScriptPath);
  const settingsPath = getGeminiHookSettingsPath(homeDir);
  const settingsResult = await mergeGeminiSettings(settingsPath, await getInstalledHookCommand(host, homeDir, scriptPath));
  const markerPath = await writeHookMarker(homeDir, {
    host,
    scriptPath,
    settingsPath,
    configured: true,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured: true,
    assetsPrepared: true,
    host,
    scriptPath,
    settingsPath,
    markerPath,
    backupPath: settingsResult.backupPath,
    message: 'Installed Gemini CLI permission hook and updated settings.json.',
  };
}

async function installCursorPermissionHook(
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const host = 'cursor';
  const { scriptPath } = await installHookAssetsForHost(host, homeDir, sourceScriptPath);
  const settingsPath = getCursorHookSettingsPath(homeDir);
  const settingsResult = await mergeCursorHooks(settingsPath, await getInstalledHookCommand(host, homeDir, scriptPath));
  let additionalPaths: string[] | undefined;
  if (hasGrokHome(homeDir)) {
    const grokSettings = getGrokHookSettingsPath(homeDir);
    await mergePreToolUseSettings(grokSettings, getGrokHookCommand(homeDir));
    additionalPaths = [grokSettings];
  }
  const markerPath = await writeHookMarker(homeDir, {
    host,
    scriptPath,
    settingsPath,
    additionalPaths,
    configured: true,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured: true,
    assetsPrepared: true,
    host,
    scriptPath,
    settingsPath,
    additionalPaths,
    markerPath,
    backupPath: settingsResult.backupPath,
    message: 'Installed Grok Build (Cursor) permission hooks.',
  };
}

/** Repair new Devin/legacy registration paths without changing unrelated hooks. */
export async function repairWindsurfHookRegistration(homeDir: string): Promise<boolean> {
  const scriptPath = getHookWrapperPath('windsurf', homeDir)!;
  const results = await Promise.allSettled(getWindsurfHookSettingsPaths(homeDir)
    .map(async settingsPath => mergeWindsurfHooks(settingsPath, await getInstalledHookCommand('windsurf', homeDir, scriptPath))));
  // Distinct settings files can update independently, but every write must settle
  // before installation/repair reports success or failure.
  if (results.some(result => result.status === 'rejected')) throw new Error('Windsurf registration update did not complete');
  return results.some(result => result.status === 'fulfilled' && result.value.changed);
}

async function installWindsurfPermissionHook(
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const host = 'windsurf';
  const { scriptPath } = await installHookAssetsForHost(host, homeDir, sourceScriptPath);
  const settingsPath = getWindsurfHookSettingsPath(homeDir);
  const extraPaths = getWindsurfHookSettingsPaths(homeDir).filter(path => path !== settingsPath);
  const settingsResult = await mergeWindsurfHooks(settingsPath, await getInstalledHookCommand(host, homeDir, scriptPath));
  await repairWindsurfHookRegistration(homeDir);
  const markerPath = await writeHookMarker(homeDir, {
    host,
    scriptPath,
    settingsPath,
    additionalPaths: extraPaths,
    configured: true,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured: true,
    assetsPrepared: true,
    host,
    scriptPath,
    settingsPath,
    additionalPaths: extraPaths,
    markerPath,
    backupPath: settingsResult.backupPath,
    message: 'Installed Windsurf permission hooks and updated hooks.json.',
  };
}

async function installCodexPermissionHook(
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const host = 'codex';
  const { scriptPath } = await installHookAssetsForHost(host, homeDir, sourceScriptPath);
  const settingsPath = getCodexHookSettingsPath(homeDir);
  const configPath = getCodexConfigPath(homeDir);
  const hooksResult = await mergeCodexHooks(settingsPath, await getInstalledHookCommand(host, homeDir, scriptPath));
  const configResult = await mergeCodexConfig(configPath);
  const markerPath = await writeHookMarker(homeDir, {
    host,
    scriptPath,
    settingsPath,
    additionalPaths: [configPath],
    configured: true,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured: true,
    assetsPrepared: true,
    host,
    scriptPath,
    settingsPath,
    additionalPaths: [configPath],
    markerPath,
    backupPath: hooksResult.backupPath ?? configResult.backupPath,
    message: 'Installed Codex Bash permission hook, created hooks.json, and enabled features.codex_hooks in config.toml.',
  };
}

async function installManualPermissionHookAssets(
  normalizedClient: string,
  homeDir: string,
  installedAt: string,
  sourceScriptPath?: string,
): Promise<InstallPermissionHookResult> {
  const { scriptPath } = await installHookAssetsForHost(normalizedClient, homeDir, sourceScriptPath);
  // The standard wrapper is the entire integration target. It has no host settings file.
  const configured = normalizedClient === 'custom';
  const markerPath = await writeHookMarker(homeDir, {
    host: normalizedClient,
    scriptPath,
    settingsPath: undefined,
    configured,
    assetsPrepared: true,
    installedAt,
  });

  return {
    supported: true,
    installed: true,
    configured,
    assetsPrepared: true,
    host: normalizedClient,
    scriptPath,
    markerPath,
    message: configured ? 'Installed the standard PreToolUse wrapper. Register this command in your host.'
      : `Installed Dollhouse permission hook assets for ${normalizedClient}. Finish the client-specific hook registration manually.`,
  };
}

export async function installPermissionHook(
  client: string,
  options: InstallPermissionHookOptions = {},
): Promise<InstallPermissionHookResult> {
  const normalizedClient = normalizeHookHost(client);
  const homeDir = options.homeDir ?? homedir();
  const installedAt = (options.now ?? new Date()).toISOString();

  if (normalizedClient === 'antigravity') {
    return installAntigravityPermissionHook(options);
  }

  if (normalizedClient === 'claude-code') {
    return installClaudeCodePermissionHook(homeDir, installedAt, options.sourceScriptPath);
  }

  if (normalizedClient === 'vscode') {
    return installVsCodePermissionHook(homeDir, installedAt, options.sourceScriptPath);
  }

  if (normalizedClient === 'gemini-cli') {
    return installGeminiCliPermissionHook(homeDir, installedAt, options.sourceScriptPath);
  }

  if (normalizedClient === 'cursor') {
    return installCursorPermissionHook(homeDir, installedAt, options.sourceScriptPath);
  }

  if (normalizedClient === 'windsurf') {
    return installWindsurfPermissionHook(homeDir, installedAt, options.sourceScriptPath);
  }

  if (normalizedClient === 'codex') {
    return installCodexPermissionHook(homeDir, installedAt, options.sourceScriptPath);
  }

  if (getHookWrapperBasename(normalizedClient)) {
    return installManualPermissionHookAssets(normalizedClient, homeDir, installedAt, options.sourceScriptPath);
  }

  return {
    supported: false,
    installed: false,
    configured: false,
    host: normalizedClient,
    message: `Automatic permission hook wiring is not yet supported for ${normalizedClient}.`,
  };
}
