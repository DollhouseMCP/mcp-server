import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import express from 'express';
import { createServer, type Server } from 'node:https';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { hostedHookFixture } from '../../helpers/hostedHookFixture.js';
import { createHostedHookRouter } from '../../../src/web-console/modules/hooks/HostedHookRouter.js';
import { installRemotePermissionHook } from '../../../src/utils/remotePermissionHooks.js';
import { readHookProfile, HOOK_PLATFORMS } from '../../../scripts/permission-hook-profile.mjs';
import { getPermissionHookDiagnosticsPath } from '../../../src/utils/permissionHooks.js';

const describeShell = process.platform === 'win32' ? describe.skip : describe;
const platforms = Object.keys(HOOK_PLATFORMS);
const tls = resolve('tests/fixtures/tls/pinned-outbound');
const envelope = (host: string) => {
  if (host === 'antigravity') return { hookEventName: 'PreToolUse', conversationId: 'UNTRUSTED', toolCall: { name: 'run_command', args: { CommandLine: 'make deploy' } } };
  if (host === 'cursor') return { hook_event_name: 'beforeShellExecution', command: 'make deploy' };
  if (host === 'windsurf') return { agent_action_name: 'pre_run_command', tool_info: { command_line: 'make deploy' } };
  if (host === 'vscode') return { toolName: 'runTerminalCommand', toolInput: { commandLine: 'make deploy' } };
  return { tool_name: 'Bash', tool_input: { command: 'make deploy' }, session_id: 'UNTRUSTED' };
};
function decision(host: string, stdout: string, code: number | null) {
  if (host === 'windsurf') return code === 2 ? 'deny' : 'allow';
  if (host === 'codex' && !stdout) return 'allow';
  const body = JSON.parse(stdout);
  return body.hookSpecificOutput?.permissionDecision ?? body.permission ?? body.decision;
}

