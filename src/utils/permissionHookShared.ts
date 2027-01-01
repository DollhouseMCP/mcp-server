import { randomUUID } from 'node:crypto';
import { constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { access, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, platform } from 'node:os';
import { hookScriptCommand } from './hookScriptCommand.js';
import { standaloneWebRunOverride, standaloneWebStateDir } from '../config/standaloneWebPaths.js';
import { antigravityHookCommand, hasAntigravityHook } from './antigravityHooks.js';
import { HOOK_PLATFORMS, ensureHookProfile, readHookProfile, resolveHookPlatformAlias } from '../../scripts/permission-hook-profile.mjs';
import {
  getPermissionDiagnosticPath, readLatestPermissionDiagnostic, type PermissionHookDiagnosticRecord,
} from '../../scripts/permission-hook-diagnostics.mjs';

export type { PermissionHookDiagnosticRecord } from '../../scripts/permission-hook-diagnostics.mjs';

export interface PermissionHookMarker {
  host: string;
  scriptPath: string;
  settingsPath?: string;
  additionalPaths?: string[];
  configured?: boolean;
  assetsPrepared?: boolean;
  installedAt: string;
  credentialProfileVersion?: 1;
}

export interface PermissionHookStatus {
  installed: boolean;
  configured?: boolean;
  assetsPrepared?: boolean;
  assetsCurrent?: boolean;
  autoRepaired?: boolean;
  needsRepair?: boolean;
  repairError?: string;
  host?: string;
  scriptPath?: string;
  settingsPath?: string;
  additionalPaths?: string[];
}

export interface InstallPermissionHookResult {
  supported: boolean;
  installed: boolean;
  configured: boolean;
  assetsPrepared?: boolean;
  host: string;
  scriptPath?: string;
  settingsPath?: string;
  additionalPaths?: string[];
  markerPath?: string;
  backupPath?: string;
  message: string;
}

export interface InstallPermissionHookOptions {
  homeDir?: string;
  sourceScriptPath?: string;
  /** Explicit project-local Antigravity registration; otherwise use global settings. */
  workspaceDir?: string;
  now?: Date;
}

export interface ReconcilePermissionHookOptions {
  homeDir?: string;
  sourceScriptPath?: string;
  autoRepair?: boolean;
}

/** Aggregate health and repair state for all managed local hook hosts. */
export interface PermissionHookAuditSummary {
  readinessWarnings?: string[];
  installedHosts: string[];
  currentHosts: string[];
  repairedHosts: string[];
  needsRepairHosts: string[];
  diagnosticsPath: string;
  lastDiagnostic: PermissionHookDiagnosticRecord | null;
  lastStartupRepair: PermissionHookStartupRepairSummary | null;
}

/** Condensed health view surfaced in setup, permissions, and build info. */
export interface PermissionHookHealthSummary {
  status: 'ok' | 'warning' | 'error';
  message: string;
  repairedCount: number;
  needsRepairCount: number;
  lastCheckedAt?: string;
}

export interface PermissionHookStartupRepairHostResult extends PermissionHookStatus {
  host: string;
  outcome: 'current' | 'repaired' | 'needs_repair' | 'not_installed' | 'error';
}

/** Result summary for the most recent startup-time hook asset repair pass. */
export interface PermissionHookStartupRepairSummary {
  deferredReason?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  repairedCount: number;
  needsRepairCount: number;
  hostResults: PermissionHookStartupRepairHostResult[];
}

export interface HookAssetDescriptor {
  kind: 'bridge' | 'port-helper' | 'config-helper' | 'input-helper' | 'response-helper' | 'profile-helper' | 'diagnostics-helper' | 'lock-helper' | 'integrity-helper' | 'compact-helper' | 'wrapper';
  sourcePath: string;
  targetPath: string;
}

export interface HookAssetAuditResult {
  assetsPrepared: boolean;
  assetsCurrent: boolean;
  staleAssets: HookAssetDescriptor[];
}

export const MANAGED_HOOK_WRAPPER_BASENAMES = {
  'custom': 'pretooluse-custom.sh',
  'antigravity': 'pretooluse-antigravity.sh',
  'vscode': 'pretooluse-vscode.sh',
  'cursor': 'pretooluse-cursor.sh',
  'windsurf': 'pretooluse-windsurf.sh',
  'gemini-cli': 'pretooluse-gemini.sh',
  'codex': 'pretooluse-codex.sh',
} as const;

export const WRAPPER_HOOK_HOSTS = Object.keys(MANAGED_HOOK_WRAPPER_BASENAMES) as Array<keyof typeof MANAGED_HOOK_WRAPPER_BASENAMES>;

export const AUTO_REPAIRABLE_HOOK_HOSTS = ['claude-code', ...WRAPPER_HOOK_HOSTS] as const;

function repoRootFromModule(): string {
  const currentFile = fileURLToPath(import.meta.url);
  return dirname(dirname(dirname(currentFile)));
}

export function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: string }).code === 'ENOENT',
  );
}

