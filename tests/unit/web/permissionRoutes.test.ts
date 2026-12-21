/**
 * Unit tests for auto-dollhouse permissionRoutes module.
 *
 * Tests the permission evaluation HTTP routes and decision tracking.
 */

import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { registerPermissionRoutes } from '../../../src/web/routes/permissionRoutes.js';
import {
  _resetPermissionHookStartupRepairSummaryForTests,
  getPermissionHookDiagnosticsPath,
  getPermissionHookMarkerPath,
  installPermissionHook,
  repairPermissionHooksOnStartup,
} from '../../../src/utils/permissionHooks.js';

function createMockHandler(readResult?: unknown) {
  return {
    handleRead: jest.fn().mockResolvedValue(
      readResult ?? [{
        success: true,
        data: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
          },
        },
      }]
    ),
  } as any;
}

function createApp(handler: any, options?: { homeDir?: string; hostPlatform?: string; verifiedSessionId?: string; membershipCurrent?: boolean }) {
  const app = express();
  const router = express.Router();
  const hostPlatform = options?.hostPlatform ?? 'claude_code';
  const sessionId = options?.verifiedSessionId ?? 'verified-session';
  // Unit route/format fixtures inject a trusted connection explicitly. The installed
  // end-to-end suite separately exercises production credentials and presence.
  registerPermissionRoutes(router, handler, { ...options,
    verifyHookCredential: async () => ({ installationId: 'fixture-installation', hostPlatform,
      bindingMode: 'host-strictest-union', scope: 'permission:evaluate' }),
    hookSessions: { isCurrent: async () => options?.membershipCurrent ?? true, list: async () => [{ id: sessionId, hostPlatform, connectionId: sessionId, isActive: async () => true,
      evaluate: async input => {
        const results = await handler.handleRead({ operation: 'evaluate_permission', params: { ...input, platform: 'antigravity' } });
        const result = Array.isArray(results) ? results[0] : results;
        if (!result?.success) return { status: 'outage', code: 'evaluation_failed' };
        const data = result.data;
        if (data?.status === 'outage') return data;
        const decision = data?.hookSpecificOutput?.permissionDecision ?? data?.permission ?? data?.decision ??
          (hostPlatform === 'codex' && data && Object.keys(data).length === 0 ? 'allow' : undefined);
        if (!['allow', 'ask', 'deny'].includes(decision)) return { status: 'outage', code: 'invalid_decision' };
        return { decision, reason: data?.hookSpecificOutput?.permissionDecisionReason ?? data?.reason };
      } } ] },
  });
  app.use('/api', router);
  return app;
}

