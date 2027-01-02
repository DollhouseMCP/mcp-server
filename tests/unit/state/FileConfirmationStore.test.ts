/**
 * Unit tests for FileConfirmationStore
 *
 * Tests file-backed Gatekeeper confirmation persistence — persist/restore cycle,
 * TTL expiry on load, Map serialization round-trip.
 *
 * Issue #1945
 */

import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const TEST_STATE_DIR = path.join(os.tmpdir(), 'dollhouse-test-state');
const TEST_SESSION_ID = 'test-session';
const CLI_RETAINED = 'cli-retained';

jest.unstable_mockModule('../../../src/utils/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.unstable_mockModule('../../../src/security/securityMonitor.js', () => ({
  SecurityMonitor: {
    logSecurityEvent: jest.fn(),
  },
}));

const mockMkdir = jest.fn<() => Promise<void>>().mockResolvedValue();
const mockReaddir = jest.fn<() => Promise<string[]>>().mockResolvedValue([]);
const mockOpen = jest.fn<(file: string, flags: string) => Promise<{ sync(): Promise<void>; close(): Promise<void> }>>();
jest.unstable_mockModule('fs/promises', () => ({
  default: { mkdir: mockMkdir, readdir: mockReaddir, open: mockOpen },
  mkdir: mockMkdir,
  readdir: mockReaddir,
}));

const { FileConfirmationStore } = await import('../../../src/state/FileConfirmationStore.js');
const { StaticAuditHmacKeyResolver } = await import('../../../src/security/auditHmacKey.js');

const auditResolver = new StaticAuditHmacKeyResolver('44'.repeat(32));

function createMockFileOps(options?: {
  readFileResult?: string;
  readFileError?: Error;
}) {
  let readFileMock: jest.Mock<() => Promise<string>>;
  if (options?.readFileError) {
    readFileMock = jest.fn<() => Promise<string>>().mockRejectedValue(options.readFileError);
  } else if (options?.readFileResult === undefined) {
    readFileMock = jest.fn<() => Promise<string>>().mockRejectedValue(
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    );
  } else {
    readFileMock = jest.fn<() => Promise<string>>().mockResolvedValue(options.readFileResult);
  }
  return {
    withWriteLock: async (_path: string, work: () => Promise<void>) => work(),
    readFile: readFileMock,
    writeFile: jest.fn<(file: string, content: string) => Promise<void>>().mockResolvedValue(),
  } as ReturnType<typeof createMockFileOps>;
}

