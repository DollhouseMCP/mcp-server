import { visitSequentially } from '../utils/visitSequentially.js';
import { ConnectError } from './connect/errors.js';
import { env } from '../config/env.js';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { connectOrigin, connectJson, readConnectResponse } from './connect/network.js';
import { connectLogin } from './connect/oauth.js';
import { CONNECT_CLIENTS, hookHost, type ConnectClient } from './connect/clients.js';
import { prepareLocalSetup, type PairedHook } from './connect/staging.js';
import { commitLocalFiles } from './connect/files.js';
import { HOOK_PLATFORMS, validateHookProfile } from '../../scripts/permission-hook-profile.mjs';

const HELP = `Usage: npx @dollhousemcp/mcp-server connect [options]
  --url <https-origin>  Hosted server (default https://mcp.dollhousemcp.com)
  --client <name>       Repeat or comma-separate: ${CONNECT_CLIENTS.join(', ')}
  --with-hooks          Consent to evaluation-only remote hooks (requires bash, curl, jq, Node)
  --name <name>         MCP connection name (default dollhouse-beta)
  --non-interactive     Require explicit clients; browser consent still required
  --dry-run             Show the plan without network access or file changes
  --help                Show this help
Client configurations contain URLs, not OAuth tokens. Complete your client's native
OAuth login on first connection. Hooks use separate private evaluation-only profiles.
`;
export interface ConnectOptions { origin: string; clients: ConnectClient[]; withHooks: boolean; name: string; dryRun: boolean; nonInteractive: boolean; help: boolean }
export function parseConnectOptions(args: string[]): ConnectOptions {
  const result: ConnectOptions = { origin: 'https://mcp.dollhousemcp.com', clients: [], withHooks: false, name: 'dollhouse-beta', dryRun: false, nonInteractive: false, help: false };
  const switches: Record<string, 'help' | 'withHooks' | 'dryRun' | 'nonInteractive'> = { '--help': 'help', '-h': 'help', '--with-hooks': 'withHooks', '--dry-run': 'dryRun', '--non-interactive': 'nonInteractive' };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (Object.hasOwn(switches, flag)) result[switches[flag]] = true;
    else {
      const value = args[++i];
      if (!['--url', '--client', '--name'].includes(flag) || !value || value.startsWith('--')) throw new ConnectError('Unknown or incomplete option. Use connect --help.');
      applyOption(result, flag, value);
    }
  }
  if (['__proto__', 'constructor', 'prototype'].includes(result.name) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(result.name)) throw new ConnectError('Use a simple connection name (letters, digits, hyphen, underscore).');
  return result;
}
function applyOption(result: ConnectOptions, flag: string, value: string): void {
  if (flag === '--url') result.origin = connectOrigin(value);
  if (flag === '--name') result.name = value;
  if (flag !== '--client') return;
  for (const name of value.split(',')) {
    if (!CONNECT_CLIENTS.includes(name as ConnectClient)) throw new ConnectError('Unknown client. Use connect --help for supported clients.');
    if (!result.clients.includes(name as ConnectClient)) result.clients.push(name as ConnectClient);
  }
}
export function openConnectBrowser(url: string): Promise<void> {
  // No shell interpolation. A validated OAuth URL is the sole nonconstant arg.
  let command = 'xdg-open', args = [url];
  if (process.platform === 'darwin') command = 'open';
  if (process.platform === 'win32') { command = 'rundll32.exe'; args = ['url.dll,FileProtocolHandler', url]; }
  return new Promise((accept, refuse) => execFile(command, args, { timeout: 10_000, windowsHide: true }, error => {
    if (error) refuse(new ConnectError('Could not open the browser. Run connect in a desktop session with a default browser.'));
    else accept();
  }));
}
interface ConnectDependencies { home?: string; fetch?: typeof fetch; openBrowser?: (url: string) => Promise<void>; output?: (message: string) => void }
/** Account login never writes an OAuth bearer into an AI client's settings or environment. */
export async function connectAccount(options: ConnectOptions, dependencies: ConnectDependencies = {}): Promise<void> {
  const home = dependencies.home ?? homedir(), output = dependencies.output ?? (message => process.stdout.write(message + '\n'));
  checkHookEnvironment(options, home);
  // Validate every client configuration before asking for account consent.
  await prepareLocalSetup(home, options.clients, options.origin + '/mcp', options.name, []);
  const login = await connectLogin({ origin: options.origin, withHooks: options.withHooks,
    fetch: dependencies.fetch, openBrowser: dependencies.openBrowser ?? openConnectBrowser });
  const fetchFn = dependencies.fetch ?? fetch, headers = { Authorization: 'Bearer ' + login.accessToken, 'Content-Type': 'application/json' };
  const hooks: PairedHook[] = [], issued: string[] = [];
  let stage = 'pairing', pendingPair = false;
  try {
    if (options.withHooks) await visitSequentially(new Set(options.clients.map(hookHost)).values(), async host => {
      const platform = Object.keys(HOOK_PLATFORMS).find(key => HOOK_PLATFORMS[key] === host)!;
      stage = 'pairing'; pendingPair = true;
      const paired = await connectJson(options.origin + '/hooks/v1/pair', { method: 'POST', headers, body: JSON.stringify({ hostPlatform: platform }) }, fetchFn);
      const credential = paired.credential as { id?: unknown } | undefined;
      if (typeof credential?.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(credential.id)) throw new ConnectError('The server returned an invalid pairing receipt.');
      issued.push(credential.id); pendingPair = false;
      const profile = pairedProfile(paired, options.origin);
      hooks.push({ platform: host, profile });
      stage = 'hook endpoint verification';
      await smokePairedHook(profile.endpoint, profile.token, fetchFn);
    });
    stage = 'local hook staging';
    const files = await prepareLocalSetup(home, options.clients, options.origin + '/mcp', options.name, hooks);
    stage = 'local file commit';
    await commitLocalFiles(home, files);
  } catch {
    const revoked = await revokeIssued(options.origin, issued, headers, fetchFn) && !pendingPair;
    throw new ConnectError(revoked ? `Setup failed during ${stage}; review client settings. Newly issued hook credentials were revoked. No OAuth tokens were saved.` : 'Setup failed. Revoke newly created installations in Console > Connect > Local Hooks before retrying.');
  }
  output('Connected configuration saved for: ' + options.clients.join(', ') + '. Complete native OAuth in each client on first connection.');
  if (hooks.length) output('Remote hooks installed with private evaluation-only profiles. Policy requires an active verified client session; manage or revoke installations in Console > Connect.');
}
function pairedProfile(paired: Record<string, unknown>, origin: string) {
  const credential = paired.credential as { id: string; installationId?: unknown; scope?: unknown };
  const profile = validateHookProfile(paired.profile);
  if (profile.mode !== 'remote' || profile.endpoint !== origin + '/hooks/v1/evaluate' || credential.scope !== 'permission:evaluate' ||
      profile.installationId !== credential.installationId || !profile.token.startsWith('dhk_' + credential.id + '.')) throw new ConnectError('The server returned an invalid hook profile.');
  return { ...profile, mode: 'remote' as const, endpoint: origin + '/hooks/v1/evaluate' };
}
async function revokeIssued(origin: string, ids: string[], headers: Record<string, string>, fetchFn: typeof fetch): Promise<boolean> {
  let revoked = true;
  await visitSequentially(ids.values(), async id => {
    try {
      const response = await fetchFn(origin + '/hooks/v1/pair/' + id, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      revoked = response.status === 204 && revoked;
    } catch { revoked = false; }
  });
  return revoked;
}
function checkHookEnvironment(options: ConnectOptions, home: string): void {
  if (options.withHooks && env.DOLLHOUSE_RUN_DIR && resolve(env.DOLLHOUSE_RUN_DIR) !== join(home, '.dollhouse/run')) {
    throw new ConnectError('Connect hook setup requires the standard private run directory; remove the custom DOLLHOUSE_RUN_DIR override for this command.');
  }
  if (options.withHooks) {
    for (const tool of ['bash', 'curl', 'jq']) {
      try { execFileSync(tool, ['--version'], { timeout: 5000, stdio: 'ignore', windowsHide: true }); }
      catch { throw new ConnectError('Connect hook setup requires bash, curl and jq on PATH. No settings changed.'); }
    }
  }
}
async function smokePairedHook(endpoint: string, token: string, fetchFn: typeof fetch): Promise<void> {
  const response = await fetchFn(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool_name: 'Read', input: { file_path: '.dollhouse-connect-check' } }), redirect: 'error', signal: AbortSignal.timeout(10_000) });
  // No connected MCP session is expected during first setup. This is a transport
  // check, never an allow decision or a claim that policy has been exercised.
  if (response.status === 503) {
    const body = await readConnectResponse(response);
    if (body.status === 'outage' && body.code === 'session_unavailable') return;
  }
  if (response.status === 200) {
    const body = await readConnectResponse(response);
    if (body._dollhouseHook && typeof body._dollhouseHook === 'object') return;
  }
  throw new ConnectError('The paired hook endpoint was unavailable.');
}
export async function runConnectCli(args: string[]): Promise<void> {
  try {
    const options = parseConnectOptions(args);
    if (options.help) { process.stdout.write(HELP); return; }
    if (!options.clients.length) {
      if (options.nonInteractive || !process.stdin.isTTY || !process.stdout.isTTY) throw new ConnectError('Select --client explicitly for non-interactive setup.');
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try { options.clients = parseConnectOptions(['--client', (await prompt.question('AI client (default claude-code): ')).trim() || 'claude-code']).clients; }
      finally { prompt.close(); }
    }
    if (options.dryRun) { process.stdout.write(`Plan: connect ${options.clients.join(', ')} to ${options.origin}/mcp${options.withHooks ? ' and install remote evaluation-only hooks' : ''}. No network or files changed.\n`); return; }
    await connectAccount(options);
  } catch (error) {
    // Only our fixed messages may be printed. Never print fetch, installer,
    // filesystem or server exceptions, which can contain credentials/paths.
    const known = error instanceof ConnectError;
    process.stderr.write((known ? (error as ConnectError).message : 'Connect failed. No credentials are printed; inspect client settings and Console installations before retrying.') + '\n');
    process.exitCode = 1;
  }
}
