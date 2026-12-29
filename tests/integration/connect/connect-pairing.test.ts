import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, readFile, realpath, stat, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
let cli: typeof import('../../../src/cli/connect.js');
import { CONNECT_CLIENTS, hookHost } from '../../../src/cli/connect/clients.js';
import { commitLocalFiles } from '../../../src/cli/connect/files.js';
import { antigravityHookCommand } from '../../../src/utils/antigravityHooks.js';
import { hookScriptCommand } from '../../../src/utils/hookScriptCommand.js';
import { getPrimaryHookScriptPath, quotedHookCommand } from '../../../src/utils/permissionHookShared.js';
import { prepareLocalSetup } from '../../../src/cli/connect/staging.js';
import { createHostedHookRouter } from '../../../src/web-console/modules/hooks/HostedHookRouter.js';
import { createHookPairingRouter } from '../../../src/web-console/modules/hooks/HookPairingRouter.js';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { InMemoryAuthStorageLayer } from '../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { TrivialConsentMethod } from '../../../src/auth/embedded-as/methods/TrivialConsentMethod.js';
import { hostedHookFixture } from '../../helpers/hostedHookFixture.js';
import { getPermissionDiagnosticPath } from '../../../scripts/permission-hook-diagnostics.mjs';
import express from 'express';
import { HOOK_PLATFORMS } from '../../../scripts/permission-hook-profile.mjs';
import { type ASHarness, startASHarness, CookieJar, absoluteUrl, approveClientConsentPage } from '../auth/oauth-flow-helpers.js';

