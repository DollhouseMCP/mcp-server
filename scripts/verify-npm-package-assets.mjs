#!/usr/bin/env node

import { deepStrictEqual } from 'node:assert';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatTiming, probeInfo, withinPackedVersionLimit } from './ci/cli-info-probe.cjs';
import { DEFAULT_STARTER_ELEMENT_SPECS } from '../dist/web-console/signup/StarterElementSpecs.js';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = dirname(scriptDir);

const REQUIRED_PACKAGE_ENTRIES = [
  'dist/index.js',
  'dist/startupDependencies.js',
  'dist/cli/info.js',
  'dist/generated/version.js',
  'dist/cli/permission-hooks.js',
  'dist/cli/dollhouse-portfolio.js',
  'dist/web/public/setup.js',
  'dist/web/public/setup.css',
  'dist/web-console/ui/index.html',
  'dist/web-console/ui/app.js',
  'dist/web-console/ui/console.css',
  'dist/web-console/ui/dollhouse-logo.png',
  'dist/web-console/ui/fonts/manrope-xn7gYHE41ni1AdIRggOxSvfedN62Zw.woff2',
  'dist/web-console/ui/vendor/purify.min.js',
  'dist/seed-elements/memories',
  'data/HASHES.json',
  ...DEFAULT_STARTER_ELEMENT_SPECS.map(spec => spec.relativePath),
  'data/skills/portfolio-import-triage.md',
  'scripts/pretooluse-dollhouse.sh',
  'scripts/pretooluse-antigravity.sh',
  'scripts/pretooluse-custom.sh',
  'scripts/permission-port-discovery.sh',
  'scripts/permission-hook-config.sh',
  'scripts/permission-hook-input.jq',
  'scripts/permission-hook-response.jq',
  'scripts/permission-hook-profile.mjs',
  'scripts/permission-hook-peer.mjs',
  'scripts/permission-compact.mjs',
  'scripts/permission-integrity.mjs',
  'scripts/permission-integrity-claude.mjs',
  'scripts/permission-integrity-signals.mjs',
  'scripts/permission-hook-diagnostics.mjs',
  'scripts/recoverable-file-write-lock.mjs',
  'server.json',
  'LICENSE',
  'LICENSE-ADDITIONAL-TERMS.md',
  'src/vendor/gray-matter-LICENSE',
  'src/vendor/install-mcp-LICENSE',
  'oauth-helper.mjs',
  'oauth-state-coordinator.mjs',
  'oauth-state-coordinator.d.mts',
];

const CONSOLE_SOURCE_ROOT = join(projectRoot, 'src/web-console/ui');
const CONSOLE_PACKAGE_ROOT = 'dist/web-console/ui';

function run(command, args, cwd, env = process.env) {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listFiles(root, current = root) {
  return readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
    const path = join(current, entry.name);
    return entry.isDirectory() ? listFiles(root, path) : [relative(root, path)];
  });
}