export function detectIndent(raw: string): number | string {
  for (const line of raw.split('\n')) {
    if (line.length === 0 || line.startsWith('{') || line.startsWith('}')) continue;
    if (line.startsWith('\t')) return '\t';
    if (line.startsWith(' ')) {
      const spaces = line.length - line.trimStart().length;
      if (spaces >= 2) return spaces;
    }
  }
  return 2;
}

// The host's settings stay in the user's home. Only Dollhouse owns these assets.
function hookAssetsDirectory(homeDir: string): string {
  return join(standaloneWebStateDir() ?? join(homeDir, '.dollhouse'), 'hooks');
}

export function getPermissionHookScriptPath(homeDir = homedir()): string {
  return join(hookAssetsDirectory(homeDir), 'pretooluse-dollhouse.sh');
}

export function getClaudeCompactCommand(homeDir: string): string {
  return hookScriptCommand(join(hookAssetsDirectory(homeDir), 'permission-compact.mjs'), 'direct');
}

export function getPermissionHookRunDir(homeDir = homedir()): string {
  return standaloneWebRunOverride() || process.env.DOLLHOUSE_RUN_DIR || join(homeDir, '.dollhouse', 'run');
}

export function getPermissionHookDiagnosticsPath(homeDir = homedir()): string {
  return getPermissionDiagnosticPath(getPermissionHookRunDir(homeDir));
}

export function normalizeHookHost(host: string): string {
  return resolveHookPlatformAlias(host.normalize('NFKC').trim().toLowerCase());
}

function isHookMarkerFilename(entry: string): boolean {
  return entry.startsWith('hook-installed-') && entry.endsWith('.json');
}

export function readHostSpecificHookStatus(homeDir: string, host: string): PermissionHookStatus {
  const normalized = normalizeHookHost(host);
  const status = readMarkerStatus(getPermissionHookMarkerPath(homeDir, normalized));
  if (status.installed || status.assetsPrepared || (normalized === 'custom' && status.scriptPath)) {
    return status;
  }
  if (normalized === 'claude-code') {
    return readMarkerStatus(getPermissionHookMarkerPath(homeDir));
  }
  return { installed: false };
}

export function collectHookMarkerPaths(homeDir: string): Set<string> {
  const markerPaths = new Set<string>([getPermissionHookMarkerPath(homeDir)]);
  const runDir = getPermissionHookRunDir(homeDir);
  try {
    for (const entry of readdirSync(runDir)) {
      if (isHookMarkerFilename(entry)) {
        markerPaths.add(join(runDir, entry));
      }
    }
  } catch {
    // No run dir yet — fall through to default false.
  }
  return markerPaths;
}

export async function collectHookMarkerPathsAsync(homeDir: string): Promise<Set<string>> {
  const markerPaths = new Set<string>([getPermissionHookMarkerPath(homeDir)]);
  const runDir = getPermissionHookRunDir(homeDir);
  try {
    for (const entry of await readdir(runDir)) {
      if (isHookMarkerFilename(entry)) {
        markerPaths.add(join(runDir, entry));
      }
    }
  } catch {
    // No run dir yet — fall through to default false.
  }
  return markerPaths;
}

