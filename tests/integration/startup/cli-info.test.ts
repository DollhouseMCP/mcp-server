import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import { formatTiming, probeInfo } from '../../../scripts/ci/cli-info-probe.cjs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isolatedServerEnv } from '../../helpers/isolated-server-env.cjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const entry = join(repo, 'dist', 'index.js');
const execNode = promisify(execFile);
const timeout = 5_000;
const windows = process.platform === 'win32';
const names = ['mcp-server', 'dollhousemcp'];
const flags = ['--version', '-v', '-V', '--help', '-h'];
const configs = ['clean', 'invalid'];
const nodeDir = dirname(process.execPath);
const systemRoot = windows ? process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR : undefined;
if (windows && !systemRoot) throw new Error('CLI tests require SystemRoot, SYSTEMROOT or WINDIR on Windows');
const system32 = systemRoot ? join(systemRoot, 'System32') : '';
const usage = `Usage: mcp-server [options]
       mcp-server connect [options]

Run DollhouseMCP over stdio by default. Also available as dollhousemcp.

  -v, -V, --version         Print the version and exit
  -h, --help                Show this help and exit
  --http, --streamable-http Start the Streamable HTTP server
  --web                     Start the standalone web console
  --port=<number>           Set the HTTP or web console port
  --no-open                 Skip opening the web console in a browser
  connect --help            Show client connection options
`;

let prefix: string;
let version: string;
let root = '';
let cwd: string;
let env: NodeJS.ProcessEnv;
let initialState: Awaited<ReturnType<typeof state>>;

async function sandbox(base: string) {
  const home = join(base, 'home');
  const temp = join(base, 'tmp');
  await mkdir(home);
  await mkdir(temp);
  return isolatedServerEnv(home, {
    PATH: windows ? [nodeDir, system32].join(delimiter) : nodeDir,
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    ComSpec: windows ? join(system32, 'cmd.exe') : undefined,
    PATHEXT: windows ? '.COM;.EXE;.BAT;.CMD' : undefined,
    TMPDIR: temp, TMP: temp, TEMP: temp,
    DOLLHOUSE_RUN_DIR: join(base, 'run'),
  });
}

function bin(name: string) {
  return join(prefix, 'node_modules', '.bin', name);
}

async function findTool(candidates: string[], pattern: RegExp, label: string) {
  for (const path of candidates) {
    if (!isAbsolute(path)) continue;
    const file = await realpath(path).catch(() => undefined);
    if (file && pattern.test(file) && (await lstat(file)).isFile()) return file;
  }
  throw new Error(`CLI tests require ${label}`);
}

function findPowerShell() {
  const path = process.env.PATH ?? process.env.Path ?? '';
  const candidates = path.split(delimiter).map(dir => join(dir.replace(/^"|"$/gu, ''), 'pwsh.exe'));
  return findTool(candidates, /pwsh\.exe$/iu, 'PowerShell 7 or later for .ps1 shims (put pwsh.exe on PATH)');
}

function findNpm() {
  // Direct Jest can see a shell shim instead of a symlink alongside Node.
  const modules = windows ? nodeDir : join(nodeDir, '..', 'lib');
  return findTool([
    process.env.npm_execpath ?? '',
    join(modules, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, 'npm'),
  ], /npm-cli\.[cm]?js$/iu, 'npm-cli.js (try running via npm)');
}

beforeAll(async () => {
  prefix = await mkdtemp(join(tmpdir(), 'cli links-'));
  const pkg = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
  expect(pkg.name).toBe('@dollhousemcp/mcp-server');
  version = `${pkg.version}\n`;
  const staged = join(prefix, 'node_modules', pkg.name);
  // Only the early-exit graph. npm may chmod its copies, never the build.
  for (const file of ['dist/index.js', 'dist/cli/info.js', 'dist/generated/version.js']) {
    await mkdir(dirname(join(staged, file)), { recursive: true });
    await copyFile(join(repo, file), join(staged, file));
  }
  const mappings = Object.fromEntries(names.map(name => [name, pkg.bin[name]]));
  for (const name of names) expect(mappings[name]).toBe('dist/index.js');
  await writeFile(join(staged, 'package.json'), JSON.stringify({
    name: pkg.name, version: pkg.version, type: pkg.type, bin: mappings,
  }));
  await writeFile(join(prefix, 'package.json'), JSON.stringify({ private: true, dependencies: { [pkg.name]: pkg.version } }));

  const npm = await findNpm();
  await execNode(process.execPath, [
    npm, 'rebuild', '--prefix', prefix, '--bin-links', '--ignore-scripts', '--offline',
    '--no-audit', '--no-fund', '--no-update-notifier',
  ], { cwd: prefix, env: await sandbox(prefix), timeout: 15_000, killSignal: 'SIGKILL' });
  if (!windows) {
    for (const name of names) expect(await realpath(bin(name))).toBe(await realpath(join(staged, mappings[name])));
  }
});

