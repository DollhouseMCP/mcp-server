import { describe, expect, it, jest } from '@jest/globals';

let transaction: {
  readonly insert: jest.Mock;
  readonly select?: jest.Mock;
  readonly execute?: jest.Mock;
};
const withSystemContextMock = jest.fn(async (
  _db: unknown,
  callback: (tx: typeof transaction) => Promise<unknown>,
) => callback(transaction));

jest.unstable_mockModule('../../../../../src/database/admin.js', () => ({
  withSystemContext: withSystemContextMock,
}));

const { PostgresAuthStorageLayer } = await import(
  '../../../../../src/auth/embedded-as/storage/PostgresAuthStorageLayer.js'
);

describe('PostgresAuthStorageLayer', () => {
  it('preserves an existing canonical user_id when AS account upsert has no user id', async () => {
    let conflictOptions: { readonly set?: Readonly<Record<string, unknown>> } | null = null;
    transaction = {
      execute: jest.fn(async () => [{ allowed: true }]),
      insert: jest.fn(() => ({
        values: jest.fn(() => ({
          onConflictDoUpdate: jest.fn((options: typeof conflictOptions) => {
            conflictOptions = options;
            return { returning: jest.fn(async () => [{ sub: 'local_alice' }]) };
          }),
        })),
      })),
    };
    const storage = new PostgresAuthStorageLayer({ db: {} as never });

    await storage.upsertAccount({
      sub: 'local_alice',
      provider: 'local',
      externalSub: 'alice',
      email: 'alice@example.test',
      emailVerified: false,
      createdAt: 1,
      updatedAt: 2,
    });

    expect(conflictOptions?.set?.userId).toBeDefined();
    expect(conflictOptions?.set?.userId).not.toBeNull();
  });

  it('owns both inputs and inserts the change after upsert in one system transaction', async () => {
    const account = { sub: 'github_42', provider: 'github', externalSub: '42', emailVerified: true, createdAt: 1, updatedAt: 2 };
    const event = { type: 'auth.social.identity_changed', sub: account.sub, timestamp: 2, details: { grantsRevoked: 3 } };
    const returning = jest.fn(async () => [{ sub: 'github_42' }]);
    const values = jest.fn(() => ({ onConflictDoUpdate: () => ({ returning }) }));
    const audit = jest.fn(async () => undefined);
    transaction = {
      execute: jest.fn(async () => [{ allowed: true }]),
      insert: jest.fn().mockReturnValueOnce({ values }).mockReturnValueOnce({ values: audit }),
    };
    withSystemContextMock.mockClear();
    const storage = new PostgresAuthStorageLayer({ db: {} as never });
    const independent = jest.spyOn(storage, 'recordIdentityEvent');
    const writing = storage.upsertAccountWithIdentityEvent(account, event);
    account.sub = 'changed';
    event.details.grantsRevoked = 0;
    await writing;
    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(transaction.insert).toHaveBeenCalledTimes(2);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ sub: 'github_42' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ sub: 'github_42', details: { grantsRevoked: 3 } }));
    expect(returning.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0]);
    expect(independent).not.toHaveBeenCalled();
  });

  it('keeps expiry OR predicates parenthesized when composing auth_kv lookups', async () => {
    const whereCalls: unknown[] = [];
    transaction = {
      insert: jest.fn(),
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn((condition: unknown) => {
            whereCalls.push(condition);
            return { limit: jest.fn(() => Promise.resolve([])) };
          }),
        })),
      })),
    };
    const storage = new PostgresAuthStorageLayer({ db: {} as never });

    await storage.genericFindByUid('session-uid');

    expect(sqlText(whereCalls[0])).toContain('( IS NULL OR  > NOW())');
  });

  it('gates same-process advisory locks before they consume the nested-work connection budget', async () => {
    transaction = {
      insert: jest.fn(),
      execute: jest.fn(async () => undefined),
    };
    withSystemContextMock.mockClear();
    const firstStorage = new PostgresAuthStorageLayer({ db: {} as never });
    const secondStorage = new PostgresAuthStorageLayer({ db: {} as never });
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let markFirstEntered: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve; });
    const secondOperation = jest.fn(async () => undefined);

    const first = firstStorage.withGenericLock('AuthModeFingerprint', 'current', async () => {
      markFirstEntered?.();
      await firstBlocked;
    });
    await firstEntered;
    // Use a different record to prove the local gate protects the pool budget,
    // while PostgreSQL remains responsible for record-specific fencing.
    const second = secondStorage.withGenericLock('AnotherModel', 'another-key', secondOperation);
    await Promise.resolve();

    expect(withSystemContextMock).toHaveBeenCalledTimes(1);
    expect(secondOperation).not.toHaveBeenCalled();

    releaseFirst?.();
    await Promise.all([first, second]);
    expect(withSystemContextMock).toHaveBeenCalledTimes(2);
    expect(secondOperation).toHaveBeenCalledTimes(1);
  });
});

function sqlText(statement: unknown): string {
  return queryChunks(statement)
    .map(chunk => typeof chunk === 'object' && chunk !== null && 'value' in chunk
      ? stringChunkValue(chunk.value)
      : '')
    .join('');
}

function stringChunkValue(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join('') : String(value);
}

function queryChunks(statement: unknown): readonly unknown[] {
  return typeof statement === 'object' && statement !== null && 'queryChunks' in statement
    ? (statement as { queryChunks: readonly unknown[] }).queryChunks.flatMap(queryChunks)
    : [statement];
}
