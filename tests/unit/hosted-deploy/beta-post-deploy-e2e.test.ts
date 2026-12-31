import { jest } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import os, { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { duplexPair } from 'node:stream';
import { Agent } from 'undici';
import { main } from '../../../scripts/hosted-deploy/beta-post-deploy-e2e.mjs';

const elements = '/api/v1/me/portfolio/elements';
const templates = elements + '/templates';
const billing = '/api/v1/me/billing';
const gateway = '/api/v1/me/supervision-gateway/status';
const keys = '/api/v1/companion/events/push-keys';
const replies = '/api/v1/companion/events/replies';
const scopes = '/api/v1/me/companion/ingest-tokens';
const hook = '/hooks/v1/evaluate';
const sourceSelector = '/ui/companion-tokens.js';
const health = '/api/v1/health';
const ready = '/readyz';
const production = 'https://mcp.dollhousemcp.com';
const urlOf = (scheme: string, host: string) => `${scheme}://${host}`;
const itPosix = process.platform !== 'win32' ? it : it.skip;
const token = () => randomBytes(32).toString('base64url');
const session = token();
const csrf = token();
const consoleAuth = { BETA_E2E_AUTH_TOKEN: `dh_session=${session}; dh_csrf=${csrf}` };
const hookAuth = {
  BETA_E2E_HOOK_TOKEN: 'dhk_' + randomUUID() + '.' + token(),
  BETA_E2E_HOOK_INSTALLATION_ID: randomUUID(),
};
const producer = { BETA_E2E_COMPANION_TOKEN: 'dhc_ing_' + token() };
const all = { ...consoleAuth, ...hookAuth, ...producer };
const installationId = hookAuth.BETA_E2E_HOOK_INSTALLATION_ID;
const sha = randomBytes(20).toString('hex');
const plan = {
  billingEnabled: true, effectiveTier: 'free', modules: [{ module: 'dollhouse' }],
  limits: { maxElements: null, maxStorageBytes: 2000 }, usage: { elements: 1, storageBytes: 137, sessions: 0 },
};
const headersWithoutHsts = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
};
const securityHeaders = {
  ...headersWithoutHsts,
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};

type Call = { method: string; path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };
type Reply = { status?: number; data?: unknown; raw?: string; headers?: Record<string, string> };
type Template = { type: string; name: string; metadata: { description: string }; content: string; tags: string[] };
type Row = { name: string; status: string; detail: string; durationMs: number; requests: { step: string; status: number }[] };
type Receipt = {
  origin: string; ok: boolean; deployment: { version?: string; sha?: string };
  counts: { passed: number; failed: number; skipped: number }; scenarios: Row[];
};

let origin: string;
let dir: string;
let calls: Call[];
let stored: Template | undefined;
let etag: string;
let override: (call: Call) => Reply | undefined;
let transport: Agent | undefined;

function templateRoute({ method, path, body, headers }: Call): Reply {
  if (path === templates && method === 'POST') {
    stored = { type: 'templates', ...body } as Template;
    return { status: 201, data: stored, headers: { etag } };
  }
  if (!stored) return { status: 404, data: { code: 'portfolio_element_not_found' } };
  const item = templates + '/' + stored.name;
  if (path === elements + '?type=templates&tag=' + stored.name) {
    return { data: { elements: [{ name: stored.name, description: stored.metadata.description }] } };
  }
  if (path === item + '/validate' && method === 'POST' && body.content === '') {
    return { data: { valid: false, issues: [{ path: 'content', code: 'required' }] } };
  }
  if (path !== item) return { status: 404 };
  if (method === 'GET') return { data: stored, headers: { etag } };
  if (headers['if-match'] !== etag) return { status: 412 };
  if (method === 'PATCH' && String(body.content).includes('{{')) {
    return { status: 422, data: { code: 'validation_failed', issues: [{ path: 'content', code: 'request_validation' }] } };
  }
  if (method !== 'DELETE') return { status: 405 };
  const { type, name } = stored;
  stored = undefined;
  return { data: { deleted: true, type, name } };
}

function consoleRoute(call: Call): Reply {
  if (call.path === gateway) return { data: { linked: false } };
  if (call.path === scopes) return { data: { tokens: [{ source_scope: 'dollhouse' }] } };
  if (call.path === billing) return { data: plan };
  if (call.path === elements) return { data: { complete: true, elements: [
    { type: 'skills', name: 'Sample', description: 'Example description' },
    { type: 'templates', name: 'Optional' },
  ] } };
  return templateRoute(call);
}

