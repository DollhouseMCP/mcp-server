import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HOOK_PLATFORMS, readHookProfile } from '../../scripts/permission-hook-profile.mjs';
import { antigravityHookCommand, hasAntigravityHook } from './antigravityHooks.js';
import { HOOK_PLATFORM_LABELS, type HookPlatform } from './hookPlatforms.js';
import {
  ensureClaudePreToolUseHook, ensureClaudeCompactHook, ensureCodexPreToolUseHook, ensureCursorPreToolUseHook,
  ensureGeminiBeforeToolHook, ensureVsCodePreToolUseHook, ensureWindsurfHooks,
  ensureCodexHooksEnabled, hasVsCodeHookLocation,
} from './permissionHookInstallers.js';
import {
  getAntigravityHookSettingsPath, getClaudeHookSettingsPath, getCodexConfigPath, getCodexHookSettingsPath, getCursorHookSettingsPath,
  getGeminiHookSettingsPath, getGrokHomePath, getGrokHookCommand, getGrokHookSettingsPath, getInstalledHookCommand,
  getPermissionHookRunDir, getPermissionHookScriptPath, getPrimaryHookScriptPath, getClaudeCompactCommand, getManagedHookAssets, hasGrokHome,
  getVsCodeHookSettingsPath, getVsCodeUserSettingsPath, getWindsurfHookSettingsPaths,
} from './permissionHookShared.js';

export async function detectHookPlatforms(home: string): Promise<HookPlatform[]> {
  const paths: Record<HookPlatform, string[]> = {
    custom: [], // Explicit opt-in only, even after installation.
    claude_code: [join(home, '.claude')],
    codex: [join(home, '.codex')],
    cursor: [join(home, '.cursor'), getGrokHomePath(home)],
    vscode: [join(home, '.copilot'), dirname(getVsCodeUserSettingsPath(home))],
    windsurf: getWindsurfHookSettingsPaths(home).map(path => dirname(path)),
    gemini: [join(home, '.gemini')],
    antigravity: [join(home, '.gemini', 'antigravity'), join(home, '.antigravity'), getAntigravityHookSettingsPath(home)],
  };
  const detected = await Promise.all(platforms().map(async id => {
    const candidates = await Promise.all(paths[id].map(path => access(path).then(() => true, () => false)));
    return candidates.some(Boolean) ? id : null;
  }));
  return detected.filter(id => id !== null);
}

export function platforms(): HookPlatform[] {
  return Object.keys(HOOK_PLATFORM_LABELS) as HookPlatform[];
}

const registrations = {
  claude_code: { paths: (home: string) => [getClaudeHookSettingsPath(home)], ensure: ensureClaudePreToolUseHook },
  codex: { paths: (home: string) => [getCodexHookSettingsPath(home)], ensure: ensureCodexPreToolUseHook },
  cursor: { paths: (home: string) => [getCursorHookSettingsPath(home)], ensure: ensureCursorPreToolUseHook },
  vscode: { paths: (home: string) => [getVsCodeHookSettingsPath(home)], ensure: ensureVsCodePreToolUseHook },
  gemini: { paths: (home: string) => [getGeminiHookSettingsPath(home)], ensure: ensureGeminiBeforeToolHook },
  windsurf: { paths: getWindsurfHookSettingsPaths, ensure: ensureWindsurfHooks },
};

async function wrapperRegistered(platform: HookPlatform, home: string): Promise<boolean> {
  const host = HOOK_PLATFORMS[platform];
  const script = getPrimaryHookScriptPath(host, home);
  await access(script, constants.X_OK);
  if (platform === 'custom') return (await lstat(script)).isFile();
  if (platform === 'antigravity') {
    const settings = JSON.parse(await readFile(getAntigravityHookSettingsPath(home), 'utf8')) as unknown;
    return hasAntigravityHook(settings, antigravityHookCommand(script));
  }
  const registration = registrations[platform];
  const command = await getInstalledHookCommand(host, home, script);
  const matches = await Promise.all(registration.paths(home).map(async path => {
    const settings = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    if (platform === 'claude_code' && ensureClaudeCompactHook(settings, getClaudeCompactCommand(home))) return false;
    // The existing merger reports whether it would have to add this registration.
    return !registration.ensure(settings, command).changed;
  }));
  return matches.every(Boolean) && hostHookEnabled(platform, home);
}

async function hostHookEnabled(platform: HookPlatform, home: string): Promise<boolean> {
  if (platform === 'claude_code') {
    const compact = getManagedHookAssets('claude-code', home).filter(asset => asset.kind === 'compact-helper');
    await Promise.all(compact.map(asset => access(asset.targetPath, constants.X_OK)));
  }
  if (platform === 'codex') return !ensureCodexHooksEnabled(await readFile(getCodexConfigPath(home), 'utf8')).changed;
  if (platform === 'vscode') {
    const settings = JSON.parse(await readFile(getVsCodeUserSettingsPath(home), 'utf8')) as Record<string, unknown>;
    return hasVsCodeHookLocation(settings);
  }
  if (platform === 'cursor' && hasGrokHome(home)) {
    await access(getPermissionHookScriptPath(home), constants.X_OK);
    const settings = JSON.parse(await readFile(getGrokHookSettingsPath(home), 'utf8')) as Record<string, unknown>;
    return !ensureClaudePreToolUseHook(settings, getGrokHookCommand(home)).changed;
  }
  return true;
}

export async function getHookCliStatus(home: string) {
  return Promise.all(platforms().map(async platform => {
    const profile = await readHookProfile(getPermissionHookRunDir(home), platform).catch(() => null);
    const installed = await wrapperRegistered(platform, home).catch(() => false);
    return { platform: HOOK_PLATFORM_LABELS[platform], mode: profile?.mode ?? '—',
      endpoint: profile?.endpoint ?? '—', installationId: profile?.installationId ?? '—',
      installed: installed && profile && !profile.revoked ? '✓' : '✗' };
  }));
}
