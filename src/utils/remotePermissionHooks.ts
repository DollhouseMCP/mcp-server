import { visitSequentially } from './visitSequentially.js';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { HOOK_PLATFORMS, validateHookProfile, configureRemoteHookProfile, type HookTargetProfile } from '../../scripts/permission-hook-profile.mjs';
import { installPermissionHook } from './permissionHookInstallers.js';
import { getPermissionHookRunDir, getClaudeHookSettingsPath, getVsCodeHookSettingsPath, normalizeHookHost, getPrimaryHookScriptPath,
  getGeminiHookSettingsPath, getCursorHookSettingsPath, getGrokHookSettingsPath, getCodexHookSettingsPath,
  getWindsurfHookSettingsPaths, getAntigravityHookSettingsPath } from './permissionHookShared.js';

export const HOSTED_HIGH_RISK_MATCHER = 'Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*';

/** Explicit offline owner action. Startup repair never calls this function. */
export async function installRemotePermissionHook(platform: string, rawProfile: HookTargetProfile,
  options: { homeDir?: string; highRiskOnly?: boolean } = {}) {
  const host = normalizeHookHost(platform), profile = validateHookProfile(rawProfile);
  if (profile.mode !== 'remote') throw new Error('A remote hook profile is required');
  const hostPlatform = Object.keys(HOOK_PLATFORMS).find(key => HOOK_PLATFORMS[key] === host);
  if (!hostPlatform) throw new Error('Unknown hook host');
  if (options.highRiskOnly && host !== 'claude-code' && host !== 'vscode') throw new Error('This matcher preset is supported by Claude Code and VS Code; use the documented native matcher for other hosts');
  const home = options.homeDir ?? homedir();
  await configureRemoteHookProfile(getPermissionHookRunDir(home), hostPlatform, profile);
  if (host === 'custom') return installPermissionHook(host, { homeDir: home });
  const script = getPrimaryHookScriptPath(host, home);
  const quotedCommand = "bash '" + script.replaceAll("'", String.raw`'\''`) + "'";
  const existingPaths: Record<string, string[]> = {
    'claude-code': [getClaudeHookSettingsPath(home)], vscode: [getVsCodeHookSettingsPath(home)],
    'gemini-cli': [getGeminiHookSettingsPath(home)], cursor: [getCursorHookSettingsPath(home), getGrokHookSettingsPath(home)],
    codex: [getCodexHookSettingsPath(home)], windsurf: getWindsurfHookSettingsPaths(home),
    antigravity: [getAntigravityHookSettingsPath(home)],
  };
  // Upgrade only this installation's literal command before merging settings,
  // so a preexisting local registration does not become a duplicate remote call.
  await visitSequentially((existingPaths[host] ?? []).values(), path => upgradeRegistration(path, script, quotedCommand, true));
  const result = await installPermissionHook(host, { homeDir: home });
  const paths = [result.settingsPath, ...(result.additionalPaths ?? [])].filter((p): p is string => Boolean(p?.endsWith('.json')));
  await visitSequentially(new Set(paths).values(), path => upgradeRegistration(path, script, quotedCommand, false));
  if (options.highRiskOnly !== undefined && (host === 'claude-code' || host === 'vscode')) {
    await applyHighRiskMatcher(home, host, quotedCommand, options.highRiskOnly);
  }
  return result;
}

async function readOwnedSettings(path: string): Promise<unknown> {
  const state = await lstat(path);
  if (!state.isFile() || state.nlink !== 1 || typeof process.getuid === 'function' && state.uid !== process.getuid()) throw new Error('Hook settings must be a regular owner file');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function upgradeRegistration(path: string, script: string, quotedCommand: string, optional: boolean): Promise<void> {
  let settings: unknown;
  try { settings = await readOwnedSettings(path); }
  catch (error_) {
    if (optional && (error_ as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error_;
  }
  if (quoteManagedCommand(settings, script, quotedCommand)) await writeFile(path, JSON.stringify(settings, null, 2) + '\n');
}
async function applyHighRiskMatcher(home: string, host: string, quotedCommand: string, highRiskOnly: boolean): Promise<void> {
  const path = host === 'claude-code' ? getClaudeHookSettingsPath(home) : getVsCodeHookSettingsPath(home);
  const settings = await readOwnedSettings(path) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> } };
  const entries = settings.hooks?.PreToolUse ?? [], updated: typeof entries = [];
  const matcher = highRiskOnly ? HOSTED_HIGH_RISK_MATCHER : '*';
  let changed = false;
  for (const entry of entries) {
    if (entry.matcher === matcher || !highRiskOnly && entry.matcher !== HOSTED_HIGH_RISK_MATCHER) {
      updated.push(entry);
      continue;
    }
    const managed = (entry.hooks ?? []).filter(h => h.command === quotedCommand);
    if (!managed.length) { updated.push(entry); continue; }
    const unrelated = (entry.hooks ?? []).filter(h => !managed.includes(h));
    if (unrelated.length) updated.push({ ...entry, hooks: unrelated });
    updated.push({ ...entry, matcher, hooks: managed });
    changed = true;
  }
  if (!changed || !settings.hooks) return;
  settings.hooks.PreToolUse = updated;
  await writeFile(path, JSON.stringify(settings, null, 2) + '\n');
}

/** Optional native transport. This fragment contains a credential: the owner
 * must deploy it as private managed settings, never commit or export it as env. */
export function nativeClaudeHttpHookSettings(rawProfile: HookTargetProfile, highRiskOnly = false) {
  const profile = validateHookProfile(rawProfile);
  if (profile.mode !== 'remote') throw new Error('Remote profile required');
  return { allowedHttpHookUrls: [profile.endpoint], allowManagedHooksOnly: true,
    hooks: { PreToolUse: [{ matcher: highRiskOnly ? HOSTED_HIGH_RISK_MATCHER : '*', hooks: [{
      type: 'http', url: profile.endpoint, headers: { Authorization: 'Bearer ' + profile.token }, timeout: 10, onFailure: 'block',
    }] }] } };
}

function quoteManagedCommand(value: unknown, script: string, quotedCommand: string): boolean {
  if (!value || typeof value !== 'object') return false;
  let changed = false;
  if (Object.hasOwn(value, 'command') && 'command' in value && (value.command === script || value.command === 'bash ' + script)) {
    value.command = quotedCommand; changed = true;
  }
  for (const child of Object.values(value)) changed = quoteManagedCommand(child, script, quotedCommand) || changed;
  return changed;
}
