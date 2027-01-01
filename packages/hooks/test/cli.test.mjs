import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath, URL } from 'node:url';
import { detectHookPlatforms } from '../dist/src/utils/hookCliStatus.js';
import { installPermissionHook } from '../dist/src/utils/permissionHookInstallers.js';
import { claimCompactRecovery, HOOK_PLATFORMS, hookProfilePath } from '../dist/scripts/permission-hook-profile.mjs';
import { withRecoverableFileWriteLock } from '../dist/scripts/recoverable-file-write-lock.mjs';

const runFile = promisify(execFile);
const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const devices = Object.keys(HOOK_PLATFORMS).filter(id => id !== 'custom');

async function privateHome(t) {
  const home = await mkdtemp(join(tmpdir(), "dollhouse hooks owner's "));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, run: join(home, '.dollhouse', 'run') };
}

function cli(home, run, args, overrides = {}) {
  return runFile(process.env.HOOK_CLI_TEST_NODE ?? process.execPath, [entry, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, DOLLHOUSE_RUN_DIR: run, ...overrides },
    timeout: 15_000,
  });
}

async function deviceServer(t, home, reply, { verifyUrl, evaluate } = {}) {
  const cert = join(home, 'fixture.pem');
  const key = join(home, 'fixture.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const deviceCode = randomBytes(32).toString('base64url');
  const userCode = 'ABCD-2345';
  const requests = [];
  let origin;
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: req.url, body, headers: req.headers });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/hooks/device/start') {
        res.writeHead(201).end(JSON.stringify({ deviceCode, userCode,
          verificationUrl: verifyUrl ?? origin + '/ui?hook_device=' + userCode, expiresIn: 60, interval: 1 }));
      } else {
        const response = req.url === '/hooks/v1/evaluate' ? evaluate() : reply(origin);
        res.writeHead(response.status).end(JSON.stringify(response.body));
      }
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  origin = 'https://127.0.0.1:' + server.address().port;
  return { origin, deviceCode, requests, env: { NODE_EXTRA_CA_CERTS: cert } };
}

function approval(platforms, endpoint) {
  return { status: 'approved', installations: platforms.map(platform => ({
    platform, token: 'dhk_' + randomUUID() + '.' + randomBytes(32).toString('base64url'), installationId: randomUUID(),
    endpoint, highRiskOnly: false, expiresAt: new Date(Date.now() + 86400000).toISOString(),
  })) };
}

test('advertises --version and prints the package version', async t => {
  const { home, run } = await privateHome(t);
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const help = await cli(home, run, ['--help']);
  assert.match(help.stdout, /^ {2}dollhouse-hooks --version\b/mu);
  const result = await cli(home, run, ['--version']);
  assert.equal(result.stdout, version + '\n');
  assert.equal(result.stderr, '');
});

test('detects all seven tools from their on-disk locations', async t => {
  const { home } = await privateHome(t);
  assert.deepEqual(await detectHookPlatforms(home), []);
  await Promise.all(['.claude', '.codex', '.cursor', '.copilot', '.codeium/windsurf', '.gemini/antigravity']
    .map(path => mkdir(join(home, path), { recursive: true })));
  assert.deepEqual((await detectHookPlatforms(home)).sort(), [...devices].sort());
});

test('installs the compact runtime and removes only managed Claude registrations', async t => {
  const { home, run } = await privateHome(t);
  const settingsPath = join(home, '.claude', 'settings.json');
  await mkdir(join(home, '.claude'));
  const original = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] } };
  await writeFile(settingsPath, JSON.stringify(original));
  await installPermissionHook('claude-code', { homeDir: home });
  const installed = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(installed.hooks.SessionStart[1].matcher, 'compact');
  assert.match((await cli(home, run, ['status'])).stdout, /Claude Code.*✓/u);
  const runtime = join(home, '.dollhouse', 'hooks', 'permission-compact.mjs');
  await writeFile(runtime, '// stale compact runtime');
  assert.match((await cli(home, run, ['status'])).stdout, /Claude Code.*✗/u);
  await installPermissionHook('claude-code', { homeDir: home });
  assert.match((await cli(home, run, ['status'])).stdout, /Claude Code.*✓/u);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), installed);
  const remove = ['uninstall', '--platform', 'claude-code'];
  assert.match((await cli(home, run, remove)).stdout, /Removed/u);
  assert.match((await cli(home, run, remove)).stdout, /No managed/u);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), original);
});

