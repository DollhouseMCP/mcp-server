#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin, stderr } from 'node:process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { lstat } from 'node:fs/promises';
import { env } from '../config/env.js';
import { Writable } from 'node:stream';
import { ConsoleTokenStore } from '../web/console/consoleToken.js';
import { PermissionHookOwnerControl, type OwnerHookAction } from '../utils/permissionHookOwnerControl.js';

function actionFromArgs(args: string[]): OwnerHookAction {
  const [action, platform, value] = args;
  if (action === 'handoff' && args.length === 2 && /^\d{1,2}$/u.test(platform ?? '')) return { type: 'handoff', minutes: Number(platform) };
  if (action === 'resume' && args.length === 1) return { type: 'resume' };
  if (action === 'pin' && args.length === 3 && platform && value) return { type: 'pin', platform, sessionId: value };
  if (action === 'mode' && args.length === 3 && platform && (value === 'strict-single' || value === 'host-strictest-union')) return { type: 'mode', platform, mode: value };
  if ((action === 'revoke' || action === 'rotate') && platform && args.length === 2) return { type: action, platform };
  throw new Error('Usage: permission-hook-owner <handoff MINUTES|resume|pin PLATFORM SESSION|mode PLATFORM MODE|revoke PLATFORM|rotate PLATFORM>');
}

try {
  if (!stdin.isTTY || !stderr.isTTY) throw new Error('Owner hook control requires an interactive owner terminal');
  const action = actionFromArgs(process.argv.slice(2));
  const store = new ConsoleTokenStore(env.DOLLHOUSE_CONSOLE_TOKEN_FILE);
  const info = await lstat(store.getFilePath());
  if (!info.isFile() || info.nlink !== 1 || (typeof process.getuid === 'function' &&
      (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600))) throw new Error('Private enrolled owner authentication is required');
  await store.loadEnrolledOwner();
  const hiddenOutput = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const terminal = createInterface({ input: stdin, output: hiddenOutput, terminal: true });
  try {
    stderr.write('Owner authenticator or backup code (hidden): ');
    const code = await terminal.question('', { signal: AbortSignal.timeout(60000) });
    stderr.write('\n');
    await new PermissionHookOwnerControl(store, env.DOLLHOUSE_RUN_DIR || join(homedir(), '.dollhouse', 'run')).execute(action, code);
  } finally { terminal.close(); }
  stderr.write('Owner hook control completed. No server authority setting was changed.\n');
} catch {
  stderr.write('Owner hook control refused or its outcome is unknown. Inspect local state before retrying; use an interactive owner terminal and enrolled authentication.\n');
  process.exitCode = 1;
}