const shell = process.platform === 'win32' ? describe.skip : describe;
const connectHosts = new Set(CONNECT_CLIENTS.map(hookHost));
const connectHooks = Object.entries(HOOK_PLATFORMS).filter(([, host]) => connectHosts.has(host));
shell('connect: real PKCE, account pairing, staged installed hooks and production evaluate route', () => {
  let root: string, home: string, harness: ASHarness, f: Awaited<ReturnType<typeof hostedHookFixture>>;
  const user = randomUUID(), output: string[] = [], seen: unknown[] = [], inputs: unknown[] = [];
  let runOverride: string | undefined;
  beforeAll(async () => {
    cli = await import(new URL('../../../dist/cli/connect.js', import.meta.url).href);
    root = await mkdtemp(join(tmpdir(), 'connect-e2e-')); home = join(root, "owner's home"); await mkdir(home, { mode: 0o700 });
    runOverride = process.env.DOLLHOUSE_RUN_DIR; delete process.env.DOLLHOUSE_RUN_DIR;
    f = await hostedHookFixture(join(root, 'fixture-state'));
    const storage = new InMemoryAuthStorageLayer();
    harness = await startASHarness({ storage, methods: [new TrivialConsentMethod({ defaultSubject: 'connect-test', storage })], configureApp: app => {
      app.use(createHookPairingRouter({ auth: { name: 'production-as', validate: token => harness.as.validate(token), isCredentialActive: claims => harness.as.isCredentialActive(claims) },
        identity: { linkAccount: async () => {}, resolveEnabledPrincipal: async sub => sub === 'local_connect-test' ? { sub, userId: user, disabledAt: null, authzVersion: 1 } : null },
        windows: new InMemoryRateLimitStore(), store: f.store, get endpoint() { return harness.baseUrl + '/hooks/v1/evaluate'; } }));
      app.use('/hooks/v1/evaluate', express.json({ limit: '256kb' }), (req, _res, next) => { inputs.push(req.body); next(); });
      const evaluation = createHostedHookRouter(f.store, f.service);
      app.use(evaluation);
    } });
    for (const [platform] of connectHooks) await f.connect(user, platform, 'allow');
  });
  afterAll(async () => {
    if (harness) await harness.close();
    if (runOverride === undefined) delete process.env.DOLLHOUSE_RUN_DIR; else process.env.DOLLHOUSE_RUN_DIR = runOverride;
    if (root) await rm(root, { recursive: true, force: true });
  });
  async function browser(url: string): Promise<void> {
    const jar = new CookieJar();
    let res = await fetch(url, { redirect: 'manual' }); jar.ingest(res.headers);
    expect(res.status).toBe(303);
    const interaction = absoluteUrl(harness.baseUrl, res.headers.get('location'));
    res = await fetch(interaction, { redirect: 'manual', headers: { Cookie: jar.header() } }); jar.ingest(res.headers);
    const html = await res.text(), csrf = /name="csrf_token"\s+value="([^"]+)"/u.exec(html)?.[1];
    if (!csrf) throw new Error('Fixture consent form unavailable');
    res = await fetch(interaction, { method: 'POST', redirect: 'manual', headers: { Cookie: jar.header(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf_token: csrf, action: 'approve' }) });
    expect(res.status).toBe(200);
    expect(await res.clone().text()).toContain('hook');
    res = await approveClientConsentPage({ baseUrl: harness.baseUrl, response: res, jar });
    for (let i = 0; i < 8; i++) {
      jar.ingest(res.headers); const location = res.headers.get('location'); if (!location) throw new Error('Fixture OAuth redirect missing');
      const next = new URL(location, harness.baseUrl);
      if (next.origin !== harness.baseUrl) { expect(next.hostname).toBe('127.0.0.1'); expect((await fetch(next)).status).toBe(200); return; }
      res = await fetch(next, { redirect: 'manual', headers: { Cookie: jar.header() } });
    }
    throw new Error('Fixture OAuth did not finish');
  }
  it('pairs every supported client, preserves unrelated config, commits 0600 profiles and exercises actual installed wrappers', async () => {
    await mkdir(join(home, '.claude')); await writeFile(join(home, '.claude/settings.json'), '{"unrelated":true,"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo unrelated"}]}]}}', { mode: 0o600 });
    const fetchSpy: typeof fetch = async (url, init) => { const r = await fetch(url, init); if (String(url).endsWith('/hooks/v1/evaluate')) seen.push(await r.clone().json()); return r; };
    await cli.connectAccount(cli.parseConnectOptions(['--url', harness.baseUrl, '--client', CONNECT_CLIENTS.join(','), '--with-hooks']), { home, openBrowser: browser, fetch: fetchSpy, output: line => output.push(line) });
    expect(f.store.rows.size).toBe(7); expect(seen).toHaveLength(7);
    const bin = join(root, 'fixture-bin'), capture = join(root, 'curl-argv.jsonl'); await mkdir(bin);
    const realCurl = execFileSync('which', ['curl'], { encoding: 'utf8' }).trim();
    await writeFile(join(bin, 'curl'), `#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process');fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({argv:process.argv,env:process.env})+'\\n');const r=cp.spawnSync(${JSON.stringify(realCurl)},process.argv.slice(2),{input:fs.readFileSync(0)});process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exit(r.status??1);\n`, { mode: 0o700 });
    const settings = JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8'));
    expect(settings.unrelated).toBe(true); expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('echo unrelated');
    for (const [platform, host] of connectHooks) {
      const path = join(home, '.dollhouse/run', `hook-config-${host}.json`), profile = JSON.parse(await readFile(path, 'utf8'));
      expect((await stat(path)).mode & 0o777).toBe(0o600); expect(profile.endpoint).toBe(harness.baseUrl + '/hooks/v1/evaluate');
      expect(profile.token).toMatch(/^dhk_/u); expect(output.join('\n')).not.toContain(profile.token);
      const payload = platform === 'antigravity' ? { hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { Path: 'fixture' } } }
        : platform === 'cursor' ? { hook_event_name: 'beforeShellExecution', command: 'echo fixture' }
          : platform === 'windsurf' ? { agent_action_name: 'pre_run_command', tool_info: { command_line: 'echo fixture' } }
            : platform === 'vscode' ? { toolName: 'runTerminalCommand', toolInput: { commandLine: 'echo fixture' } }
              : { tool_name: 'Write', tool_input: { file_path: 'fixture', content: 'PRIVATE_FILE_BODY' } };
      const script = join(home, '.dollhouse/hooks', platform === 'claude_code' ? 'pretooluse-dollhouse.sh' : `pretooluse-${platform}.sh`);
      const result = await run(script, payload, home, bin);
      expect(result.code).toBe(0); expect(result.stderr).not.toContain(profile.token); expect(result.stdout).not.toContain(profile.token);
      expect(JSON.stringify(f.store.audits)).not.toContain('PRIVATE_FILE_BODY');
      expect(await readFile(capture, 'utf8')).not.toContain(profile.token);
    }
    const files = await allFiles(home);
    for (const path of files.filter(path => !path.includes('/.dollhouse/run/'))) expect(await readFile(path, 'utf8')).not.toMatch(/dhk_[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}/u);
    expect(f.store.audits).toHaveLength(14); expect(JSON.stringify(inputs)).not.toContain('PRIVATE_FILE_BODY');
    const diagnostic = getPermissionDiagnosticPath(join(home, '.dollhouse/run'));
    expect(await readFile(diagnostic, 'utf8')).not.toContain('PRIVATE_FILE_BODY');
    expect((await stat(diagnostic)).mode & 0o777).toBe(0o600);
    expect(await readFile(capture, 'utf8')).toContain('--config');
  }, 60_000);
  it('rejects a wrong PKCE verifier at the real AS, before issuing credentials or editing clients', async () => {
    const isolated = join(root, 'bad-verifier'); await mkdir(isolated);
    const count = f.store.rows.size;
    await expect(cli.connectAccount(cli.parseConnectOptions(['--url', harness.baseUrl, '--client', 'cursor', '--with-hooks']), { home: isolated, openBrowser: browser, output: line => output.push(line),
      fetch: async (url, init) => {
        if (String(url).endsWith('/token')) { const params = new URLSearchParams(String(init?.body)); params.set('code_verifier', 'x'.repeat(43)); return fetch(url, { ...init, body: params }); }
        return fetch(url, init);
      } })).rejects.toThrow();
    expect(f.store.rows.size).toBe(count); expect(await readdir(isolated)).toEqual([]);
  });
  it('revokes issued credentials if a later local hook setting cannot be staged', async () => {
    const isolated = join(root, 'bad-hook'); await mkdir(join(isolated, '.claude'), { recursive: true });
    await writeFile(join(isolated, '.claude/settings.json'), '{malformed');
    const count = f.store.rows.size;
    await expect(cli.connectAccount(cli.parseConnectOptions(['--url', harness.baseUrl, '--client', 'claude-code', '--with-hooks']), { home: isolated, openBrowser: browser, output: line => output.push(line) })).rejects.toThrow('revoked');
    const added = [...f.store.rows.values()].slice(count); expect(added).toHaveLength(1); expect(added[0].revokedAt).toBeInstanceOf(Date);
    expect(await readFile(join(isolated, '.claude/settings.json'), 'utf8')).toBe('{malformed');
    expect(await readdir(isolated)).toEqual(['.claude']);
  });
  it('does not install hooks without opt-in; config-only staging does not change existing hook settings', async () => {
    const files = await prepareLocalSetup(home, ['cursor'], harness.baseUrl + '/mcp', 'additional-connection', []);
    expect(files.map(file => file.relative)).toEqual(['.cursor/mcp.json']);
  });
});

