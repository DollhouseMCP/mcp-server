import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createServer, type Server } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { collectIntegrity } from '../../../scripts/permission-integrity.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAuthMiddleware } from '../../../src/web/middleware/authMiddleware.js';
import { ConsoleTokenStore } from '../../../src/web/console/consoleToken.js';
import { registerPermissionRoutes } from '../../../src/web/routes/permissionRoutes.js';
import { installPermissionHook, getPermissionHookDiagnosticsPath } from '../../../src/utils/permissionHooks.js';
import { readHookProfile, updateHookProfile, HOOK_PLATFORMS, writeOwnerHookHandoff } from '../../../scripts/permission-hook-profile.mjs';
import { LocalHookSessionDirectory } from '../../../src/utils/localPermissionHookSessions.js';
import { attachPermissionHookConnection } from '../../../src/di/permissionHookConnection.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { createStdioSession } from '../../../src/context/StdioSession.js';
import { MCPAQLHandler, type HandlerRegistry } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { visitSequentially } from '../../../src/utils/visitSequentially.js';
import { Gatekeeper } from '../../../src/handlers/mcp-aql/Gatekeeper.js';

const describeShell = process.platform === 'win32' ? describe.skip : describe;
const platforms = Object.keys(HOOK_PLATFORMS);
const envelope = (platform: string, tool = 'Bash', input: Record<string, unknown> = { command: 'make deploy' }) => {
  if (platform === 'antigravity') return { hookEventName: 'PreToolUse', conversationId: 'untrusted-client-claim', toolCall: {
    name: tool === 'Bash' ? 'run_command' : 'write_file', args: tool === 'Bash' ? { CommandLine: input.command } : { Path: input.file_path, Content: input.content },
  } };
  if (platform === 'cursor') return tool === 'Bash' ? { hook_event_name: 'beforeShellExecution', command: input.command } : { tool_name: tool, tool_input: input };
  if (platform === 'windsurf') return { agent_action_name: 'pre_run_command', tool_info: { command_line: input.command } };
  if (platform === 'vscode') return { toolName: tool === 'Bash' ? 'runTerminalCommand' : tool, toolInput: tool === 'Bash' ? { commandLine: input.command } : input };
  return { tool_name: tool, tool_input: input, session_id: 'untrusted-client-claim' };
};
function nativeDecision(platform: string, stdout: string, code: number | null): string {
  if (platform === 'windsurf') return code === 2 ? 'deny' : 'allow';
  if (platform === 'codex' && stdout === '') return 'allow';
  const output = JSON.parse(stdout);
  return output.hookSpecificOutput?.permissionDecision ?? output.permission ?? output.decision;
}