const hookBinding = { _dollhouseHook: { version: 1, installationId } };

function hookResponse(decision: string) {
  return { ...hookBinding, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } };
}

function serveHook(hostPlatform: string, read: object, shell: object) {
  override = ({ path, headers, body }) => {
    if (path !== hook || headers.authorization !== 'Bearer ' + hookAuth.BETA_E2E_HOOK_TOKEN) return undefined;
    // HostedHookRouter validates any supplied platform against the credential.
    if (body.platform !== undefined && body.platform !== hostPlatform) return { status: 400 };
    return { data: { ...hookBinding, ...(body.tool_name === 'Read' ? read : shell) } };
  };
}

function route(call: Call): Reply {
  const { path, headers, body } = call;
  switch (path) {
    case health: return { data: { status: 'ok', sha }, headers: securityHeaders };
    case ready: return { data: { ready: true, version: '2.1.3' } };
    case sourceSelector: return { raw: "const SCOPES = ['agent', 'dollhouse', 'generic'];" };
    case keys:
    case replies:
      if (headers.authorization !== 'Bearer ' + producer.BETA_E2E_COMPANION_TOKEN) return { status: 401 };
      return { data: path === keys ? { push_keys: [] } : { replies: [] } };
    case hook:
      if (headers.authorization !== 'Bearer ' + hookAuth.BETA_E2E_HOOK_TOKEN) return { status: 503 };
      return { data: hookResponse(body.tool_name === 'Read' ? 'allow' : 'deny') };
    default:
      return headers.cookie ? consoleRoute(call) : { status: 403 };
  }
}

function respond(res: ServerResponse, reply: Reply) {
  res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers });
  res.end(reply.raw ?? JSON.stringify(reply.data ?? {}));
}

const server = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const call = { path: req.url!, method: req.method!, headers: req.headers, body: text ? JSON.parse(text) : {} };
  calls.push(call);
  respond(res, override(call) ?? route(call));
});

// Keep the HTTP parser, server, fetch and redirect handling in the loop
// even in workers that prohibit binding a TCP port. Never contact the WAN.
async function startServer() {
  const error = await new Promise<NodeJS.ErrnoException | undefined>(resolve => {
    server.once('error', resolve);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  if (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    server.keepAliveTimeout = 0;
    transport = new Agent({
      connect(_options, connected) {
        const [client, peer] = duplexPair();
        server.emit('connection', peer);
        connected(null, client as Socket);
      },
    });
    return 'http://127.0.0.1';
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback address');
  return 'http://127.0.0.1:' + address.port;
}

beforeAll(async () => {
  origin = await startServer();
  dir = mkdtempSync(join(tmpdir(), 'beta-rig-'));
  const realFetch = globalThis.fetch;
  // Always route even default/production URL tests to this local fixture.
  jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const targetUrl = typeof input === 'string' || input instanceof URL ? input : input.url;
    const url = new URL(targetUrl);
    const options = { ...init, dispatcher: transport };
    return realFetch(origin + url.pathname + url.search, options);
  });
});

beforeEach(() => {
  calls = [];
  stored = undefined;
  etag = '"sha256:' + randomBytes(32).toString('hex') + '"';
  override = () => undefined;
});

afterAll(async () => {
  jest.restoreAllMocks();
  await transport?.destroy();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { force: true, recursive: true });
});

async function invoke(args: string[], env: Record<string, string> = {}) {
  const lines: string[] = [];
  const exit = await main(args, env, (line: string) => lines.push(line));
  return { exit, output: lines.join('\n') };
}

async function run(env: Record<string, string> = {}, args: string[] = [], base = origin) {
  const file = join(dir, randomUUID());
  const cli = base ? ['--base-url', base] : [];
  const result = await invoke([...cli, ...args, '--json-out', file, '--md-out', file + '.md'], env);
  const json = readFileSync(file, 'utf8');
  const md = readFileSync(file + '.md', 'utf8');
  expect(md).toBe(result.output);
  const report = JSON.parse(json) as Receipt;
  const row = (name: string) => report.scenarios.find(scenario => scenario.name === name)!;
  return { ...result, report, row, json, md };
}

