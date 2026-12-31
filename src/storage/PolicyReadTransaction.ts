import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseInstance } from '../database/connection.js';
import type { DrizzleTx } from '../database/db-utils.js';
import { withUserRead } from '../database/rls.js';

export interface PolicyReadContext {
  readonly tx: DrizzleTx;
}

// Both the live handler and the portfolio use shared managers. Bind only their
// tenant-filtered reads, without changing the managers or the pool for other calls.
const policyReads = new AsyncLocalStorage<{
  db: DatabaseInstance;
  userId: string;
  context: PolicyReadContext;
}>();

export function withPolicyReadTransaction<T>(
  db: DatabaseInstance, userId: string, context: PolicyReadContext, work: () => Promise<T>,
): Promise<T> {
  return policyReads.run({ db, userId, context }, work);
}

/** The consumption transaction may use the system role. Callers must enforce ownership in SQL. */
export function withElementRead<T>(
  db: DatabaseInstance, userId: string, read: (tx: DrizzleTx) => Promise<T>,
): Promise<T> {
  const scope = policyReads.getStore();
  if (!scope) return withUserRead(db, userId, read);
  if (scope.db !== db || scope.userId !== userId) throw new Error('Policy read binding mismatch');
  return read(scope.context.tx);
}