describeShell('installed hooks through production route, MCP initialization and verified local peers', () => {
  let home: string;
  let runDir: string;
  let server: Server;
  let app: express.Express;
  let previousRunDir: string | undefined;
  let previousHost: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];
  const received: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'installed verified hooks '));
    // Every host is installed and exercised against a nondefault runtime root.
    runDir = join(home, 'configured-private-runtime');
    previousRunDir = process.env.DOLLHOUSE_RUN_DIR;
    previousHost = process.env.DOLLHOUSE_HOOK_HOST;
    delete process.env.DOLLHOUSE_HOOK_HOST;
    process.env.DOLLHOUSE_RUN_DIR = runDir;
    received.length = 0;
    app = express();
    const router = express.Router();
    const evaluationRouter = express.Router();
    // Production default credential verifier and session directory, no res.locals
    // principal, no test verifier, and no policy fallback to the broker handler.
    registerPermissionRoutes(router, { handleRead: async () => { throw new Error('Broker must not select policy'); } } as unknown as MCPAQLHandler, { homeDir: home, evaluationRouter });
    // Same narrow pre-auth POST mount as the web server. Every other API route
    // still crosses the real console authentication middleware.
    app.use('/api', evaluationRouter);
    const consoleStore = new ConsoleTokenStore(join(runDir, 'console-token.auth.json'));
    await consoleStore.ensureInitialized('Fixture');
    app.use('/api', createAuthMiddleware({ store: consoleStore, enabled: true, publicPathPrefixes: [] }));
    app.use('/api', router);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    for (const platform of platforms) await installPermissionHook(HOOK_PLATFORMS[platform], { homeDir: home });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    await writeFile(join(runDir, 'permission-server.port'), String(address.port));
  });
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map(close => close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (previousRunDir === undefined) delete process.env.DOLLHOUSE_RUN_DIR; else process.env.DOLLHOUSE_RUN_DIR = previousRunDir;
    if (previousHost === undefined) delete process.env.DOLLHOUSE_HOOK_HOST; else process.env.DOLLHOUSE_HOOK_HOST = previousHost;
    await rm(home, { recursive: true, force: true });
  });

  async function connect(platform: string, decision: 'allow' | 'ask' | 'deny', beforeRead?: () => Promise<void>) {
    const sdk = new McpServer({ name: 'fixture-server', version: '1' }, { capabilities: {} });
    const tracker = new ContextTracker();
    const verifiedContext = Object.freeze({ ...createStdioSession(), sessionId: `verified-${randomUUID()}` });
    const elements = [{ type: 'skill', name: 'owner-policy', metadata: { gatekeeper: { externalRestrictions: {
      description: 'fixture policy', [`${decision === 'ask' ? 'confirm' : decision}Patterns`]: ['Bash:make deploy*'],
    } } } }];
    // Only portfolio storage is a fixture. The actual MCP-AQL handler, Gatekeeper,
    // classifier, element policy collector, evaluator and native formatter run.
    const handlers = { memoryManager: {}, gatekeeper: new Gatekeeper(undefined, { enableAuditLogging: false }),
      elementCRUD: { getActiveElementsForPolicy: async () => elements,
        getPolicyElementsForReport: async () => { throw new Error('Persisted reports must not authorize installed hooks'); } } } as unknown as HandlerRegistry;
    const handler = new MCPAQLHandler(handlers, tracker);
    const actualRead = handler.handleRead.bind(handler);
    handler.handleRead = async request => {
      const params = (request as { params: Record<string, unknown> }).params;
      expect(params).not.toHaveProperty('session_id');
      expect(tracker.getContext()?.session?.sessionId).toBe(verifiedContext.sessionId);
      expect(tracker.getContext()?.session?.transport).toBe('stdio');
      received.push(params);
      await beforeRead?.();
      return actualRead(request);
    };
    const closeBinding = attachPermissionHookConnection({ server: sdk, handler, tracker, session: verifiedContext,
      runDir, whenReady: callback => callback() });
    const clientNames: Record<string, string> = { codex: 'codex-mcp-client', gemini: 'gemini-cli-mcp-client',
      antigravity: 'antigravity-client', vscode: 'Visual Studio Code', windsurf: 'Devin' };
    const client = new Client({ name: clientNames[platform] ?? HOOK_PLATFORMS[platform], version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await sdk.connect(serverTransport);
    await client.connect(clientTransport);
    let closed = false;
    const close = async () => { if (closed) return; closed = true; await client.close(); await closeBinding(); await sdk.close(); };
    cleanups.push(close);
    const directory = new LocalHookSessionDirectory(runDir);
    // Initialization notification and private presence publication are asynchronous.
    for (let attempt = 0; attempt < 100; attempt++) {
      const sessions = await directory.list(platform);
      const found = sessions.find(s => !connectedIds.has(s.id));
      if (found) { connectedIds.add(found.id); return { id: found.id, close }; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Initialized MCP connection did not publish verified presence');
  }
  const connectedIds = new Set<string>();

  async function run(platform: string, payload: unknown = envelope(platform), environment: NodeJS.ProcessEnv = {}) {
    const basename = platform === 'claude_code' ? 'pretooluse-dollhouse.sh' : `pretooluse-${platform === 'gemini' ? 'gemini' : platform}.sh`;
    return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.platform === 'win32' ? 'bash' : '/bin/bash', [join(home, '.dollhouse', 'hooks', basename)], { env: { ...process.env, HOME: home,
        DOLLHOUSE_RUN_DIR: runDir, DOLLHOUSE_SESSION_ID: 'spoofed-env-session', DOLLHOUSE_HOOK_MAX_RETRIES: '0', ...environment }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Owned hook fixture exceeded deadline')); }, 15000);
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ stdout: stdout.trim(), stderr, code }); });
      child.stdin.end(JSON.stringify(payload));
    });
  }
  async function post(platform: string, extra: Record<string, unknown> = {}, url = '/api/evaluate_permission', token?: string) {
    const profile = await readHookProfile(runDir, platform);
    return request(server).post(url).set('Authorization', `Bearer ${token ?? profile!.token}`).send({ tool_name: 'Bash', input: { command: 'make deploy' }, platform, ...extra });
  }

  it.each(['allow', 'ask', 'deny'] as const)('warns once without changing an installed Claude %s', async decision => {
    await connect('claude_code', decision);
    const transcript = join(home, 'claude.jsonl');
    await writeFile(transcript, '{"type":"atis-latch","atis":""}\n{"type":"atis-latch","atis":"abcdef1234567890"}\n');
    const event = { ...envelope('claude_code'), transcript_path: transcript };
    const dir = join(home, 'private-integrity');
    const env = { DOLLHOUSE_INTEGRITY_STATE_DIR: dir };
    const first = JSON.parse((await run('claude_code', event, env)).stdout);
    expect(first.hookSpecificOutput.permissionDecision).toBe(decision);
    // The installed wrapper must either deliver or commit a deferred alert.
    // Exercise the latter through the same collector without a wall-clock race.
    let warning = first.systemMessage;
    if (!warning) {
      const checkpoint = (await readdir(dir)).find(path => path.endsWith('.json'));
      expect(checkpoint).toBeDefined();
      const saved = JSON.parse(await readFile(join(dir, checkpoint!), 'utf8'));
      expect(saved).toMatchObject({ warned: ['metadata_drift.arm'], unsent: 0 });
      const report = await collectIntegrity('claude_code', event, dir);
      const deferred = await post('claude_code', { model_integrity: report });
      expect(deferred.body.hookSpecificOutput).toEqual(first.hookSpecificOutput);
      warning = deferred.body.systemMessage;
    }
    expect(warning).toContain('metadata_drift.arm');
    const second = JSON.parse((await run('claude_code', event, env)).stdout);
    expect(second.systemMessage).toBeUndefined();
    expect(second.hookSpecificOutput.permissionDecision).toBe(decision);
    const invalid = await post('claude_code', { model_integrity: { anomalies: ['private'], provider: 'anthropic', reqs: 1 } });
    expect(invalid.body.systemMessage).toBeUndefined();
    expect(invalid.body.hookSpecificOutput.permissionDecision).toBe(decision);
    for (const params of received) expect(params).not.toHaveProperty('model_integrity');
    const log = await readFile(getPermissionHookDiagnosticsPath(home), 'utf8');
    expect(log.match(/metadata_drift_arm/gu)).toHaveLength(1);
    expect(log).not.toContain('abcdef1234567890');
  });

  it('leaves the checkpoint untouched when the tool payload cannot carry a report', async () => {
    await connect('claude_code', 'deny');
    const transcript = join(home, 'large-input.jsonl');
    await writeFile(transcript, '{"type":"atis-latch","atis":""}\n{"type":"atis-latch","atis":"abcdef1234567890"}\n');
    const event = { ...envelope('claude_code', 'Bash', { command: 'make deploy', padding: 'x'.repeat(25000) }),
      transcript_path: transcript };
    const dir = join(home, 'large-input-state');
    const result = await run('claude_code', event, { DOLLHOUSE_INTEGRITY_STATE_DIR: dir });
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(received).toHaveLength(1);
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('drops a malformed optional frame without corrupting the permission request', async () => {
    await connect('claude_code', 'allow');
    const profile = join(home, '.dollhouse', 'hooks', 'permission-hook-profile.mjs');
    // Keep the fixture credential in the helper process and corrupt only the optional field.
    await rename(profile, join(home, '.dollhouse', 'hooks', 'fixture-profile.mjs'));
    await writeFile(profile, `
      import { localHookCurlConfig, readHookProfile } from './fixture-profile.mjs';
      const profile = await readHookProfile(process.env.DOLLHOUSE_RUN_DIR, 'claude_code');
      const invalid = '{"provider":"anthropic","reqs":1,"anomalies":[invalid]}';
      process.stdout.write([localHookCurlConfig(profile), profile.installationId,
        false, false, '', false, invalid, ''].join('\\0'));
    `);
    const event = { ...envelope('claude_code'), transcript_path: join(home, 'test.jsonl') };
    const result = JSON.parse((await run('claude_code', event)).stdout);
    expect(result.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(result.systemMessage).toBeUndefined();
    expect(received).toHaveLength(1);
  });

  it('reports cold policy separately from a configured host and never authorizes a partial union', async () => {
    process.env.DOLLHOUSE_HOOK_HOST = 'codex';
    const sdk = { oninitialized: () => {}, getClientVersion: () => ({ name: 'codex-mcp-client' }) };
    let ready: (() => void) | undefined;
    const directory = new LocalHookSessionDirectory(runDir);
    const close = attachPermissionHookConnection({
      server: sdk, runDir, tracker: new ContextTracker(), session: createStdioSession(),
      handler: {} as MCPAQLHandler, whenReady: callback => { ready = callback; },
    });
    cleanups.push(close);
    expect((await post('codex')).body.code).toBe('session_unavailable');
    sdk.oninitialized();
    for (let attempt = 0; attempt < 100 && !await directory.isInitializing('codex'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(await directory.list('codex')).toEqual([]);
    const cold = await post('codex');
    expect(cold.status).toBe(503);
    expect(cold.body.code).toBe('session_initializing');
    expect((await post('claude_code')).body.code).toBe('session_unavailable');
    expect((await run('codex')).stdout).toContain('session_initializing');
    expect(received).toHaveLength(0);
    await connect('codex', 'allow');
    expect((await post('codex')).body.code).toBe('session_initializing');
    await connect('codex', 'deny');
    expect((await post('codex')).body.hookSpecificOutput.permissionDecision).toBe('deny');
    ready?.();
    for (let attempt = 0; attempt < 100 && await directory.isInitializing('codex'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(await directory.isInitializing('codex')).toBe(false);
    expect(await directory.list('codex')).toHaveLength(3);
  });

  it.each(platforms)('%s evaluates only its verified session and returns native decisions', async platform => {
    await connect(platform, 'deny');
    // A local credential must never leave loopback via ambient proxy settings
    // or user curl configuration, even when NO_PROXY is explicitly empty.
    const proxy = 'http://127.0.0.1:9';
    await writeFile(join(home, '.curlrc'), `proxy = "${proxy}"\n`);
    const result = await run(platform, envelope(platform), {
      http_proxy: proxy, HTTP_PROXY: proxy, all_proxy: proxy, ALL_PROXY: proxy, no_proxy: '', NO_PROXY: '',
    });
    expect(nativeDecision(platform, result.stdout, result.code)).toBe('deny');
    expect(received).toHaveLength(1);
    expect(received[0]).not.toHaveProperty('session_id');
    expect(result.stdout).not.toContain('_dollhouseHook');
    const diagnosticPath = getPermissionHookDiagnosticsPath(home);
    const diagnostics = await readFile(diagnosticPath, 'utf8');
    if (process.platform !== 'win32') expect((await stat(diagnosticPath)).mode & 0o777).toBe(0o600);
    for (const forbidden of ['rawInput', 'toolInput', 'payload', 'make deploy', 'spoofed-env-session', (await readHookProfile(runDir, platform))!.token]) {
      expect(diagnostics).not.toContain(forbidden);
    }
  });
  it.each(platforms)('%s permits an authenticated allow without a false outage', async platform => {
    await connect(platform, 'allow');
    const result = await run(platform);
    expect(nativeDecision(platform, result.stdout, result.code)).toBe('allow');
  });
  it.each(platforms)('%s preserves confirmation using its supported native contract', async platform => {
    await connect(platform, 'ask');
    const result = await run(platform);
    const denyOnly = ['codex', 'gemini', 'windsurf'].includes(platform);
    expect(nativeDecision(platform, result.stdout, result.code)).toBe(denyOnly ? 'deny' : 'ask');
  });
  it('passes opaque authorization through curl stdin only, even with inherited export-all', async () => {
    await connect('claude_code', 'deny');
    const bin = join(home, 'fixture-bin');
    await mkdir(bin);
    const capture = join(home, 'curl-observation.json');
    const realCurl = execFileSync('which', ['curl'], { encoding: 'utf8' }).trim();
    const profilePath = join(runDir, 'hook-config-claude-code.json');
    await writeFile(join(bin, 'curl'), `#!${process.execPath}
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const input = fs.readFileSync(0, 'utf8');
const token = JSON.parse(fs.readFileSync(${JSON.stringify(profilePath)}, 'utf8')).token;
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  configStdin: args.includes('--config') && args[args.indexOf('--config')+1] === '-',
  stdinHasBearer: input.includes('Authorization: Bearer ' + token),
  argvHasToken: args.some(value => value.includes(token)),
  envHasToken: Object.values(process.env).some(value => value.includes(token)),
}), {mode: 0o600});
const result = spawnSync(${JSON.stringify(realCurl)}, args, {input, env:process.env, encoding:'utf8'});
process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || ''); process.exit(result.status ?? 1);
`, { mode: 0o700 });
    const result = await run('claude_code', envelope('claude_code'), { PATH: bin + ':' + process.env.PATH, SHELLOPTS: 'allexport' });
    expect(nativeDecision('claude_code', result.stdout, result.code)).toBe('deny');
    expect(JSON.parse(await readFile(capture, 'utf8'))).toEqual({ configStdin: true, stdinHasBearer: true, argvHasToken: false, envHasToken: false });
  });
  it('unions concurrent sessions as deny > confirm > allow, and supports strict-single', async () => {
    await connect('claude_code', 'allow');
    await connect('claude_code', 'ask');
    expect((await post('claude_code')).body.hookSpecificOutput.permissionDecision).toBe('ask');
    await connect('claude_code', 'deny');
    expect((await post('claude_code')).body.hookSpecificOutput.permissionDecision).toBe('deny');
    await updateHookProfile(runDir, 'claude_code', p => ({ ...p, bindingMode: 'strict-single' }));
    expect((await post('claude_code')).body).toMatchObject({ status: 'outage', code: 'session_unavailable' });
  });
  it('returns an active denial without waiting for another session to finish its policy lookup', async () => {
    let release!: () => void;
    const deferred = new Promise<void>(resolve => { release = resolve; });
    await connect('claude_code', 'allow', () => deferred);
    await connect('claude_code', 'deny');
    try {
      const result = await run('claude_code');
      expect(nativeDecision('claude_code', result.stdout, result.code)).toBe('deny');
    } finally { release(); await new Promise(resolve => setImmediate(resolve)); }
  });
  it('honors an owner pin, then refuses its disconnected session instead of selecting another', async () => {
    const pinned = await connect('codex', 'deny');
    await connect('codex', 'allow');
    await updateHookProfile(runDir, 'codex', p => ({ ...p, pinnedSessionId: pinned.id }));
    expect((await post('codex')).body.hookSpecificOutput.permissionDecision).toBe('deny');
    await pinned.close();
    expect((await post('codex')).body).toMatchObject({ status: 'outage', code: 'session_unavailable' });
  });
  it('rejects zero sessions, missing/invalid/revoked credentials and mismatched session claims', async () => {
    expect((await post('claude_code')).body.code).toBe('session_unavailable');
    await connect('claude_code', 'allow');
    const missing = await request(server).post('/api/evaluate_permission').send({ tool_name: 'Read' });
    expect(missing.body.code).toBe('session_unavailable');
    expect((await post('claude_code', {}, '/api/evaluate_permission', 'invalid')).body.code).toBe('session_unavailable');
    for (const field of ['session_id', 'sessionId']) {
      expect((await post('claude_code', { [field]: 'spoofed' })).body.code).toBe('session_unavailable');
      expect((await post('claude_code', {}, `/api/evaluate_permission?${field}=spoofed`)).body.code).toBe('session_unavailable');
    }
    const profile = (await readHookProfile(runDir, 'claude_code'))!;
    expect((await request(server).post('/api/evaluate_permission').set('Authorization', `Bearer ${profile.token}`)
      .set('X-Session-Id', 'spoofed').send({ tool_name: 'Bash' })).body.code).toBe('session_unavailable');
    expect((await post('claude_code', { platform: 'codex' })).body.code).toBe('session_unavailable');
    await updateHookProfile(runDir, 'claude_code', p => ({ ...p, revoked: true }));
    expect((await post('claude_code')).body.code).toBe('session_unavailable');
  });
  it.each([
    ['Write', { file_path: 'fixture', content: 'PRIVATE_FILE_BODY' }],
    ['Edit', { file_path: 'fixture', old_string: 'PRIVATE_OLD', new_string: 'PRIVATE_NEW' }],
    ['NotebookEdit', { file_path: 'fixture', new_source: 'PRIVATE_SOURCE' }],
  ] as Array<[string, Record<string, unknown>]>)('strips %s bodies before production HTTP evaluation', async (tool, input) => {
    await connect('claude_code', 'allow');
    await run('claude_code', envelope('claude_code', tool, input));
    expect(received).toHaveLength(1);
    expect(received[0].input).toEqual({ file_path: 'fixture' });
    expect(JSON.stringify(received)).not.toContain('PRIVATE_');
  });
  it('rejects unauthenticated floods before charging the authenticated installation quota', async () => {
    await connect('claude_code', 'deny');
    await visitSequentially(Array.from({ length: 121 }).values(), async () => {
      const response = await request(server).post('/api/evaluate_permission').send({ tool_name: 'Bash' });
      expect(response.body).toMatchObject({ status: 'outage', code: 'session_unavailable' });
    });
    expect(received).toHaveLength(0);
    expect((await post('claude_code')).body.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(received).toHaveLength(1);
  });
  it('expires owner hand-off without deferring and removes it on verified recovery', async () => {
    await writeOwnerHookHandoff(runDir, 60000);
    const path = join(runDir, 'hook-outage-handoff.json');
    const state = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...state, createdAt: Date.now() - 60001, expiresAt: Date.now() - 1 }), { mode: 0o600 });
    expect(nativeDecision('claude_code', (await run('claude_code')).stdout, 0)).toBe('ask');
    await connect('claude_code', 'deny');
    expect(nativeDecision('claude_code', (await run('claude_code')).stdout, 0)).toBe('deny');
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('never grants console or policy mutation access to a read-only hook credential', async () => {
    const profile = (await readHookProfile(runDir, 'claude_code'))!;
    for (const endpoint of ['/api/permissions/status', '/api/permissions/authority']) {
      expect((await request(server).get(endpoint).set('Authorization', `Bearer ${profile.token}`)).status).toBe(401);
    }
    expect((await request(server).post('/api/permissions/authority').set('Authorization', `Bearer ${profile.token}`)
      .send({ mode: 'off' })).status).toBe(401);
  });
  it('keeps owner hand-off separate, still evaluates, and clears it only on authenticated recovery', async () => {
    await writeOwnerHookHandoff(runDir, 60000);
    expect((await run('claude_code')).stdout).toBe('');
    expect(JSON.parse(await readFile(join(runDir, 'hook-outage-handoff.json'), 'utf8')).version).toBe(1);
    await connect('claude_code', 'deny');
    expect(nativeDecision('claude_code', (await run('claude_code')).stdout, 0)).toBe('deny');
    await expect(stat(join(runDir, 'hook-outage-handoff.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const diagnostics = await readFile(getPermissionHookDiagnosticsPath(home), 'utf8');
    expect(diagnostics).toContain('outage_deferred'); expect(diagnostics).toContain('recovered');
  });
});
