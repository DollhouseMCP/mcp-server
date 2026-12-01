#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stdin, stderr } from 'node:process';
import { parseArgs } from 'node:util';
import { validateHookProfile } from '../../scripts/permission-hook-profile.mjs';
import { installRemotePermissionHook } from '../utils/remotePermissionHooks.js';

try {
  const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
    platform: { type: 'string' }, endpoint: { type: 'string' }, 'installation-id': { type: 'string' }, 'high-risk-only': { type: 'boolean' },
  } });
  if (positionals.length !== 1 || positionals[0] !== 'install' || !values.platform || !values.endpoint || !values['installation-id']) {
    throw new Error('Usage: dollhouse-hooks install --platform HOST --endpoint HTTPS_URL --installation-id ID [--high-risk-only]');
  }
  // Validate the target before prompting; the credential never enters argv,
  // settings commands, environment variables, or shell history.
  validateHookProfile({ version: 1, mode: 'remote', endpoint: values.endpoint, installationId: values['installation-id'], token: 'validation-placeholder' });
  if (!stdin.isTTY || !stderr.isTTY) throw new Error('Interactive owner terminal required');
  const hiddenOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: stdin, output: hiddenOutput, terminal: true });
  try {
    stderr.write('Hosted Hook Token (hidden; paste the one-time token from Console): ');
    const token = await terminal.question('', { signal: AbortSignal.timeout(60000) });
    stderr.write('\n');
    const profile = validateHookProfile({ version: 1, mode: 'remote', endpoint: values.endpoint,
      installationId: values['installation-id'], token });
    await installRemotePermissionHook(values.platform, profile, { highRiskOnly: values['high-risk-only'] });
  } finally { terminal.close(); }
  stderr.write('Hosted hook profile and wrapper installed. Prior private profile retained. No server or daemon was started.\n');
} catch {
  stderr.write('Hosted hook setup refused or its result is unknown. Check the target, owner-private profile and existing hook settings before retrying. No credential is printed.\n');
  process.exitCode = 1;
}