export function summarizeMarkerStatuses(markerPaths: Iterable<string>): PermissionHookStatus {
  let fallback: PermissionHookStatus = { installed: false };
  for (const markerPath of markerPaths) {
    const status = readMarkerStatus(markerPath);
    if (status.installed) return status;
    if (!fallback.assetsPrepared && status.assetsPrepared) fallback = status;
  }
  return fallback;
}

export function getHookWrapperBasename(host: string): string | null {
  const normalizedHost = normalizeHookHost(host);
  return MANAGED_HOOK_WRAPPER_BASENAMES[normalizedHost as keyof typeof MANAGED_HOOK_WRAPPER_BASENAMES] ?? null;
}

export function getHookWrapperPath(host: string, homeDir = homedir()): string | null {
  const basename = getHookWrapperBasename(host);
  return basename ? join(hookAssetsDirectory(homeDir), basename) : null;
}

export function getHookSourcePath(host: string): string {
  const root = repoRootFromModule();
  const basename = getHookWrapperBasename(host);
  return basename ? join(root, 'scripts', basename) : join(root, 'scripts', 'pretooluse-dollhouse.sh');
}

export function supportsManagedHookAssets(host: string): boolean {
  const normalized = normalizeHookHost(host);
  return normalized === 'claude-code' || getHookWrapperBasename(normalized) !== null;
}

export function getPrimaryHookScriptPath(host: string, homeDir = homedir()): string {
  return getHookWrapperPath(host, homeDir) ?? getPermissionHookScriptPath(homeDir);
}

/** Keep remote registrations stable across explicit install and startup repair. */
export async function getInstalledHookCommand(host: string, homeDir: string, scriptPath: string): Promise<string> {
  const id = Object.keys(HOOK_PLATFORMS).find(key => HOOK_PLATFORMS[key] === normalizeHookHost(host));
  const profile = id ? await readHookProfile(getPermissionHookRunDir(homeDir), id) : null;
  return hookScriptCommand(scriptPath, profile?.mode === 'remote' ? 'quoted-bash' : 'bash');
}

export function quotedHookCommand(scriptPath: string): string {
  return hookScriptCommand(scriptPath, 'quoted-bash');
}

export function getGrokHookCommand(homeDir: string): string {
  return 'DOLLHOUSE_HOOK_PLATFORM=cursor DOLLHOUSE_HOOK_RESPONSE_FORMAT=claude ' +
    hookScriptCommand(getPermissionHookScriptPath(homeDir), 'quoted-bash');
}

export async function readLastPermissionHookDiagnostic(
  homeDir = homedir(),
): Promise<PermissionHookDiagnosticRecord | null> {
  return readLatestPermissionDiagnostic(getPermissionHookDiagnosticsPath(homeDir));
}

export function getManagedHookAssets(
  host: string,
  homeDir = homedir(),
  sourceScriptPath?: string,
): HookAssetDescriptor[] {
  const normalized = normalizeHookHost(host);
  const hooksDir = dirname(getPermissionHookScriptPath(homeDir));
  const assets: HookAssetDescriptor[] = [
    ...['permission-integrity.mjs', 'permission-integrity-claude.mjs', 'permission-integrity-signals.mjs'].map(file => ({
      kind: 'integrity-helper' as const,
      sourcePath: join(repoRootFromModule(), 'scripts', file),
      targetPath: join(hooksDir, file),
    })),
    {
      kind: 'port-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'permission-port-discovery.sh'),
      targetPath: join(hooksDir, 'permission-port-discovery.sh'),
    },
    {
      kind: 'config-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'permission-hook-config.sh'),
      targetPath: join(hooksDir, 'permission-hook-config.sh'),
    },
    {
      kind: 'input-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'permission-hook-input.jq'),
      targetPath: join(hooksDir, 'permission-hook-input.jq'),
    },
    {
      kind: 'response-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'permission-hook-response.jq'),
      targetPath: join(hooksDir, 'permission-hook-response.jq'),
    },
    {
      kind: 'diagnostics-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'permission-hook-diagnostics.mjs'),
      targetPath: join(hooksDir, 'permission-hook-diagnostics.mjs'),
    },
    {
      kind: 'lock-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'recoverable-file-write-lock.mjs'),
      targetPath: join(hooksDir, 'recoverable-file-write-lock.mjs'),
    },
    {
      kind: 'profile-helper',
      sourcePath: join(repoRootFromModule(), 'scripts', 'permission-hook-profile.mjs'),
      targetPath: join(hooksDir, 'permission-hook-profile.mjs'),
    },
    {
      kind: 'bridge',
      sourcePath: sourceScriptPath ?? join(repoRootFromModule(), 'scripts', 'pretooluse-dollhouse.sh'),
      targetPath: getPermissionHookScriptPath(homeDir),
    },
  ];

  if (normalized === 'claude-code') {
    for (const file of ['permission-hook-peer.mjs', 'permission-compact.mjs']) {
      assets.push({ kind: 'compact-helper', sourcePath: join(repoRootFromModule(), 'scripts', file), targetPath: join(hooksDir, file) });
    }
  }
  const wrapperTargetPath = getHookWrapperPath(normalized, homeDir);
  if (wrapperTargetPath) {
    assets.push({
      kind: 'wrapper',
      sourcePath: getHookSourcePath(normalized),
      targetPath: wrapperTargetPath,
    });
  }

  return assets;
}

