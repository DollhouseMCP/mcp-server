import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { HookRateLimiter } from '../../src/web-console/modules/hooks/HookRateLimiter.js';
import { HostedHookApprovals } from '../../src/web-console/modules/hooks/HostedHookApprovals.js';
import { HostedHookService } from '../../src/web-console/modules/hooks/HostedHookService.js';
import { createHookCredential, hookTokenId, hookTokenHash, newHookToken, publicHookCredential, parseHookCredentialInput,
  type HookCredential, type HookCredentialInput, type HookDecisionAudit, type HookStore } from '../../src/web-console/modules/hooks/HookTypes.js';
import { InMemoryRuntimeSessionControlStore } from '../../src/web-console/services/runtime/InMemoryRuntimeSessionControlStore.js';
import { InMemoryRateLimitStore } from '../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { StaticAuditHmacKeyResolver } from '../../src/security/auditHmacKey.js';
import { FileConfirmationStore } from '../../src/state/FileConfirmationStore.js';
import { FileOperationsService } from '../../src/services/FileOperationsService.js';
import { FileLockManager } from '../../src/security/fileLockManager.js';
import type { ActiveElement } from '../../src/handlers/mcp-aql/policies/ElementPolicies.js';

export class FixtureHookStore implements HookStore {
  readonly rows = new Map<string, HookCredential>();
  readonly audits: HookDecisionAudit[] = [];
  readonly claims = new Set<string>();
  readonly disabled = new Set<string>();
  async issue(userId: string, input: HookCredentialInput) {
    const { credential, token } = createHookCredential(userId, input, 1);
    this.rows.set(credential.id, structuredClone(credential));
    return { credential: structuredClone(publicHookCredential(credential)), token };
  }
  async verify(authorization: unknown) {
    const parsed = hookTokenId(authorization), row = parsed ? this.rows.get(parsed.id) : undefined;
    if (!row || this.disabled.has(row.userId) || row.revokedAt || row.expiresAt.getTime() <= Date.now() || row.tokenHash !== parsed?.hash) return null;
    row.lastUsedAt = new Date(); return structuredClone(row);
  }
  async list(userId: string) { return [...this.rows.values()].filter(c => c.userId === userId).map(c => structuredClone(publicHookCredential(c))); }
  async update(userId: string, id: string, input: HookCredentialInput, rotate: boolean) {
    const c = this.rows.get(id); if (!c || c.userId !== userId || c.hostPlatform !== input.hostPlatform || c.revokedAt) return null;
    const token = rotate ? newHookToken(id) : undefined;
    if (!rotate) Object.assign(c, { pinnedSessionId: input.pinnedSessionId, bindingMode: input.bindingMode,
      zeroSessionPolicy: input.zeroSessionPolicy, baselineElements: input.baselineElements });
    if (token) c.tokenHash = hookTokenHash(token);
    c.version++;
    return { credential: structuredClone(publicHookCredential(c)), ...(token ? { token } : {}) };
  }
  async revoke(userId: string, id: string) {
    const c = this.rows.get(id); if (!c || c.userId !== userId) return false; c.revokedAt = new Date(); return true;
  }
  async audit(input: HookDecisionAudit) { this.audits.push(structuredClone(input)); }
  async decisions(userId: string) { return this.audits.filter(a => a.userId === userId); }
  async claimApproval(userId: string, _id: string, approvalId: string) {
    const key = userId + ':' + approvalId; if (this.claims.has(key)) return false; this.claims.add(key); return true;
  }
}

export const hookPolicy = (decision: 'allow' | 'ask' | 'deny'): ActiveElement[] => decision === 'allow' ? [] : [{
  type: 'skill', name: 'owned-policy', metadata: { name: 'owned-policy', gatekeeper: { externalRestrictions: {
    description: 'Fixture policy', [decision === 'ask' ? 'confirmPatterns' : 'denyPatterns']: ['Bash:make deploy*'],
  } } },
}];

export async function hostedHookFixture(home: string) {
  const store = new FixtureHookStore(), runtime = new InMemoryRuntimeSessionControlStore();
  const resolver = new StaticAuditHmacKeyResolver('77'.repeat(32));
  const policy = new Map<string, ActiveElement[]>(), fileOps = new FileOperationsService(new FileLockManager());
  const stateDir = join(home, 'approval-state'); await mkdir(stateDir, { recursive: true });
  const confirmationStore = (user: string, session: string) => new FileConfirmationStore(fileOps, join(stateDir, user), session, resolver);
  const approvals = new HostedHookApprovals({ store, auditHmac: resolver, confirmationStore });
  const rateStore = new InMemoryRateLimitStore(), limiter = new HookRateLimiter(rateStore);
  const service = new HostedHookService({ store, runtime, policy: { load: async (user, session, baseline) => {
    if (baseline) return hookPolicy('deny');
    const current = policy.get(user + ':' + session); if (!current) throw new Error('Fixture has no authoritative policy'); return current;
  } }, approvals, limiter, auditHmac: resolver });
  async function issue(userId = randomUUID(), hostPlatform = 'claude_code') {
    const issued = await store.issue(userId, parseHookCredentialInput({ hostPlatform }));
    return { ...issued, bound: (await store.verify('Bearer ' + issued.token))! };
  }
  async function connect(userId: string, hostPlatform: string, decision: 'allow' | 'ask' | 'deny' = 'deny') {
    const sessionId = randomUUID(), now = new Date();
    await runtime.registerPresence({ sessionId, userId, accountCorrelationId: randomUUID(), replicaId: 'fixture-replica',
      transport: 'streamable-http', clientInfo: { name: hostPlatform === 'claude_code' ? 'claude-code' : hostPlatform },
      startedAt: now, lastActiveAt: now, leaseUntil: new Date(now.getTime() + 60000) });
    policy.set(userId + ':' + sessionId, hookPolicy(decision)); return sessionId;
  }
  return { store, runtime, service, issue, connect, policy, confirmationStore, approvals, rateStore, resolver, stateDir };
}
