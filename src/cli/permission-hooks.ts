#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { homedir, hostname } from 'node:os';
import { resolve } from 'node:path';
import { stdin, stderr, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { HOOK_PLATFORMS, validateHookInstallationId, validateHookProfile, validateRemoteHookEndpoint } from '../../scripts/permission-hook-profile.mjs';
import { authorizeHookDevice, DEFAULT_HOOK_ORIGIN, getSetupOrigin, HookCliError } from '../utils/hookCliDevice.js';
import { detectHookPlatforms, getHookCliStatus } from '../utils/hookCliStatus.js';
import { hookScriptCommand } from '../utils/hookScriptCommand.js';
import { HIGH_RISK_HOOK_PLATFORMS, HOOK_PLATFORM_LABELS, normalizeHookPlatform, type HookPlatform } from '../utils/hookPlatforms.js';
import { getPermissionHookRunDir } from '../utils/permissionHookShared.js';
import { installRemotePermissionHook } from '../utils/remotePermissionHooks.js';
import { uninstallClaudeCodePermissionHook } from '../utils/permissionHookInstallers.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import { runIntegrity } from './hookIntegrity.js';

const runFile = promisify(execFile);
const PLATFORM_COLUMN = 'AI coding tool'.padEnd(Math.max(...Object.values(HOOK_PLATFORM_LABELS).map(label => label.length)) + 2);
const USAGE = `Usage
  dollhouse-hooks setup [--endpoint HTTPS_ORIGIN] [--platform HOSTS] [--high-risk-only] [--no-open] [--device-label LABEL]
  dollhouse-hooks status
  dollhouse-hooks uninstall --platform claude-code
  dollhouse-hooks integrity (--check FILE | --recent [HOURS]) [--json]
  dollhouse-hooks install --platform HOST --endpoint HTTPS_URL --installation-id UUID [--high-risk-only]
  dollhouse-hooks --version (standalone @dollhousemcp/hooks package)

  Grok Build (Cursor) accepts --platform cursor, grok-build, or grok.
  Custom (Standard PreToolUse) requires --platform custom or generic.`;

const commandOptions = {
  setup: { text: ['--endpoint', '--platform', '--device-label'], flags: ['--high-risk-only', '--no-open'] },
  install: { text: ['--platform', '--endpoint', '--installation-id'], flags: ['--high-risk-only'] },
  status: { text: [], flags: [] },
};

function readOptions(args: string[]) {
  const head = args[0];
  const command = !head || head.startsWith('-') ? 'setup' : args.shift();
  if (command !== 'setup' && command !== 'install' && command !== 'status') throw new HookCliError(USAGE);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const allowed: { text: readonly string[]; flags: readonly string[] } = commandOptions[command];
  while (args.length) {
    const flag = args.shift()!;
    if (allowed.flags.includes(flag) && !flags.has(flag)) flags.add(flag);
    else if (allowed.text.includes(flag) && !values.has(flag)) {
      const value = args.shift();
      if (!value || value.startsWith('--')) throw new HookCliError(USAGE);
      values.set(flag, value);
    } else throw new HookCliError(USAGE);
  }
  return { command, values, flags };
}

async function checkDependencies() {
  const commands = ['bash', 'jq', 'curl'];
  const available = await Promise.allSettled(commands.map(command =>
    runFile(command, ['--version'], { timeout: 5_000, windowsHide: true })));
  const missing = commands.filter((_, i) => available[i].status === 'rejected');
  if (!missing.length) return;
  const tools = missing.join(' ');
  const hints: Record<string, string> = {
    darwin: 'brew install ' + tools,
    linux: 'sudo apt install ' + tools + ' (Debian/Ubuntu)',
    win32: 'install ' + tools + ' and add them to PATH before running setup',
  };
  throw new HookCliError(`Missing ${missing.join(', ')}. Run ${hints[process.platform] ?? 'your package manager to install ' + tools}.`);
}

function selectedPlatforms(raw: string): HookPlatform[] {
  const requested = raw.split(',').map(normalizeHookPlatform);
  if (requested.includes(null)) throw new HookCliError('Choose supported tool names with --platform, separated by commas.');
  return [...new Set(requested.filter(id => id !== null))];
}

async function pickPlatforms(detected: HookPlatform[]): Promise<HookPlatform[]> {
  const terminal = createInterface({ input: stdin, output: stderr });
  try {
    let selected = new Set(detected);
    for (;;) {
      detected.forEach((id, index) => stderr.write(`  ${index + 1}. [${selected.has(id) ? '✓' : ' '}] ${HOOK_PLATFORM_LABELS[id]}\n`));
      const answer = (await terminal.question('Press Enter to continue, or enter numbers to toggle (e.g. 1,3): ')).trim();
      if (!answer && selected.size) return detected.filter(id => selected.has(id));
      const indexes = answer.split(/[\s,]+/u).map(Number);
      if (!answer || indexes.some(i => !Number.isInteger(i) || i < 1 || i > detected.length)) {
        stderr.write('Select at least one tool using the numbers shown.\n');
        continue;
      }
      const next = new Set(selected);
      for (const i of new Set(indexes)) {
        const id = detected[i - 1];
        if (!next.delete(id)) next.add(id);
      }
      selected = next;
    }
  } finally { terminal.close(); }
}

async function choosePlatforms(raw: string | undefined, highRiskOnly: boolean) {
  if (raw) {
    const selected = selectedPlatforms(raw);
    if (highRiskOnly && selected.some(id => !HIGH_RISK_HOOK_PLATFORMS.has(id))) {
      throw new HookCliError('--high-risk-only supports Claude Code and VS Code. Select one of these tools or remove the flag.');
    }
    return selected;
  }
  const found = await detectHookPlatforms(homedir());
  const eligible = highRiskOnly ? found.filter(id => HIGH_RISK_HOOK_PLATFORMS.has(id)) : found;
  if (!eligible.length) throw new HookCliError('No supported tools were detected. Specify your tool with --platform (for example --platform claude-code).');
  return stdin.isTTY && stderr.isTTY ? pickPlatforms(eligible) : eligible;
}

function printCustomIntegration(scriptPath: string) {
  const command = hookScriptCommand(scriptPath, 'direct', resolve(getPermissionHookRunDir()));
  const input = '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pwd"}}';
  stdout.write(`\nInstalled wrapper  ${scriptPath}
PreToolUse command  ${command}
stdin   ${input}
stdout  {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":""}}
Run only on allow. Block on deny or error. On ask, require explicit approval.
Smoke test
printf '%s\\n' '${input}' | ${command}
`);
}

async function setup(values: Map<string, string>, flags: Set<string>) {
  const origin = getSetupOrigin(values.get('--endpoint') ?? DEFAULT_HOOK_ORIGIN);
  const deviceLabel = values.get('--device-label') ?? hostname();
  if (!deviceLabel.trim() || deviceLabel.length > 120 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(deviceLabel)) {
    throw new HookCliError('Use a device label with 1–120 visible characters.');
  }
  await checkDependencies();
  const highRiskOnly = flags.has('--high-risk-only');
  const platforms = await choosePlatforms(values.get('--platform'), highRiskOnly);
  const handoff = await authorizeHookDevice(origin, { platforms, deviceLabel, highRiskOnly }, !flags.has('--no-open'));
  stdout.write(PLATFORM_COLUMN + 'Installed\n');
  let failed = false;
  let customScript: string | undefined;
  // The installers share runtime assets. Finish each write before starting the next host.
  await visitSequentially(handoff.values(), async ({ platform, profile }) => {
    const result = await installRemotePermissionHook(HOOK_PLATFORMS[platform], profile, { highRiskOnly }).catch(() => null);
    const installed = result?.installed === true && result.configured;
    if (installed && platform === 'custom') customScript = result.scriptPath;
    stdout.write(HOOK_PLATFORM_LABELS[platform].padEnd(PLATFORM_COLUMN.length) + (installed ? '✓' : '✗') + '\n');
    failed ||= !installed;
  });
  if (customScript) printCustomIntegration(customScript);
  if (failed) {
    throw new HookCliError('Some hooks could not be installed. Check dollhouse-hooks status and your tool settings before retrying.');
  }
}

async function manualInstall(values: Map<string, string>, highRiskOnly: boolean) {
  const id = normalizeHookPlatform(values.get('--platform'));
  const endpoint = values.get('--endpoint');
  const installationId = values.get('--installation-id');
  if (!id || !endpoint || !installationId) throw new HookCliError(USAGE);
  // Validate every public field before asking for the credential.
  validateRemoteHookEndpoint(endpoint);
  validateHookInstallationId(installationId);
  if (highRiskOnly && !HIGH_RISK_HOOK_PLATFORMS.has(id)) throw new HookCliError('--high-risk-only supports Claude Code and VS Code.');
  if (!stdin.isTTY || !stderr.isTTY) throw new HookCliError('Manual installation requires an interactive terminal.');
  const hiddenOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: stdin, output: hiddenOutput, terminal: true });
  try {
    stderr.write('Hosted Hook Token (hidden; paste the one-time token from Console): ');
    const token = await terminal.question('', { signal: AbortSignal.timeout(60_000) });
    stderr.write('\n');
    const profile = validateHookProfile({ version: 1, mode: 'remote', endpoint, installationId, token });
    const installed = await installRemotePermissionHook(HOOK_PLATFORMS[id], profile, { highRiskOnly });
    if (!installed.configured) throw new HookCliError('The hook is disabled in your tool settings.');
    if (id === 'custom' && installed.scriptPath) printCustomIntegration(installed.scriptPath);
  } finally { terminal.close(); }
  stderr.write('Hosted hook profile and wrapper installed.\n');
}