async function readOptionalUtf8File(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function readInstalledAsset(targetPath: string): Promise<string | undefined> {
  try {
    const entry = await lstat(targetPath);
    if (entry.isSymbolicLink() || !entry.isFile()) return undefined;
    const file = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const state = await file.stat();
      if (!state.isFile() || (process.platform === 'win32' && (state.dev !== entry.dev || state.ino !== entry.ino))) {
        return undefined;
      }
      return await file.readFile('utf8');
    } finally { await file.close(); }
  } catch (error) {
    if (isMissingFileError(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return undefined;
    throw error;
  }
}

export async function auditHookAssets(
  host: string,
  homeDir = homedir(),
  sourceScriptPath?: string,
): Promise<HookAssetAuditResult> {
  const assets = getManagedHookAssets(host, homeDir, sourceScriptPath);
  const staleAssets: HookAssetDescriptor[] = [];
  let assetsPrepared = true;

  for (const asset of assets) {
    const sourceRaw = await readFile(asset.sourcePath, 'utf-8');
    const targetRaw = await readInstalledAsset(asset.targetPath);
    if (targetRaw === undefined) {
      assetsPrepared = false;
      staleAssets.push(asset);
      continue;
    }
    // The compact command runs directly via its shebang. Identical contents
    // are insufficient if a restore stripped the executable bit.
    const executable = asset.kind !== 'compact-helper' ||
      await access(asset.targetPath, constants.X_OK).then(() => true, () => false);
    if (!executable || targetRaw !== sourceRaw) {
      staleAssets.push(asset);
    }
  }

  return {
    assetsPrepared,
    assetsCurrent: staleAssets.length === 0,
    staleAssets,
  };
}

export function getPermissionHookMarkerPath(homeDir = homedir(), host?: string): string {
  if (!host) {
    return join(getPermissionHookRunDir(homeDir), 'hook-installed.json');
  }
  return join(getPermissionHookRunDir(homeDir), `hook-installed-${normalizeHookHost(host)}.json`);
}

export function getClaudeHookSettingsPath(homeDir = homedir()): string {
  return join(homeDir, '.claude', 'settings.json');
}

export function getVsCodeHookSettingsPath(homeDir = homedir()): string {
  return join(homeDir, '.copilot', 'hooks', 'dollhouse-permissions.json');
}

export function getVsCodeUserSettingsPath(homeDir = homedir()): string {
  const currentPlatform = platform();
  if (currentPlatform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'settings.json');
  }
  if (currentPlatform === 'win32') {
    const appData = process.env.APPDATA || join(homeDir, 'AppData', 'Roaming');
    return join(appData, 'Code', 'User', 'settings.json');
  }
  return join(homeDir, '.config', 'Code', 'User', 'settings.json');
}

export function getAntigravityHookSettingsPath(homeDir = homedir(), workspaceDir?: string): string {
  return workspaceDir ? join(workspaceDir, '.agents', 'hooks.json') : join(homeDir, '.gemini', 'config', 'hooks.json');
}

export function getGeminiHookSettingsPath(homeDir = homedir()): string {
  return join(homeDir, '.gemini', 'settings.json');
}

export function getCursorHookSettingsPath(homeDir = homedir()): string {
  return join(homeDir, '.cursor', 'hooks.json');
}

export function getGrokHomePath(homeDir: string): string {
  return join(homeDir, '.grok');
}

export function getGrokHookSettingsPath(homeDir: string): string {
  return join(getGrokHomePath(homeDir), 'hooks', 'dollhouse-gatekeeper.json');
}

export function hasGrokHome(homeDir: string): boolean {
  return existsSync(getGrokHomePath(homeDir));
}

export function getWindsurfHookSettingsPath(homeDir = homedir()): string {
  return join(homeDir, '.codeium', 'windsurf', 'hooks.json');
}

export function getWindsurfHookSettingsPaths(homeDir = homedir()): string[] {
  return [getWindsurfHookSettingsPath(homeDir), join(homeDir, '.windsurf', 'hooks.json'), join(homeDir, '.devin', 'hooks.json')];
}

export function getCodexHookSettingsPath(homeDir = homedir()): string {
  return join(homeDir, '.codex', 'hooks.json');
}

export function getCodexConfigPath(homeDir = homedir()): string {
  return join(homeDir, '.codex', 'config.toml');
}

function toPermissionHookStatus(raw: PermissionHookMarker): PermissionHookStatus {
  if (
    typeof raw.host !== 'string' ||
    typeof raw.scriptPath !== 'string'
  ) {
    return { installed: false };
  }

  const scriptReady = existsSync(raw.scriptPath);
  let settingsReady = !raw.settingsPath || existsSync(raw.settingsPath);
  if (raw.host === 'antigravity') {
    try {
      settingsReady = Boolean(raw.settingsPath && hasAntigravityHook(
        JSON.parse(readFileSync(raw.settingsPath, 'utf-8')),
        antigravityHookCommand(raw.scriptPath),
      ));
    } catch { settingsReady = false; }
  }
  const additionalPathsReady = !raw.additionalPaths || raw.additionalPaths.every((path) => existsSync(path));
  const assetsPrepared = (raw.assetsPrepared ?? raw.configured ?? true) && scriptReady;
  const configured = (raw.configured ?? true) && scriptReady && settingsReady && additionalPathsReady;

  return {
    installed: configured,
    configured,
    assetsPrepared,
    host: raw.host,
    scriptPath: raw.scriptPath,
    settingsPath: raw.settingsPath,
    additionalPaths: raw.additionalPaths,
  };
}

function readMarkerStatus(markerPath: string): PermissionHookStatus {
  try {
    const raw = readFileSync(markerPath, 'utf-8');
    return toPermissionHookStatus(JSON.parse(raw) as PermissionHookMarker);
  } catch (error) {
    if (!isMissingFileError(error)) {
      process.emitWarning('A Dollhouse permission hook marker could not be read.');
    }
    return { installed: false };
  }
}

export function normalizeHooksRoot(parsed: Record<string, unknown>): Record<string, unknown[]> {
  const hooksValue = parsed.hooks;
  if (!hooksValue || typeof hooksValue !== 'object' || Array.isArray(hooksValue)) {
    parsed.hooks = {};
  }
  return parsed.hooks as Record<string, unknown[]>;
}

export function ensureCommandHook(
  parsed: Record<string, unknown>,
  eventName: string,
  command: string,
  matcher: string,
  extraHookFields: Record<string, unknown> = {},
): { changed: boolean; parsed: Record<string, unknown> } {
  const hooksRoot = normalizeHooksRoot(parsed);
  const existingEntries: Array<Record<string, unknown>> = Array.isArray(hooksRoot[eventName])
    ? hooksRoot[eventName].filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
    : [];
  hooksRoot[eventName] = existingEntries;

  const commandExists = existingEntries.some((entry) => {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks as Array<Record<string, unknown>> : [];
    return hooks.some((hook) => hook?.type === 'command' && hook?.command === command);
  });
  if (commandExists) {
    return { changed: false, parsed };
  }

  const wildcardEntry = existingEntries.find((entry): entry is Record<string, unknown> =>
    (entry?.matcher === matcher || entry?.matcher === undefined) && Array.isArray(entry?.hooks),
  );

  if (wildcardEntry) {
    const hooks = wildcardEntry.hooks as Array<Record<string, unknown>>;
    hooks.push({
      type: 'command',
      command,
      ...extraHookFields,
    });
  } else {
    existingEntries.push({
      matcher,
      hooks: [
        {
          type: 'command',
          command,
          ...extraHookFields,
        },
      ],
    });
  }

  return { changed: true, parsed };
}

async function copyHookAsset(sourcePath: string, targetPath: string): Promise<void> {
  const directory = dirname(targetPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const contents = await readFile(sourcePath);
  // Set permissions on our own descriptor. Rename replaces even a symlink
  // without opening or changing the file it points to.
  const pending = join(directory, `.hook-asset-${randomUUID()}.pending`);
  const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await file.writeFile(contents);
      if (process.platform !== 'win32') await file.chmod(0o755);
    } finally { await file.close(); }
    await rename(pending, targetPath);
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
}

export async function readOptionalUtf8(filePath: string, fallback: string): Promise<string> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return fallback;
    }
    throw error;
  }
}

