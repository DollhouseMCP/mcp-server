/**
 * Unit tests for GatekeeperSession CLI approval store (Issue #625 Phase 3)
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gatekeeper } from '../../../../src/handlers/mcp-aql/Gatekeeper.js';
import { GatekeeperHandler, type GatekeeperHandlerDeps } from '../../../../src/handlers/mcp-aql/GatekeeperHandler.js';
import { RateLimiterFactory } from '../../../../src/utils/RateLimiter.js';
import { FileConfirmationStore } from '../../../../src/state/FileConfirmationStore.js';
import { FileOperationsService } from '../../../../src/services/FileOperationsService.js';
import { FileLockManager } from '../../../../src/security/fileLockManager.js';
import { GatekeeperSession } from '../../../../src/handlers/mcp-aql/GatekeeperSession.js';
import type { CreateCliApprovalArgs , CliApprovalRecord } from '../../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { StaticAuditHmacKeyResolver } from '../../../../src/security/auditHmacKey.js';

const TOOL_BASH = 'Bash';
const NPM_INSTALL = { command: 'npm install' };

const dangerousArgs = (
  toolName: string,
  toolInput: Record<string, unknown> = {},
  denyReason = 'test',
  ttlMs?: number,
): CreateCliApprovalArgs => ({
  toolName, toolInput, riskLevel: 'dangerous', riskScore: 80, irreversible: false, denyReason, ttlMs,
});

const moderateArgs = (
  toolName: string,
  toolInput: Record<string, unknown> = {},
  denyReason = 'test',
): CreateCliApprovalArgs => ({
  toolName, toolInput, riskLevel: 'moderate', riskScore: 40, irreversible: false, denyReason,
});

const TEST_SESSION_ID = 'test-session';

function deferredWrite() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

function requireRecord(record: CliApprovalRecord | undefined): CliApprovalRecord {
  if (!record) throw new Error('expected CLI approval record');
  return record;
}

describe('GatekeeperSession CLI approval store', () => {
  let session: GatekeeperSession;
  const auditResolver = new StaticAuditHmacKeyResolver('55'.repeat(32));

  beforeEach(() => {
    session = new GatekeeperSession(undefined, 100, 50, undefined, undefined, auditResolver);
  });

  function promptFixture(reason: 'risk' | 'element' | 'ownership', current = session) {
    const gatekeeper = new Gatekeeper(undefined, undefined, undefined, current.sessionId, auditResolver);
    gatekeeper.registerSession(current.sessionId, current);
    const restrictions = {
      description: 'review edits',
      confirmPatterns: reason === 'element' ? ['Edit'] : [],
      allowPatterns: [] as string[],
      approvalPolicy: { requireApproval: reason === 'risk' ? ['moderate'] : [] },
      denyPatterns: [] as string[],
    };
    const allowPatterns: string[] = [];
    const handler = new GatekeeperHandler({
      gatekeeper,
      resolvePermissionPromptLimiter: () => RateLimiterFactory.createPermissionPromptLimiter(),
      resolveCliApprovalLimiter: () => RateLimiterFactory.createCliApprovalLimiter(),
      getActiveElements: async () => [{ name: 'review', type: 'skill', metadata: {
        name: 'review', gatekeeper: { externalRestrictions: restrictions },
      } }, { name: 'limit', type: 'skill', metadata: {
        name: 'limit', gatekeeper: { externalRestrictions: { description: 'limit tools', allowPatterns } },
      } }],
      ownershipPolicy: { evaluate: async () => reason === 'ownership'
        ? { behavior: 'confirm', reason: 'review ownership', policySource: 'ownership_policy' } : undefined },
    } as GatekeeperHandlerDeps);
    const prompt = (file: string) => handler.dispatch('permissionPrompt', {
      tool_name: 'Edit', input: { file_path: file, new_string: 'value' },
    });
    return { prompt, restrictions, allowPatterns };
  }

  it.each(['ownership', 'risk', 'element'] as const)('checks the exact retry once for %s confirmation', async reason => {
    const { prompt, restrictions, allowPatterns } = promptFixture(reason);
    await expect(prompt('one.ts')).resolves.toMatchObject({ classification: { stage: 'approval_required' } });
    const [{ requestId }] = session.getPendingCliApprovals();
    await session.approveCliRequest(requestId);
    await expect(prompt('two.ts')).resolves.toMatchObject({ classification: { stage: 'approval_required' } });
    restrictions.denyPatterns.push('Edit');
    await expect(prompt('one.ts')).resolves.toMatchObject({ behavior: 'deny', classification: { stage: 'element_policy' } });
    expect(session.getCliApproval(requestId)?.consumed).toBe(false);
    restrictions.denyPatterns.pop();
    allowPatterns.push('Read');
    await expect(prompt('one.ts')).resolves.toMatchObject({ behavior: 'deny', classification: { stage: 'element_policy' } });
    expect(session.getCliApproval(requestId)?.consumed).toBe(false);
    allowPatterns.pop();
    await expect(prompt('one.ts')).resolves.toMatchObject({
      behavior: 'allow', classification: { stage: 'cli_approval' }, approvalContext: { requestId },
    });
    expect(session.getPendingCliApprovals()).toHaveLength(1);
    expect(session.getCliApproval(requestId)?.consumed).toBe(true);
    await expect(prompt('one.ts')).resolves.toMatchObject({ classification: { stage: 'approval_required' } });
  });

  it('does not spend a saved confirmation when the same element now excludes the tool', async () => {
    const { prompt, restrictions } = promptFixture('element');
    await prompt('one.ts');
    const [{ requestId }] = session.getPendingCliApprovals();
    await session.approveCliRequest(requestId);
    restrictions.allowPatterns.push('Read');
    await expect(prompt('one.ts')).resolves.toMatchObject({ behavior: 'deny', denialKind: 'hard' });
    expect(session.getCliApproval(requestId)?.consumed).toBe(false);
    expect(session.getPendingCliApprovals()).toHaveLength(0);
  });

  it('does not promote a risk approval to a new ownership approval', async () => {
    await promptFixture('risk').prompt('one.ts');
    const [{ requestId }] = session.getPendingCliApprovals();
    await session.approveCliRequest(requestId, 'tool_session');
    await expect(promptFixture('ownership').prompt('one.ts')).resolves.toMatchObject({
      classification: { stage: 'approval_required' },
    });
  });

  describe('createCliApprovalRequest', () => {
    it('restricts legacy pending integration approvals to exact-input scopes', async () => {
      const requestId = await session.createCliApprovalRequest(moderateArgs('integration_request', { provider: 'gmail', method: 'GET', path: '/messages' }));
      await expect(session.approveCliRequest(requestId, 'tool_session')).rejects.toThrow('does not permit');
      expect(await session.approveCliRequest(requestId, 'input_session')).toMatchObject({
        scope: 'input_session', allowedScopes: ['single', 'input_session'],
      });
    });

    it('reuses input_session only for matching input through the opted-in exact-input API', async () => {
      const requestId = await session.createCliApprovalRequest({
        ...dangerousArgs(TOOL_BASH, NPM_INSTALL), allowedScopes: ['single', 'input_session'],
      });
      await session.approveCliRequest(requestId, 'input_session');
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      expect(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      const options = { allowToolSession: false, allowInputSession: true };
      expect(await session.checkCliApprovalForInput(TOOL_BASH, { command: 'npm publish' }, options)).toBeUndefined();
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL, options)).toMatchObject({ requestId, consumed: false });
      }
      const otherSession = new GatekeeperSession(undefined, 100, 50, undefined, undefined, auditResolver);
      expect(await otherSession.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL, options)).toBeUndefined();
    });

    it('should create a request with cli- prefixed UUID', async () => {
      const requestId = await session.createCliApprovalRequest(
        dangerousArgs(TOOL_BASH, NPM_INSTALL, 'dangerous command'),
      );
      expect(requestId).toMatch(/^cli-[0-9a-f-]{36}$/);
    });

    it('should store the request as pending', async () => {
      await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL, 'dangerous command'));
      const pending = session.getPendingCliApprovals();
      expect(pending).toHaveLength(1);
      expect(pending[0].toolName).toBe(TOOL_BASH);
      expect(pending[0].approvedAt).toBeUndefined();
    });

    it('should evict oldest when at max capacity', async () => {
      // Create session with max 3 CLI approvals
      const smallSession = new GatekeeperSession(undefined, 100, 3, undefined, undefined, auditResolver);
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        ids.push(await smallSession.createCliApprovalRequest(moderateArgs(`Tool${i}`)));
      }
      const pending = smallSession.getPendingCliApprovals();
      expect(pending).toHaveLength(3);
      // First one should be evicted
      expect(pending.find(p => p.requestId === ids[0])).toBeUndefined();
    });

    it('deletes a capacity-evicted approval from the backing store', async () => {
      const store = {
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
        findApprovals: jest.fn().mockResolvedValue([]),
        getRawApprovalDetail: jest.fn().mockResolvedValue(null),
        savePermissionPromptActive: jest.fn(),
        getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
      };
      const durableSession = new GatekeeperSession(
        undefined,
        100,
        1,
        store,
        TEST_SESSION_ID,
        auditResolver,
      );
      const evictedId = await durableSession.createCliApprovalRequest(moderateArgs('Tool0'));

      await durableSession.createCliApprovalRequest(moderateArgs('Tool1'));

      expect(store.deleteCliApproval).toHaveBeenCalledWith(evictedId);
    });

    it('does not expose a replacement approval until capacity eviction is durable', async () => {
      let releaseEvictionPersist: (() => void) | undefined;
      const evictionPersist = new Promise<void>((resolve) => {
        releaseEvictionPersist = resolve;
      });
      const store = {
        initialize: jest.fn<() => Promise<void>>().mockResolvedValue(),
        persist: jest.fn<() => Promise<void>>()
          .mockResolvedValueOnce()
          .mockImplementationOnce(() => evictionPersist)
          .mockResolvedValue(),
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
        findApprovals: jest.fn().mockResolvedValue([]),
        getRawApprovalDetail: jest.fn().mockResolvedValue(null),
        savePermissionPromptActive: jest.fn(),
        getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
      };
      const durableSession = new GatekeeperSession(
        undefined,
        100,
        1,
        store,
        TEST_SESSION_ID,
        auditResolver,
      );
      await durableSession.createCliApprovalRequest(moderateArgs('Tool0'));

      let replacementVisible = false;
      const replacement = durableSession.createCliApprovalRequest(moderateArgs('Tool1'))
        .then((requestId) => {
          replacementVisible = true;
          return requestId;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(store.deleteCliApproval).toHaveBeenCalled();
      expect(replacementVisible).toBe(false);

      releaseEvictionPersist?.();
      await replacement;
      expect(replacementVisible).toBe(true);
    });

    it('deletes stale consumed approvals from the backing store', async () => {
      const store = {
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
        findApprovals: jest.fn().mockResolvedValue([]),
        getRawApprovalDetail: jest.fn().mockResolvedValue(null),
        savePermissionPromptActive: jest.fn(),
        getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
      };
      const durableSession = new GatekeeperSession(
        undefined,
        100,
        1,
        store,
        TEST_SESSION_ID,
        auditResolver,
      );
      const requestId = await durableSession.createCliApprovalRequest({
        ...moderateArgs('Tool0'),
        ttlMs: 1_000,
      });
      const record = requireRecord(durableSession.getCliApproval(requestId));
      record.consumed = true;
      record.approvedAt = new Date(Date.now() - 5_000).toISOString();
      record.requestedAt = new Date(Date.now() - 5_000).toISOString();

      durableSession.getPendingCliApprovals();

      expect(store.deleteCliApproval).toHaveBeenCalledWith(requestId);
      expect(store.persist).toHaveBeenCalled();
    });
  });

  describe('approveCliRequest', () => {
    it('rejects an approval scope excluded by the request', async () => {
      const requestId = await session.createCliApprovalRequest({
        ...dangerousArgs(TOOL_BASH, NPM_INSTALL),
        allowedScopes: ['single'],
      });

      await expect(session.approveCliRequest(requestId, 'tool_session'))
        .rejects.toThrow('does not permit scope "tool_session"');
      expect(session.getCliApproval(requestId)?.approvedAt).toBeUndefined();
    });

    it('should set approvedAt on approval', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const record = requireRecord(await session.approveCliRequest(requestId, 'single'));
      expect(record.approvedAt).toBeDefined();
    });

    it('should return undefined for nonexistent request', async () => {
      const record = await session.approveCliRequest('cli-nonexistent', 'single');
      expect(record).toBeUndefined();
    });

    it('should return undefined for already approved request', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      await session.approveCliRequest(requestId, 'single');
      const secondApproval = await session.approveCliRequest(requestId, 'single');
      expect(secondApproval).toBeUndefined();
    });

    it('should refuse denied and expired requests', async () => {
      const deniedId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      expect(await session.denyCliRequest(deniedId)).toBeDefined();
      expect(await session.approveCliRequest(deniedId, 'single')).toBeUndefined();

      const expiredId = await session.createCliApprovalRequest(dangerousArgs('Edit', {}, 'old', 1_000));
      const expired = requireRecord(session.getCliApproval(expiredId));
      expired.requestedAt = new Date(Date.now() - 5_000).toISOString();

      expect(await session.approveCliRequest(expiredId, 'single')).toBeUndefined();
      expect(session.getCliApproval(expiredId)?.expiredAt).toBeDefined();
    });

    it('should promote to session approvals for tool_session scope', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      await session.approveCliRequest(requestId, 'tool_session');

      // Should be findable via checkCliApproval for same tool
      const found = requireRecord(session.checkCliApproval(TOOL_BASH, { command: 'different command' }));
      expect(found.scope).toBe('tool_session');
    });
  });

  describe('checkCliApproval', () => {
    it('should return and consume single-scope approvals', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      await session.approveCliRequest(requestId, 'single');

      // First check returns the approval
      const first = requireRecord(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL));
      expect(first.consumed).toBe(true);

      // Second check returns nothing (consumed)
      const second = await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL);
      expect(second).toBeUndefined();
    });

    it('should return but preserve tool_session-scope approvals', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      await session.approveCliRequest(requestId, 'tool_session');

      // Multiple checks should all succeed
      const first = session.checkCliApproval(TOOL_BASH, NPM_INSTALL);
      expect(first).toBeDefined();

      const second = session.checkCliApproval(TOOL_BASH, { command: 'git push --force' });
      expect(second).toBeDefined();

      const third = session.checkCliApproval(TOOL_BASH, {});
      expect(third).toBeDefined();
    });

    it('should return undefined for unapproved requests', async () => {
      await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const result = session.checkCliApproval(TOOL_BASH, NPM_INSTALL);
      expect(result).toBeUndefined();
    });

    it('should not consume denied, cancelled, or expired approvals', async () => {
      const deniedId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      await session.denyCliRequest(deniedId);
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();

      const cancelledId = await session.createCliApprovalRequest(dangerousArgs('Edit', { file_path: 'a.ts' }));
      const cancelled = requireRecord(session.getCliApproval(cancelledId));
      cancelled.approvedAt = new Date().toISOString();
      cancelled.cancelledAt = new Date().toISOString();
      expect(session.checkCliApproval('Edit', { file_path: 'a.ts' })).toBeUndefined();

      const expiredId = await session.createCliApprovalRequest(dangerousArgs('Write', { file_path: 'b.ts' }));
      const expired = requireRecord(session.getCliApproval(expiredId));
      expired.approvedAt = new Date().toISOString();
      expired.expiredAt = new Date().toISOString();
      expect(session.checkCliApproval('Write', { file_path: 'b.ts' })).toBeUndefined();
    });

    it('should ignore terminal session-scoped fast-path approvals', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const approved = requireRecord(await session.approveCliRequest(requestId, 'tool_session'));
      approved.deniedAt = new Date().toISOString();

      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
    });

    it('should not match different tool names', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      await session.approveCliRequest(requestId, 'single');

      const result = session.checkCliApproval('Edit', { file_path: 'foo.ts' });
      expect(result).toBeUndefined();
    });
  });

  describe('getPendingCliApprovals', () => {
    it('should return only unapproved records', async () => {
      const id1 = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH));
      await session.createCliApprovalRequest(moderateArgs('Edit'));
      await session.approveCliRequest(id1, 'single');

      const pending = session.getPendingCliApprovals();
      expect(pending).toHaveLength(1);
      expect(pending[0].toolName).toBe('Edit');
    });

    it('should return empty array when no pending', () => {
      expect(session.getPendingCliApprovals()).toHaveLength(0);
    });

    it('should cancel pending approvals on session termination', async () => {
      const requestId = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const cancelledAt = new Date().toISOString();

      expect(await session.cancelPendingCliApprovals(cancelledAt)).toBe(1);

      expect(session.getPendingCliApprovals()).toEqual([]);
      expect(session.getCliApproval(requestId)).toMatchObject({
        cancelledAt,
      });
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
    });
  });

  describe('approval deadlines', () => {
    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });

    it('rejects a pending request exactly at its deadline', async () => {
      const id = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL, 'review', 1_000));
      jest.advanceTimersByTime(1_000);
      expect(await session.approveCliRequest(id)).toBeUndefined();
      expect(session.getCliApproval(id)?.expiredAt).toBe(new Date().toISOString());
    });

    it('rejects a grant with a future or malformed request time or invalid TTL', async () => {
      const id = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const grant = requireRecord(await session.approveCliRequest(id, 'tool_session'));
      const { requestedAt } = grant;
      grant.requestedAt = new Date(Date.now() + 60_000).toISOString();
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      grant.requestedAt = 'invalid';
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      grant.requestedAt = requestedAt;
      grant.ttlMs = Number.POSITIVE_INFINITY;
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
    });

    it('rejects a malformed, future, premature or late approval time', async () => {
      const id = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL, 'review', 1_000));
      const grant = requireRecord(await session.approveCliRequest(id, 'tool_session'));
      const requested = Date.parse(grant.requestedAt);
      for (const approvedAt of ['invalid', new Date(requested - 1).toISOString(), new Date(requested + 500).toISOString()]) {
        grant.approvedAt = approvedAt;
        expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      }
      jest.advanceTimersByTime(1_000);
      grant.approvedAt = new Date().toISOString();
      expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
    });

    it.each(['single', 'tool_session', 'input_session'] as const)(
      'expires an unused %s grant at the original deadline even after late review', async scope => {
        const id = await session.createCliApprovalRequest({
          ...dangerousArgs(TOOL_BASH, NPM_INSTALL, 'review', 1_000), allowedScopes: [scope],
        });
        jest.advanceTimersByTime(900);
        const grant = requireRecord(await session.approveCliRequest(id, scope));
        jest.advanceTimersByTime(99);
        expect(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL, {
          allowInputSession: true, consume: false,
        })).toBe(grant);
        jest.advanceTimersByTime(1);
        expect(session.checkCliApproval(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
        expect(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL, {
          allowInputSession: true, consume: false,
        })).toBeUndefined();
        expect(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL, { allowInputSession: true })).toBeUndefined();
        expect(grant.consumed).toBe(false);
      });

    it('counts review time against the default lifetime too', async () => {
      const id = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const ttl = requireRecord(session.getCliApproval(id)).ttlMs!;
      jest.advanceTimersByTime(ttl - 1);
      const grant = requireRecord(await session.approveCliRequest(id));
      jest.advanceTimersByTime(1);
      expect(await session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      expect(grant.consumed).toBe(false);
    });

    it('rechecks the deadline after awaiting the exact-input hash', async () => {
      const id = await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL, 'review', 1_000));
      const grant = requireRecord(await session.approveCliRequest(id));
      const checking = session.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL);
      jest.advanceTimersByTime(1_000);
      expect(await checking).toBeUndefined();
      expect(grant.consumed).toBe(false);
    });
  });

  describe('expiry', () => {
    it('should mark stale unapproved requests expired and remove them from pending', async () => {
      await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));

      // Manually backdate the request
      const pending = session.getPendingCliApprovals();
      expect(pending).toHaveLength(1);

      // Backdate to 10 minutes ago
      (pending[0] as any).requestedAt = new Date(Date.now() - 600_000).toISOString();

      // Creating a new request triggers lazy expiry
      await session.createCliApprovalRequest(moderateArgs('Edit'));

      const remaining = session.getPendingCliApprovals();
      // Original should be expired, only the new one remains
      expect(remaining).toHaveLength(1);
      expect(remaining[0].toolName).toBe('Edit');
      const retained = session.getAllCliApprovals().find(record => record.toolName === TOOL_BASH);
      expect(retained?.expiredAt).toBeDefined();
    });

    it('should use per-record ttlMs when set (Issue #644)', async () => {
      // Create a record with 60s TTL
      await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL, 'test', 60_000));

      const pending = session.getPendingCliApprovals();
      expect(pending).toHaveLength(1);
      expect(pending[0].ttlMs).toBe(60_000);

      // Backdate to 70s ago (past the 60s TTL, but within default 300s)
      (pending[0] as any).requestedAt = new Date(Date.now() - 70_000).toISOString();

      // Trigger lazy expiry
      await session.createCliApprovalRequest(moderateArgs('Edit'));

      const remaining = session.getPendingCliApprovals();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].toolName).toBe('Edit');
    });

    it('should use default 300s TTL when ttlMs is not set (Issue #644)', async () => {
      // Create a record without TTL
      await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));

      const pending = session.getPendingCliApprovals();
      expect(pending).toHaveLength(1);

      // Backdate to 200s ago (within default 300s TTL)
      (pending[0] as any).requestedAt = new Date(Date.now() - 200_000).toISOString();

      // Trigger lazy expiry
      await session.createCliApprovalRequest(moderateArgs('Edit'));

      const remaining = session.getPendingCliApprovals();
      // Original should NOT be expired (200s < 300s default)
      expect(remaining).toHaveLength(2);
    });

    it('should purge old denied terminal records from memory and backing store', async () => {
      const store = {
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
        findApprovals: jest.fn().mockResolvedValue([]),
        getRawApprovalDetail: jest.fn().mockResolvedValue(null),
        savePermissionPromptActive: jest.fn(),
        getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
      };
      const durableSession = new GatekeeperSession(undefined, 100, 50, store, TEST_SESSION_ID, auditResolver);
      const requestId = await durableSession.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const denied = await durableSession.denyCliRequest(requestId);
      expect(denied).toBeDefined();
      if (!denied) throw new Error('expected denied approval');
      denied.deniedAt = new Date(Date.now() - 90_000_000).toISOString();

      await durableSession.createCliApprovalRequest(moderateArgs('Edit'));

      expect(durableSession.getCliApproval(requestId)).toBeUndefined();
      expect(store.deleteCliApproval).toHaveBeenCalledWith(requestId);
    });
  });

  describe('decision durability', () => {
    const decisionStore = (persist: () => Promise<void>) => ({
      initialize: jest.fn<() => Promise<void>>().mockResolvedValue(),
      persist: jest.fn<() => Promise<void>>().mockImplementation(persist),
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
      findApprovals: jest.fn().mockResolvedValue([]),
      getRawApprovalDetail: jest.fn().mockResolvedValue(null),
      savePermissionPromptActive: jest.fn(),
      getSessionId: jest.fn().mockReturnValue(TEST_SESSION_ID),
    });

    it.each(['single', 'tool_session'] as const)('quarantines a rejected %s approval before promotion', async scope => {
      const store = decisionStore(async () => undefined);
      const live = new GatekeeperSession(undefined, 100, 50, store, TEST_SESSION_ID, auditResolver);
      const requestId = await live.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      const saved = live.getCliApproval(requestId);
      const write = deferredWrite();
      store.persist.mockReturnValueOnce(write.promise);
      const decision = live.approveCliRequest(requestId, scope);
      expect(saved?.approvedAt).toBeUndefined();
      expect(await live.approveCliRequest(requestId, scope)).toBeUndefined();
      expect(await live.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      write.reject(new Error('disk full'));
      await expect(decision).rejects.toThrow('disk full');
      expect(await live.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL)).toBeUndefined();
      expect(live.checkCliApproval(TOOL_BASH, {})).toBeUndefined();
      expect(store.saveCliSessionApproval).not.toHaveBeenCalled();
      expect(store.saveCliApproval).toHaveBeenCalledTimes(1);
    });

    it.each(['resume', 'reject'] as const)('permits only one dispatch during a blocked claim and restart (%s)', async mode => {
      const directory = await mkdtemp(join(tmpdir(), 'gatekeeper-claim-'));
      const open = async () => {
        const fileOps = new FileOperationsService(new FileLockManager());
        const store = new FileConfirmationStore(fileOps, directory, TEST_SESSION_ID, auditResolver);
        const live = new GatekeeperSession(undefined, 100, 50, store, TEST_SESSION_ID, auditResolver);
        await live.initialize();
        return { store, live };
      };
      try {
        const { store, live } = await open();
        const id = await live.createCliApprovalRequest({ ...dangerousArgs(TOOL_BASH, NPM_INSTALL), persistBeforeReturning: true });
        await live.approveCliRequest(id);
        const entered = deferredWrite();
        const release = deferredWrite();
        const persist = store.persist.bind(store);
        jest.spyOn(store, 'persist').mockImplementationOnce(async transition => {
          entered.resolve();
          await release.promise;
          return persist(transition);
        });
        const dispatch = jest.fn();
        const attempt = async (owner: GatekeeperSession) => {
          const grant = await owner.checkCliApprovalForInput(TOOL_BASH, NPM_INSTALL);
          if (grant) {
            dispatch(grant.requestId);
          }
        };
        const blocked = attempt(live);
        await entered.promise;
        expect(live.getCliApproval(id)?.consumed).toBe(false);
        await attempt(live);
        expect(dispatch).not.toHaveBeenCalled();
        const restarted = await open();
        await attempt(restarted.live);
        if (mode === 'resume') {
          release.resolve();
        } else {
          release.reject(new Error('disk full'));
        }
        await expect(blocked).rejects.toThrow(/disk full|Concurrent/);
        await attempt(live);
        await attempt((await open()).live);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledWith(id);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('awaits the store persist before acknowledging an approval', async () => {
      const store = decisionStore(() => Promise.resolve());
      const durableSession = new GatekeeperSession(undefined, 100, 50, store, TEST_SESSION_ID, auditResolver);
      const requestId = await durableSession.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));
      store.persist.mockClear();

      const record = await durableSession.approveCliRequest(requestId, 'single');

      expect(record?.approvedAt).toBeDefined();
      expect(store.persist).toHaveBeenCalledTimes(1);
    });

    it('propagates a persist failure instead of acknowledging the decision', async () => {
      const store = decisionStore(() => Promise.reject(new Error('disk full')));
      const durableSession = new GatekeeperSession(undefined, 100, 50, store, TEST_SESSION_ID, auditResolver);
      const requestId = await durableSession.createCliApprovalRequest(dangerousArgs(TOOL_BASH, NPM_INSTALL));

      await expect(durableSession.denyCliRequest(requestId)).rejects.toThrow('disk full');
    });
  });

  describe('summary', () => {
    it('should include cliApprovalCount in summary', async () => {
      await session.createCliApprovalRequest(dangerousArgs(TOOL_BASH));
      await session.createCliApprovalRequest(moderateArgs('Edit'));

      const summary = session.getSummary();
      expect(summary.cliApprovalCount).toBe(2);
    });
  });

  describe('permissionPromptActive (Issue #625 Phase 4)', () => {
    it('should default to false', () => {
      expect(session.isPermissionPromptActive).toBe(false);
      expect(session.getSummary().permissionPromptActive).toBe(false);
    });

    it('should be true after markPermissionPromptActive()', () => {
      session.markPermissionPromptActive();
      expect(session.isPermissionPromptActive).toBe(true);
      expect(session.getSummary().permissionPromptActive).toBe(true);
    });
  });
});