shell('connect: staged hook installation', () => {
  let owner: string;
  beforeAll(async () => { owner = await mkdtemp(join(await realpath(tmpdir()), "connect-e2e-owner's home-")); });
  afterAll(async () => { if (owner) await rm(owner, { recursive: true, force: true }); });

  it('upgrades local registrations and re-pairs all hosts without duplicating commands or changing other settings', async () => {
    const setup: typeof import('../../../src/cli/connect/staging.js') = await import(new URL('../../../dist/cli/connect/staging.js', import.meta.url).href);
    const baseUrl = 'https://connect.example.test';
    await mkdir(join(owner, '.claude'), { mode: 0o700 });
    const script = getPrimaryHookScriptPath('claude-code', owner);
    const compact = hookScriptCommand(join(owner, '.dollhouse', 'hooks', 'permission-compact.mjs'), 'direct');
    const claude = join(owner, '.claude/settings.json');
    const existing = { type: 'command', command: 'bash ' + script };
    const unrelated = { type: 'command', command: existing.command + ' --custom' };
    const otherEvent = [{ hooks: [existing] }];
    const original = {
      theme: 'dark',
      hooks: {
        PreToolUse: [{ matcher: 'Write', hooks: [existing, unrelated] }],
        SessionStart: otherEvent,
        Stop: [{ hooks: [unrelated] }],
      },
    };
    await writeFile(claude, JSON.stringify(original));

    const expected = {
      ...original,
      hooks: {
        ...original.hooks,
        PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: quotedHookCommand(script) }, unrelated] }],
        SessionStart: [...otherEvent, { matcher: 'compact', hooks: [{ type: 'command', command: compact, timeout: 6 }] }],
      },
    };
    const installAndCheck = async () => {
      const hooks = [...connectHosts].map(platform => ({ platform, profile: {
        version: 1 as const, mode: 'remote' as const, token: randomUUID(), installationId: randomUUID(),
        endpoint: baseUrl + '/hooks/v1/evaluate',
      } }));
      const files = await setup.prepareLocalSetup(owner, [...CONNECT_CLIENTS], baseUrl + '/mcp', 'dollhouse', hooks);
      await commitLocalFiles(owner, files);
      expect(JSON.parse(await readFile(claude, 'utf8'))).toEqual(expected);
    };

    await installAndCheck();
    const gravity = JSON.parse(await readFile(join(owner, '.gemini/config/hooks.json'), 'utf8'));
    expect(gravity['dollhouse-gatekeeper'].PreToolUse[0].hooks[0].command)
      .toBe(antigravityHookCommand(getPrimaryHookScriptPath('antigravity', owner)));
    const settings = (await allFiles(owner)).filter(path =>
      (path.endsWith('.json') || path.endsWith('.toml')) && !path.includes('/.dollhouse/'));
    const snapshot = () => Promise.all(settings.map(path => readFile(path, 'utf8')));
    const before = await snapshot();
    await installAndCheck();
    expect(await snapshot()).toEqual(before);
  }, 60_000);
});

async function allFiles(dir: string): Promise<string[]> {
  const result: string[] = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) result.push(...await allFiles(path));
    else result.push(path);
  }
  return result;
}

function run(script: string, payload: unknown, home: string, bin: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'bash' : '/bin/bash', [script], { env: { PATH: bin + ':' + process.env.PATH, HOME: home, DOLLHOUSE_RUN_DIR: join(home, '.dollhouse/run'), DOLLHOUSE_HOOK_MAX_RETRIES: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.on('data', part => { stdout += part; }); child.stderr.on('data', part => { stderr += part; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); }); child.stdin.end(JSON.stringify(payload));
  });
}