test('suppresses an already committed compact delivery while another writer holds the lock', async t => {
  const { run } = await privateHome(t);
  await mkdir(run, { recursive: true, mode: 0o700 });
  const session = randomBytes(32).toString('hex');
  const revision = randomBytes(32).toString('hex');
  const claim = () => claimCompactRecovery(run, session, 'boundary', revision);
  assert.equal(await claim(), true);
  await withRecoverableFileWriteLock(join(run, `compact-${session}.json.lock`), async () => {
    assert.equal(await claim(), false);
  });
});

async function checkpointPrototype(checkpoint) {
  const handle = await open(checkpoint);
  try { return Object.getPrototypeOf(handle); }
  finally { await handle.close(); }
}

test('rechecks a checkpoint replaced between opening it and inspecting its descriptor', async t => {
  const { run } = await privateHome(t);
  await mkdir(run, { recursive: true, mode: 0o700 });
  const session = randomBytes(32).toString('hex');
  const revision = randomBytes(32).toString('hex');
  const claim = boundary => claimCompactRecovery(run, session, boundary, revision);
  assert.equal(await claim('first'), true);
  const checkpoint = join(run, `compact-${session}.json`);
  const prototype = await checkpointPrototype(checkpoint);
  // Publish a real replacement while the duplicate's unlocked read is in flight.
  const original = prototype.stat;
  t.mock.method(prototype, 'stat', async function () {
    assert.equal(await claim('next'), true);
    return original.call(this);
  }, { times: 1 });
  assert.equal(await claim('next'), false);
  assert.equal(JSON.parse(await readFile(checkpoint, 'utf8')).length, 2);
});

test('local duplicates follow the commit even when sync outlasts the lock wait', async t => {
  const { run } = await privateHome(t);
  await mkdir(run, { recursive: true, mode: 0o700 });
  const session = randomBytes(32).toString('hex');
  const revision = randomBytes(32).toString('hex');
  const claim = () => claimCompactRecovery(run, session, 'next', revision);
  assert.equal(await claimCompactRecovery(run, session, 'first', revision), true);
  const prototype = await checkpointPrototype(join(run, `compact-${session}.json`));
  const original = prototype.sync;
  t.mock.method(prototype, 'sync', async function () {
    await delay(2800);
    await original.call(this);
  }, { times: 1 });
  const results = await Promise.allSettled([claim(), claim(), claim()]);
  assert.deepEqual(results.map(result => result.value).sort(), [false, false, true]);
});

test('concurrent claims wait past one second for a busy checkpoint lock', async t => {
  const { run } = await privateHome(t);
  await mkdir(run, { recursive: true, mode: 0o700 });
  const session = randomBytes(32).toString('hex');
  const revision = randomBytes(32).toString('hex');
  // Load an independent instance so the two callers share only the file lock.
  const other = await import('../dist/scripts/permission-hook-profile.mjs?other-writer');
  const claim = () => claimCompactRecovery(run, session, 'next', revision);
  assert.equal(await claimCompactRecovery(run, session, 'first', revision), true);
  const { pending } = await withRecoverableFileWriteLock(join(run, `compact-${session}.json.lock`), async () => {
    const pending = Promise.allSettled([claim(), other.claimCompactRecovery(run, session, 'next', revision)]);
    await delay(1300);
    return { pending };
  });
  const results = await pending;
  assert.deepEqual(results.map(result => result.value).sort(), [false, true]);
});

