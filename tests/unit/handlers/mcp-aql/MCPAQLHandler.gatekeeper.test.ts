import { resolveInputElementType } from '../../../../src/handlers/mcp-aql/shared.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MCPAQLHandler, type HandlerRegistry } from '../../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { Gatekeeper } from '../../../../src/handlers/mcp-aql/Gatekeeper.js';
import { OperationRegistry } from '../../../../src/handlers/mcp-aql/OperationRegistry.js';
import { GatekeeperErrorCode, PermissionLevel } from '../../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { UnifiedEndpoint } from '../../../../src/handlers/mcp-aql/UnifiedEndpoint.js';
import { env } from '../../../../src/config/env.js';

const INFRA_OPERATIONS = ['verify_challenge', 'release_deadlock', 'abort_execution',
  'approve_cli_permission', 'permission_prompt', 'confirm_operation'];
const FAILURE = new Error('policy storage unavailable');

function fixture(enableAuditLogging = false) {
  const collect = jest.fn<HandlerRegistry['elementCRUD']['getActiveElementsForPolicy']>().mockRejectedValue(FAILURE);
  const gatekeeper = new Gatekeeper(undefined, { enableAuditLogging });
  const enforce = jest.spyOn(gatekeeper, 'enforce');
  const record = jest.fn();
  const handlers = { elementCRUD: { getActiveElementsForPolicy: collect }, memoryManager: {},
    gatekeeper, gatekeeperMetricsTracker: { record } } as unknown as HandlerRegistry;
  const handler = new MCPAQLHandler(handlers);
  const operations = new OperationRegistry();
  // Isolate outer enforcement: recovery dispatch has its own challenge/target checks.
  const enforceOperation = (operation: string) => handler['enforceOperationGatekeeper'](
    { operation, element_type: 'skill' }, operations.getRoute(operation)!.endpoint, 0);
  return { collect, gatekeeper, enforce, record, handler, enforceOperation };
}

beforeEach(() => { jest.replaceProperty(env, 'DOLLHOUSE_GATEKEEPER_ENABLED', true); });
afterEach(() => { jest.restoreAllMocks(); });

