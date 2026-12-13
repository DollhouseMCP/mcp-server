import { randomUUID } from 'node:crypto';
import { logger } from '../../utils/logger.js';
import type { IAuthStorageLayer, IdentityAuditEvent, StoredAccount } from './storage/IAuthStorageLayer.js';

type AuditStage = 'pending' | 'upsert_failed' | 'committed' | 'denied';
const methods = new Set(['apple', 'github', 'google', 'microsoft', 'local-password', 'magic-link']);

export function reportIdentityAuditFailure(stage: AuditStage, method: string, attemptId?: string): void {
  logger.warn('auth.identity_audit_write_failed', {
    stage,
    method: methods.has(method) ? method : 'unknown',
    ...(attemptId ? { attemptId } : {}),
  });
}

async function appendChange(
  storage: IAuthStorageLayer, event: IdentityAuditEvent, stage: Exclude<AuditStage, 'denied'>,
  method: string, attemptId: string,
): Promise<void> {
  try {
    await storage.recordIdentityEvent(event);
  } catch (error) {
    reportIdentityAuditFailure(stage, method, attemptId);
    // Preserve the original upsert rejection if its evidence also failed.
    if (stage !== 'upsert_failed') throw error;
  }
}

/** Separate files cannot commit atomically. A lone pending ID needs reconciliation. */
export async function recordIdentityChange(
  storage: IAuthStorageLayer, account: StoredAccount, event: IdentityAuditEvent,
): Promise<void> {
  const attemptId = randomUUID();
  const method = account.provider;
  await appendChange(storage, {
    type: 'auth.social.identity_change_pending', timestamp: event.timestamp, details: { attemptId },
  }, 'pending', method, attemptId);

  try {
    await storage.upsertAccount(account);
  } catch (error) {
    await appendChange(storage, {
      type: 'auth.social.identity_change_failed', timestamp: Date.now(), details: { attemptId, stage: 'upsert' },
    }, 'upsert_failed', method, attemptId);
    throw error;
  }

  // The mapping may already be durable. Never describe a failed append as a failed upsert.
  await appendChange(storage, {
    ...event, details: { ...event.details, attemptId },
  }, 'committed', method, attemptId);
}