async function status() {
  const rows = await getHookCliStatus(homedir());
  const width = Math.max(8, ...rows.map(row => row.endpoint.length)) + 2;
  stdout.write(PLATFORM_COLUMN + 'Mode    ' + 'Endpoint'.padEnd(width) + 'Installation ID                       Installed\n');
  for (const row of rows) {
    stdout.write(row.platform.padEnd(PLATFORM_COLUMN.length) + row.mode.padEnd(8) + row.endpoint.padEnd(width) +
      row.installationId.padEnd(38) + row.installed + '\n');
  }
}

try {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) stdout.write(USAGE + '\n');
  else if (args[0] === 'integrity') stdout.write(await runIntegrity(args.slice(1)));
  else if (args[0] === 'uninstall') {
    if (args.length !== 3 || args[1] !== '--platform' || normalizeHookPlatform(args[2]) !== 'claude_code') throw new HookCliError(USAGE);
    const { removed } = await uninstallClaudeCodePermissionHook();
    stdout.write(removed ? 'Removed Claude Code hook registrations.\n' : 'No managed Claude Code registrations found.\n');
  }
  else {
    const { command, values, flags } = readOptions(args);
    if (command === 'setup') await setup(values, flags);
    else if (command === 'status') await status();
    else await manualInstall(values, flags.has('--high-risk-only'));
  }
} catch (error_) {
  stderr.write((error_ instanceof HookCliError ? error_.message :
    'Hook setup did not complete. Check the endpoint and your tool settings before retrying.') + '\n');
  process.exitCode = 1;
}