describe('infrastructure-first operation enforcement', () => {
  it.each(['crude', 'single'] as const)('enforces exact operation policies on %s dispatch', async mode => {
    const f = fixture();
    const unified = new UnifiedEndpoint(f.handler);
    const dispatch = jest.spyOn(f.handler as unknown as { dispatch: typeof f.handler['dispatch'] }, 'dispatch')
      .mockResolvedValue({});
    const call = (operation: string) => {
      const input = { operation, params: operation === 'dollhouse_config' ? { action: 'set' } : {} };
      if (mode === 'single') return unified.handle(input);
      return operation === 'delete_element' ? f.handler.handleDelete(input) : f.handler.handleRead(input);
    };
    const restricted = ['activate_element', 'dollhouse_config', 'delete_element'];
    const guard = { type: 'skill', name: 'guard', metadata: { gatekeeper: { deny: restricted } } };
    const reviewer = { type: 'persona', name: 'reviewer', metadata: { gatekeeper: { confirm: restricted } } };
    for (const operation of restricted) {
      f.collect.mockResolvedValue([reviewer]);
      // Ordinary confirms are recorded and auto-confirmed by dispatch. Human prompts belong in the hook.
      expect(await call(operation)).toMatchObject({ success: true });
      expect(f.record).toHaveBeenLastCalledWith(expect.objectContaining({ confirmationPending: true }));
      for (const elements of [[guard], [reviewer, guard]]) {
        f.collect.mockResolvedValue(elements);
        expect(await call('list_elements')).toMatchObject({ success: true });
        dispatch.mockClear();
        expect(await call(operation)).toMatchObject({ success: false, error: expect.stringContaining('guard') });
        expect(dispatch).not.toHaveBeenCalled();
      }
    }
  });

  it('checks the canonical policy but audits the alias submitted by the client', async () => {
    const f = fixture(true);
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const dispatch = jest.spyOn(f.handler as unknown as { dispatch: typeof f.handler['dispatch'] }, 'dispatch')
      .mockResolvedValue({});
    const input = { operation: 'open_installer' };
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { gatekeeper: { deny: ['open_setup'] } } }]);
    expect(await f.handler.handleRead(input)).toMatchObject({ success: false, error: expect.stringContaining('open_setup') });
    expect(dispatch).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      source: 'Gatekeeper.enforce', additionalData: expect.objectContaining({
        operation: 'open_installer', decision: expect.objectContaining({ allowed: false }),
      }),
    }));
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { gatekeeper: { confirm: ['open_setup'] } } }]);
    expect(await new UnifiedEndpoint(f.handler).handle(input)).toMatchObject({ success: true });
    expect(f.record).toHaveBeenLastCalledWith(expect.objectContaining({ confirmationPending: true }));
    expect(dispatch.mock.calls[0][1]).toMatchObject({ operation: 'open_setup', params: { tab: 'setup' } });
    expect(input.operation).toBe('open_installer');
  });

  it('audits the submitted alias when the caller uses the wrong endpoint', async () => {
    const f = fixture(true);
    f.collect.mockResolvedValue([]);
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    expect(await f.handler.handleCreate({ operation: 'open_installer' })).toMatchObject({ success: false });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      source: 'Gatekeeper.enforce', additionalData: expect.objectContaining({
        operation: 'open_installer', endpoint: 'CREATE',
        decision: expect.objectContaining({ errorCode: GatekeeperErrorCode.ENDPOINT_MISMATCH }),
      }),
    }));
  });

  it('rejects confirm_operation for a denied canonical target and audits the requested alias', async () => {
    const f = fixture(true);
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const record = jest.spyOn(f.gatekeeper, 'recordConfirmation');
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { gatekeeper: { deny: ['open_setup'] } } }]);
    expect(await f.handler.handleExecute({
      operation: 'confirm_operation', params: { operation: 'open_installer' },
    })).toMatchObject({ success: false, error: expect.stringContaining('denied by policy and cannot be confirmed') });
    expect(record).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      source: 'Gatekeeper.enforce', additionalData: expect.objectContaining({
        operation: 'open_installer', decision: expect.objectContaining({ errorCode: GatekeeperErrorCode.ELEMENT_POLICY_VIOLATION }),
      }),
    }));
  });

  it('records an alias confirmation under the canonical name and clears only its blocks', async () => {
    const f = fixture();
    const record = jest.spyOn(f.gatekeeper, 'recordConfirmation');
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { gatekeeper: { confirm: ['open_setup'] } } }]);
    const block = { operation: 'open_setup', reason: 'blocked', level: 'DENY', timestamp: new Date().toISOString(), reported: false };
    const other = { ...block, operation: 'open_logs' };
    const agent = {
      name: 'worker', identity: { kind: 'file' as const, value: 'worker.md' }, metadata: {},
      startedAt: Date.now(), continuationCount: 0, retryCount: 0, recentBlocks: [block, other],
    };
    f.handler['executingAgents'].set('worker', agent);

    expect(await f.handler.handleExecute({
      operation: 'confirm_operation', params: { operation: 'open_installer' },
    })).toMatchObject({ success: true, data: { confirmed: true, level: 'session' } });
    expect(record).toHaveBeenCalledWith('open_setup', PermissionLevel.CONFIRM_SESSION, undefined, {});
    expect(agent.recentBlocks).toEqual([other]);

    jest.spyOn(f.handler as unknown as { dispatch: typeof f.handler['dispatch'] }, 'dispatch').mockResolvedValue({});
    expect(await f.handler.handleRead({ operation: 'open_setup' })).toMatchObject({ success: true });
    expect(f.record).toHaveBeenLastCalledWith(expect.objectContaining({ allowed: true, policySource: 'session_confirmation' }));
  });

  it('keeps batch dispatch sequential across an unfinished operation', async () => {
    const { handler } = fixture();
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const firstStarted = new Promise<void>(resolve => { started = resolve; });
    const execute = jest.spyOn(handler as unknown as {
      executeOperation: typeof handler['executeOperation'];
    }, 'executeOperation').mockImplementation(async () => {
      started();
      await pending;
      return { success: true, data: {}, _meta: handler['buildMeta'](performance.now()) };
    });
    const batch = handler['executeBatch']({ operations: [
      { operation: 'list_elements' }, { operation: 'list_elements' },
    ] }, 'READ');
    await firstStarted;
    expect(execute).toHaveBeenCalledTimes(1);
    release();
    expect((await batch).summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('propagates a mid-batch throw unchanged without completing the batch', async () => {
    const { handler } = fixture();
    const error = new Error('second operation failed');
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const execute = jest.spyOn(handler as unknown as {
      executeOperation: typeof handler['executeOperation'];
    }, 'executeOperation')
      .mockResolvedValueOnce({ success: true, data: {}, _meta: handler['buildMeta'](performance.now()) })
      .mockRejectedValueOnce(error);
    await expect(handler['executeBatch']({ operations: [
      { operation: 'list_elements' }, { operation: 'list_elements' }, { operation: 'list_elements' },
    ] }, 'READ')).rejects.toBe(error);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls.filter(([event]) => event.type === 'BATCH_COMPLETED')).toHaveLength(0);
  });

  it.each(INFRA_OPERATIONS)('%s reaches gatekeeper without acquiring broken element policies', async operation => {
    const f = fixture();
    await expect(f.enforceOperation(operation)).resolves.toEqual({ failure: undefined, recovery: undefined });
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.enforce).toHaveBeenCalledWith(expect.objectContaining({
      operation, activeElements: [], skipElementPolicies: true,
    }), expect.any(OperationRegistry));
    expect(f.record).toHaveBeenCalledTimes(1);
    // Abort retains its default single-use confirmation bookkeeping.
    expect(f.record).toHaveBeenCalledWith(expect.objectContaining(operation === 'abort_execution'
      ? { allowed: false, confirmationPending: true } : { allowed: true }));
  });

  it('applies type-scoped policy to params-only operations through the shared resolver', async () => {
    const f = fixture();
    const policy = { scopeRestrictions: { blockedTypes: ['skill'] } };
    f.collect.mockResolvedValue([{ type: 'persona', name: 'guard', metadata: { gatekeeper: policy } }]);
    const input = { operation: 'list_elements', params: { element_type: 'skills' } };
    expect(resolveInputElementType(input)).toBe('skill');
    const activeElements = [{ type: 'persona', name: 'guard', metadata: { name: 'guard', gatekeeper: policy } }];
    expect(f.gatekeeper.enforce({ operation: input.operation, endpoint: 'READ', activeElements }, new OperationRegistry()).allowed).toBe(true);
    await expect(f.handler['enforceOperationGatekeeper'](input, 'READ', 0)).rejects.toThrow('scope restrictions');
  });

  it('withholds untyped collection diagnostics from dashboard and enforcement', async () => {
    const f = fixture();
    const cause = new Error('Failed query private_table secret-token');
    f.collect.mockRejectedValue(cause);
    const handlers = { elementCRUD: { getPolicyElementsForReport: async () => { throw cause; } } } as unknown as HandlerRegistry;
    const report = await f.handler['getPolicyReportElements'](undefined, handlers);
    expect(report).toEqual({ items: [], complete: false,
      failures: [{ type: 'collection', reason: 'Storage or validation operation failed' }] });
    await expect(f.handler.getActiveElementsForGatekeeperPolicy()).rejects.toMatchObject({
      cause, message: 'Failed to gather active elements for Gatekeeper policy evaluation: Storage or validation operation failed.',
    });
  });

  it('retains the ordinary operation collection error and cause', async () => {
    const f = fixture();
    await expect(f.enforceOperation('list_elements')).rejects.toMatchObject({
      name: 'PolicyUnavailableError',
      message: 'Failed to gather active elements for Gatekeeper policy evaluation: Storage or validation operation failed.',
      cause: FAILURE,
    });
    expect(f.collect).toHaveBeenCalledWith({ allowCoalescing: false });
    expect(f.enforce).not.toHaveBeenCalled();
    expect(f.record).not.toHaveBeenCalled();
  });

  it('preserves successful ordinary enforcement arguments and metrics', async () => {
    const f = fixture();
    const policy = { deny: ['delete_element'] };
    f.collect.mockResolvedValue([{ type: 'skill', name: 'guard', metadata: { description: 'guard policy', gatekeeper: policy } }]);
    await expect(f.enforceOperation('list_elements')).resolves.toEqual({ failure: undefined, recovery: undefined });
    expect(f.enforce).toHaveBeenCalledWith({ operation: 'list_elements', endpoint: 'READ', elementType: 'skill',
      activeElements: [{ type: 'skill', name: 'guard', metadata: { name: 'guard', description: 'guard policy', gatekeeper: policy } }],
      skipElementPolicies: false,
    }, expect.any(OperationRegistry));
    expect(f.record).toHaveBeenCalledTimes(1);
  });

  it('still validates infrastructure routes through the real gatekeeper', async () => {
    const f = fixture();
    await expect(f.handler['enforceOperationGatekeeper']({ operation: 'verify_challenge' }, 'READ', 0)).rejects.toThrow();
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.enforce).toHaveBeenCalled();
    expect(f.record).toHaveBeenCalledWith(expect.objectContaining({ allowed: false }));
  });

  it('honors an infrastructure denial rather than returning early', async () => {
    const f = fixture();
    f.enforce.mockReturnValue({ allowed: false, permissionLevel: PermissionLevel.DENY, reason: 'route denied' });
    await expect(f.enforceOperation('permission_prompt')).rejects.toThrow('route denied');
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.record).toHaveBeenCalledWith(expect.objectContaining({ allowed: false }));
  });

  it('keeps the disabled-gatekeeper route-only behavior', async () => {
    jest.replaceProperty(env, 'DOLLHOUSE_GATEKEEPER_ENABLED', false);
    const f = fixture();
    const validate = jest.spyOn(f.gatekeeper, 'validateRoute');
    await expect(f.enforceOperation('list_elements')).resolves.toEqual({});
    expect(validate).toHaveBeenCalledWith('list_elements', 'READ', expect.any(OperationRegistry));
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.enforce).not.toHaveBeenCalled();
  });
});
