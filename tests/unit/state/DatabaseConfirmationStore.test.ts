import { describe, expect, it, beforeEach, jest } from '@jest/globals';

let mockRows: unknown[] = [];

jest.unstable_mockModule('../../../src/database/admin.js', () => ({
  withSystemContext: jest.fn(() => Promise.resolve(mockRows)),
}));

const { StaticAuditHmacKeyResolver } = await import('../../../src/security/auditHmacKey.js');
const { DatabaseConfirmationStore } = await import('../../../src/state/DatabaseConfirmationStore.js');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const auditResolver = new StaticAuditHmacKeyResolver('66'.repeat(32));

describe('DatabaseConfirmationStore approval audit methods', () => {
  beforeEach(() => {
    mockRows = [];
  });

  it('getRawApprovalDetail returns null when raw detail was not retained', async () => {
    const store = new DatabaseConfirmationStore({} as any, USER_ID, 'session-a', auditResolver);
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
      scope: 'single',
      denyReason: 'test',
    });

    await expect(store.getRawApprovalDetail('session-a', 'cli-redacted')).resolves.toBeNull();
  });

  it('findApprovals scans rows across sessions and never returns raw detail', async () => {
    mockRows = [{
      userId: USER_ID,
      sessionId: 'session-b',
      cliApprovals: [[
        'cli-retained',
        {
          requestId: 'cli-retained',
          toolName: 'Bash',
          toolInputDigest: { command: { redacted: true } },
          toolInputHash: 'hmac_v1:test',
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
    }];
    const store = new DatabaseConfirmationStore({} as any, USER_ID, 'session-a', auditResolver);

    const refs = await store.findApprovals({});

    expect(refs).toEqual([
      expect.objectContaining({
        sessionId: 'session-b',
        approvalId: 'cli-retained',
        digest: { command: { redacted: true } },
      }),
    ]);
    expect(JSON.stringify(refs)).not.toContain('npm test');
  });
});

describe.each([
  ['digest', { toolInputDigest: { command: 'npm test' }, toolInputHash: 'static:hash' }],
  ['legacy toolInput', { toolInput: { command: 'npm test' } }],
] as const)('DatabaseConfirmationStore restored entry_point in the %s branch', (_branch, shape) => {
  const restore = async (entryPoint: string) => {
    const store = new DatabaseConfirmationStore({} as any, USER_ID, 'session-a', auditResolver);
    await store['restoreCliApprovals']([['cli-entry', {
      requestId: 'cli-entry', toolName: 'Bash', ...shape, entry_point: entryPoint,
      riskLevel: 'moderate', riskScore: 40, irreversible: false, requestedAt: new Date().toISOString(),
      consumed: false, scope: 'single', denyReason: 'test',
    }]]);
    const restored = store.getCliApproval('cli-entry');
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