describe('post-deploy CLI', () => {
  it('exercises all seven contracts with isolated credentials and conditional, idempotent writes', async () => {
    const { exit, report, md } = await run(all, ['--require-auth']);
    expect(report.scenarios.filter(row => row.status !== 'PASS')).toEqual([]);
    expect(exit).toBe(0);
    expect(report.counts).toEqual({ passed: 7, failed: 0, skipped: 0 });
    expect(report.deployment).toEqual({ version: '2.1.3', sha });
    expect(md).toContain('7 passed, 0 failed, 0 skipped');
    expect(md).toContain(sha);
    expect(report.scenarios.every(row => row.durationMs >= 0 && row.requests.length)).toBe(true);
    const writes = calls.filter(call => call.method !== 'GET' && call.path !== hook);
    expect(writes.map(call => call.method)).toEqual(['POST', 'POST', 'PATCH', 'DELETE']);
    const name = writes[0].body.name;
    expect(name).toMatch(/^e2e-beta-canary-[a-f\d-]{36}$/u);
    expect(writes[0].body.tags).toContain(name);
    expect(writes[3].path).toBe(templates + '/' + name);
    expect(calls[calls.indexOf(writes[3]) + 1]).toMatchObject({ method: 'GET', path: writes[3].path });
    expect(stored).toBeUndefined();
    expect(new Set(writes.map(call => call.headers['idempotency-key'])).size).toBe(writes.length);
    for (const { headers } of writes) {
      expect(headers).toMatchObject({ origin, 'x-console-request': '1', 'x-csrf-token': csrf,
        cookie: consoleAuth.BETA_E2E_AUTH_TOKEN, 'idempotency-key': expect.stringMatching(/^[a-f\d-]{36}$/u) });
    }
    expect(calls.filter(call => call.path === hook).map(call => call.body.tool_name)).toEqual(['Read', 'Read', 'Bash']);
    for (const call of calls) {
      if (call.path.startsWith('/api/v1/me/') && call.headers.cookie) {
        expect(call.headers.authorization).toBeUndefined();
        if (call.method === 'GET') expect(call.headers.cookie).toBe('dh_session=' + session);
      } else {
        expect(call.headers.cookie).toBeUndefined();
        expect(call.headers['x-csrf-token']).toBeUndefined();
      }
    }
  });

  it('defaults to beta and identifies every missing credential without attempting authenticated requests', async () => {
    const { report, exit, md } = await run({}, [], '');
    expect(report.origin).toBe('https://beta.dollhousemcp.com');
    expect(exit).toBe(0);
    expect(report.counts).toEqual({ passed: 2, failed: 0, skipped: 5 });
    expect(report.scenarios.slice(2).every(row => row.status === 'SKIPPED_NO_CRED')).toBe(true);
    expect(md).toContain('SKIPPED_NO_CRED');
    expect(calls).toHaveLength(6);
    expect(calls.find(call => call.path === hook)?.headers.authorization).toMatch(/^Bearer invalid-/u);
    expect(calls.filter(call => call.path !== hook).some(call => call.headers.authorization || call.headers.cookie)).toBe(false);
  });

  it('fails --require-auth on even one missing installation ID', async () => {
    const { report, row, exit, md } = await run({ ...all, BETA_E2E_HOOK_INSTALLATION_ID: '' }, ['--require-auth']);
    expect(exit).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.counts).toEqual({ passed: 6, failed: 0, skipped: 1 });
    expect(row('hook_wire_evaluate').status).toBe('SKIPPED_NO_CRED');
    expect(md).toContain('Required authenticated checks were skipped');
  });

  it('limits a raw console session to reads and never uses it as a producer bearer', async () => {
    const { row, exit } = await run({ BETA_E2E_AUTH_TOKEN: session });
    expect(exit).toBe(0);
    expect(row('element_lifecycle_canary').status).toBe('SKIPPED_NO_CRED');
    expect(row('companion_contract').status).toBe('SKIPPED_NO_CRED');
    expect(row('portfolio_and_console_perf').status).toBe('PASS');
    expect(calls.filter(call => call.path !== hook).every(call => call.method === 'GET')).toBe(true);
    expect(calls.some(call => call.headers.authorization?.includes(session))).toBe(false);
  });

  it('routes a dhc_ing_ auth token only to the companion contract and never sends a cookie', async () => {
    const ingest = producer.BETA_E2E_COMPANION_TOKEN;
    const { row, exit } = await run({ BETA_E2E_AUTH_TOKEN: ingest });
    expect(exit).toBe(0);
    expect(row('companion_contract').status).toBe('PASS');
    expect(row('portfolio_and_console_perf').status).toBe('SKIPPED_NO_CRED');
    const authenticated = calls.filter(call => call.headers.authorization === 'Bearer ' + ingest);
    expect(authenticated.map(call => call.path)).toEqual([keys, replies]);
    expect(calls.every(call => call.headers.cookie === undefined)).toBe(true);
  });

  it.each([production, 'https://MCP.DollhouseMCP.com.:8443', 'https://%6dcp.dollhousemcp.com',
    'https://evil.example', 'https://dollhousemcp.com', urlOf('https', [169, 254, 169, 254].join('.')), 'https://beta.dollhousemcp.com.',
    urlOf('http', 'example.org'), urlOf('http', 'localhost.example.org'), urlOf('http', '127.0.0.1.example.org'),
    urlOf('ftp', 'localhost'), 'https://user:' + session + '@beta.dollhousemcp.com',
    'https://beta.dollhousemcp.com/?q=' + session, 'https://beta.dollhousemcp.com/#fragment',
  ])('refuses an unsafe target before the first request (%#)', async base => {
    const { exit, output } = await invoke(['--base-url', base], all);
    expect(exit).toBe(2);
    expect(output).not.toContain(session);
    expect(calls).toHaveLength(0);
  });

  it.each([urlOf('http', 'localhost'), urlOf('http', '[::1]'), urlOf('http', '127.42.0.1'), 'https://localhost'])(
    'allows loopback origin %s by default', async base => {
      const { exit, report } = await run({}, [], base);
      expect(exit).toBe(0);
      expect(report.origin).toBe(base);
    });

  it('requires explicit trust for a custom HTTPS host even in read-only mode', async () => {
    const base = 'https://staging.example';
    expect((await invoke(['--base-url', base, '--allow-production-readonly'], all)).exit).toBe(2);
    expect(calls).toHaveLength(0);
    const { exit, report } = await run(all, ['--allow-custom-host'], base);
    expect(exit).toBe(0);
    expect(report.origin).toBe(base);
  });

  it.each([production, urlOf('http', 'staging.example')])('keeps production and transport restrictions for %s', async base => {
    expect((await invoke(['--base-url', base, '--allow-custom-host'], all)).exit).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it.each([production + '.', 'https://beta.dollhousemcp.com.'])('rejects trailing dots even with both opt-ins on %s', async base => {
    const { exit, output } = await invoke(['--base-url', base, '--allow-production-readonly', '--allow-custom-host'], all);
    expect(exit).toBe(2);
    expect(output).toContain('trailing dot');
    expect(calls).toHaveLength(0);
  });

  it.each(['loopback', 'production'])('enforces GET-only even with every credential on %s', async host => {
    const base = host === 'production' ? production : origin;
    const { exit, row, report } = await run(all, ['--allow-production-readonly'], base);
    expect(exit).toBe(0);
    expect(report.counts).toEqual({ passed: 5, failed: 0, skipped: 2 });
    expect(row('element_lifecycle_canary').status).toBe('SKIPPED_READONLY');
    expect(row('hook_wire_evaluate').status).toBe('SKIPPED_READONLY');
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    expect(calls.some(call => call.path === hook)).toBe(false);
  });

  it('does not waive required scenarios or transport safety in read-only mode', async () => {
    const flags = ['--allow-production-readonly', '--require-auth'];
    expect((await invoke([...flags, '--base-url', urlOf('http', 'example.org')], all)).exit).toBe(2);
    expect(calls).toHaveLength(0);
    expect((await run(all, flags, production)).exit).toBe(1);
  });

  describe.each(['--env-file', '--json-out', '--md-out'])('%s path validation', option => {
    it.each([
      ['an empty path', ''],
      ['a NUL byte', 'file\0name'],
      ['a parent segment', 'subdir/../file'],
      ['a backslash-delimited parent segment', 'subdir\\..\\file'],
    ])('rejects %s before the first request', async (_reason, suffix) => {
      // Keep the original segments intact so the CLI sees them before normalization.
      const rawPath = suffix && `${dir}/${session}-${suffix}`;
      const { exit, output } = await invoke([option, rawPath]);
      expect(exit).toBe(2);
      expect(output).toContain(option);
      expect(output).not.toContain(session);
      expect(calls).toHaveLength(0);
    });
  });

  it('still writes receipts under the temporary root when the home directory is missing', async () => {
    const home = jest.spyOn(os, 'homedir').mockReturnValue(join(dir, randomUUID()));
    try {
      expect((await run()).exit).toBe(0);
    } finally {
      home.mockRestore();
    }
  });

  it('rejects paths before any request when no CLI root can be resolved', async () => {
    const missing = join(dir, randomUUID());
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(missing);
    const home = jest.spyOn(os, 'homedir').mockReturnValue(missing);
    const temp = jest.spyOn(os, 'tmpdir').mockReturnValue(missing);
    try {
      // Simulate a minimal container without the extra macOS /tmp root.
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      const { exit, output } = await invoke(['--json-out', join(dir, randomUUID())]);
      expect(exit).toBe(2);
      expect(output).toContain('Could not resolve any allowed directory');
      expect(calls).toHaveLength(0);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      temp.mockRestore();
      home.mockRestore();
      cwd.mockRestore();
    }
  });

  itPosix('rejects a parent symlink outside the remaining roots even when home is missing', async () => {
    const link = join(dir, randomUUID());
    symlinkSync(parse(dir).root, link);
    const home = jest.spyOn(os, 'homedir').mockReturnValue(join(dir, randomUUID()));
    try {
      const { exit, output } = await invoke(['--env-file', join(link, randomUUID())]);
      expect(exit).toBe(2);
      expect(output).toContain('outside');
      expect(calls).toHaveLength(0);
    } finally {
      home.mockRestore();
    }
  });

  it('refuses --env-file before opening it when POSIX ownership checks are unavailable', async () => {
    const getuid = process.getuid;
    try {
      delete process.getuid;
      const { exit, output } = await invoke(['--env-file', join(dir, randomUUID())], all);
      expect(exit).toBe(2);
      expect(output).toContain('requires POSIX ownership and mode checks');
      expect(calls).toHaveLength(0);
    } finally {
      if (getuid) process.getuid = getuid;
    }
  });

  itPosix('loads a quoted 0600 dotenv file, honoring the process environment and ignoring unrelated entries', async () => {
    const path = join(dir, randomUUID());
    const lines = Object.entries({ ...all, BETA_E2E_HOOK_TOKEN: token(), NODE_OPTIONS: token() })
      .map(([key, value]) => `${key}="${value}"`);
    writeFileSync(path, lines.join('\n'), { mode: 0o600 });
    const { exit, report } = await run({ BETA_E2E_HOOK_TOKEN: hookAuth.BETA_E2E_HOOK_TOKEN }, ['--env-file', path]);
    expect(exit).toBe(0);
    expect(report.counts.passed).toBe(7);
  });

  itPosix.each([0o400, 0o640, 0o644, 0o700])('refuses env files with mode %i', async mode => {
    const path = join(dir, randomUUID());
    writeFileSync(path, 'BETA_E2E_AUTH_TOKEN=' + session, { mode: 0o600 });
    chmodSync(path, mode);
    const { exit, output } = await invoke(['--env-file', path], all);
    expect(exit).toBe(2);
    expect(output).toContain('0600');
    expect(calls).toHaveLength(0);
  });

  itPosix('rejects symlinked env files', async () => {
    const file = join(dir, randomUUID());
    writeFileSync(file, session, { mode: 0o600 });
    symlinkSync(file, file + '.link');
    expect((await invoke(['--env-file', file + '.link'])).exit).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it('does not overwrite an existing file with a receipt', async () => {
    const file = join(dir, randomUUID());
    writeFileSync(file, session);
    expect((await invoke(['--base-url', origin, '--json-out', file])).exit).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe(session);
  });

  itPosix('does not create a receipt through a dangling symlink', async () => {
    const file = join(dir, randomUUID());
    symlinkSync(file, file + '.link');
    expect((await invoke(['--md-out', file + '.link'])).exit).toBe(2);
    expect(existsSync(file)).toBe(false);
  });

  itPosix('rejects a receipt directory redirected while the checks run', async () => {
    const parent = mkdtempSync(join(dir, 'receipts-'));
    const moved = parent + '-moved';
    override = call => {
      if (call.path === health) {
        renameSync(parent, moved);
        symlinkSync(moved, parent);
      }
      return undefined;
    };
    const { exit, output } = await invoke(['--json-out', join(parent, 'report.json')]);
    expect(exit).toBe(2);
    expect(output).toContain('Directory changed for --json-out');
    expect(existsSync(join(moved, 'report.json'))).toBe(false);
  });

  it('never echoes invalid credential arguments, malformed config or hostile report fields', async () => {
    const secret = randomBytes(20).toString('hex');
    const badArgs = await invoke(['--auth-token=' + secret]);
    const badCookie = await invoke([], { BETA_E2E_AUTH_TOKEN: 'dh_session=' + session + '; unrelated=' + secret });
    expect([badArgs.exit, badCookie.exit]).toEqual([2, 2]);
    expect(calls).toHaveLength(0);
    const payload = ['Bearer ' + all.BETA_E2E_HOOK_TOKEN, ...Object.values(all), secret].join(' ');
    override = call => {
      if (call.path === health) return { data: { status: 'ok', version: payload, sha: secret },
        headers: { ...securityHeaders, 'set-cookie': 'other=' + secret } };
      if (call.path === ready) return { data: { ready: true, version: secret } };
      if (call.path === billing) return { raw: payload };
      if (call.path === gateway && call.headers.cookie) return { status: 500, data: { detail: payload } };
      return undefined;
    };
    const { output, json, md, report, exit } = await run({ ...all, BETA_E2E_AUTH_TOKEN: 'dh_session=' + secret + '; dh_csrf=' + csrf });
    expect(exit).toBe(1);
    expect(report.deployment).toEqual({});
    for (const text of [badArgs.output, badCookie.output, output, json, md]) {
      for (const forbidden of [secret, session, csrf, ...Object.values(all), 'Bearer ', 'dh_session=', 'dh_csrf=']) {
        expect(text).not.toContain(forbidden);
      }
    }
  });
});

describe('zero-residue lifecycle', () => {
  const scenario = 'element_lifecycle_canary';
  const failures: Record<string, (call: Call, reads: number) => Reply | undefined> = {
    readback: ({ method }, reads) => reads === 1 && method === 'GET' ? { status: 500 } : undefined,
    summary: ({ path }) => path.includes('?type=templates') ? { data: { elements: [] } } : undefined,
    validation: ({ path }) => path.endsWith('/validate') ? { data: { valid: true, issues: [] } } : undefined,
    edit: ({ method }) => method === 'PATCH' ? { status: 422, data: { code: 'wrong_reason' } } : undefined,
    unchanged: ({ method }, reads) => reads === 2 && method === 'GET'
      ? { data: { content: 'changed' }, headers: { etag } } : undefined,
  };

  it.each(Object.keys(failures))('removes the canary after a failed %s assertion', async step => {
    let reads = 0;
    override = call => {
      if (call.path.startsWith(templates + '/') && call.method === 'GET') reads++;
      return failures[step](call, reads);
    };
    const { row, exit } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).status).toBe('FAIL');
    expect(row(scenario).requests.slice(-2).map(req => req.status)).toEqual([200, 404]);
    expect(calls.some(call => call.method === 'DELETE')).toBe(true);
    expect(stored).toBeUndefined();
  });

  it.each([201, 500])('recovers a committed create even with an unreadable %i receipt', async status => {
    override = call => {
      if (call.path !== templates) return undefined;
      templateRoute(call);
      return { status, raw: '{' };
    };
    const { row, exit } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).requests.slice(-3).map(req => req.status)).toEqual([200, 200, 404]);
    expect(stored).toBeUndefined();
  });

  it('refreshes If-Match if a broken server persists an invalid edit', async () => {
    const initial = etag;
    override = call => {
      if (call.method !== 'PATCH') return undefined;
      etag = '"v2"';
      return { data: stored, headers: { etag } };
    };
    const { exit, row } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).detail).toContain('HTTP 200');
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.headers['if-match'])).toEqual([initial, etag]);
    expect(stored).toBeUndefined();
  });

  it('leaves a colliding name untouched', async () => {
    override = call => call.path === templates ? { status: 409, data: { code: 'portfolio_element_exists' } } : undefined;
    const { row, exit } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).requests).toHaveLength(1);
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
  });

  it('refuses to retry deletion against an untagged replacement', async () => {
    override = call => {
      if (call.method !== 'DELETE' || !stored) return undefined;
      stored.tags = [];
      return { status: 412 };
    };
    const { row, exit } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).detail).toContain('Cleanup failed');
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('reports a lost delete receipt and still checks for absence', async () => {
    override = call => {
      if (call.method !== 'DELETE') return undefined;
      templateRoute(call);
      return { status: 500 };
    };
    const { row, exit } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).requests.at(-1)?.status).toBe(404);
    expect(stored).toBeUndefined();
  });

  it('fails loudly and identifies the canary if deletion claims success but leaves residue', async () => {
    override = call => call.method === 'DELETE' ? { data: { deleted: true, type: 'templates', name: stored?.name } } : undefined;
    const { row, exit } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row(scenario).status).toBe('FAIL');
    expect(row(scenario).detail).toContain('Cleanup failed for ' + stored?.name);
    expect(row(scenario).requests.at(-1)?.status).toBe(200);
  });
});