describeShell('installed hosted hooks over verified HTTPS', () => {
  let home: string, server: Server, endpoint: string, f: Awaited<ReturnType<typeof hostedHookFixture>>;
  let savedRun: string | undefined;
  const seen: Array<Record<string, any>> = [];
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "remote hooks owner's "));
    savedRun = process.env.DOLLHOUSE_RUN_DIR; process.env.DOLLHOUSE_RUN_DIR = join(home, '.dollhouse', 'run');
    f = await hostedHookFixture(home); seen.length = 0;
    const app = express();
    app.use('/hooks', express.json({ limit: '256kb' }), (req, _res, next) => { seen.push(req.body); next(); });
    app.use(createHostedHookRouter(f.store, f.service));
    // These stand in for independently authenticated surfaces. The hook bearer
    // is not attached to them and cannot acquire cookie or MCP authority.
    app.use(['/api/v1', '/mcp'], (_req, res) => { res.sendStatus(401); });
    server = createServer({ key: await readFile(join(tls, 'address-key.pem')), cert: await readFile(join(tls, 'address-cert.pem')) }, app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No fixture port');
    endpoint = `https://127.0.0.1:${address.port}/hooks/v1/evaluate`;
  });
  afterEach(async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    if (savedRun === undefined) delete process.env.DOLLHOUSE_RUN_DIR; else process.env.DOLLHOUSE_RUN_DIR = savedRun;
    await rm(home, { recursive: true, force: true });
  });
  async function install(host: string, policy: 'allow' | 'ask' | 'deny' = 'deny') {
    const issued = await f.issue(undefined, host); await f.connect(issued.bound.userId, host, policy);
    await installRemotePermissionHook(HOOK_PLATFORMS[host], { version: 1, mode: 'remote', endpoint,
      token: issued.token, installationId: issued.bound.installationId }, { homeDir: home });
    return issued;
  }
  async function run(host: string, payload: unknown = envelope(host), extra: NodeJS.ProcessEnv = {}, command?: string) {
    const basename = host === 'claude_code' ? 'pretooluse-dollhouse.sh' : `pretooluse-${host}.sh`;
    const args = command ? ['-c', command] : [join(home, '.dollhouse', 'hooks', basename)];
    return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.platform === 'win32' ? 'bash' : '/bin/bash', args, { env: { ...process.env, HOME: home,
        CURL_CA_BUNDLE: join(tls, 'ca.pem'), DOLLHOUSE_SESSION_ID: 'UNTRUSTED_ENV', DOLLHOUSE_HOOK_MAX_RETRIES: '0', ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Owned HTTPS hook exceeded deadline')); }, 15000);
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', code => { clearTimeout(timer); resolve({ stdout: stdout.trim(), stderr, code }); });
      child.stdin.end(JSON.stringify(payload));
    });
  }
  it.each(platforms)('%s runs its installed wrapper without a local port file and preserves deny/allow/ask', async host => {
    const issued = await install(host);
    let result = await run(host); expect(decision(host, result.stdout, result.code)).toBe('deny');
    const sid = (await f.runtime.listPresenceByUser(issued.bound.userId))[0].sessionId;
    f.policy.set(issued.bound.userId + ':' + sid, []);
    result = await run(host); expect(decision(host, result.stdout, result.code)).toBe('allow');
    const { hookPolicy } = await import('../../helpers/hostedHookFixture.js');
    f.policy.set(issued.bound.userId + ':' + sid, hookPolicy('ask'));
    result = await run(host); expect(decision(host, result.stdout, result.code)).toBe(['codex', 'gemini', 'windsurf'].includes(host) ? 'deny' : 'ask');
    expect(seen.every(body => !Object.hasOwn(body, 'session_id'))).toBe(true);
    const diagnostics = await readFile(getPermissionHookDiagnosticsPath(home), 'utf8');
    expect(diagnostics).not.toContain('make deploy'); expect(diagnostics).not.toContain(issued.token);
    expect(diagnostics).not.toContain('UNTRUSTED');
    expect((await readHookProfile(join(home, '.dollhouse', 'run'), host))?.mode).toBe('remote');
    if (process.platform !== 'win32') expect((await stat(getPermissionHookDiagnosticsPath(home))).mode & 0o777).toBe(0o600);
  });
  it('denies malformed custom events and revoked credentials even for read-only calls', async () => {
    const issued = await install('custom', 'allow');
    const bad = await run('custom', { toolName: 'Read', toolInput: [] });
    expect(decision('custom', bad.stdout, bad.code)).toBe('deny');
    expect(seen).toHaveLength(0);
    const result = await run('custom', { hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: 'target', content: 'PRIVATE_FILE_BODY' } });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: expect.any(String),
    } });
    expect(seen).toEqual([{ platform: 'custom', tool_name: 'Write', input: { file_path: 'target' } }]);
    await f.store.revoke(issued.bound.userId, issued.bound.id);
    const revoked = await run('custom', { name: 'Read', input: { file_path: 'target' } });
    expect(decision('custom', revoked.stdout, revoked.code)).toBe('deny');
    expect(revoked.stdout).toContain('unavailable');
    expect(f.store.audits).toHaveLength(1);
  });
  it('runs the installed native Grok command with cursor authority and Claude-compatible responses', async () => {
    await mkdir(join(home, '.grok'));
    const issued = await install('cursor');
    const path = join(home, '.grok', 'hooks', 'dollhouse-gatekeeper.json');
    const settings = JSON.parse(await readFile(path, 'utf8'));
    const command: string = settings.hooks.PreToolUse[0].hooks[0].command;
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'make deploy' } };
    const denied = await run('cursor', payload, {}, command);
    expect(denied.code).toBe(0);
    expect(JSON.parse(denied.stdout)).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(seen).toEqual([{ tool_name: 'Bash', input: { command: 'make deploy' }, platform: 'cursor' }]);
    await f.store.revoke(issued.bound.userId, issued.bound.id);
    const outage = await run('cursor', payload, {}, command);
    expect(JSON.parse(outage.stdout)).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' },
    });
  });
  it.each(['Write', 'Edit', 'NotebookEdit'])('%s strips file bodies before TLS transport and audit', async tool => {
    const a = await install('claude_code', 'allow');
    const result = await run('claude_code', { tool_name: tool, tool_input: { file_path: '/tmp/fixture', content: 'PRIVATE_FILE_BODY', old_string: 'PRIVATE_FILE_BODY', new_string: 'PRIVATE_FILE_BODY', new_source: 'PRIVATE_FILE_BODY' } });
    expect(decision('claude_code', result.stdout, result.code)).toBe('allow');
    expect(seen).toHaveLength(1); expect(seen[0].input.file_path).toBe('/tmp/fixture');
    expect(JSON.stringify(seen)).not.toContain('PRIVATE_FILE_BODY');
    expect(JSON.stringify(f.store.audits)).not.toContain('PRIVATE_FILE_BODY');
    expect(JSON.stringify(f.store.audits)).not.toContain(a.token);
  });
  it('transmits auth only via curl config stdin, including with inherited export-all', async () => {
    const issued = await install('claude_code'); const bin = join(home, 'fixture-bin'); await mkdir(bin);
    const capture = join(home, 'curl-proof.json'), realCurl = execFileSync('which', ['curl'], { encoding: 'utf8' }).trim();
    const profilePath = join(home, '.dollhouse', 'run', 'hook-config-claude-code.json');
    await writeFile(join(bin, 'curl'), `#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process');
const input=fs.readFileSync(0,'utf8'),args=process.argv.slice(2),token=JSON.parse(fs.readFileSync(${JSON.stringify(profilePath)},'utf8')).token;
fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({stdin:input.includes('Authorization: Bearer '+token),argv:args.some(x=>x.includes(token)),env:Object.values(process.env).some(x=>x.includes(token)),connect:args[args.indexOf('--connect-timeout')+1]}),{mode:0o600});
const r=cp.spawnSync(${JSON.stringify(realCurl)},args,{input,env:process.env,encoding:'utf8'});process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exit(r.status??1);
`, { mode: 0o700 });
    const r = await run('claude_code', envelope('claude_code'), { PATH: bin + ':' + process.env.PATH, SHELLOPTS: 'allexport' });
    expect(decision('claude_code', r.stdout, r.code)).toBe('deny');
    expect(JSON.parse(await readFile(capture, 'utf8'))).toEqual({ stdin: true, argv: false, env: false, connect: '2' });
    expect(await readFile(getPermissionHookDiagnosticsPath(home), 'utf8')).not.toContain(issued.token);
  });
  it('accepts native Claude raw tool_input in RAM but never persists its command or file content', async () => {
    const a = await install('claude_code', 'allow');
    const r = await request(server).post('/hooks/v1/evaluate').ca(await readFile(join(tls, 'ca.pem')))
      .set('Authorization', 'Bearer ' + a.token).send({ hook_event_name: 'PreToolUse', session_id: 'UNTRUSTED_NATIVE', tool_name: 'Write', tool_input: { file_path: '/tmp/file', content: 'NATIVE_PRIVATE_BODY' } });
    expect(r.status).toBe(200); expect(JSON.stringify(r.body)).not.toContain('_dollhouseHook');
    expect(seen[0].tool_input.content).toBe('NATIVE_PRIVATE_BODY');
    expect(JSON.stringify(f.store.audits)).not.toContain('NATIVE_PRIVATE_BODY');
  });
  it('rejects missing, invalid and revoked auth plus body/query/header session spoofing', async () => {
    const a = await install('claude_code');
    async function post(token = a.token, suffix = '', body = {}) {
      return request(server).post('/hooks/v1/evaluate' + suffix).ca(await readFile(join(tls, 'ca.pem')))
        .set('Authorization', 'Bearer ' + token).send({ tool_name: 'Bash', input: { command: 'make deploy' }, ...body });
    }
    expect((await post('invalid')).status).toBe(503);
    expect((await post(a.token, '?session_id=spoof')).status).toBe(503);
    expect((await post(a.token, '', { session_id: 'spoof' })).status).toBe(400);
    await f.store.revoke(a.bound.userId, a.bound.id); expect((await post()).status).toBe(503);
    const r = await run('claude_code'); expect(decision('claude_code', r.stdout, r.code)).toBe('ask');
    expect(r.stdout).toContain('unavailable');
  });
  it('suppresses repeated DNS/connect probes for 20 seconds without granting permission', async () => {
    await install('codex'); const bin = join(home, 'fixture-bin'); await mkdir(bin);
    const count = join(home, 'curl-attempts');
    await writeFile(join(bin, 'curl'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(count)},'attempt\\n');process.exit(6);\n`, { mode: 0o700 });
    const first = await run('codex', envelope('codex'), { PATH: bin + ':' + process.env.PATH });
    const second = await run('codex', envelope('codex'), { PATH: bin + ':' + process.env.PATH });
    expect(decision('codex', first.stdout, first.code)).toBe('deny');
    expect(decision('codex', second.stdout, second.code)).toBe('deny');
    expect((await readFile(count, 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(seen).toHaveLength(0);
  });

});
