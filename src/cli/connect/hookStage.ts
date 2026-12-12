import { visitSequentially } from '../../utils/visitSequentially.js';
/** Private staging subprocess: credentials arrive only on stdin, never argv/env. */
import { installRemotePermissionHook } from '../../utils/remotePermissionHooks.js';
import { validateHookProfile } from '../../../scripts/permission-hook-profile.mjs';
import { homedir } from 'node:os';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => { raw += chunk; if (raw.length > 131_072) process.exit(1); });
process.stdin.on('end', () => {
  void (async () => {
    const items: unknown = JSON.parse(raw);
    raw = '';
    if (!Array.isArray(items) || items.length > 7) throw new Error('Invalid stage input');
    await visitSequentially(items.values(), async item => {
      const result = await installRemotePermissionHook(item.platform, validateHookProfile(item.profile), { homeDir: homedir() });
      if (!result.installed) throw new Error('Hook stage refused');
    });
  })().catch(() => { process.stderr.write('Hook staging failed.\n'); process.exitCode = 1; });
});