describe('deployed API contracts', () => {
  it.each([200, 302, 404, 429, 500])('rejects a fail-closed probe returning %i and finishes the remaining checks', async status => {
    override = call => call.path === keys && !call.headers.authorization ? { status } : undefined;
    const { row, exit } = await run(all);
    expect(exit).toBe(1);
    expect(row('unauthenticated_fail_closed')).toMatchObject({ status: 'FAIL', requests: expect.any(Array) });
    expect(row('unauthenticated_fail_closed').requests).toHaveLength(4);
    expect(row('supervision_gateway_status').status).toBe('PASS');
  });

  it.each([replies, gateway, hook])('detects a server error from the protected route %s', async path => {
    override = call => call.path === path ? { status: 500 } : undefined;
    expect((await run()).row('unauthenticated_fail_closed').status).toBe('FAIL');
  });

  it.each([301, 302, 303, 307, 308])('never forwards credentials on HTTP %i', async status => {
    override = call => call.path === billing ? { status, headers: { location: '/redirected?' + session } } : undefined;
    const { exit, row, json, md } = await run(consoleAuth);
    expect(exit).toBe(1);
    expect(row('portfolio_and_console_perf').detail).toContain('redirect');
    expect(calls.some(call => call.path.startsWith('/redirected'))).toBe(false);
    expect(json + md).not.toContain(session);
  });

  it.each([
    [health, { data: { status: 'ok' } }],
    [health, { data: { status: 'ok' }, headers: headersWithoutHsts }],
    [health, { data: { status: 'not_ready' }, headers: securityHeaders }],
    [ready, { data: { ready: 'true' } }],
    [ready, { status: 503, data: { ready: false } }],
  ] as const)('requires real readiness and security headers (%#)', async (path, reply) => {
    override = call => call.path === path ? reply : undefined;
    expect((await run()).row('health_and_readiness').status).toBe('FAIL');
  });

  it.each([
    [elements, { elements: [{ name: 'Card', type: 'skills', description: '  ' }] }],
    [elements, { complete: false, elements: [] }],
    [billing, { ...plan, usage: { ...plan.usage, storageBytes: -1 } }],
    [billing, { ...plan, effectiveTier: undefined }],
    [billing, { ...plan, limits: {} }],
  ] as const)('detects invalid portfolio summaries and plan aggregates (%#)', async (path, data) => {
    override = call => call.path === path ? { data } : undefined;
    expect((await run(consoleAuth)).row('portfolio_and_console_perf').status).toBe('FAIL');
  });

  it('enforces the per-read latency budget without sleeping', async () => {
    let time = 0;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => time);
    try {
      override = call => {
        if (call.path === billing) time += 5001;
        return undefined;
      };
      const { row } = await run(consoleAuth);
      expect(row('portfolio_and_console_perf')).toMatchObject({ status: 'FAIL', durationMs: 5001 });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    [keys, { data: { push_keys: [{}] } }],
    [replies, { data: { replies: 'not a mailbox' } }],
    [sourceSelector, { raw: "const SCOPES = ['generic']; // 'dollhouse'" }],
  ] as const)('checks source discovery, push keys and mailbox shape (%#)', async (path, reply) => {
    override = call => call.path === path && (call.headers.authorization || path === sourceSelector) ? reply : undefined;
    const { exit, row } = await run(producer);
    expect(exit).toBe(1);
    expect(row('companion_contract').status).toBe('FAIL');
  });

  it('recognizes a pending dollhouse reply without acknowledging it or printing its envelope', async () => {
    const alg = 'x25519-hkdf-sha256-aes256gcm-v1';
    const key = { alg, key_id: randomUUID(), device_id: randomUUID(), public_key: token() };
    const reply = { alg, key_id: key.key_id, reply_id: randomUUID(), alert_id: randomUUID(),
      source: 'dollhouse', epk: token(), nonce: randomBytes(12).toString('base64url'), ct: token() };
    override = call => {
      if (!call.headers.authorization) return undefined;
      if (call.path === keys) return { data: { push_keys: [key] } };
      if (call.path === replies) return { data: { replies: [reply] } };
      return undefined;
    };
    const { row, exit, json, md } = await run(producer);
    expect(exit).toBe(0);
    expect(row('companion_contract').detail).toContain('dollhouse in the reply mailbox');
    expect(calls.some(call => call.path.includes('/ack') || call.path === sourceSelector)).toBe(false);
    expect(json + md).not.toContain(reply.ct);
    expect(json + md).not.toContain(key.public_key);
  });

  it('discovers the deployed selector without provisioning a token for an empty account', async () => {
    override = call => call.path === scopes ? { data: { tokens: [] } } : undefined;
    const { row, exit } = await run(all);
    expect(exit).toBe(0);
    expect(row('companion_contract').detail).toContain('dollhouse in the console selector');
    expect(calls.find(call => call.path === sourceSelector)?.headers.authorization).toBeUndefined();
    expect(calls.filter(call => call.path === scopes).map(call => call.method)).toEqual(['GET']);
  });

  it.each([
    ['windsurf', { allowed: true }, { allowed: false }],
    ['codex', {}, hookResponse('deny')],
    ['cursor', { permission: 'allow' }, { permission: 'ask' }],
    ['gemini', { decision: 'allow' }, { decision: 'deny' }],
    ['antigravity', { decision: 'allow' }, { decision: 'ask' }],
    ['claude_code', hookResponse('allow'), hookResponse('ask')],
    ['vscode', hookResponse('allow'), hookResponse('deny')],
    ['custom', hookResponse('allow'), hookResponse('deny')],
  ] as const)('accepts the %s hook format without console credentials', async (platform, read, shell) => {
    serveHook(platform, read, shell);
    const { exit, row } = await run(hookAuth);
    expect(exit).toBe(0);
    expect(row('hook_wire_evaluate').status).toBe('PASS');
    expect(row('hook_wire_evaluate').requests.map(req => req.step)).toEqual(['Evaluate Read', 'Evaluate Bash']);
  });

  it.each([
    ['windsurf', { allowed: 'true' }, { allowed: false }],
    ['windsurf', { allowed: true }, { allowed: 0 }],
    ['windsurf', { allowed: false }, { allowed: false }],
    ['windsurf', { allowed: true }, { allowed: true }],
    ['windsurf', { allowed: true, decision: 'allow' }, { allowed: false }],
    ['windsurf', { allowed: true }, hookResponse('deny')],
    ['claude_code', { allowed: true }, { allowed: false }],
    ['claude_code', {}, hookResponse('deny')],
    ['codex', { _dollhouseHook: { version: 1, installationId: randomUUID() } }, hookResponse('deny')],
    ['codex', { status: 'outage' }, hookResponse('deny')],
    ['codex', {}, {}],
    ['codex', {}, hookResponse('allow')],
    ['codex', {}, { decision: 'deny' }],
  ] as const)('rejects malformed or unsafe %s hook results (%#)', async (platform, read, shell) => {
    serveHook(platform, read, shell);
    const { exit, row } = await run(hookAuth);
    expect(exit).toBe(1);
    expect(row('hook_wire_evaluate').status).toBe('FAIL');
  });

  it.each([
    hookResponse('approve'), hookResponse('allow'), { ...hookResponse('deny'), decision: 'allow' },
    { ...hookResponse('ask'), _dollhouseHook: { version: 1, installationId: randomUUID() } },
    { decision: 'deny' }, { _dollhouseHook: { version: 1, installationId } },
  ])('requires the exact installation and an explicit non-allow shell result (%#)', async data => {
    override = call => call.path === hook && call.body.tool_name === 'Bash' ? { data } : undefined;
    expect((await run(hookAuth)).row('hook_wire_evaluate').status).toBe('FAIL');
  });

  it('supports an explicit ask and linked gateway status', async () => {
    override = call => {
      if (call.body.tool_name === 'Bash') return { data: { decision: 'ask', _dollhouseHook: { version: 1, installationId } } };
      if (call.path === gateway && call.headers.cookie) return { data: { linked: true, status: 'ok', ready: true } };
      return undefined;
    };
    const { row, exit } = await run(all);
    expect(exit).toBe(0);
    expect(row('supervision_gateway_status').detail).toBe('Gateway linked.');
    expect(row('hook_wire_evaluate').status).toBe('PASS');
  });

  it.each([
    { status: 500 }, { data: { linked: 'false' } }, { data: { linked: true } },
    { data: { linked: true, ready: false } }, { data: { linked: true, ready: 'true' } },
  ])('fails on a broken gateway (%#)', async reply => {
    override = call => call.path === gateway && call.headers.cookie ? reply : undefined;
    expect((await run(consoleAuth)).row('supervision_gateway_status').status).toBe('FAIL');
  });
});