describe('permissionRoutes', () => {
  let runDir: string;
  let latestPortFile: string;
  let previousRunDir: string | undefined;
  let tempHome: string;

  beforeAll(async () => {
    previousRunDir = process.env.DOLLHOUSE_RUN_DIR;
    runDir = await mkdtemp(join(tmpdir(), 'permission-routes-run-'));
    latestPortFile = join(runDir, 'permission-server.port');
    process.env.DOLLHOUSE_RUN_DIR = runDir;
  });

  afterAll(async () => {
    if (previousRunDir === undefined) delete process.env.DOLLHOUSE_RUN_DIR;
    else process.env.DOLLHOUSE_RUN_DIR = previousRunDir;
    await rm(runDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'permission-routes-home-'));
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    _resetPermissionHookStartupRepairSummaryForTests();
  });

  afterEach(async () => {
    _resetPermissionHookStartupRepairSummaryForTests();
    await unlink(latestPortFile).catch(() => {});
    await rm(tempHome, { recursive: true, force: true });
    await rm(runDir, { recursive: true, force: true });
  });

  describe('POST /api/evaluate_permission', () => {
    it('should return allow for a valid request', async () => {
      const handler = createMockHandler();
      const app = createApp(handler);

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'npm test' }, platform: 'claude_code' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        _dollhouseHook: { version: 1, installationId: 'fixture-installation' },
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      });
      expect(handler.handleRead).toHaveBeenCalledWith({
        operation: 'evaluate_permission',
        params: {
          tool_name: 'Bash',
          input: { command: 'npm test' },
          platform: 'antigravity',
        },
      });
    });

    it.each(['allow', 'deny'])('a membership change cannot weaken a still-active %s decision', async decision => {
      const handler = createMockHandler([{ success: true, data: { decision } }]);
      const response = await request(createApp(handler, { membershipCurrent: false })).post('/api/evaluate_permission')
        .send({ tool_name: 'Bash' });
      if (decision === 'deny') expect(response.body.hookSpecificOutput.permissionDecision).toBe('deny');
      else expect(response.body).toMatchObject({ status: 'outage', code: 'session_unavailable' });
    });

    it('rejects caller session claims without invoking any policy', async () => {
      const handler = createMockHandler();
      const response = await request(createApp(handler)).post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', session_id: 'caller-session' });
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({ status: 'outage', code: 'session_unavailable' });
      expect(handler.handleRead).not.toHaveBeenCalled();
    });

    it('should pass cwd through to evaluate_permission for the ownership policy (Issue #3153)', async () => {
      const handler = createMockHandler();
      const app = createApp(handler);

      await request(app)
        .post('/api/evaluate_permission')
        .send({
          tool_name: 'Bash',
          input: { command: 'gh pr merge 42' },
          platform: 'claude_code',
          cwd: '/work/repo',
        });

      expect(handler.handleRead).toHaveBeenCalledWith({
        operation: 'evaluate_permission',
        params: {
          tool_name: 'Bash',
          input: { command: 'gh pr merge 42' },
          platform: 'antigravity',
          cwd: '/work/repo',
        },
      });
    });

    it('reports an outage when tool_name is missing', async () => {
      const handler = createMockHandler();
      const app = createApp(handler);

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ input: { command: 'test' } });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'outage',
        code: 'invalid_request',
        reason: expect.any(String),
      });
      expect(handler.handleRead).not.toHaveBeenCalled();
    });

    it('reports an outage when the handler returns an error', async () => {
      const handler = createMockHandler([{ success: false, error: 'Internal error' }]);
      const app = createApp(handler);

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'test' } });

      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'outage',
        code: 'evaluation_failed',
        reason: expect.any(String),
      });
    });

    it('reports an outage when the handler throws', async () => {
      const handler = {
        handleRead: jest.fn().mockRejectedValue(new Error('Handler crashed')),
      } as any;
      const app = createApp(handler);

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'test' } });

      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'outage',
        code: 'evaluation_failed',
        reason: expect.any(String),
      });
    });

    it.each([{ data: null }, { data: [] }, { data: { permission: 'unexpected' } }])('reports invalid successful handler data as an outage: $data', async ({ data }) => {
      const handler = createMockHandler([{ success: true, data }]);
      const res = await request(createApp(handler))
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash' });

      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'outage', code: 'invalid_decision' });
    });

    it('reports and tracks rate-limit rejects as outages without recording tool input', async () => {
      const handler = createMockHandler();
      const app = createApp(handler, { homeDir: tempHome });
      for (let i = 0; i < 120; i++) {
        const res = await request(app).post('/api/evaluate_permission').send({ tool_name: 'Read' });
        expect(res.status).toBe(200);
      }

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'do not retain this rejected input' } });

      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ status: 'outage', code: 'rate_limited' });
      expect(handler.handleRead).toHaveBeenCalledTimes(120);

      const status = await request(app).get('/api/permissions/status');
      expect(status.status).toBe(200);
      expect(status.body.recentDecisions[0]).toMatchObject({ tool_name: 'Bash', decision: 'outage' });
      expect(status.body.recentDecisions[0]).not.toHaveProperty('command');
    });

    it('reports evaluator rate limits through the same outage path', async () => {
      const handler = createMockHandler([{
        success: true,
        data: { status: 'outage', code: 'rate_limited', reason: 'internal details' },
      }]);
      const app = createApp(handler, { homeDir: tempHome });
      const response = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'do not retain this rejected input' } });

      expect(response.status).toBe(429);
      expect(response.body).toEqual({
        status: 'outage',
        code: 'rate_limited',
        reason: 'Permission evaluation is rate-limited.',
      });
      expect(handler.handleRead).toHaveBeenCalledTimes(1);
      const status = await request(app).get('/api/permissions/status');
      expect(status.body.recentDecisions[0]).toMatchObject({ tool_name: 'Bash', decision: 'outage' });
      expect(status.body.recentDecisions[0]).not.toHaveProperty('command');
      expect(status.text).not.toContain('internal details');
      expect(status.text).not.toContain('do not retain this rejected input');
    });

    it('should default platform to claude_code', async () => {
      const handler = createMockHandler();
      const app = createApp(handler);

      await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Edit', input: {} });

      expect(handler.handleRead).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({ platform: 'antigravity' }),
        }),
      );
    });

    it('should return deny response from handler', async () => {
      const handler = createMockHandler([{
        success: true,
        data: {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'Blocked by policy',
          },
        },
      }]);
      const app = createApp(handler);

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'git push --force' } });

      expect(res.body).toMatchObject({
        _dollhouseHook: { version: 1, installationId: 'fixture-installation' },
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by policy',
        },
      });
    });

    it('should wrap legacy flat Claude responses into hookSpecificOutput', async () => {
      const handler = createMockHandler([{
        success: true,
        data: { decision: 'deny', reason: 'Blocked by policy' },
      }]);
      const app = createApp(handler);

      const res = await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'git push --force' }, platform: 'claude_code' });

      expect(res.body).toMatchObject({
        _dollhouseHook: { version: 1, installationId: 'fixture-installation' },
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by policy',
        },
      });
    });
  });

  describe('GET /api/permissions/status', () => {
    it('shows the verified standard platform in the permission policy decision feed', async () => {
      const app = createApp(createMockHandler(), { homeDir: tempHome, hostPlatform: 'custom' });
      await request(app).post('/api/evaluate_permission').send({ tool_name: 'Read', input: {}, platform: 'custom' }).expect(200);
      const status = await request(app).get('/api/permissions/status').expect(200);
      expect(status.body.recentDecisions[0]).toMatchObject({ platform: 'custom', decision: 'allow',
        details: expect.arrayContaining([expect.objectContaining({ label: 'Platform', value: 'Custom (Standard PreToolUse)' })]) });
    });

    it('should return policy status', async () => {
      await installPermissionHook('codex', { homeDir: tempHome });
      await repairPermissionHooksOnStartup(tempHome);
      const diagnosticPath = getPermissionHookDiagnosticsPath(tempHome);
      await mkdir(dirname(diagnosticPath), { recursive: true, mode: 0o700 });
      await writeFile(
        diagnosticPath,
        `${JSON.stringify({
          timestamp: '2026-04-22T04:00:00.000Z',
          platform: 'codex',
          stage: 'response_normalized',
          outcome: 'success',
          toolName: 'Bash',
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );

      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 2,
            hasAllowlist: true,
            combinedDenyPatterns: ['Bash:git push --force*'],
            combinedAllowPatterns: ['Bash:git *'],
            combinedDenyOperations: ['delete_*'],
            combinedAllowOperations: ['read_*'],
            combinedConfirmOperations: ['edit_*'],
            elements: [
              {
                name: 'test',
                confirmPatterns: ['Bash:git merge*'],
                confirmOperations: ['edit_*'],
              },
            ],
            permissionPromptActive: false,
            hookHost: 'codex',
            enforcementReady: false,
            advisory: 'Policies are loaded but NOT enforced.',
          },
        }]),
      } as any;
      const app = createApp(handler, { homeDir: tempHome });

      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(200);
      expect(res.body.activeElementCount).toBe(2);
      expect(res.body.hasAllowlist).toBe(true);
      expect(res.body.denyPatterns).toEqual(['Bash:git push --force*']);
      expect(res.body.allowPatterns).toEqual(['Bash:git *']);
      expect(res.body.confirmPatterns).toEqual([]);
      expect(res.body.denyOperations).toEqual(['delete_*']);
      expect(res.body.allowOperations).toEqual(['read_*']);
      expect(res.body.confirmOperations).toEqual(['edit_*']);
      expect(res.body.denyRules).toEqual(['Bash:git push --force*', 'delete_*']);
      expect(res.body.allowRules).toEqual(['Bash:git *', 'read_*']);
      expect(res.body.confirmRules).toEqual(['edit_*']);
      expect(res.body.elements).toEqual([
        expect.objectContaining({
          name: 'test',
          element_name: 'test',
          confirmRules: ['Bash:git merge*', 'edit_*'],
        }),
      ]);
      expect(res.body.hookInstalled).toBe(true);
      expect(res.body.hookAssetsPrepared).toBe(true);
      expect(res.body.hookAssetsCurrent).toBe(true);
      expect(res.body.hookAutoRepaired).toBe(false);
      expect(res.body.hookNeedsRepair).toBe(false);
      expect(res.body.hookHealth).toEqual(
        expect.objectContaining({
          status: expect.any(String),
          message: expect.any(String),
        }),
      );
      expect(res.body.hookStartupRepair).toEqual(
        expect.objectContaining({
          repairedCount: expect.any(Number),
          needsRepairCount: expect.any(Number),
          hostResults: expect.arrayContaining([
            expect.objectContaining({ host: 'codex' }),
          ]),
        }),
      );
      expect(res.body.hookDiagnostics).toEqual({
        logPath: getPermissionHookDiagnosticsPath(tempHome),
        lastEvent: expect.objectContaining({
          stage: 'response_normalized',
          outcome: 'success',
          platform: 'codex',
        }),
      });
      expect(res.body.enforcementReady).toBe(false);
      expect(res.body.advisory).toContain('NOT enforced');
      expect(Array.isArray(res.body.recentDecisions)).toBe(true);
      expect(handler.handleRead).toHaveBeenCalledWith({
        operation: 'get_effective_cli_policies',
        params: {
          reporting_scope: 'dashboard',
        },
      });
    });

    it('should pass session selection through to the dashboard policy query', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 1,
            hasAllowlist: false,
            combinedDenyPatterns: ['Bash:rm*'],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: ['Bash:git push*'],
            elements: [],
            permissionPromptActive: false,
          },
        }]),
      } as any;
      const app = createApp(handler);

      const res = await request(app).get('/api/permissions/status?sessionId=session-abc');

      expect(res.status).toBe(200);
      expect(res.body.sessionId).toBe('session-abc');
      expect(res.body.confirmPatterns).toEqual(['Bash:git push*']);
      expect(handler.handleRead).toHaveBeenCalledWith({
        operation: 'get_effective_cli_policies',
        params: {
          reporting_scope: 'dashboard',
          session_id: 'session-abc',
        },
      });
    });

    it('should only return installed authority hosts plus any persisted authority hosts', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 0,
            hasAllowlist: false,
            combinedDenyPatterns: [],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: [],
            elements: [],
            permissionPromptActive: false,
            recentDecisions: [],
          },
        }]),
      } as any;

      const installedScriptPath = join(tempHome, '.dollhouse', 'hooks', 'pretooluse-codex.sh');
      const installedSettingsPath = join(tempHome, '.codex', 'hooks.json');
      await mkdir(join(tempHome, '.dollhouse', 'hooks'), { recursive: true });
      await mkdir(join(tempHome, '.codex'), { recursive: true });
      await writeFile(installedScriptPath, '#!/bin/bash\n', 'utf-8');
      await writeFile(installedSettingsPath, '{}\n', 'utf-8');
      await mkdir(join(tempHome, '.dollhouse', 'run'), { recursive: true });
      await writeFile(
        getPermissionHookMarkerPath(tempHome, 'codex'),
        JSON.stringify({
          host: 'codex',
          scriptPath: installedScriptPath,
          settingsPath: installedSettingsPath,
          configured: true,
          installedAt: '2026-04-17T15:00:00.000Z',
        }),
        'utf-8',
      );

      await mkdir(join(tempHome, '.dollhouse', 'run'), { recursive: true });
      await writeFile(
        join(tempHome, '.dollhouse', 'run', 'permission-authority.json'),
        JSON.stringify({
          version: 1,
          defaultMode: 'shared',
          updatedAt: '2026-04-17T15:00:00.000Z',
          hosts: {
            'claude-code': {
              mode: 'authoritative',
              updatedAt: '2026-04-17T15:00:00.000Z',
            },
          },
        }),
        'utf-8',
      );

      const app = createApp(handler, { homeDir: tempHome });
      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(200);
      expect(res.body.authoritySupportedHosts).toEqual(['codex', 'claude-code']);
    });

    it('should restore the shared latest port file from the active listener port', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 0,
            hasAllowlist: false,
            combinedDenyPatterns: [],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: [],
            elements: [],
            permissionPromptActive: false,
            recentDecisions: [],
          },
        }]),
      } as any;

      await mkdir(runDir, { recursive: true });
      await unlink(latestPortFile).catch(() => {});

      const app = createApp(handler);
      const server = createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      try {
        const res = await request(server).get('/api/permissions/status');

        expect(res.status).toBe(200);
        await expect(readFile(latestPortFile, 'utf-8')).resolves.toBe(String(port));
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('should surface top-level gatekeeper rules even when no external tool patterns exist', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 1,
            hasAllowlist: true,
            combinedDenyPatterns: [],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: [],
            combinedDenyOperations: ['delete_*'],
            combinedAllowOperations: ['read_*'],
            combinedConfirmOperations: ['edit_*'],
            elements: [
              {
                name: 'perm-read-only',
                allowOperations: ['read_*'],
                denyOperations: ['delete_*'],
                confirmOperations: ['edit_*'],
              },
            ],
            permissionPromptActive: false,
            hookInstalled: false,
            enforcementReady: false,
            advisory: 'MCP-AQL operation policies are active for Dollhouse actions in this session.',
          },
        }]),
      } as any;
      const app = createApp(handler);

      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(200);
      expect(res.body.allowRules).toEqual(['read_*']);
      expect(res.body.confirmRules).toEqual(['edit_*']);
      expect(res.body.denyRules).toEqual(['delete_*']);
      expect(res.body.elements).toEqual([
        expect.objectContaining({
          name: 'perm-read-only',
          allowRules: ['read_*'],
          confirmRules: ['edit_*'],
          denyRules: ['delete_*'],
        }),
      ]);
    });

    it('should surface invalid gatekeeper policy state without hiding the active element', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 1,
            hasAllowlist: false,
            combinedDenyPatterns: [],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: [],
            combinedDenyOperations: [],
            combinedAllowOperations: [],
            combinedConfirmOperations: [],
            elements: [
              {
                name: 'broken-guardian',
                type: 'skill',
                invalidGatekeeperPolicy: true,
                invalidGatekeeperMessage: 'gatekeeper.externalRestrictions.description is required',
              },
            ],
            invalidPolicyElementCount: 1,
            permissionPromptActive: false,
            advisory: '1 active element has malformed gatekeeper policy. The element remains active, but that policy is not enforceable until fixed.',
          },
        }]),
      } as any;
      const app = createApp(handler);

      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(200);
      expect(res.body.invalidPolicyElementCount).toBe(1);
      expect(res.body.advisory).toContain('malformed gatekeeper policy');
      expect(res.body.elements).toEqual([
        expect.objectContaining({
          name: 'broken-guardian',
          invalidGatekeeperPolicy: true,
          invalidGatekeeperMessage: 'gatekeeper.externalRestrictions.description is required',
        }),
      ]);
    });

    it('should expose known persisted policy sessions for the session picker', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 2,
            hasAllowlist: false,
            combinedDenyPatterns: [],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: [],
            elements: [
              { name: 'guard-a', sessionIds: ['session-b', 'session-a'] },
              { name: 'guard-b', sessionIds: ['session-a'] },
              { name: 'guard-c' },
            ],
            permissionPromptActive: false,
          },
        }]),
      } as any;
      const app = createApp(handler);

      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(200);
      expect(res.body.knownSessions).toEqual([
        { sessionId: 'session-a', displayName: 'session-a', source: 'policy' },
        { sessionId: 'session-b', displayName: 'session-b', source: 'policy' },
      ]);
    });

    it('should return 500 when handler fails', async () => {
      const handler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: false,
          error: 'Something broke',
        }]),
      } as any;
      const app = createApp(handler);

      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(500);
      expect(res.body.error).toBe('Something broke');
    });
  });

  describe('decision tracking', () => {
    it('should accumulate recent decisions newest-first within one app instance', async () => {
      const handler = {
        handleRead: jest
          .fn()
          .mockResolvedValueOnce([{ success: true, data: { decision: 'allow', reason: 'Safe read' } }])
          .mockResolvedValueOnce([{ success: true, data: { decision: 'deny', reason: 'Blocked delete' } }])
          .mockResolvedValueOnce([{
            success: true,
            data: {
              activeElementCount: 0,
              hasAllowlist: false,
              combinedDenyPatterns: [],
              combinedAllowPatterns: [],
              combinedConfirmPatterns: [],
              elements: [],
              permissionPromptActive: false,
            },
          }]),
      } as any;
      const app = createApp(handler);

      await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Read', input: { file_path: './README.md' } });

      await request(app)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'rm -rf /tmp/demo' } });

      const res = await request(app).get('/api/permissions/status');

      expect(res.status).toBe(200);
      expect(res.body.recentDecisions).toHaveLength(2);
      expect(res.body.recentDecisions.map((entry: any) => entry.tool_name)).toEqual(['Bash', 'Read']);
      expect(res.body.recentDecisions.map((entry: any) => entry.decision)).toEqual(['deny', 'allow']);
      expect(res.body.recentDecisions[0].command).toBe('rm -rf /tmp/demo');
    });

    it('should isolate recent decisions between separate router instances', async () => {
      const firstHandler = {
        handleRead: jest
          .fn()
          .mockResolvedValueOnce([{ success: true, data: { decision: 'deny', reason: 'Blocked' } }])
          .mockResolvedValue([{
            success: true,
            data: {
              activeElementCount: 0,
              hasAllowlist: false,
              combinedDenyPatterns: [],
              combinedAllowPatterns: [],
              combinedConfirmPatterns: [],
              elements: [],
              permissionPromptActive: false,
            },
          }]),
      } as any;
      const secondHandler = {
        handleRead: jest.fn().mockResolvedValue([{
          success: true,
          data: {
            activeElementCount: 0,
            hasAllowlist: false,
            combinedDenyPatterns: [],
            combinedAllowPatterns: [],
            combinedConfirmPatterns: [],
            elements: [],
            permissionPromptActive: false,
          },
        }]),
      } as any;

      const firstApp = createApp(firstHandler);
      const secondApp = createApp(secondHandler);

      await request(firstApp)
        .post('/api/evaluate_permission')
        .send({ tool_name: 'Bash', input: { command: 'rm -rf /' } });

      const firstStatus = await request(firstApp).get('/api/permissions/status');
      const secondStatus = await request(secondApp).get('/api/permissions/status');

      expect(firstStatus.status).toBe(200);
      expect(firstStatus.body.recentDecisions).toHaveLength(1);
      expect(firstStatus.body.recentDecisions[0].tool_name).toBe('Bash');

      expect(secondStatus.status).toBe(200);
      expect(secondStatus.body.recentDecisions).toEqual([]);
    });

    it('should track platform-specific hook responses with their real decision', async () => {
      const handler = {
        handleRead: jest
          .fn()
          .mockResolvedValueOnce([{
            success: true,
            data: {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: 'Blocked by policy',
              },
            },
          }])
          .mockResolvedValueOnce([{
            success: true,
            data: {
              activeElementCount: 0,
              hasAllowlist: false,
              combinedDenyPatterns: [],
              combinedAllowPatterns: [],
              combinedConfirmPatterns: [],
              elements: [],
              permissionPromptActive: false,
            },
          }]),
      } as any;
      const app = createApp(handler);

      await request(app)
        .post('/api/evaluate_permission')
        .send({
          tool_name: 'Bash',
          input: { command: 'rm -rf /tmp/demo' },
          platform: 'claude_code',
        });

      const status = await request(app).get('/api/permissions/status');
      expect(status.body.recentDecisions).toEqual([
        expect.objectContaining({
          session_id: 'verified-session',
          decision: 'deny',
          reason: 'Blocked by policy',
        }),
      ]);
    });

    it('should track empty Codex allow responses as allow', async () => {
      const handler = {
        handleRead: jest
          .fn()
          .mockResolvedValueOnce([{ success: true, data: {} }])
          .mockResolvedValueOnce([{
            success: true,
            data: {
              activeElementCount: 0,
              hasAllowlist: false,
              combinedDenyPatterns: [],
              combinedAllowPatterns: [],
              combinedConfirmPatterns: [],
              elements: [],
              permissionPromptActive: false,
            },
          }]),
      } as any;
      const app = createApp(handler, { hostPlatform: 'codex', verifiedSessionId: 'session-codex' });

      const response = await request(app)
        .post('/api/evaluate_permission')
        .send({
          tool_name: 'Bash',
          input: { command: 'pwd' },
          platform: 'codex',
          turn_id: 'turn-42',
          tool_use_id: 'tool-use-99',
          transcript_path: '/Users/codex/.codex/transcripts/session.jsonl',
          cwd: '/workspace/project',
          model: 'gpt-5.4',
        });

      expect(response.body).toEqual({ _dollhouseHook: { version: 1, installationId: 'fixture-installation' } });

      const status = await request(app).get('/api/permissions/status');
      expect(status.body.recentDecisions[0]).toEqual(expect.objectContaining({
        session_id: 'session-codex',
        turn_id: 'turn-42',
        tool_use_id: 'tool-use-99',
        transcript_path: '/Users/codex/.codex/transcripts/session.jsonl',
        cwd: '/workspace/project',
        model: 'gpt-5.4',
        tool_name: 'Bash',
        command: 'pwd',
        decision: 'allow',
        platform: 'codex',
      }));
      expect(status.body.recentDecisions[0].details).toEqual(expect.arrayContaining([
        { label: 'Session', value: 'session-codex', monospace: true },
        { label: 'Turn', value: 'turn-42', monospace: true },
        { label: 'Tool Use', value: 'tool-use-99', monospace: true },
        { label: 'Transcript', value: '/Users/codex/.codex/transcripts/session.jsonl', monospace: true },
        { label: 'Workspace', value: '/workspace/project', monospace: true },
        { label: 'Model', value: 'gpt-5.4', monospace: true },
      ]));
    });

    it('should include useful audit detail fields for tracked decisions', async () => {
      const handler = {
        handleRead: jest
          .fn()
          .mockResolvedValueOnce([{
            success: true,
            data: {
              decision: 'ask',
              reason: 'Needs confirmation',
              matched_pattern: 'Edit:*',
            },
          }])
          .mockResolvedValueOnce([{
            success: true,
            data: {
              activeElementCount: 0,
              hasAllowlist: false,
              combinedDenyPatterns: [],
              combinedAllowPatterns: [],
              combinedConfirmPatterns: [],
              elements: [],
              permissionPromptActive: false,
            },
          }]),
      } as any;
      const app = createApp(handler, { hostPlatform: 'cursor' });

      await request(app)
        .post('/api/evaluate_permission')
        .send({
          tool_name: 'Edit',
          input: { file_path: '/opt/dollhouse/example.txt' },
          platform: 'cursor',
        });

      const status = await request(app).get('/api/permissions/status');

      expect(status.body.recentDecisions[0]).toEqual(expect.objectContaining({
        tool_name: 'Edit',
        decision: 'ask',
        platform: 'cursor',
        target: '/opt/dollhouse/example.txt',
        targetLabel: 'File',
      }));
      expect(status.body.recentDecisions[0].details).toEqual(expect.arrayContaining([
        { label: 'Platform', value: 'cursor', monospace: true },
        { label: 'File', value: '/opt/dollhouse/example.txt', monospace: true },
      ]));
    });
  });

  describe('permission authority routes', () => {
    it('GET /api/permissions/authority returns default shared state', async () => {
      const handler = createMockHandler();
      const app = createApp(handler, { homeDir: tempHome });

      const res = await request(app).get('/api/permissions/authority');

      expect(res.status).toBe(200);
      expect(res.body.defaultMode).toBe('shared');
      expect(res.body.aiMutable).toBe(false);
      expect(res.body.supportedModes).toEqual(expect.arrayContaining(['off', 'shared', 'authoritative']));
    });

    it('POST /api/permissions/authority persists off mode without calling policy sync', async () => {
      const handler = createMockHandler();
      const app = createApp(handler, { homeDir: tempHome });

      const res = await request(app)
        .post('/api/permissions/authority')
        .send({ host: 'claude-code', mode: 'off', reason: 'test' });

      expect(res.status).toBe(200);
      expect(res.body.authority.hosts['claude-code'].mode).toBe('off');
      expect(handler.handleRead).not.toHaveBeenCalledWith(expect.objectContaining({
        operation: 'get_effective_cli_policies',
      }));
    });
  });
});