test('explicit setup uses TLS and installs every named tool with a private profile, then reports actual status', async t => {
  const { home, run } = await privateHome(t);
  let issued;
  let pending = true;
  const fixture = await deviceServer(t, home, origin => {
    if (pending) {
      pending = false;
      return { status: 202, body: { status: 'pending', interval: 1 } };
    }
    issued = approval(devices, origin + '/hooks/v1/evaluate');
    return { status: 200, body: issued };
  });
  const args = ['--endpoint', fixture.origin, '--platform', 'claude-code,codex,grok-build,grok,cursor,copilot,gemini-cli,devin,antigravity',
    '--device-label', 'Fixture laptop', '--no-open'];
  const result = await cli(home, run, args, fixture.env);
  assert.match(result.stderr, /ABCD-2345/u);
  assert.match(result.stderr, /Waiting for browser approval/u);
  assert.match(result.stdout, /Claude Code\s+✓/u);
  assert.match(result.stdout, /Codex CLI\s+✓/u);
  assert.match(result.stdout, /Grok Build \(Cursor\)\s+✓/u);
  assert.equal([...result.stdout.matchAll(/✓/gu)].length, 7);
  assert.deepEqual(fixture.requests[0].body, { platforms: devices, deviceLabel: 'Fixture laptop', highRiskOnly: false });
  assert.deepEqual(fixture.requests.slice(1).map(req => req.body), Array(2).fill({ deviceCode: fixture.deviceCode }));
  for (const req of fixture.requests) {
    assert.ok(!req.url.includes(fixture.deviceCode));
    assert.equal(req.headers.authorization, undefined);
  }
  assert.ok(!(result.stderr + result.stdout).includes(fixture.deviceCode));
  const status = await cli(home, run, ['status']);
  assert.equal([...status.stdout.matchAll(/✓/gu)].length, 7);
  const settingsPath = join(home, '.claude', 'settings.json');
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(settings.hooks.SessionStart.length, 1);
  assert.equal(settings.hooks.SessionStart[0].matcher, 'compact');
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /permission-compact\.mjs/u);
  await stat(join(home, '.dollhouse', 'hooks', 'permission-hook-peer.mjs'));
  await stat(join(home, '.dollhouse', 'hooks', 'permission-compact.mjs'));
  await assert.rejects(stat(join(home, '.grok')), { code: 'ENOENT' });
  for (const install of issued.installations) {
    const path = hookProfilePath(run, install.platform);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const profile = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(profile.token, install.token);
    assert.ok(!(result.stderr + result.stdout + status.stdout + status.stderr).includes(install.token));
    assert.ok(status.stdout.includes(install.installationId));
  }
  await writeFile(join(home, '.codex', 'config.toml'), '[features]\ncodex_hooks = false\n');
  await writeFile(join(home, '.cursor', 'hooks.json'), '{"version":1,"hooks":{}}');
  const disabled = await cli(home, run, ['status']);
  assert.match(disabled.stdout, /Codex CLI.*✗/u);
  assert.match(disabled.stdout, /Cursor.*✗/u);
});

for (const alias of ['custom', 'generic']) {
  test(`setup --platform ${alias} installs only the opt-in standard wrapper`, async t => {
    const { home } = await privateHome(t);
    const run = join(home, 'private run');
    let issued;
    const fixture = await deviceServer(t, home, origin => {
      issued = approval(['custom'], origin + '/hooks/v1/evaluate');
      return { status: 200, body: issued };
    }, { evaluate: () => ({ status: 200, body: {
      _dollhouseHook: { version: 1, installationId: issued.installations[0].installationId },
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' },
    } }) });
    const label = 'Example agent';
    const args = ['setup', '--platform', alias, '--device-label', label, '--no-open', '--endpoint', fixture.origin];
    const result = await cli(home, run, args, fixture.env);
    const [credential] = issued.installations;
    assert.deepEqual(fixture.requests[0].body, { platforms: ['custom'], deviceLabel: label, highRiskOnly: false });
    assert.deepEqual((await readdir(home)).sort(), ['.dollhouse', 'fixture.key', 'fixture.pem', 'private run']);
    assert.deepEqual(await detectHookPlatforms(home), []);
    const path = join(run, 'hook-config-custom.json');
    assert.equal(hookProfilePath(run, alias), path);
    assert.equal((await stat(run)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const wrapper = join(home, '.dollhouse', 'hooks', 'pretooluse-custom.sh');
    assert.ok((await stat(wrapper)).mode & 0o100);
    assert.match(result.stdout, /Custom \(Standard PreToolUse\)\s+✓/u);
    assert.match(result.stdout, /stdin .*tool_name.*tool_input/u);
    assert.match(result.stdout, /stdout .*hookSpecificOutput.*permissionDecision/u);
    assert.match(result.stdout, /^printf .*\| DOLLHOUSE_RUN_DIR=.*pretooluse-custom\.sh'$/mu);
    const smoke = result.stdout.trim().split('\n').at(-1);
    const check = await runFile('bash', ['-c', smoke], {
      env: { ...process.env, HOME: home, CURL_CA_BUNDLE: join(home, 'fixture.pem') }, timeout: 15_000,
    });
    assert.ok(!(check.stdout + check.stderr).includes(credential.token));
    assert.equal(JSON.parse(check.stdout).hookSpecificOutput.permissionDecision, 'ask');
    assert.deepEqual(fixture.requests.at(-1).body, { platform: 'custom', tool_name: 'Bash', input: { command: 'pwd' } });
    assert.ok(fixture.requests.at(-1).headers.authorization === 'Bearer ' + credential.token);
    const status = async () => (await cli(home, run, ['status'])).stdout;
    const installed = await status();
    assert.match(installed, /Custom \(Standard PreToolUse\)\s+remote\s+https:.*✓/u);
    assert.ok(installed.includes(credential.installationId));
    assert.ok(!(installed + result.stdout + result.stderr).includes(credential.token));
    await chmod(wrapper, 0o600);
    assert.match(await status(), /Custom .*✗/u);
    await chmod(wrapper, 0o700);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), revoked: true }));
    assert.match(await status(), /Custom .*✗/u);
    await writeFile(path, '{');
    assert.match(await status(), /Custom .*✗/u);
  });
}

