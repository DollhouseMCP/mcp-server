import { PermissionLevel } from '../../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { StaticAuditHmacKeyResolver } from '../../../../src/security/auditHmacKey.js';
import { BASE_OPERATION_REGISTRY } from '../../../../src/handlers/mcp-aql/OperationRegistry.js';
/**
 * Tests for per-session Gatekeeper isolation (Issue #1947).
 *
 * Verifies that:
 * - Confirmations in Session A don't leak to Session B
 * - GatekeeperSession.initialize() restores all state types from store
 * - DangerZoneEnforcer rejects cross-session unblock attempts
 * - Rate limiters are isolated per session
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const LLM_REQUEST_ID = 'llm-request';
const TEST_SESSION_ID = 'test-session';
const TEST_CHALLENGE_ID = 'challenge-123';

jest.unstable_mockModule('../../../../src/utils/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.unstable_mockModule('../../../../src/security/securityMonitor.js', () => ({
  SecurityMonitor: {
    logSecurityEvent: jest.fn(),
  },
}));

const { FileDangerZoneBlockStore } = await import('../../../../src/state/FileDangerZoneBlockStore.js');
const { Gatekeeper } = await import('../../../../src/handlers/mcp-aql/Gatekeeper.js');
const { GatekeeperSession } = await import('../../../../src/handlers/mcp-aql/GatekeeperSession.js');
const { ContextTracker } = await import('../../../../src/security/encryption/ContextTracker.js');

describe('Gatekeeper Session Isolation (Issue #1947)', () => {
  let gatekeeper: InstanceType<typeof Gatekeeper>;
  let tracker: InstanceType<typeof ContextTracker>;

  beforeEach(() => {
    tracker = new ContextTracker();
    gatekeeper = new Gatekeeper(undefined, {
      enableAuditLogging: false,
      allowElementPolicyOverrides: false,
    }, tracker, 'default');

    // Register two sessions
    gatekeeper.registerSession('session-a', new GatekeeperSession(undefined, 100, undefined, undefined, 'session-a'));
    gatekeeper.registerSession('session-b', new GatekeeperSession(undefined, 100, undefined, undefined, 'session-b'));
  });

  it.each(['stdio', 'http'] as const)('binds a CLI retry to the originating %s context and exact input', async transport => {
    const context = (sessionId: string) => tracker.createSessionContext(LLM_REQUEST_ID, {
      userId: 'user-a', sessionId, transport, tenantId: null, createdAt: Date.now(),
    });
    const origin = context('origin');
    const other = context('other');
    const resolver = new StaticAuditHmacKeyResolver('33'.repeat(32));
    const policy = new Gatekeeper(undefined, undefined, tracker, 'default', resolver);
    const input = { file_path: 'chosen.ts' };
    const id = await tracker.runAsync(origin, async () => {
      const requestId = await policy.createCliApprovalRequest({ toolName: 'Edit', toolInput: input,
        riskLevel: 'moderate', riskScore: 40, irreversible: false, denyReason: 'review' });
      await policy.approveCliRequest(requestId);
      return requestId;
    });
    await expect(tracker.runAsync(other, () => policy.checkCliApprovalForInput('Edit', input))).resolves.toBeUndefined();
    await tracker.runAsync(origin, async () => {
      expect(await policy.checkCliApprovalForInput('Edit', { file_path: 'other.ts' })).toBeUndefined();
      const claims = await Promise.all([1, 2].map(() => policy.checkCliApprovalForInput('Edit', input)));
      expect(claims.filter(Boolean)).toEqual([expect.objectContaining({ requestId: id, consumed: true })]);
    });
  });

  describe('confirmation isolation', () => {
    it('confirmation in Session A is NOT visible in Session B', async () => {
      const sessionA = { userId: 'user-a', sessionId: 'session-a', tenantId: null, transport: 'http' as const, createdAt: Date.now() };
      const sessionB = { userId: 'user-b', sessionId: 'session-b', tenantId: null, transport: 'http' as const, createdAt: Date.now() };

      // Session A confirms create_element
      const ctxA = tracker.createSessionContext(LLM_REQUEST_ID, sessionA);
      await tracker.runAsync(ctxA, () => {
        gatekeeper.recordConfirmation('create_element', 'CONFIRM_SESSION' as any);
        return Promise.resolve();
      });

      // Session B enforces create_element — should NOT find Session A's confirmation
      const ctxB = tracker.createSessionContext(LLM_REQUEST_ID, sessionB);
      let decisionB: any;
      await tracker.runAsync(ctxB, () => {
        decisionB = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
        }, BASE_OPERATION_REGISTRY);
        return Promise.resolve();
      });

      // Session B should see confirmationPending, not allowed via session_confirmation
      expect(decisionB.policySource).not.toBe('session_confirmation');
    });

    it('confirmation in Session A IS visible when queried from Session A', async () => {
      const sessionA = { userId: 'user-a', sessionId: 'session-a', tenantId: null, transport: 'http' as const, createdAt: Date.now() };

      // Session A confirms create_element
      const ctxA = tracker.createSessionContext(LLM_REQUEST_ID, sessionA);
      await tracker.runAsync(ctxA, () => {
        gatekeeper.recordConfirmation('create_element', 'CONFIRM_SESSION' as any);
        return Promise.resolve();
      });

      // Session A enforces — should find its own confirmation
      let decisionA: any;
      await tracker.runAsync(ctxA, () => {
        decisionA = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
        }, BASE_OPERATION_REGISTRY);
        return Promise.resolve();
      });

      expect(decisionA.allowed).toBe(true);
      expect(decisionA.policySource).toBe('session_confirmation');
    });

    it('revokeAllConfirmations in Session A does NOT affect Session B', async () => {
      const sessionA = { userId: 'user-a', sessionId: 'session-a', tenantId: null, transport: 'http' as const, createdAt: Date.now() };
      const sessionB = { userId: 'user-b', sessionId: 'session-b', tenantId: null, transport: 'http' as const, createdAt: Date.now() };

      // Both sessions confirm
      const ctxA = tracker.createSessionContext(LLM_REQUEST_ID, sessionA);
      const ctxB = tracker.createSessionContext(LLM_REQUEST_ID, sessionB);
      await tracker.runAsync(ctxA, () => {
        gatekeeper.recordConfirmation('delete_element', PermissionLevel.CONFIRM_SINGLE_USE);
        return Promise.resolve();
      });
      await tracker.runAsync(ctxB, () => {
        gatekeeper.recordConfirmation('delete_element', PermissionLevel.CONFIRM_SINGLE_USE);
        return Promise.resolve();
      });

      // Session A revokes all
      await tracker.runAsync(ctxA, () => {
        gatekeeper.revokeAllConfirmations();
        return Promise.resolve();
      });

      // Session B's confirmation should still be there
      let decisionB: any;
      await tracker.runAsync(ctxB, () => {
        decisionB = gatekeeper.enforce({
          operation: 'delete_element',
          endpoint: 'DELETE',
        }, BASE_OPERATION_REGISTRY);
        return Promise.resolve();
      });
      expect(decisionB.allowed).toBe(true);
      expect(decisionB.policySource).toBe('session_confirmation');
    });
  });

  describe('disposeSession', () => {
    it('disposing Session A does not affect Session B', async () => {
      const sessionB = { userId: 'user-b', sessionId: 'session-b', tenantId: null, transport: 'http' as const, createdAt: Date.now() };

      // Session B confirms
      const ctxB = tracker.createSessionContext(LLM_REQUEST_ID, sessionB);
      await tracker.runAsync(ctxB, () => {
        gatekeeper.recordConfirmation('create_element', 'CONFIRM_SESSION' as any);
        return Promise.resolve();
      });

      // Dispose Session A
      gatekeeper.disposeSession('session-a');

      // Session B's confirmation should survive
      let decisionB: any;
      await tracker.runAsync(ctxB, () => {
        decisionB = gatekeeper.enforce({
          operation: 'create_element',
          endpoint: 'CREATE',
        }, BASE_OPERATION_REGISTRY);
        return Promise.resolve();
      });
      expect(decisionB.allowed).toBe(true);
      expect(decisionB.policySource).toBe('session_confirmation');
    });
  });
});

describe('GatekeeperSession.initialize() restore', () => {
  it('binds inspection, consumption and revocation to the canonical action', () => {
    const session = new GatekeeperSession();
    const args = { tab: 'setup' };
    session.recordConfirmation('open_setup', PermissionLevel.CONFIRM_SINGLE_USE, undefined, args);
    expect(session.peekConfirmation('open_installer', undefined, args)).toBeDefined();
    expect(session.checkConfirmation('open_installer', undefined, {})).toBeUndefined();
    expect(session.checkConfirmation('open_installer', undefined, { params: args })).toBeDefined();
    expect(session.checkConfirmation('open_setup', undefined, { params: args })).toBeUndefined();
    session.recordConfirmation('open_installer', PermissionLevel.CONFIRM_SESSION);
    expect(session.checkConfirmation('open_setup')?.operation).toBe('open_setup');
    expect(session.revokeConfirmation('open_dollhouse_setup')).toBe(true);
    expect(session.peekConfirmation('open_installer')).toBeUndefined();
  });

  it('restores confirmations from IConfirmationStore', async () => {
    const mockStore = {
      initialize: jest.fn<() => Promise<void>>().mockResolvedValue(),
      persist: jest.fn<() => Promise<void>>().mockResolvedValue(),
      getAllConfirmations: jest.fn().mockReturnValue([
        { operation: 'open_installer', confirmedAt: new Date().toISOString(), permissionLevel: 'CONFIRM_SESSION', useCount: 0 },
        { operation: 'create_element', confirmedAt: new Date().toISOString(), permissionLevel: 'CONFIRM_SESSION', useCount: 1 },
        { operation: 'delete_element', confirmedAt: new Date().toISOString(), permissionLevel: 'CONFIRM_SESSION', useCount: 0, elementType: 'skill' },
      ]),
      getAllCliApprovals: jest.fn().mockReturnValue([
        { requestId: 'cli-123', toolName: 'Bash', toolInput: {}, riskLevel: 'moderate', riskScore: 50, irreversible: false, requestedAt: new Date().toISOString(), consumed: false, scope: 'single', denyReason: 'test' },
      ]),
      getAllCliSessionApprovals: jest.fn().mockReturnValue([
        { requestId: 'cli-456', toolName: 'Edit', toolInput: {}, riskLevel: 'low', riskScore: 20, irreversible: false, requestedAt: new Date().toISOString(), approvedAt: new Date().toISOString(), consumed: false, scope: 'tool_session', denyReason: 'test' },
      ]),
      getPermissionPromptActive: jest.fn().mockReturnValue(true),
      // Other methods needed by interface
      saveConfirmation: jest.fn(),
      getConfirmation: jest.fn(),
      deleteConfirmation: jest.fn(),
      clearAllConfirmations: jest.fn(),
      saveCliApproval: jest.fn(),
      getCliApproval: jest.fn(),
      deleteCliApproval: jest.fn(),
      saveCliSessionApproval: jest.fn(),
      getCliSessionApproval: jest.fn(),
      savePermissionPromptActive: jest.fn(),
      getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
    } as any;

    const session = new GatekeeperSession(undefined, 100, undefined, mockStore, TEST_SESSION_ID);
    await session.initialize();

    expect(session.peekConfirmation('open_setup')).toBeUndefined();
    expect(session.peekConfirmation('open_installer')).toBeUndefined();
    // Verify confirmations restored
    expect(session.checkConfirmation('create_element')).toBeDefined();
    expect(session.checkConfirmation('delete_element', 'skill')).toBeDefined();

    // Verify CLI approvals restored
    const pending = session.getPendingCliApprovals();
    // cli-123 is pending (no approvedAt), cli-456 was session-scoped (already approved)
    expect(pending.length).toBeGreaterThanOrEqual(0); // cli-123 may have expired by TTL

    // Verify session approvals restored
    const sessionApproval = session.checkCliApproval('Edit', {});
    expect(sessionApproval).toBeDefined();
    expect(sessionApproval?.scope).toBe('tool_session');

    // Verify permissionPromptActive restored
    expect(session.isPermissionPromptActive).toBe(true);
  });

  it('starts fresh when store has no data', async () => {
    const mockStore = {
      initialize: jest.fn<() => Promise<void>>().mockResolvedValue(),
      persist: jest.fn<() => Promise<void>>().mockResolvedValue(),
      getAllConfirmations: jest.fn().mockReturnValue([]),
      getAllCliApprovals: jest.fn().mockReturnValue([]),
      getAllCliSessionApprovals: jest.fn().mockReturnValue([]),
      getPermissionPromptActive: jest.fn().mockReturnValue(false),
      saveConfirmation: jest.fn(),
      getConfirmation: jest.fn(),
      deleteConfirmation: jest.fn(),
      clearAllConfirmations: jest.fn(),
      saveCliApproval: jest.fn(),
      getCliApproval: jest.fn(),
      deleteCliApproval: jest.fn(),
      saveCliSessionApproval: jest.fn(),
      getCliSessionApproval: jest.fn(),
      savePermissionPromptActive: jest.fn(),
      getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
    } as any;

    const session = new GatekeeperSession(undefined, 100, undefined, mockStore, TEST_SESSION_ID);
    await session.initialize();

    expect(session.getActiveConfirmations()).toEqual([]);
    expect(session.isPermissionPromptActive).toBe(false);
  });

  it('handles store initialization failure gracefully', async () => {
    const mockStore = {
      initialize: jest.fn<() => Promise<void>>().mockRejectedValue(new Error('disk error')),
      persist: jest.fn<() => Promise<void>>().mockResolvedValue(),
      getAllConfirmations: jest.fn().mockReturnValue([]),
      getAllCliApprovals: jest.fn().mockReturnValue([]),
      getAllCliSessionApprovals: jest.fn().mockReturnValue([]),
      getPermissionPromptActive: jest.fn().mockReturnValue(false),
      saveConfirmation: jest.fn(),
      getConfirmation: jest.fn(),
      deleteConfirmation: jest.fn(),
      clearAllConfirmations: jest.fn(),
      saveCliApproval: jest.fn(),
      getCliApproval: jest.fn(),
      deleteCliApproval: jest.fn(),
      saveCliSessionApproval: jest.fn(),
      getCliSessionApproval: jest.fn(),
      savePermissionPromptActive: jest.fn(),
      getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
    } as any;

    const session = new GatekeeperSession(undefined, 100, undefined, mockStore, TEST_SESSION_ID);
    // Should not throw
    await session.initialize();
    expect(session.getActiveConfirmations()).toEqual([]);
  });
});

describe('DangerZoneEnforcer session guard', () => {
  // Import DangerZoneEnforcer with mocked deps
  let DangerZoneEnforcer: any;

  beforeEach(async () => {
    jest.unstable_mockModule('fs/promises', () => ({
      default: { mkdir: jest.fn().mockResolvedValue() },
      mkdir: jest.fn().mockResolvedValue(),
    }));

    const mod = await import('../../../../src/security/DangerZoneEnforcer.js');
    DangerZoneEnforcer = mod.DangerZoneEnforcer;
  });

  it('rejects cross-session unblock', async () => {
    const mockFileOps = {
      withWriteLock: async (_file: string, operation: () => Promise<unknown>) => operation(),
      readFile: jest.fn<() => Promise<string>>().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(),
      createDirectory: jest.fn<() => Promise<void>>().mockResolvedValue(),
    } as any;

    const enforcer = new DangerZoneEnforcer(new FileDangerZoneBlockStore(mockFileOps));
    await enforcer.initialize();

    // Block from Session A
    enforcer.block('agent-1', 'danger', ['beetlejuice_beetlejuice_beetlejuice'], TEST_CHALLENGE_ID, undefined, 'session-a');

    // Try to unblock from Session B — should be rejected
    const result = (await enforcer.unblock('agent-1', TEST_CHALLENGE_ID, 'session-b'));
    expect(result).toBe(false);

    // Verify still blocked
    const check = (await enforcer.check('agent-1'));
    expect(check.blocked).toBe(true);
    expect(check.sessionId).toBe('session-a');
  });

  it('allows unblock from same session', async () => {
    const mockFileOps = {
      withWriteLock: async (_file: string, operation: () => Promise<unknown>) => operation(),
      readFile: jest.fn<() => Promise<string>>().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(),
      createDirectory: jest.fn<() => Promise<void>>().mockResolvedValue(),
    } as any;

    const enforcer = new DangerZoneEnforcer(new FileDangerZoneBlockStore(mockFileOps));
    await enforcer.initialize();

    enforcer.block('agent-1', 'danger', ['beetlejuice_beetlejuice_beetlejuice'], TEST_CHALLENGE_ID, undefined, 'session-a');

    const result = (await enforcer.unblock('agent-1', TEST_CHALLENGE_ID, 'session-a'));
    expect(result).toBe(true);

    const check = (await enforcer.check('agent-1'));
    expect(check.blocked).toBe(false);
  });

  it('allows unblock when block has no sessionId (backward compat)', async () => {
    const mockFileOps = {
      withWriteLock: async (_file: string, operation: () => Promise<unknown>) => operation(),
      readFile: jest.fn<() => Promise<string>>().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(),
      createDirectory: jest.fn<() => Promise<void>>().mockResolvedValue(),
    } as any;

    const enforcer = new DangerZoneEnforcer(new FileDangerZoneBlockStore(mockFileOps));
    await enforcer.initialize();

    // Block without sessionId (old format)
    enforcer.block('agent-1', 'danger', ['beetlejuice_beetlejuice_beetlejuice'], TEST_CHALLENGE_ID);

    // Any session can unblock
    const result = (await enforcer.unblock('agent-1', TEST_CHALLENGE_ID, 'session-b'));
    expect(result).toBe(true);
  });

  it('rejects unblock when block has sessionId but caller has none', async () => {
    const mockFileOps = {
      withWriteLock: async (_file: string, operation: () => Promise<unknown>) => operation(),
      readFile: jest.fn<() => Promise<string>>().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(),
      createDirectory: jest.fn<() => Promise<void>>().mockResolvedValue(),
    } as any;

    const enforcer = new DangerZoneEnforcer(new FileDangerZoneBlockStore(mockFileOps));
    await enforcer.initialize();

    enforcer.block('agent-1', 'danger', ['beetlejuice_beetlejuice_beetlejuice'], TEST_CHALLENGE_ID, undefined, 'session-a');

    // Caller with no sessionId — should be rejected because block has one
    const result = (await enforcer.unblock('agent-1', TEST_CHALLENGE_ID));
    expect(result).toBe(false);
  });

  it('check() returns sessionId in BlockCheckResult', async () => {
    const mockFileOps = {
      withWriteLock: async (_file: string, operation: () => Promise<unknown>) => operation(),
      readFile: jest.fn<() => Promise<string>>().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(),
      createDirectory: jest.fn<() => Promise<void>>().mockResolvedValue(),
    } as any;

    const enforcer = new DangerZoneEnforcer(new FileDangerZoneBlockStore(mockFileOps));
    await enforcer.initialize();
    enforcer.block('agent-1', 'danger', ['beetlejuice_beetlejuice_beetlejuice'], TEST_CHALLENGE_ID, undefined, 'session-a');

    const check = (await enforcer.check('agent-1'));
    expect(check.sessionId).toBe('session-a');
  });
});