afterAll(async () => {
  if (prefix) await rm(prefix, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dollhouse-cli-info-'));
  cwd = join(root, 'cwd');
  await mkdir(cwd);
  env = await sandbox(root);
  initialState = await state();
});

afterEach(async () => {
  const dir = root;
  root = '';
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

// Evaluating the server's environment schema must fail with this transport.
function invalidEnv(): NodeJS.ProcessEnv {
  return { ...env, DOLLHOUSE_TRANSPORT: 'invalid', DOLLHOUSE_DEBUG: 'true' };
}

// These controls intentionally load the full server graph, as in connect-cli.test.ts.
function runWithRuntime(args: string[], environment = env) {
  return execNode(process.execPath, args, { cwd, env: environment, timeout: 15_000, killSignal: 'SIGKILL' });
}

// Use fresh hosts so a failed require(esm) cannot affect the next module load.
async function requireStatus(file: string, binding: string) {
  const host = `
    const [file, binding] = process.argv.slice(3);
    try {
      const api = require(file);
      if (typeof api[binding] !== 'function') throw new Error('Missing export: ' + binding);
      console.log('loaded');
    } catch (error) {
      if (error.code !== 'ERR_REQUIRE_ASYNC_MODULE') throw error;
      console.log(error.code);
    }
  `;
  const result = await runWithRuntime(['--input-type=commonjs', '-e', host, '--', 'host.js', '--version', file, binding]);
  expect(result.stdout).toMatch(/^(?:loaded|ERR_REQUIRE_ASYNC_MODULE)\n$/u);
  return result.stdout.trim();
}

async function runInfo(command: string, args: string[], environment: NodeJS.ProcessEnv, expected: string) {
  // Only packed Linux CI requires both exit and pipe closure under 500 ms for --version and -v.
  const timing = await probeInfo(command, args, cwd, environment, expected);
  console.info(`${expect.getState().currentTestName}: ${formatTiming(timing)}`);
}

// Directory metadata can also reveal short-lived writes. The run path must stay absent.
async function state(dirs = [root, cwd, join(root, 'home'), join(root, 'tmp')]) {
  const snapshot = [];
  for (const dir of dirs) {
    const { ino, mode, mtimeNs, ctimeNs } = await lstat(dir, { bigint: true });
    snapshot.push({ dir, ino, mode, mtimeNs, ctimeNs, entries: (await readdir(dir)).sort() });
  }
  return snapshot;
}

async function runPowerShell(pwsh: string, target: string, flag: string, environment: NodeJS.ProcessEnv, expected: string) {
  // Pass the shim path and the flag as literal values, including spaces and leading dashes.
  const script = `
    if ($PSVersionTable.PSVersion.Major -lt 7) { throw "Use PowerShell 7 or later for .ps1 shims" }
    $ErrorActionPreference = 'Stop'
    try { & $env:CLI_SHIM $env:CLI_FLAG; exit $LASTEXITCODE }
    catch [System.Management.Automation.PSSecurityException] {
      throw "PowerShell policy denied $env:CLI_SHIM. Use a runner authorized to execute npm .ps1 shims. $_"
    }
  `;
  await runInfo(pwsh, ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...environment, CLI_SHIM: bin(target), CLI_FLAG: flag,
    POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off',
  }, expected);

  // PowerShell can populate AppData and temp. Keep the strict root (including
  // absent run/) and cwd checks, and inspect cache locations for product state.
  expect(await state([root, cwd])).toEqual(initialState.slice(0, 2));
  for (const dir of ['home', 'tmp']) {
    const paths = await readdir(join(root, dir), { recursive: true });
    expect(paths.filter(path => /dollhouse/iu.test(path))).toEqual([]);
  }
}

describe('CLI information flags (#3619)', () => {
  for (const target of ['node', ...names]) {
    for (const config of configs) {
      it.each(flags)(`${target} %s (${config})`, async flag => {
        const environment = config === 'clean' ? env : invalidEnv();
        const expected = flag === '--help' || flag === '-h' ? usage : version;
        if (target === 'node') {
          await runInfo(process.execPath, [entry, flag], environment, expected);
        } else if (windows) {
          // /s strips the outer quotes. Keep the absolute shim path quoted, including spaces.
          await runInfo(environment.ComSpec!, ['/d', '/v:off', '/s', '/c', `""%CLI_SHIM%" ${flag}"`],
            { ...environment, CLI_SHIM: bin(`${target}.cmd`) }, expected);
        } else {
          await runInfo(bin(target), [flag], environment, expected);
        }
        expect(await state()).toEqual(initialState);
      });
    }
  }

  it('resolves a linked package with --preserve-symlinks-main', async () => {
    const link = join(root, 'linked-package');
    await symlink(repo, link, 'junction');
    const linkedState = await state();
    await runInfo(process.execPath, ['--preserve-symlinks-main', join(link, 'dist', 'index.js'), '--version'],
      invalidEnv(), version);
    expect(await state()).toEqual(linkedState);
  });

  it('dispatches connect --help to the connect CLI', async () => {
    const result = await runWithRuntime([entry, 'connect', '--help']);
    expect(result.stdout).toMatch(/^Usage: .*mcp-server connect \[options\]/u);
  });

  it('ignores --version in the importing host argv', async () => {
    const host = `
      import assert from 'node:assert/strict';
      const entry = ${JSON.stringify(pathToFileURL(entry).href)};
      const api = await import(entry);
      assert.equal(typeof api.DollhouseMCPServer, 'function');
      assert.equal(api.isHttpModeActive(), false);
      assert.equal(api.lifecycleService, (await import(entry)).lifecycleService);
      console.log('imported');
    `;
    const result = await runWithRuntime(['--input-type=module', '-e', host, '--', 'host.js', '--version']);
    expect(result.stdout).toBe('imported\n');
    expect(await state()).toEqual(initialState);
  });

  it('keeps package require(esm) at least as capable as the original static Container import', async () => {
    // The original Container graph includes hook scripts with guarded top-level await.
    // Once it becomes synchronous, require(package) must also return the class immediately.
    const status = await requireStatus(repo, 'DollhouseMCPServer');
    if (status === 'ERR_REQUIRE_ASYNC_MODULE') {
      expect(await requireStatus(join(repo, 'dist', 'di', 'Container.js'), 'DollhouseContainer')).toBe(status);
      console.info('Synchronous loading unavailable in both Container and package (ERR_REQUIRE_ASYNC_MODULE)');
    }
    expect(await state()).toEqual(initialState);
  }, 35_000);

  it.each([['--', '--version'], ['unknown', '--help']])('passes %s %s to startup', async (...args) => {
    await expect(runWithRuntime([entry, ...args], invalidEnv())).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('DOLLHOUSE_TRANSPORT'),
      stdout: expect.not.stringMatching(/^Usage:|^\d+\.\d+\.\d+/mu),
    });
  });

  it('exits cleanly when the reader has already closed stdout', async () => {
    // Hold entry evaluation until the parent has closed the read end on either OS.
    const gate = 'await new Promise(resolve => process.stdin.once("data", resolve)); process.stdin.pause();';
    const result = execNode(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(gate)}`, entry, '--help'], {
      cwd, env: invalidEnv(), timeout, killSignal: 'SIGKILL',
    });
    const { stdout, stdin } = result.child;
    stdout!.once('close', () => stdin!.write('go'));
    stdout!.destroy();
    expect((await result).stderr).toBe('');
    expect(await state()).toEqual(initialState);
  });

  // Keep these required on Windows. Only this group depends on pwsh and script policy.
  if (windows) describe('PowerShell npm shims', () => {
    let pwsh: string;
    beforeAll(async () => { pwsh = await findPowerShell(); });
    for (const name of names) {
      for (const config of configs) {
        it.each(flags)(`${name}.ps1 %s (${config})`, async flag => {
          const environment = config === 'clean' ? env : invalidEnv();
          const expected = flag === '--help' || flag === '-h' ? usage : version;
          await runPowerShell(pwsh, `${name}.ps1`, flag, environment, expected);
        });
      }
    }
  });
});