function localAssetReferences(html) {
  const references = [];
  const attributePattern = /\b(?:href|src)=["']([^"']+)["']/gi;
  for (const match of html.matchAll(attributePattern)) {
    const value = match[1].split(/[?#]/, 1)[0];
    if (!value || value.startsWith('/') || value.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(value)) continue;
    references.push(value);
  }
  return references;
}

function escapesRoot(root, target) {
  const rel = relative(root, target);
  return rel === '..' || rel.startsWith(`..${sep}`);
}

function verifyConsoleAssets(packageRoot) {
  const packagedConsoleRoot = join(packageRoot, CONSOLE_PACKAGE_ROOT);
  const sourceFiles = listFiles(CONSOLE_SOURCE_ROOT).map(normalize);
  const missingSourceFiles = sourceFiles.filter(file => !existsSync(join(packagedConsoleRoot, file)));

  const indexPath = join(packagedConsoleRoot, 'index.html');
  const unresolvedReferences = existsSync(indexPath)
    ? localAssetReferences(readFileSync(indexPath, 'utf8')).filter(reference => {
      const target = resolve(packagedConsoleRoot, reference);
      return escapesRoot(packagedConsoleRoot, target) || !existsSync(target) || !statSync(target).isFile();
    })
    : ['index.html'];

  return { missingSourceFiles, unresolvedReferences };
}

// Measure the extracted entry point only. Installed commands are a separate release check.
function probeState(root) {
  return ['', ...readdirSync(root, { recursive: true }).sort()].map(path => {
    const { ino, size, mtimeNs, ctimeNs } = lstatSync(join(root, path), { bigint: true });
    return [path, ino, size, mtimeNs, ctimeNs];
  });
}

async function timePackedVersion(packageRoot, flag, version) {
  const root = mkdtempSync(join(tmpdir(), 'packed-cli-'));
  try {
    const home = join(root, 'home');
    const cwd = join(root, 'cwd');
    const temp = join(root, 'tmp');
    for (const dir of [home, cwd, temp]) mkdirSync(dir);
    const env = {
      HOME: home, USERPROFILE: home, DOLLHOUSE_HOME_DIR: home, DOLLHOUSE_RUN_DIR: join(root, 'run'),
      TMPDIR: temp, TMP: temp, TEMP: temp,
      XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_RUNTIME_DIR: temp,
    };
    const before = probeState(root);
    const packed = probeState(packageRoot);
    const entry = join(packageRoot, 'dist', 'index.js');
    const timing = await probeInfo(process.execPath, [entry, flag], cwd, env, `${version}\n`);
    console.log(`Packed dist/index.js ${flag} ${formatTiming(timing)}`);
    deepStrictEqual(probeState(root), before, 'CLI modified its disposable environment');
    deepStrictEqual(probeState(packageRoot), packed, 'CLI modified the extracted package');
    return timing;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function verifyPackedVersions(packageRoot) {
  if (process.env.CI !== 'true' || process.platform !== 'linux') {
    throw new Error('--ci-version-timing requires Linux CI');
  }
  const { version } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  if (typeof version !== 'string' || !version) throw new Error('Missing packed package version');
  const failures = [];
  for (const flag of ['--version', '-v']) {
    try {
      const timing = await timePackedVersion(packageRoot, flag, version);
      if (!withinPackedVersionLimit(timing)) {
        failures.push(`${flag} ${formatTiming(timing)} (both must be <500 ms)`);
      }
    } catch (error) {
      failures.push(`${flag} functional check: ${error.message}`);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

let packedFile = null;
let extractDir = null;
let npmCacheDir = null;

try {
  npmCacheDir = mkdtempSync(join(tmpdir(), 'dollhouse-npm-cache-'));
  const packOutput = run('npm', ['pack', '--json'], projectRoot, {
    ...process.env,
    npm_config_cache: npmCacheDir,
  });
  const [packResult] = JSON.parse(packOutput);
  packedFile = packResult?.filename;

  if (!packedFile) {
    throw new Error('npm pack did not return a package filename');
  }

  if (packResult.files.some(file => file.path.startsWith('dist/config/test-env.'))) {
    throw new Error('npm package includes the test-only environment helper');
  }

  extractDir = mkdtempSync(join(tmpdir(), 'dollhouse-package-check-'));
  run('tar', ['-xf', packedFile, '-C', extractDir], projectRoot);

  const packageRoot = join(extractDir, 'package');
  const missingEntries = REQUIRED_PACKAGE_ENTRIES.filter((entry) => !existsSync(join(packageRoot, entry)));
  const { missingSourceFiles, unresolvedReferences } = verifyConsoleAssets(packageRoot);

  if (missingEntries.length > 0 || missingSourceFiles.length > 0 || unresolvedReferences.length > 0) {
    console.error('❌ npm package is missing required runtime assets:');
    for (const entry of missingEntries) {
      console.error(`   - ${entry}`);
    }
    for (const entry of missingSourceFiles) {
      console.error(`   - ${CONSOLE_PACKAGE_ROOT}/${entry} (missing source asset)`);
    }
    for (const reference of unresolvedReferences) {
      console.error(`   - ${CONSOLE_PACKAGE_ROOT}/index.html -> ${reference} (unresolved reference)`);
    }
    process.exitCode = 1;
  } else {
    if (process.argv.includes('--ci-version-timing')) await verifyPackedVersions(packageRoot);
    console.log('✅ npm package contains all required runtime assets and the complete web-console UI.');
    for (const entry of REQUIRED_PACKAGE_ENTRIES) {
      console.log(`   - ${entry}`);
    }
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`❌ Failed to verify npm package contents: ${message}`);
  process.exitCode = 1;
} finally {
  if (packedFile) {
    rmSync(join(projectRoot, packedFile), { force: true });
  }
  if (extractDir) {
    rmSync(extractDir, { recursive: true, force: true });
  }
  if (npmCacheDir) {
    rmSync(npmCacheDir, { recursive: true, force: true });
  }
}
