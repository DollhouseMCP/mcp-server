import { SlidingWindowRateLimiter } from './SlidingWindowRateLimiter.js';
import type { VerifiedHookCredential } from './permissionHookCredentials.js';

export type HookDecision = 'allow' | 'deny' | 'ask';
export type HookPolicyResult = { decision: HookDecision; reason?: string } | { status: 'outage'; code: string };
export interface HookEvaluationInput {
  tool_name: string;
  input: Record<string, unknown>;
  cwd?: string;
}
export interface VerifiedHookPolicySession {
  readonly id: string;
  readonly hostPlatform: string;
  readonly connectionId: string;
  evaluate(input: HookEvaluationInput): Promise<HookPolicyResult>;
  isActive(): Promise<boolean>;
}
export interface HookSessionDirectory {
  list(hostPlatform: string, pinnedSessionId?: string): Promise<VerifiedHookPolicySession[]>;
  isCurrent?(hostPlatform: string, selection: VerifiedHookPolicySession[]): Promise<boolean>;
}

/** Selection uses authenticated installation metadata and verified presence exclusively. */
export function selectHookSessions(
  credential: VerifiedHookCredential,
  candidates: VerifiedHookPolicySession[],
): VerifiedHookPolicySession[] | null {
  const matching = candidates.filter(session => session.hostPlatform === credential.hostPlatform);
  if (credential.pinnedSessionId) {
    const pinned = matching.filter(session => session.id === credential.pinnedSessionId);
    return pinned.length === 1 ? pinned : null;
  }
  if (credential.bindingMode === 'pinned' || matching.length === 0 ||
      (credential.bindingMode === 'strict-single' && matching.length !== 1)) return null;
  return matching;
}

async function safelyActive(session: VerifiedHookPolicySession): Promise<boolean> {
  try { return await session.isActive(); }
  catch { return false; }
}

/** A concurrent permissive session never removes a deny/confirm from another session. */
export async function evaluateHookSessions(
  sessions: VerifiedHookPolicySession[], input: HookEvaluationInput,
): Promise<HookPolicyResult> {
  const activeBefore = await Promise.all(sessions.map(safelyActive));
  if (!sessions.length || !activeBefore.some(Boolean)) {
    return { status: 'outage', code: 'session_unavailable' };
  }
  const outcomes = await Promise.all(sessions.map(async (session, index) => {
    if (!activeBefore[index]) return { status: 'outage', code: 'session_unavailable' } as const;
    try { return await session.evaluate(input); }
    catch { return { status: 'outage', code: 'evaluation_failed' } as const; }
  }));
  const activeAfter = await Promise.all(sessions.map(safelyActive));
  // A verified, still-active denial is final, even if another session closes or
  // becomes unavailable. An outage must never downgrade that denial to a prompt.
  const denied = outcomes.find((result, index) => activeAfter[index] && 'decision' in result && result.decision === 'deny');
  if (denied) return denied;
  if (!activeBefore.every(Boolean) || !activeAfter.every(Boolean)) return { status: 'outage', code: 'session_unavailable' };
  const outage = outcomes.find(result => 'status' in result);
  if (outage) return outage;
  return outcomes.find(result => 'decision' in result && result.decision === 'ask') ?? { decision: 'allow' };
}

/** Authenticated-installation quotas cannot be consumed by unauthenticated traffic. */
export class HookInstallationLimiter {
  private readonly entries = new Map<string, { lastUsed: number; limiter: SlidingWindowRateLimiter }>();
  constructor(private readonly requests: number, private readonly windowMs: number) {}
  tryAcquire(principal: string): boolean {
    const now = Date.now();
    for (const [key, value] of this.entries) if (now - value.lastUsed >= this.windowMs) this.entries.delete(key);
    let entry = this.entries.get(principal);
    if (!entry) {
      if (this.entries.size >= 256) return false;
      entry = { lastUsed: now, limiter: new SlidingWindowRateLimiter(this.requests, this.windowMs) };
      this.entries.set(principal, entry);
    }
    entry.lastUsed = now;
    return entry.limiter.tryAcquire();
  }
}
