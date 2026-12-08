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
const entry = join(dist, 'cli.js');
writeFileSync(entry, "#!/usr/bin/env node\nimport './src/cli/permission-hooks.js';\n");
chmodSync(entry, 0o755);
