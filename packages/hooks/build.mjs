import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const workspace = dirname(fileURLToPath(import.meta.url));
const root = join(workspace, '../..');
const dist = join(workspace, 'dist');
rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(workspace, 'tsconfig.json')], { stdio: 'inherit' });

const scripts = join(dist, 'scripts');
mkdirSync(scripts, { recursive: true });
const source = join(root, 'scripts');
const runtimeScript = /^(?:pretooluse-.*\.sh|permission-.*\.(?:sh|jq|mjs)|recoverable-file-write-lock\.mjs)$/u;
for (const asset of readdirSync(source).filter(name => runtimeScript.test(name))) {
  copyFileSync(join(source, asset), join(scripts, asset));
}
copyFileSync(join(root, 'LICENSE'), join(workspace, 'LICENSE'));
copyFileSync(join(root, 'LICENSE-ADDITIONAL-TERMS.md'), join(workspace, 'LICENSE-ADDITIONAL-TERMS.md'));
const entry = join(dist, 'cli.js');
writeFileSync(entry, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runCompanion, usage } from './packages/hooks/companion.js';
import { HookCliError } from './src/utils/hookCliDevice.js';

const args = process.argv.slice(2);
const help = args.includes('--help') || args.includes('-h');
if (process.argv.length === 3 && process.argv[2] === '--version') {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(version);
} else if (args[0] === 'companion') {
  try {
    console.log(help ? usage : await runCompanion(args.slice(1)));
  } catch (error) {
    console.error(error instanceof HookCliError ? error.message : 'Companion command failed. Check your Console session.');
    process.exitCode = 1;
  }
} else {
  await import('./src/cli/permission-hooks.js');
  if (help) console.log(usage);
}
`);
chmodSync(entry, 0o755);
