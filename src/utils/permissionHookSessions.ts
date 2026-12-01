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

/** A concurrent permissive session never removes a deny/confirm from another session. */
export async function evaluateHookSessions(
  sessions: VerifiedHookPolicySession[], input: HookEvaluationInput,
): Promise<HookPolicyResult> {
  if (!sessions.length || !(await Promise.all(sessions.map(s => s.isActive()))).every(Boolean)) {
    return { status: 'outage', code: 'session_unavailable' };
  }
  const outcomes = await Promise.all(sessions.map(async session => {
    try { return await session.evaluate(input); }
    catch { return { status: 'outage', code: 'evaluation_failed' } as const; }
  }));
  if (!(await Promise.all(sessions.map(s => s.isActive()))).every(Boolean)) {
    return { status: 'outage', code: 'session_unavailable' };
  }
  // A known deny stays final even if a different session cannot be evaluated.
  const denied = outcomes.find(result => 'decision' in result && result.decision === 'deny');
  if (denied) return denied;
  const outage = outcomes.find(result => 'status' in result);
  if (outage) return outage;
  return outcomes.find(result => 'decision' in result && result.decision === 'ask') ?? { decision: 'allow' };
}
