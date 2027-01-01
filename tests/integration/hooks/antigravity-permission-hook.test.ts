import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluatePermission } from '../../../src/handlers/mcp-aql/evaluatePermission.js';
import { classifyTool, evaluateCliToolPolicy } from '../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import { ensureHookProfile } from '../../../scripts/permission-hook-profile.mjs';
import { RateLimiterFactory } from '../../../src/utils/RateLimiter.js';

const script = join(process.cwd(), 'scripts', 'pretooluse-antigravity.sh');
const envelope = (name = 'run_command', args: Record<string, unknown> = { CommandLine: 'make deploy' }) => ({
  hookEventName: 'PreToolUse', conversationId: 'conversation-fixture', workspacePaths: ['/workspace'],
  modelName: 'model-fixture', lastUserInput: 'not sent to the evaluator', cwd: '/workspace', stepIdx: 19,
  toolCall: { id: 'call-fixture', name, args },
});

function markReply(text: string, installationId: string | undefined): string {
  if (!installationId) return text;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return JSON.stringify({ ...value, _dollhouseHook: { version: 1, installationId } });
    }
  } catch { /* Keep malformed fixture responses intact. */ }
  return text;
}

describe('Antigravity executable permission adapter', () => {
  let home: string;
  let server: Server;
  let reply: string;
  let status: number;
  let stall: boolean;
  let requests: Array<Record<string, unknown>>;
  let realPolicy: boolean;
  let replyInstallationId: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'antigravity-adapter-'));
    await mkdir(join(home, '.dollhouse', 'run'), { recursive: true });
    const profile = await ensureHookProfile(join(home, '.dollhouse', 'run'), 'antigravity');
    replyInstallationId = profile.installationId;
    reply = '{"decision":"allow"}'; status = 200; stall = false; realPolicy = false; requests = [];
    server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${profile.token}`) {
        res.writeHead(401).end();
        return;
      }
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        void (async () => {
          const parsed = JSON.parse(body);
          requests.push(parsed);
          expect(req.url).toBe('/api/evaluate_permission');
          if (stall) return;
          let text = reply;
          if (realPolicy) text = JSON.stringify(await evaluatePermission(parsed, {
            permissionPromptLimiter: RateLimiterFactory.createPermissionPromptLimiter(), classifyTool, evaluateCliToolPolicy,
            getActiveElements: async () => [{ type: 'ensemble', name: 'fixture', metadata: { name: 'fixture', gatekeeper: {
              externalRestrictions: { description: 'fixture',
                confirmPatterns: ['Bash:make deploy*', 'WebSearch:review *'],
                denyPatterns: ['WebFetch:https://blocked.example/*'],
                allowPatterns: ['Read:*', 'Bash:/tools/reply.sh *', 'Bash:make deploy', 'WebSearch:*', 'WebFetch:*'] },
            } } }],
          }));
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(markReply(text, replyInstallationId));
        })().catch(() => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end('{"error":"fixture_server_error"}');
        });
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    await writeFile(join(home, '.dollhouse', 'run', 'permission-server.port'), String(address.port));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(home, { recursive: true, force: true });
  });

  async function run(payload: unknown = envelope(), environment: NodeJS.ProcessEnv = {}): Promise<Record<string, unknown>> {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.platform === 'win32' ? 'bash' : '/bin/bash', [script], { env: {
        ...process.env, HOME: home, DOLLHOUSE_RUN_DIR: join(home, '.dollhouse', 'run'),
        DOLLHOUSE_SESSION_ID: '', DOLLHOUSE_HOOK_INITIAL_TIMEOUT: '1', ...environment,
      }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout);
  }

  it.each(['explicit-session', '', undefined])('never forwards caller session identity %s', async sessionId => {
    await run(envelope(), { DOLLHOUSE_SESSION_ID: sessionId });
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('session_id');
  });

  it.each(['', undefined])('omits an absent conversation id: %s', async conversationId => {
    await run({ ...envelope(), conversationId });
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('session_id');
  });

  it.each(['allow', 'deny', 'ask', 'force_ask'])('emits exactly the Antigravity %s contract', async decision => {
    reply = JSON.stringify({ decision, reason: 'fixture', overwrite: true });
    expect(await run()).toEqual({ decision, reason: 'fixture' });
  });

  it.each([undefined, 'another-installation'])('rejects an allow reply with installation ID %s', async id => {
    replyInstallationId = id;
    expect(await run()).toMatchObject({ decision: 'ask' });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['run_command', { CommandLine: 'make deploy' }, 'Bash', { command: 'make deploy' }],
    ['edit_file', { Path: '/workspace/a', Replacement: 'value' }, 'Edit', { Path: '/workspace/a', file_path: '/workspace/a' }],
    ['write_file', { Path: '/workspace/a', Content: 'value' }, 'Write', { Path: '/workspace/a', file_path: '/workspace/a' }],
    ['read_file', { Path: '/workspace/a' }, 'Read', { Path: '/workspace/a', file_path: '/workspace/a' }],
    ['search_web', { query: 'a & b', domain: 'example.org' }, 'WebSearch', { query: 'a & b' }],
    ['search_web', { Query: 'two words' }, 'WebSearch', { query: 'two words' }],
    ['read_url_content', { Url: 'https://example.org/?a=b&c=d' }, 'WebFetch', { url: 'https://example.org/?a=b&c=d' }],
    ['read_url_content', { url: 'https://example.org/' }, 'WebFetch', { url: 'https://example.org/' }],
    ['read_url_content', { URL: 'https://example.org/' }, 'WebFetch', { url: 'https://example.org/' }],
    ['call_mcp_tool', { serverName: 'dollhousemcp', toolName: 'mcp_aql_execute', arguments: { operation: 'execute_agent' } }, 'mcp__dollhousemcp__mcp_aql_execute', { operation: 'execute_agent' }],
    ['call_mcp_tool', { tool_name: 'mcp__other__list_items', args: { filter: 'value' } }, 'mcp__other__list_items', { filter: 'value' }],
    ['future_tool', { opaque: ['kept'], enabled: false }, 'future_tool', { opaque: ['kept'], enabled: false }],
  ] as Array<[string, Record<string, unknown>, string, Record<string, unknown>]>)('normalizes %s without losing relevant input', async (name, args, tool, input) => {
    expect(await run(envelope(name, args))).toEqual({ decision: 'allow' });
    expect(requests).toEqual([{ tool_name: tool, input, platform: 'antigravity',
      cwd: '/workspace', model: 'model-fixture', tool_use_id: 'call-fixture' }]);
  });

  it.each([
    ['read_file', { Path: '/workspace/a' }, 'allow'],
    ['search_web', { query: 'topic' }, 'allow'],
    ['search_web', { Query: 'review topic' }, 'ask'],
    ['read_url_content', { Url: 'https://example.org/' }, 'allow'],
    ['read_url_content', { Url: 'https://blocked.example/path' }, 'deny'],
    ['call_mcp_tool', { serverName: 'other', toolName: 'search_web', arguments: { query: 'topic' } }, 'deny'],
    ['run_command', { CommandLine: 'rm -rf /tmp/fixture' }, 'deny'],
    ['run_command', { CommandLine: 'make deploy' }, 'ask'],
    ['run_command', { CommandLine: '/tools/reply.sh --say "one\ntwo"' }, 'allow'],
    ['run_command', { CommandLine: '/tools/reply.sh --say one\nother' }, 'deny'],
    ['run_command', { CommandLine: 'pwd' }, 'deny'],
  ] as Array<[string, Record<string, unknown>, string]>)('uses the actual evaluator for %s -> %s', async (name, args, decision) => {
    realPolicy = true;
    expect(await run(envelope(name, args))).toMatchObject({ decision });
  });

  it.each([
    ['search_web', {}],
    ['search_web', { query: '   ' }],
    ['search_web', { query: ['topic'] }],
    ['search_web', { query: 'topic', Query: 'review topic' }],
    ['read_url_content', { Url: null }],
    ['read_url_content', { Url: 'https://example.org/\nother' }],
    ['read_url_content', { Url: 'https://blocked.example/path', url: 'https://example.org/' }],
  ] as Array<[string, Record<string, unknown>]>)('rejects malformed %s targets before policy evaluation (%j)', async (name, args) => {
    expect(await run(envelope(name, args))).toMatchObject({ decision: 'ask' });
    expect(requests).toHaveLength(0);
  });

  const removal = { operation: 'deactivate_element', element_type: 'ensemble', params: { element_name: 'fixture' } };
  const mcp = { serverName: 'dollhousemcp', toolName: 'mcp_aql_read', arguments: removal };
  it.each([
    [mcp, 'allow'],
    [{ ...mcp, serverName: 'other' }, 'deny'],
    [{ ...mcp, arguments: { ...removal, operations: [{ operation: 'activate_element' }] } }, 'deny'],
    [{ ...mcp, arguments: { operation: 'get_active_elements' } }, 'allow'],
    [{ ...mcp, arguments: { operation: 'get_active_elements', params: { include_instructions: true } } }, 'deny'],
    [{ ...mcp, serverName: 'other', toolName: 'mcp__dollhousemcp__mcp_aql_read' }, 'ask'],
    [{ ...mcp, args: { operation: 'activate_element' } }, 'ask'],
  ] as Array<[Record<string, unknown>, string]>)('verifies the normalized recovery envelope %j', async (args, decision) => {
    realPolicy = true;
    expect(await run(envelope('call_mcp_tool', args))).toMatchObject({ decision });
  });

  it.each(['not json', '{}', 'null', '[]', '{"decision":"invalid"}', '{"decision":"deny","reason":3}', '{"status":"outage"}', '{"decision":"deny"}\n{"decision":"allow"}'])('uses strict outage handling on malformed/outage response %s', async body => {
    reply = body;
    expect(await run()).toMatchObject({ decision: 'ask' });
  });

  it.each(['{broken', '{}', 'null', '[]', '{"toolCall":{"name":"run_command"}}'])('uses strict outage handling on invalid hook input %s', async input => {
    expect(await run(input)).toMatchObject({ decision: 'ask' });
    expect(requests).toHaveLength(0);
  });

  it('uses strict outage handling when no port is discoverable', async () => {
    await unlink(join(home, '.dollhouse', 'run', 'permission-server.port'));
    expect(await run()).toMatchObject({ decision: 'ask' });
    expect(requests).toHaveLength(0);
  });
  it('explicitly allows a low-risk read during an outage', async () => {
    reply = '{"status":"outage"}';
    expect(await run(envelope('read_file', { Path: '/workspace/a' }))).toEqual({ decision: 'allow' });
    expect(requests).toHaveLength(1);
  });
  it('uses strict outage handling on connection refusal', async () => {
    await writeFile(join(home, '.dollhouse', 'run', 'permission-server.port'), '0');
    expect(await run()).toMatchObject({ decision: 'ask' });
  });
  it('makes one attempt within the host deadline even with longer shared settings', async () => {
    stall = true;
    const start = Date.now();
    const result = await run(envelope(), { DOLLHOUSE_HOOK_INITIAL_TIMEOUT: '30', DOLLHOUSE_HOOK_MAX_RETRIES: '3' });
    expect(result).toMatchObject({ decision: 'ask' });
    expect(requests).toHaveLength(1);
    expect(Date.now() - start).toBeLessThan(9000);
  });
  it('uses strict outage handling on HTTP failure even when its body looks like a decision', async () => {
    status = 503; reply = '{"decision":"deny"}';
    expect(await run()).toMatchObject({ decision: 'ask' });
  });
  it('respects Antigravity authority off without making a request', async () => {
    await writeFile(join(home, '.dollhouse', 'run', 'permission-authority.json'), '{"hosts":{"antigravity":{"mode":"off"}}}');
    expect(await run()).toEqual({ decision: 'allow' });
    expect(requests).toHaveLength(0);
  });
});