describe('FileConfirmationStore', () => {
  let store: InstanceType<typeof FileConfirmationStore>;
  let mockFileOps: ReturnType<typeof createMockFileOps>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockReaddir.mockResolvedValue([]);
    mockFileOps = createMockFileOps();
    store = new FileConfirmationStore(mockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);
  });

  describe('initialize()', () => {
    it('should start fresh when no file exists', async () => {
      await store.initialize();
      expect(store.getAllConfirmations()).toEqual([]);
      expect(store.getAllCliApprovals()).toEqual([]);
    });

    it('should restore confirmations from disk', async () => {
      const persisted = {
        version: 1,
        sessionId: TEST_SESSION_ID,
        lastUpdated: '2026-04-13T00:00:00Z',
        confirmations: [
          ['create_element', {
            operation: 'create_element',
            confirmedAt: '2026-04-13T00:00:00Z',
            permissionLevel: 'CONFIRM_SESSION',
            useCount: 1,
          }],
        ],
        cliApprovals: [],
        cliSessionApprovals: [],
        permissionPromptActive: true,
      };
      mockFileOps = createMockFileOps({ readFileResult: JSON.stringify(persisted) });
      store = new FileConfirmationStore(mockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);

      await store.initialize();

      expect(store.getAllConfirmations()).toHaveLength(1);
      expect(store.getConfirmation('create_element')?.operation).toBe('create_element');
      expect(store.getPermissionPromptActive()).toBe(true);
    });

    it('should retain expired pending CLI approvals for stable terminal responses on load', async () => {
      const now = Date.now();
      const persisted = {
        version: 1,
        sessionId: TEST_SESSION_ID,
        lastUpdated: new Date().toISOString(),
        confirmations: [],
        cliApprovals: [
          // Expired pending approval (10 minutes old, 5 min TTL)
          ['cli-expired', {
            requestId: 'cli-expired',
            toolName: 'Bash',
            toolInput: {},
            riskLevel: 'moderate',
            riskScore: 50,
            irreversible: false,
            requestedAt: new Date(now - 600_000).toISOString(),
            consumed: false,
            scope: 'single',
            denyReason: 'test',
            ttlMs: 300_000,
          }],
          // Fresh pending approval (10 seconds old, 5 min TTL)
          ['cli-fresh', {
            requestId: 'cli-fresh',
            toolName: 'Edit',
            toolInput: {},
            riskLevel: 'moderate',
            riskScore: 30,
            irreversible: false,
            requestedAt: new Date(now - 10_000).toISOString(),
            consumed: false,
            scope: 'single',
            denyReason: 'test',
            ttlMs: 300_000,
          }],
        ],
        cliSessionApprovals: [],
        permissionPromptActive: false,
      };
      mockFileOps = createMockFileOps({ readFileResult: JSON.stringify(persisted) });
      store = new FileConfirmationStore(mockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);

      await store.initialize();

      // Both survive; Gatekeeper/web-console decision paths mark stale pending
      // approvals terminal so retries can return stable responses.
      expect(store.getAllCliApprovals()).toHaveLength(2);
      expect(store.getCliApproval('cli-fresh')?.toolName).toBe('Edit');
      expect(store.getCliApproval('cli-expired')?.toolName).toBe('Bash');
    });

    it('should handle corrupt JSON gracefully', async () => {
      mockFileOps = createMockFileOps({ readFileResult: 'not-json' });
      store = new FileConfirmationStore(mockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);

      await store.initialize();
      expect(store.getAllConfirmations()).toEqual([]);
    });
  });

  describe('confirmation CRUD', () => {
    it('should save and retrieve confirmations', () => {
      const record = {
        operation: 'delete_element',
        confirmedAt: new Date().toISOString(),
        permissionLevel: 'CONFIRM_SESSION' as const,
        useCount: 0,
      };
      store.saveConfirmation('delete_element', record);

      expect(store.getConfirmation('delete_element')).toEqual(record);
      expect(store.getAllConfirmations()).toHaveLength(1);
    });

    it('should delete confirmations', () => {
      store.saveConfirmation('op1', {
        operation: 'op1',
        confirmedAt: new Date().toISOString(),
        permissionLevel: 'CONFIRM_SESSION' as const,
        useCount: 0,
      });

      expect(store.deleteConfirmation('op1')).toBe(true);
      expect(store.getConfirmation('op1')).toBeUndefined();
    });

    it('should clear all confirmations', () => {
      store.saveConfirmation('op1', {
        operation: 'op1',
        confirmedAt: new Date().toISOString(),
        permissionLevel: 'CONFIRM_SESSION' as const,
        useCount: 0,
      });
      store.saveConfirmation('op2', {
        operation: 'op2',
        confirmedAt: new Date().toISOString(),
        permissionLevel: 'CONFIRM_SINGLE_USE' as const,
        useCount: 0,
      });

      store.clearAllConfirmations();
      expect(store.getAllConfirmations()).toEqual([]);
    });
  });

  describe('CLI approval CRUD', () => {
    async function persistApproval(approvedAt?: string) {
      const previous = {
        requestId: 'cli-flush', toolName: 'Edit', toolInputDigest: {}, toolInputHash: 'test:hash',
        requestedAt: new Date().toISOString(), approvedAt, consumed: false, scope: 'single' as const,
        riskLevel: 'moderate', riskScore: 40, irreversible: false, denyReason: 'review',
      };
      // A retry after a failed flush reads the decision already published by rename.
      mockFileOps.writeFile.mockImplementation(async (_file: string, content: string) => {
        mockFileOps.readFile.mockResolvedValue(content);
      });
      store.saveCliApproval(previous.requestId, previous);
      await store.persist();
      return previous;
    }

    it('flushes a Windows decision with write access before publishing it in memory', async () => {
      const previous = await persistApproval();
      const next = { ...previous, approvedAt: new Date().toISOString() };
      const close = jest.fn<() => Promise<void>>().mockResolvedValue();
      let cachedAtSync: ReturnType<typeof store.getCliApproval>;
      mockOpen.mockImplementationOnce(async (_file, flags) => ({
        close,
        async sync() {
          if (flags === 'r') {
            throw Object.assign(new Error('FlushFileBuffers access denied'), { code: 'EPERM' });
          }
          cachedAtSync = store.getCliApproval(previous.requestId);
        },
      }));
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        await store.persist({ previous, next });
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }

      expect(mockOpen).toHaveBeenCalledTimes(1);
      expect(mockOpen).toHaveBeenCalledWith(path.join(TEST_STATE_DIR, `confirmations-${TEST_SESSION_ID}.json`), 'r+');
      expect(cachedAtSync).toEqual(previous);
      expect(close).toHaveBeenCalledTimes(1);
      expect(store.getCliApproval(previous.requestId)).toEqual(next);
    });

    it('does not acknowledge a single-use claim when the file flush fails after rename', async () => {
      const previous = await persistApproval(new Date().toISOString());
      const next = { ...previous, consumed: true };
      const close = jest.fn<() => Promise<void>>().mockResolvedValue();
      mockOpen.mockResolvedValueOnce({
        sync: jest.fn<() => Promise<void>>().mockRejectedValue(new Error('flush failed')),
        close,
      });

      await expect(store.persist({ previous, next })).rejects.toThrow('Concurrent confirmation record changed');
      expect(close).toHaveBeenCalledTimes(1);
      expect(store.getCliApproval(previous.requestId)).toEqual(previous);
    });

    it.each(['single', 'tool_session'] as const)('does not flush a failed %s decision in a later write', async scope => {
      const previous = {
        requestId: 'cli-failed', toolName: 'Edit', toolInputDigest: {}, toolInputHash: 'test:hash',
        requestedAt: new Date().toISOString(), consumed: false, scope: 'single' as const,
        riskLevel: 'moderate', riskScore: 40, irreversible: false, denyReason: 'review',
      };
      store.saveCliApproval(previous.requestId, previous);
      const next = { ...previous, scope, approvedAt: new Date().toISOString() };
      mockFileOps.writeFile.mockRejectedValue(new Error('disk full'));
      await expect(store.persist({ previous, next })).rejects.toThrow('disk full');
      expect(store.getCliApproval(previous.requestId)).toEqual(previous);
      expect(store.getCliSessionApproval(previous.toolName)).toBeUndefined();
      mockFileOps.writeFile.mockResolvedValue();
      store.savePermissionPromptActive(true);
      await store.persist();
      const lastWrite = mockFileOps.writeFile.mock.calls.at(-1);
      expect(JSON.parse(lastWrite[1])).toMatchObject({
        cliApprovals: [[previous.requestId, previous]], cliSessionApprovals: [], permissionPromptActive: true,
      });
      expect(lastWrite[1]).not.toContain('approvedAt');
    });

    it('does not resolve persist before the file write completes', async () => {
      let releaseWrite: (() => void) | undefined;
      mockFileOps.writeFile.mockImplementationOnce(() => new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }));

      let persisted = false;
      const persistence = store.persist().then(() => {
        persisted = true;
      });
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(mockFileOps.writeFile).toHaveBeenCalled();
      expect(persisted).toBe(false);

      releaseWrite?.();
      await persistence;
      expect(persisted).toBe(true);
    });

    it('should save and retrieve CLI approvals', () => {
      const record = {
        requestId: 'cli-123',
        toolName: 'Bash',
        toolInput: { command: 'ls' },
        riskLevel: 'moderate',
        riskScore: 50,
        irreversible: false,
        requestedAt: new Date().toISOString(),
        consumed: false,
        scope: 'single' as const,
        denyReason: 'test',
      };
      store.saveCliApproval('cli-123', record);

      expect(store.getCliApproval('cli-123')).toEqual(record);
      expect(store.getAllCliApprovals()).toHaveLength(1);
    });

    it('should save and retrieve session-scoped approvals', () => {
      const record = {
        requestId: 'cli-456',
        toolName: 'Bash',
        toolInput: {},
        riskLevel: 'moderate',
        riskScore: 30,
        irreversible: false,
        requestedAt: new Date().toISOString(),
        approvedAt: new Date().toISOString(),
        consumed: false,
        scope: 'tool_session' as const,
        denyReason: 'test',
      };
      store.saveCliSessionApproval('Bash', record);

      expect(store.getCliSessionApproval('Bash')).toEqual(record);
    });

    it('getRawApprovalDetail returns null when raw detail was not retained', async () => {
      store.saveCliApproval('cli-redacted', {
        requestId: 'cli-redacted',
        toolName: 'Bash',
        toolInputDigest: { command: { redacted: true } },
        toolInputHash: 'hmac_v1:test',
        riskLevel: 'moderate',
        riskScore: 50,
        irreversible: false,
        requestedAt: new Date().toISOString(),
        consumed: false,
        scope: 'single' as const,
        denyReason: 'test',
      });

      await expect(store.getRawApprovalDetail(TEST_SESSION_ID, 'cli-redacted')).resolves.toBeNull();
    });

    it('getRawApprovalDetail requires matching sessionId', async () => {
      store.saveCliApproval(CLI_RETAINED, {
        requestId: CLI_RETAINED,
        toolName: 'Bash',
        toolInputDigest: { command: { redacted: true } },
        toolInputHash: 'hmac_v1:test',
        toolInputDetail: { command: 'npm test' },
        riskLevel: 'moderate',
        riskScore: 50,
        irreversible: false,
        requestedAt: new Date().toISOString(),
        consumed: false,
        scope: 'single' as const,
        denyReason: 'test',
      });

      await expect(store.getRawApprovalDetail('other-session', CLI_RETAINED)).resolves.toBeNull();
      await expect(store.getRawApprovalDetail(TEST_SESSION_ID, CLI_RETAINED)).resolves.toEqual({ command: 'npm test' });
    });

    it('findApprovals returns digest-only refs and never raw detail', async () => {
      store.saveCliApproval(CLI_RETAINED, {
        requestId: CLI_RETAINED,
        toolName: 'Bash',
        toolInputDigest: { command: { redacted: true } },
        toolInputHash: 'hmac_v1:test',
        toolInputDetail: { command: 'npm test' },
        riskLevel: 'moderate',
        riskScore: 50,
        irreversible: false,
        requestedAt: new Date().toISOString(),
        consumed: false,
        scope: 'single' as const,
        denyReason: 'test',
      });

      const refs = await store.findApprovals({});
      expect(refs).toEqual([
        expect.objectContaining({
          sessionId: TEST_SESSION_ID,
          approvalId: CLI_RETAINED,
          digest: { command: { redacted: true } },
        }),
      ]);
      expect(JSON.stringify(refs)).not.toContain('npm test');
    });

    it('findApprovals scans other session files', async () => {
      const otherState = {
        version: 1,
        sessionId: 'other-session',
        lastUpdated: new Date().toISOString(),
        confirmations: [],
        cliApprovals: [[
          'cli-other',
          {
            requestId: 'cli-other',
            toolName: 'Edit',
            toolInput: { old_string: 'secret' },
            riskLevel: 'moderate',
            riskScore: 20,
            irreversible: false,
            requestedAt: new Date().toISOString(),
            consumed: false,
            scope: 'single',
            denyReason: 'test',
          },
        ]],
        cliSessionApprovals: [],
        permissionPromptActive: false,
      };
      mockReaddir.mockResolvedValue(['confirmations-other-session.json']);
      mockFileOps.readFile = jest.fn<() => Promise<string>>()
        .mockResolvedValueOnce(JSON.stringify(otherState));

      const refs = await store.findApprovals({});
      expect(refs).toEqual([
        expect.objectContaining({
          sessionId: 'other-session',
          approvalId: 'cli-other',
          toolName: 'Edit',
        }),
      ]);
    });
  });

  describe('round-trip persistence', () => {
    it('should survive a write → read cycle', async () => {
      store.saveConfirmation('create_element:skill', {
        operation: 'create_element',
        confirmedAt: new Date().toISOString(),
        permissionLevel: 'CONFIRM_SESSION' as const,
        useCount: 2,
        elementType: 'skill',
      });
      store.saveCliApproval('cli-abc', {
        requestId: 'cli-abc',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        riskLevel: 'moderate',
        riskScore: 40,
        irreversible: false,
        requestedAt: new Date().toISOString(),
        consumed: false,
        scope: 'single' as const,
        denyReason: 'test',
      });
      store.savePermissionPromptActive(true);

      await store.persist();
      await new Promise(resolve => setTimeout(resolve, 10));

      const lastWrite = mockFileOps.writeFile.mock.calls.at(-1);
      if (!lastWrite) throw new Error('expected persisted confirmation write');
      const writtenContent = lastWrite[1];

      const readMockFileOps = createMockFileOps({ readFileResult: writtenContent });
      const store2 = new FileConfirmationStore(readMockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);
      await store2.initialize();

      expect(store2.getConfirmation('create_element:skill')?.operation).toBe('create_element');
      expect(store2.getConfirmation('create_element:skill')?.useCount).toBe(2);
      expect(store2.getCliApproval('cli-abc')?.toolName).toBe('Bash');
      expect(store2.getPermissionPromptActive()).toBe(true);
    });

    it('read-side shim upgrades old-shape records — restored approval has digest+hash and no raw toolInput', async () => {
      // Reviewer finding 2026-05-22: the original round-trip test asserted
      // only that `toolName` survives, which would pass even if the shim
      // silently dropped the audit fields. Pin the shim behavior explicitly:
      // an old-shape record persisted (with `toolInput`) must be restored
      // in the new shape with `toolInputDigest` and `toolInputHash`, and
      // the raw `toolInput` must not survive to the in-memory record.
      const oldShapeState = {
        version: 1,
        sessionId: TEST_SESSION_ID,
        lastUpdated: new Date().toISOString(),
        confirmations: [],
        cliApprovals: [[
          'cli-old',
          {
            requestId: 'cli-old',
            toolName: 'Bash',
            toolInput: { command: 'echo legacy' },
            riskLevel: 'moderate',
            riskScore: 40,
            irreversible: false,
            requestedAt: new Date().toISOString(),
            consumed: false,
            scope: 'single',
            denyReason: 'test',
          },
        ]],
        cliSessionApprovals: [],
        permissionPromptActive: false,
      };
      const readMockFileOps = createMockFileOps({ readFileResult: JSON.stringify(oldShapeState) });
      const store2 = new FileConfirmationStore(readMockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);
      await store2.initialize();

      const restored = store2.getCliApproval('cli-old');
      expect(restored).toBeDefined();
      expect(restored?.toolName).toBe('Bash');
      // Shim produced new-shape fields:
      expect(restored?.toolInputDigest).toEqual(expect.objectContaining({
        command: expect.objectContaining({ redacted: true }),
      }));
      // Pin the exact hash hex: any silent change to canonicalJSON or the
      // HMAC ingredients would shift this value and break the test. Derived
      // by running:
      //   createHmac('sha256', Buffer.alloc(32, 0x44))
      //     .update('{"command":"echo legacy"}')
      //     .digest('hex')
      expect(restored?.toolInputHash).toBe(
        'static:21c11b8153f9d92547d0aaeab095c2a20f1d03e65179cd34eab6e0ab85e8a38a'
      );
      // Raw toolInput must NOT survive into the in-memory record:
      expect((restored as unknown as { toolInput?: unknown }).toolInput).toBeUndefined();
    });

    it('strips retained raw tool input detail from new-shape records when retain-raw is disabled', async () => {
      const persisted = {
        version: 1,
        sessionId: TEST_SESSION_ID,
        lastUpdated: new Date().toISOString(),
        confirmations: [],
        cliApprovals: [[
          CLI_RETAINED,
          {
            requestId: CLI_RETAINED,
            toolName: 'Bash',
            toolInputDigest: { command: { redacted: true, hmac: 'abc' } },
            toolInputHash: 'static:hash',
            toolInputDetail: { command: 'npm test' },
            riskLevel: 'moderate',
            riskScore: 50,
            irreversible: false,
            requestedAt: new Date().toISOString(),
            consumed: false,
            scope: 'single',
            denyReason: 'test',
          },
        ]],
        cliSessionApprovals: [],
        permissionPromptActive: false,
      };
      const readMockFileOps = createMockFileOps({ readFileResult: JSON.stringify(persisted) });
      const store2 = new FileConfirmationStore(readMockFileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);

      await store2.initialize();

      expect(store2.getCliApproval(CLI_RETAINED)?.toolInputDetail).toBeUndefined();
    });

    describe.each([
      ['digest', { toolInputDigest: { command: 'npm test' }, toolInputHash: 'static:hash' }],
      ['legacy toolInput', { toolInput: { command: 'npm test' } }],
    ] as const)('restored entry_point in the %s branch', (_branch, shape) => {
      const restore = async (entryPoint: string) => {
        const persisted = {
          version: 1, sessionId: TEST_SESSION_ID, lastUpdated: new Date().toISOString(), confirmations: [],
          cliApprovals: [['cli-entry', {
            requestId: 'cli-entry', toolName: 'Bash', ...shape, entry_point: entryPoint,
            riskLevel: 'moderate', riskScore: 40, irreversible: false, requestedAt: new Date().toISOString(),
            consumed: false, scope: 'single', denyReason: 'test',
          }]],
          cliSessionApprovals: [], permissionPromptActive: false,
        };
        const store2 = new FileConfirmationStore(
          createMockFileOps({ readFileResult: JSON.stringify(persisted) }), TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);
        await store2.initialize();
        const restored = store2.getCliApproval('cli-entry');
        expect(restored?.toolName).toBe('Bash');
        return restored;
      };

      it.each(['discrete_tool', 'legacy_unknown_entry'])('drops the removed or unknown entry point %s', async entryPoint => {
        const restored = await restore(entryPoint);
        expect(restored?.entry_point).toBeUndefined();
        expect(restored).not.toHaveProperty('entry_point');
      });

      it.each(['mcp_aql_execute', 'mcp_aql', 'promoted_tool', 'legacy_tool_args'])('keeps the supported entry point %s', async entryPoint => {
        expect((await restore(entryPoint))?.entry_point).toBe(entryPoint);
      });
    });
  });
});

describe('approval snapshot ordering', () => {
  it('restores valid entries in file order around invalid entries', async () => {
    const approval = (toolName: string) => ({
      requestId: 'request', toolName, toolInput: {}, riskLevel: 'low', riskScore: 0,
      irreversible: false, requestedAt: new Date().toISOString(), consumed: false,
      scope: 'single', denyReason: 'Review required',
    });
    const fileOps = createMockFileOps({ readFileResult: JSON.stringify({
      version: 1, confirmations: [], cliSessionApprovals: [],
      cliApprovals: [['request', approval('first')], null, ['request', approval('last')]],
    }) });
    const store = new FileConfirmationStore(fileOps, TEST_STATE_DIR, TEST_SESSION_ID, auditResolver);
    await store.initialize();
    expect(store.getAllCliApprovals()).toHaveLength(1);
    expect(store.getCliApproval('request')?.toolName).toBe('last');
  });
});
