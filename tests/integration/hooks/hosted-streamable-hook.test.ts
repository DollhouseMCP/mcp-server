import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import request from 'supertest';
import { createHttpTestEnvironment, type HttpTestEnvironment } from '../../helpers/httpTransportHelper.js';
import { hostedHookFixture } from '../../helpers/hostedHookFixture.js';
import { createHostedHookRouter } from '../../../src/web-console/modules/hooks/HostedHookRouter.js';
import { RuntimeMcpSessionControlService } from '../../../src/web-console/services/runtime/RuntimeMcpSessionControlService.js';
import type { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import type { MCPAQLHandler } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { SkillManager } from '../../../src/elements/skills/SkillManager.js';
import type { MetadataService } from '../../../src/services/MetadataService.js';
import { Skill } from '../../../src/elements/skills/Skill.js';

describe('StreamableHttpServer hosted hook mount and originating live MCP policy', () => {
  let home: string, f: Awaited<ReturnType<typeof hostedHookFixture>>, env: HttpTestEnvironment;
  let client: Client, transport: StreamableHTTPClientTransport, issued: Awaited<ReturnType<typeof f.issue>>;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'hosted-live-mcp-')); f = await hostedHookFixture(home); issued = await f.issue();
    const control = new RuntimeMcpSessionControlService({ store: f.runtime, replicaId: 'hook-fixture' });
    env = await createHttpTestEnvironment({ homeDirOverride: home, userIdSequence: [issued.bound.userId], runtimeSessionControl: control,
      runtimeSession: { userId: issued.bound.userId, accountCorrelationId: randomUUID() }, hostedHookRouter: createHostedHookRouter(f.store, f.service) });
    // This load uses the same live collector and verified session child that
    // bootstrapHostedHooks resolves in production, not the persisted dashboard.
    f.service.options.policy.load = async (userId, sid) => {
      const child = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry').get(sid);
      if (!child || userId !== issued.bound.userId) throw new Error('Missing originating session');
      const tracker = env.container.resolve<ContextTracker>('ContextTracker');
      return tracker.runAsync(tracker.createSessionContext('llm-request', env.sessionContexts.find(s => s.sessionId === sid)!), () =>
        child.resolve<MCPAQLHandler>('mcpAqlHandler').getActiveElementsForGatekeeperPolicy());
    };
    client = new Client({ name: 'claude-code', version: '1' }); transport = new StreamableHTTPClientTransport(new URL(env.runtime.url)); await client.connect(transport);
  }, 20000);
  afterAll(async () => { await transport?.terminateSession(); await client?.close(); await env?.cleanup(); await rm(home, { recursive: true, force: true }); });
  it('runs the live active skill policy and fails closed after the verified MCP connection ends', async () => {
    const session = env.sessionContexts[0], registry = env.container.resolve<SessionContainerRegistry>('SessionContainerRegistry');
    const child = registry.get(session.sessionId)!;
    const tracker = env.container.resolve<ContextTracker>('ContextTracker');
    await tracker.runAsync(tracker.createSessionContext('llm-request', session), async () => {
      const manager = child.resolve<SkillManager>('SkillManager');
      const skill = new Skill({ name: 'hosted-deny', description: 'Hosted fixture policy', gatekeeper: { externalRestrictions: { description: 'Fixture only', denyPatterns: ['Bash:make deploy*'] } } }, 'Fixture rules', child.resolve<MetadataService>('MetadataService'));
      await manager.save(skill, 'hosted-deny.md'); await manager.activateSkill('hosted-deny');
    });
    const post = () => request(env.runtime.app).post('/hooks/v1/evaluate').set('Authorization', 'Bearer ' + issued.token)
      .send({ tool_name: 'Bash', input: { command: 'make deploy' } });
    const r = await post(); expect(r.status).toBe(200); expect(r.body.hookSpecificOutput.permissionDecision).toBe('deny');
    await transport.terminateSession();
    const closed = await post(); expect(closed.status).toBe(503); expect(closed.body.code).toBe('session_unavailable');
  });
  it('owns malformed and oversized native body errors before the SDK parser, without echoing private content', async () => {
    for (const body of ['{"private":"RAW_PRIVATE_SENTINEL",', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { content: 'RAW_PRIVATE_SENTINEL' + 'x'.repeat(270000) } })]) {
      const result = await request(env.runtime.app).post('/hooks/v1/evaluate').set('Content-Type', 'application/json')
        .set('Authorization', 'Bearer ' + issued.token).send(body);
      expect(result.status).toBe(400); expect(result.type).toBe('application/json');
      expect(result.body).toMatchObject({ status: 'outage', code: 'invalid_request' });
      expect(JSON.stringify(result.body)).not.toContain('RAW_PRIVATE_SENTINEL');
    }
  });
});