export async function writeBackupIfPresent(filePath: string, raw: string): Promise<string | undefined> {
  if (!existsSync(filePath)) {
    return undefined;
  }

  const backupPath = `${filePath}.dollhouse.bak`;
  await writeFile(backupPath, raw, 'utf-8');
  return backupPath;
}

export async function writeHookMarker(
  homeDir: string,
  marker: PermissionHookMarker,
): Promise<string> {
  const markerPath = getPermissionHookMarkerPath(homeDir, marker.host);
  await mkdir(dirname(markerPath), { recursive: true });
  await writeFile(markerPath, JSON.stringify({ ...marker, credentialProfileVersion: 1 }, null, 2) + '\n', 'utf-8');
  return markerPath;
}

export async function installHookAssetsForHost(
  client: string,
  homeDir: string,
  sourceScriptPath?: string,
): Promise<{ scriptPath: string }> {
  // Keep writes ordered and fail fast: no later asset may still be publishing
  // when an earlier copy fails and installation/repair returns to its caller.
  for (const asset of getManagedHookAssets(client, homeDir, sourceScriptPath)) {
    if (!statSync(asset.sourcePath).isFile()) {
      throw new Error(`Permission hook ${asset.kind} is not a file: ${asset.sourcePath}`);
    }
    await copyHookAsset(asset.sourcePath, asset.targetPath);
  }
  const platformId = Object.keys(HOOK_PLATFORMS).find(platform => HOOK_PLATFORMS[platform] === normalizeHookHost(client));
  if (platformId) {
    const runDir = getPermissionHookRunDir(homeDir);
    const markerPath = getPermissionHookMarkerPath(homeDir, normalizeHookHost(client));
    const markerRaw = await readOptionalUtf8File(markerPath) ?? (client === 'claude-code' ? await readOptionalUtf8File(getPermissionHookMarkerPath(homeDir)) : undefined);
    const marker = markerRaw ? JSON.parse(markerRaw) as PermissionHookMarker : undefined;
    if (marker?.credentialProfileVersion === 1 && !(await readHookProfile(runDir, platformId))) {
      throw new Error('Owner credential restoration is required; an issued binding cannot be replaced automatically');
    }
    await ensureHookProfile(runDir, platformId);
    if (marker && marker.credentialProfileVersion !== 1) await writeHookMarker(homeDir, marker);
  }
  return { scriptPath: getPrimaryHookScriptPath(client, homeDir) };
}

export async function auditHookCredential(host: string, homeDir: string): Promise<boolean> {
  const platformId = Object.keys(HOOK_PLATFORMS).find(platform => HOOK_PLATFORMS[platform] === normalizeHookHost(host));
  if (!platformId) return false;
  const profile = await readHookProfile(getPermissionHookRunDir(homeDir), platformId);
  return Boolean(profile && !profile.revoked);
}
