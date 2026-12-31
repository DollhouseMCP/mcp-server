import { ConnectError } from './errors.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, chmod, mkdir, writeFile, readdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, relative, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyEdits, visit, type Edit, type JSONPath } from 'jsonc-parser';
import { antigravityHookCommand } from '../../utils/antigravityHooks.js';
import { clientTarget, hookHost, mergeClientConfig, type ClientTarget, type ConnectClient } from './clients.js';
import { beneath, readLocalFile, type LocalFile } from './files.js';
import { getPrimaryHookScriptPath, quotedHookCommand, getManagedHookAssets, getClaudeCompactCommand,
  getClaudeHookSettingsPath, getVsCodeHookSettingsPath, getVsCodeUserSettingsPath,
  getAntigravityHookSettingsPath, getGeminiHookSettingsPath, getCursorHookSettingsPath, getCodexHookSettingsPath,
  getCodexConfigPath, getWindsurfHookSettingsPaths } from '../../utils/permissionHookShared.js';
import type { HookTargetProfile } from '../../../scripts/permission-hook-profile.mjs';

export interface PairedHook { platform: string; profile: HookTargetProfile }
function hookSettings(host: string, home: string): string[] {
  const settings: Record<string, string[]> = {
    'claude-code': [getClaudeHookSettingsPath(home)], vscode: [getVsCodeHookSettingsPath(home)],
    cursor: [getCursorHookSettingsPath(home)], codex: [getCodexHookSettingsPath(home)],
    'gemini-cli': [getGeminiHookSettingsPath(home)], windsurf: getWindsurfHookSettingsPaths(home), antigravity: [getAntigravityHookSettingsPath(home)],
  };
  return (settings[host] ?? []).map(path => relative(home, path));
}
function hookFiles(host: string, home: string): string[] {
  const extra: string[] = [];
  if (host === 'vscode') extra.push(getVsCodeUserSettingsPath(home));
  if (host === 'codex') extra.push(getCodexConfigPath(home));
  return [...extra, ...getManagedHookAssets(host, home).map(asset => asset.targetPath),
    join(home, '.dollhouse/run', `hook-config-${host}.json`), join(home, '.dollhouse/run', `hook-installed-${host}.json`)].map(path => relative(home, path));
}
function isPermissionCommand(path: JSONPath, host: string, event = host === 'gemini-cli' ? 'BeforeTool' : 'PreToolUse'): boolean {
  const root = host === 'antigravity' ? 'dollhouse-gatekeeper' : 'hooks';
  if (path[0] !== root || path.at(-1) !== 'command' || typeof path[2] !== 'number') return false;
  if (host === 'cursor') return path.length === 4 && path[1] === 'preToolUse';
  if (host === 'windsurf') return path.length === 4 && (path[1] === 'pre_run_command' || path[1] === 'pre_mcp_tool_use');
  return path.length === 6 && path[1] === event && path[3] === 'hooks' && typeof path[4] === 'number';
}

