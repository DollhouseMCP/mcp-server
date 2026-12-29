import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { GatekeeperSession } from '../../../../src/handlers/mcp-aql/GatekeeperSession.js';
import { StaticAuditHmacKeyResolver } from '../../../../src/security/auditHmacKey.js';
import { logger } from '../../../../src/utils/logger.js';
import { createApprovalNotifier } from '../../../../src/web-console/modules/companion/ApprovalNotifier.js';
import type { ApnsPushDispatcher } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { HostedHookApprovals } from '../../../../src/web-console/modules/hooks/HostedHookApprovals.js';
import { parseHostedHookInput } from '../../../../src/web-console/modules/hooks/HostedHookRouter.js';
import { ApprovalService } from '../../../../src/web-console/modules/approvals/ApprovalService.js';
import { projectSessionApproval } from '../../../../src/web-console/modules/approvals/ApprovalPrivacyProjectors.js';
import { toConsoleApprovalRecord } from '../../../../src/web-console/modules/approvals/ApprovalStore.js';
import { hostedHookFixture } from '../../../helpers/hostedHookFixture.js';

const args = { toolName: 'Bash', riskLevel: 'high', riskScore: 100, irreversible: false,
  toolInput: { command: 'private-command', authorization: 'Bearer private-value' }, denyReason: 'private-reason' };
const owner = 'owner';
const sessionId = 'session';
const resolver = new StaticAuditHmacKeyResolver('77'.repeat(32));

function fixture() {
  const dispatch = jest.fn<ApnsPushDispatcher['dispatch']>(async () => 1);
  const notify = createApprovalNotifier({ dispatch });
  const session = new GatekeeperSession(undefined, 100, 100, undefined, sessionId, resolver, notify(owner));
  return { dispatch, notify, session };
}

function checkAlert(dispatch: ReturnType<typeof fixture>['dispatch'], user: string, approvalId: string, id: string) {
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith(user, {
    title: 'Approval Required', body: 'Bash (high risk)', category: 'GATEKEEPER_APPROVAL',
    interruptionLevel: 'time-sensitive', collapseId: approvalId, expiration: expect.any(Number),
    userInfo: { approval_id: approvalId, session_id: id, tool_name: 'Bash', risk_level: 'high', expires_at: expect.any(String) },
  });
  expect(JSON.stringify(dispatch.mock.calls)).not.toMatch(/private-|Bearer|tool_input|command/u);
}

describe('Companion approval creation notifications', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('rejects invalid context on direct creation before storing or notifying', async () => {
    const { session, dispatch } = fixture();
    await expect(session.createCliApprovalRequest({ ...args, context: { reason: 'x'.repeat(257) } }))
      .rejects.toThrow('Invalid approval context');
    expect(session.getPendingCliApprovals()).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('parses structured context from native and normalized hooks without selecting a session', () => {
    const context = { host_client: 'custom', recent_step: 'api_key=secret' };
    const input = { tool_name: 'Bash', input: args.toolInput, context };
    const expected = { ...input, context: { ...context, recent_step: '[REDACTED]' } };
    expect(parseHostedHookInput(input, 'codex')).toEqual({ native: false, input: expected });
    expect(parseHostedHookInput({ tool_name: 'Bash', tool_input: args.toolInput,
      hook_event_name: 'PreToolUse', session_id: 'untrusted', context }, 'claude_code'))
      .toEqual({ native: true, input: expected });
    expect(parseHostedHookInput({ ...input, context: { session_id: 'x' } }, 'codex')).toBeNull();
  });

  it('returns before dispatch and sends only minimal metadata even when delivery never settles', async () => {
    const { dispatch, session } = fixture();
    dispatch.mockReturnValue(new Promise(() => {}));
    const id = await session.createCliApprovalRequest({ ...args, ttlMs: 60_000 });
    expect(session.getCliApproval(id)).not.toHaveProperty('context');
    expect(dispatch).not.toHaveBeenCalled();
    await nextTurn();
    checkAlert(dispatch, owner, id, sessionId);
    const expires = Date.parse(session.getCliApproval(id)!.requestedAt) + 60_000;
    expect(dispatch.mock.calls[0][1].userInfo).toMatchObject({ expires_at: new Date(expires).toISOString() });
  });

  it('sends once after hosted creation, skipping pending retries even if dispatch fails', async () => {
    const home = await mkdtemp(join(tmpdir(), 'approval-push-'));
    try {
      const { dispatch, notify } = fixture();
      dispatch.mockRejectedValue(new Error('private-error'));
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const f = await hostedHookFixture(home);
      const { bound } = await f.issue();
      const id = await f.connect(bound.userId, 'claude_code', 'ask');
      const hooks = new HostedHookApprovals({ auditHmac: f.resolver, confirmationStore: f.confirmationStore,
        onApprovalCreated: notify });
      const prepare = (reason: string) => hooks.prepare(bound, id, { tool_name: args.toolName, input: args.toolInput,
        context: { reason, workspace: 'private-repo' } }, []);
      const first = await prepare('Bearer private-token');
      expect(first).toEqual({ allowed: false, approvalId: expect.any(String) });
      expect(await prepare('changed display text')).toEqual(first);
      const store = f.confirmationStore(bound.userId, id);
      await store.initialize();
      const record = store.getCliApproval(first.approvalId!)!;
      const safe = { reason: '[REDACTED]', workspace: 'private-repo' };
      expect(record.context).toEqual(safe);
      expect(JSON.stringify(record)).not.toContain('private-token');
      const dto = ApprovalService.toDto(id, toConsoleApprovalRecord(record));
      expect(dto.context).toEqual(safe);
      expect(projectSessionApproval(dto).context).toEqual(safe);
      expect(projectSessionApproval({ ...dto, context: { extra: true } })).not.toHaveProperty('context');
      await nextTurn();
      checkAlert(dispatch, bound.userId, first.approvalId!, id);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private-error');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('contains synchronous exceptions and scrubs untrusted tool and risk labels', async () => {
    const { session, dispatch } = fixture();
    dispatch.mockImplementation(() => { throw new Error('private-error'); });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const id = await session.createCliApprovalRequest({ ...args, toolName: 'Bearer private-value', riskLevel: 'private-risk' });
    await nextTurn();
    expect(session.getPendingCliApprovals()[0].requestId).toBe(id);
    expect(dispatch.mock.calls[0][1].body).toBe('Tool (unknown risk)');
    expect(warn).toHaveBeenCalledWith('[GatekeeperSession] Approval notification unavailable');
    expect(JSON.stringify([warn.mock.calls, dispatch.mock.calls])).not.toContain('private-');
  });
});