test('manual custom installation reads a hidden token only from an interactive terminal',
  { skip: !['darwin', 'linux'].includes(process.platform) }, async t => {
    const { home, run } = await privateHome(t);
    const [credential] = approval(['custom'], 'https://console.example.test/hooks/v1/evaluate').installations;
    const args = ['install', '--platform', 'custom', '--endpoint', credential.endpoint, '--installation-id', credential.installationId];
    await assert.rejects(cli(home, run, args), error => error.stderr.includes('interactive terminal'));
    const command = [process.env.HOOK_CLI_TEST_NODE ?? process.execPath, entry, ...args];
    // script(1) allocates a real PTY. Wait for raw mode before sending the secret.
    const quote = word => "'" + word.replaceAll("'", String.raw`'\''`) + "'";
    // macOS script rejects Node's socketpair as stdin. Give it a POSIX pipe.
    const [program, ...scriptArgs] = process.platform === 'darwin'
      ? ['sh', '-c', 'cat | script -q /dev/null "$@"', 'manual', ...command]
      : ['script', '-qec', command.map(quote).join(' '), '/dev/null'];
    const child = spawn(program, scriptArgs, {
      env: { ...process.env, HOME: home, DOLLHOUSE_RUN_DIR: run, SHELL: '/bin/sh' }, timeout: 15_000,
    });
    let output = '', sent = false;
    child.stdout.on('data', chunk => {
      output += chunk;
      if (!sent && output.includes('Hosted Hook Token (hidden')) {
        sent = true;
        child.stdin.end(credential.token + '\n');
      }
    });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
    assert.ok(!output.includes(credential.token));
    assert.equal(code, 0, output);
    assert.match(output, /pretooluse-custom\.sh/u);
    assert.equal(JSON.parse(await readFile(hookProfilePath(run, 'custom'), 'utf8')).token, credential.token);
  });

test('auto-detects Grok from .grok alone, installs both registrations and verifies the native hook', async t => {
  const { home, run } = await privateHome(t);
  await mkdir(join(home, '.grok'));
  assert.deepEqual(await detectHookPlatforms(home), ['cursor']);
  const fixture = await deviceServer(t, home, origin => ({
    status: 200, body: approval(['cursor'], origin + '/hooks/v1/evaluate'),
  }));
  const setup = await cli(home, run, ['setup', '--endpoint', fixture.origin, '--no-open'], fixture.env);
  assert.match(setup.stdout, /Grok Build \(Cursor\)\s+✓/u);
  assert.deepEqual(fixture.requests[0].body.platforms, ['cursor']);
  const settingsPath = join(home, '.grok', 'hooks', 'dollhouse-gatekeeper.json');
  const native = JSON.parse(await readFile(settingsPath, 'utf8'));
  const agents = JSON.parse(await readFile(join(home, '.cursor', 'hooks.json'), 'utf8'));
  assert.equal(native.hooks.PreToolUse[0].matcher, '*');
  assert.equal(native.hooks.PreToolUse[0].hooks[0].type, 'command');
  assert.match(native.hooks.PreToolUse[0].hooks[0].command, /pretooluse-dollhouse\.sh/u);
  assert.match(agents.hooks.preToolUse[0].command, /pretooluse-cursor\.sh/u);
  assert.equal(hookProfilePath(run, 'grok-build'), hookProfilePath(run, 'cursor'));
  assert.equal(hookProfilePath(run, 'grok'), hookProfilePath(run, 'cursor'));
  assert.match((await cli(home, run, ['status'])).stdout, /Grok Build \(Cursor\).*✓/u);
  await rm(settingsPath);
  assert.match((await cli(home, run, ['status'])).stdout, /Grok Build \(Cursor\).*✗/u);
});