// Installers deduplicate by exact command. Translate only this host's literal
// registrations, preserving matchers, user commands and unrelated text.
function rebaseHookCommands(raw: string, host: string, from: string, to: string): string {
  const script = getPrimaryHookScriptPath(host, from);
  const quote = host === 'antigravity' ? antigravityHookCommand : quotedHookCommand;
  const managed = new Set([script, 'bash ' + script, quote(script)]);
  const content = JSON.stringify(quote(getPrimaryHookScriptPath(host, to)));
  // SessionStart invokes the script directly. Rebuild the quoted command before substituting raw paths.
  const compact = host === 'claude-code' ? getClaudeCompactCommand(from) : undefined;
  const edits: Edit[] = [];
  visit(raw, {
    onLiteralValue(value, offset, length, _line, _column, location) {
      if (managed.has(value) && isPermissionCommand(location(), host)) edits.push({ offset, length, content });
      if (compact && value === compact && isPermissionCommand(location(), host, 'SessionStart')) {
        edits.push({ offset, length, content: JSON.stringify(getClaudeCompactCommand(to)) });
      }
    },
  });
  return applyEdits(raw, edits);
}
function runStage(stage: string, hooks: PairedHook[]): Promise<void> {
  return new Promise((resolve, reject) => {
    // Only these values enter the child's environment. In particular no auth,
    // session, real run-dir, or tool environment is inherited.
    const child = spawn(process.execPath, [fileURLToPath(new URL('./hookStage.js', import.meta.url))], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: stage, USERPROFILE: stage,
        APPDATA: join(stage, 'AppData/Roaming'), DOLLHOUSE_RUN_DIR: join(stage, '.dollhouse/run') }, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.once('error', () => { clearTimeout(timer); reject(new ConnectError('Could not start hook staging.')); });
    child.once('exit', code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new ConnectError('Hook staging failed. No local settings changed.')); });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(hooks));
  });
}
async function stagedPaths(stage: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(prefix ? beneath(stage, prefix) : stage, { withFileTypes: true });
  return (await Promise.all(entries.map(async entry => {
    const name = join(prefix, entry.name);
    if (entry.isDirectory()) return stagedPaths(stage, name);
    if (entry.isFile()) return [name];
    throw new ConnectError('The staged installer produced an unsupported file.');
  }))).flat();
}
/** Existing installers run against a disposable HOME; only complete results are committed. */
export async function prepareLocalSetup(rawHome: string, clients: ConnectClient[], endpoint: string, name: string, hooks: PairedHook[]): Promise<LocalFile[]> {
  const home = await realpath(rawHome);
  const targets = new Map(clients.map(client => clientTarget(client, endpoint)).map(target => [target.relative, target]));
  const hosts = hooks.length ? [...new Set(clients.map(hookHost))] : [];
  const settings = new Map(hosts.flatMap(host => hookSettings(host, home).map(path => [path, host] as const)));
  const paths = new Set([...targets.keys(), ...settings.keys(), ...hosts.flatMap(host => hookFiles(host, home))]);
  const originals = new Map((await Promise.all([...paths].map(path => readLocalFile(home, path)))).map(file => [file.relative, file]));
  const stage = await mkdtemp(join(tmpdir(), 'dollhouse-connect-'));
  await chmod(stage, 0o700);
  try {
    await stageInputs(stage, home, originals, targets, settings, name);
    if (hooks.length) await runStage(stage, hooks);
    return await collectStagedFiles(stage, home, originals, settings);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
async function stageInputs(stage: string, home: string, originals: Map<string, LocalFile>,
  targets: Map<string, ClientTarget>, settings: Map<string, string>, name: string): Promise<void> {
  await finishWrites([...originals.values()].map(async file => {
    const target = targets.get(file.relative), host = settings.get(file.relative);
    let content = target ? mergeClientConfig(file.before?.toString('utf8'), target, name) : file.before;
    if (content === undefined) return;
    // Gemini keeps MCP and hook settings in the same file. Rebase after merging.
    if (host) content = rebaseHookCommands(content.toString(), host, home, stage);
    const path = beneath(stage, file.relative);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, content, { mode: 0o600 });
  }));
}
async function finishWrites(jobs: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(jobs);
  if (results.some(result => result.status === 'rejected')) throw new ConnectError('Could not prepare client settings. No local settings changed.');
}
async function collectStagedFiles(stage: string, home: string, originals: Map<string, LocalFile>, settings: Map<string, string>): Promise<LocalFile[]> {
  const staged = await stagedPaths(stage), backups = new Map<string, string>();
  for (const path of staged) if (path.endsWith('.dollhouse.bak') && originals.has(path.slice(0, -'.dollhouse.bak'.length))) {
    backups.set(path, path.slice(0, -'.dollhouse.bak'.length) + '.dollhouse-connect-' + randomUUID() + '.bak');
  }
  return Promise.all(staged.map(async path => {
    const target = backups.get(path) ?? path;
    const original = originals.get(target) ?? await readLocalFile(home, target);
    if (backups.has(path) && original.before !== undefined) throw new ConnectError('Private backup name collision.');
    const host = settings.get(path);
    const raw = await readFile(beneath(stage, path), 'utf8');
    const content = host ? rebaseHookCommands(raw, host, stage, home) : raw;
    if (original.before?.includes(stage)) throw new ConnectError('Staging path conflicts with an existing setting.');
    if (!backups.has(path) && !originals.has(path) && !path.startsWith(join('.dollhouse', 'run') + sep) && !path.startsWith(join('.dollhouse', 'hooks') + sep)) throw new ConnectError('Unexpected staged output.');
    // A partial registration may have been translated before a backup was made.
    const backup = backups.has(path) ? originals.get(path.slice(0, -'.dollhouse.bak'.length))?.before : undefined;
    const after = backup ?? Buffer.from(relocateStagedContent(content, path, stage, home, backups));
    return { ...original, after, private: backups.has(path) || path.startsWith(join('.dollhouse', 'run')), executable: path.startsWith(join('.dollhouse', 'hooks')) };
  }));
}

function relocateStagedContent(raw: string, path: string, stage: string, home: string, backups: Map<string, string>): string {
  if (!path.endsWith('.json')) return raw;
  const replace = (value: unknown): unknown => {
    if (typeof value === 'string') {
      for (const [source, target] of backups) value = (value as string).replaceAll(join(stage, source), join(stage, target));
      return (value as string).replaceAll(stage, () => home);
    }
    if (Array.isArray(value)) return value.map(replace);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
    return value;
  };
  // Leave original JSONC configs alone unless the installer actually emitted a
  // staged path. Managed hook settings use the existing strict JSON convention.
  return raw.includes(stage) || raw.includes(JSON.stringify(stage).slice(1, -1)) ? JSON.stringify(replace(JSON.parse(raw)), null, 2) + '\n' : raw;
}
