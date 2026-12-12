import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath, URL } from 'node:url';
import { detectHookPlatforms } from '../dist/src/utils/hookCliStatus.js';
import { HOOK_PLATFORMS, hookProfilePath } from '../dist/scripts/permission-hook-profile.mjs';

const runFile = promisify(execFile);
const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const devices = Object.keys(HOOK_PLATFORMS);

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

async function deviceServer(t, home, reply, { verifyUrl } = {}) {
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
        const response = reply(origin);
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
  assert.match(help.stdout, /^  dollhouse-hooks --version\b/mu);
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

test('default setup uses TLS and installs every platform with a private profile, then reports actual status', async t => {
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