test('refuses a mismatched installation endpoint before writing a profile', async t => {
  const { home, run } = await privateHome(t);
  let issued;
  const fixture = await deviceServer(t, home, () => {
    issued = approval(['codex'], 'https://other.example/hooks/v1/evaluate');
    return { status: 200, body: issued };
  });
  await assert.rejects(cli(home, run, ['setup', '--endpoint', fixture.origin, '--platform', 'codex', '--no-open'], fixture.env),
    error => error.code === 1 && /invalid hook installation/u.test(error.stderr) &&
      !error.stderr.includes(issued.installations[0].token));
  await assert.rejects(stat(run), { code: 'ENOENT' });
});

test('rejects mismatched verification origins without printing the URL or polling', async t => {
  const { home, run } = await privateHome(t);
  const fixture = await deviceServer(t, home, () => ({ status: 403, body: {} }),
    { verifyUrl: 'https://other.example/ui?hook_device=ABCD-2345' });
  await assert.rejects(cli(home, run, ['setup', '--endpoint', fixture.origin, '--platform', 'codex', '--no-open'], fixture.env),
    error => error.code === 1 && /invalid hook setup request/u.test(error.stderr) && !error.stderr.includes('other.example'));
  assert.equal(fixture.requests.length, 1);
});

test('prints an actionable dependency hint before starting browser setup', async t => {
  const { home, run } = await privateHome(t);
  await assert.rejects(cli(home, run, ['setup', '--platform', 'claude-code', '--no-open'], { PATH: home }),
    error => error.code === 1 && /Missing bash, jq, curl/u.test(error.stderr) && !error.stderr.includes('Waiting for browser approval'));
});

test('reports browser denial and never writes a profile', async t => {
  const { home, run } = await privateHome(t);
  const fixture = await deviceServer(t, home, () => ({ status: 403, body: { status: 'denied' } }));
  await assert.rejects(cli(home, run, ['setup', '--endpoint', fixture.origin, '--platform', 'codex', '--no-open'], fixture.env),
    error => error.code === 1 && /Authorization was denied in the browser/u.test(error.stderr));
  await assert.rejects(stat(run), { code: 'ENOENT' });
});

test('reports an expired request and refuses plaintext setup endpoints', async t => {
  const { home, run } = await privateHome(t);
  const fixture = await deviceServer(t, home, () => ({ status: 410, body: { error: 'EXPIRED_OR_CONSUMED' } }));
  await assert.rejects(cli(home, run, ['setup', '--endpoint', fixture.origin.replace('https:', 'http:'), '--platform', 'codex']),
    error => error.code === 1 && /Use an HTTPS origin/u.test(error.stderr));
  await assert.rejects(cli(home, run, ['setup', '--endpoint', fixture.origin, '--platform', 'codex', '--no-open'], fixture.env),
    error => error.code === 1 && /expired or was already claimed/u.test(error.stderr));
  await assert.rejects(stat(run), { code: 'ENOENT' });
});

test('still verifies TLS if the environment disables certificate checking', async t => {
  const { home, run } = await privateHome(t);
  const fixture = await deviceServer(t, home, () => ({ status: 403, body: {} }));
  await assert.rejects(cli(home, run, ['setup', '--endpoint', fixture.origin, '--platform', 'codex', '--no-open'],
    { NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_EXTRA_CA_CERTS: undefined }),
  error => error.code === 1 && /verified HTTPS/u.test(error.stderr));
  assert.deepEqual(fixture.requests, []);
});
