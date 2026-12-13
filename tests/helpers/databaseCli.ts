import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isolatedServerEnv } from './isolated-server-env.cjs';

type DatabaseScript = 'import-portfolio-to-database' | 'export-portfolio-from-database' | 'migrate-config-to-database';

export function runDatabaseCli(
  home: string, script: DatabaseScript, args: string[], environment: NodeJS.ProcessEnv = {},
) {
  // Run without Jest's NODE_ENV=test override so the actual store factories are exercised.
  const env = isolatedServerEnv(home, { NODE_ENV: 'development', ...environment });
  // Resolve tooling before switching cwd so dotenv cannot read a developer's .env.local.
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const entry = resolve('scripts', `${script}.ts`);
  return promisify(execFile)(process.execPath, ['--import', loader, entry, ...args], {
    env, cwd: home, timeout: 30_000, encoding: 'utf8',
  });
}
