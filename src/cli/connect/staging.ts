import { ConnectError } from './errors.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, chmod, mkdir, writeFile, readdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clientTarget, hookHost, mergeClientConfig, type ConnectClient } from './clients.js';
import { beneath, readLocalFile, type LocalFile } from './files.js';
import { getManagedHookAssets, getClaudeHookSettingsPath, getVsCodeHookSettingsPath, getVsCodeUserSettingsPath,
  getAntigravityHookSettingsPath, getGeminiHookSettingsPath, getCursorHookSettingsPath, getCodexHookSettingsPath,
  getCodexConfigPath, getWindsurfHookSettingsPaths } from '../../utils/permissionHookShared.js';
import { relative } from 'node:path';
import type { HookTargetProfile } from '../../../scripts/permission-hook-profile.mjs';

export interface PairedHook { platform: string; profile: HookTargetProfile }
function hookFiles(host: string, home: string): string[] {
  const settings: Record<string, string[]> = {
    'claude-code': [getClaudeHookSettingsPath(home)], vscode: [getVsCodeHookSettingsPath(home), getVsCodeUserSettingsPath(home)],
    cursor: [getCursorHookSettingsPath(home)], codex: [getCodexHookSettingsPath(home), getCodexConfigPath(home)],
    'gemini-cli': [getGeminiHookSettingsPath(home)], windsurf: getWindsurfHookSettingsPaths(home), antigravity: [getAntigravityHookSettingsPath(home)],
  };
  return [...(settings[host] ?? []), ...getManagedHookAssets(host, home).map(asset => asset.targetPath),
    join(home, '.dollhouse/run', `hook-config-${host}.json`), join(home, '.dollhouse/run', `hook-installed-${host}.json`)].map(path => relative(home, path));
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
  const selected = clients.map(client => clientTarget(client, endpoint).relative);
  const paths = new Set([...selected, ...(hooks.length ? clients.flatMap(client => hookFiles(hookHost(client), home)) : [])]);
  const originals = new Map((await Promise.all([...paths].map(path => readLocalFile(home, path)))).map(file => [file.relative, file]));
  const stage = await mkdtemp(join(tmpdir(), 'dollhouse-connect-'));
  await chmod(stage, 0o700);
  try {
    await stageInputs(stage, originals, clients, endpoint, name);
    if (hooks.length) await runStage(stage, hooks);
    return await collectStagedFiles(stage, home, paths, originals);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
async function stageInputs(stage: string, originals: Map<string, LocalFile>, clients: ConnectClient[], endpoint: string, name: string): Promise<void> {
  await finishWrites([...originals.values()].map(async file => {
    if (file.before === undefined) return;
    const path = beneath(stage, file.relative);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, file.before, { mode: 0o600 });
  }));
  await finishWrites(clients.map(async client => {
    const target = clientTarget(client, endpoint), file = originals.get(target.relative)!;
    const path = beneath(stage, target.relative);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, mergeClientConfig(file.before?.toString('utf8'), target, name), { mode: 0o600 });
  }));
}
async function finishWrites(jobs: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(jobs);
  if (results.some(result => result.status === 'rejected')) throw new ConnectError('Could not prepare client settings. No local settings changed.');
}
async function collectStagedFiles(stage: string, home: string, paths: Set<string>, originals: Map<string, LocalFile>): Promise<LocalFile[]> {
  const staged = await stagedPaths(stage), backups = new Map<string, string>();
  for (const path of staged) if (path.endsWith('.dollhouse.bak') && paths.has(path.slice(0, -'.dollhouse.bak'.length))) {
    backups.set(path, path.slice(0, -'.dollhouse.bak'.length) + '.dollhouse-connect-' + randomUUID() + '.bak');
  }
  return Promise.all(staged.map(async path => {
    const target = backups.get(path) ?? path;
    const original = originals.get(target) ?? await readLocalFile(home, target);
    if (backups.has(path) && original.before !== undefined) throw new ConnectError('Private backup name collision.');
    const content = await readFile(beneath(stage, path));
    if (original.before?.includes(stage)) throw new ConnectError('Staging path conflicts with an existing setting.');
    if (!backups.has(path) && !paths.has(path) && !path.startsWith(join('.dollhouse', 'run') + sep) && !path.startsWith(join('.dollhouse', 'hooks') + sep)) throw new ConnectError('Unexpected staged output.');
    const after = Buffer.from(relocateStagedContent(content.toString('utf8'), path, stage, home, backups));
    return { ...original, after, private: backups.has(path) || path.startsWith(join('.dollhouse', 'run')), executable: path.startsWith(join('.dollhouse', 'hooks')) };
  }));
}

function relocateStagedContent(raw: string, path: string, stage: string, home: string, backups: Map<string, string>): string {
  if (!path.endsWith('.json')) return raw;
  const replace = (value: unknown): unknown => {
    if (typeof value === 'string') {
      for (const [source, target] of backups) value = (value as string).replaceAll(join(stage, source), join(stage, target));
      const destination = (value as string).startsWith("bash '") ? home.replaceAll("'", String.raw`'\''`) : home;
      return (value as string).replaceAll(stage, destination);
    }
    if (Array.isArray(value)) return value.map(replace);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
    return value;
  };
  // Leave original JSONC configs alone unless the installer actually emitted a
  // staged path. Managed hook settings use the existing strict JSON convention.
  return raw.includes(stage) || raw.includes(JSON.stringify(stage).slice(1, -1)) ? JSON.stringify(replace(JSON.parse(raw)), null, 2) + '\n' : raw;
}
