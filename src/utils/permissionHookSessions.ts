import { SlidingWindowRateLimiter } from './SlidingWindowRateLimiter.js';
import type { VerifiedHookCredential } from './permissionHookCredentials.js';
import type { ApprovalContextEnvelope } from '../security/contextEnvelope.js';

export type HookDecision = 'allow' | 'deny' | 'ask';
export type HookPolicyResult = { decision: HookDecision; reason?: string } | { status: 'outage'; code: string };
export interface HookEvaluationInput {
  context?: ApprovalContextEnvelope;
  tool_name: string;
  input: Record<string, unknown>;
  cwd?: string;
}
export interface VerifiedHookPolicySession {
  readonly id: string;
  readonly hostPlatform: string;
  readonly connectionId: string;
  evaluate(input: HookEvaluationInput, signal?: AbortSignal): Promise<HookPolicyResult>;
  isActive(): Promise<boolean>;
}
export interface HookSessionDirectory {
  isInitializing?(hostPlatform: string): Promise<boolean>;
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

async function evaluateVerifiedSession(
  session: VerifiedHookPolicySession, input: HookEvaluationInput, signal: AbortSignal,
): Promise<HookPolicyResult> {
  if (!await safelyActive(session) || signal.aborted) return { status: 'outage', code: 'session_unavailable' };
  try {
    const outcome = await session.evaluate(input, signal);
    if (!await safelyActive(session)) return { status: 'outage', code: 'session_unavailable' };
    return outcome;
  } catch { return { status: 'outage', code: 'evaluation_failed' }; }
}

function combineHookOutcomes(outcomes: HookPolicyResult[]): HookPolicyResult {
  return outcomes.find(result => 'decision' in result && result.decision === 'deny') ??
    outcomes.find(result => 'status' in result) ??
    outcomes.find(result => 'decision' in result && result.decision === 'ask') ?? { decision: 'allow' };
}

/** A known verified denial must not wait behind another session's slow lookup. */
export async function evaluateHookSessions(
  sessions: VerifiedHookPolicySession[], input: HookEvaluationInput,
): Promise<HookPolicyResult> {
  if (!sessions.length) return { status: 'outage', code: 'session_unavailable' };
  const controller = new AbortController();
  return new Promise(resolve => {
    const pending = sessions.map(async session => {
      const outcome = await evaluateVerifiedSession(session, input, controller.signal);
      if ('decision' in outcome && outcome.decision === 'deny') {
        resolve(outcome);
        controller.abort();
      }
      return outcome;
    });
    // Keep handlers on every task after an early denial. Cancellation and late
    // read-only outcomes cannot become unhandled rejections or replace it.
    void Promise.all(pending).then(outcomes => resolve(combineHookOutcomes(outcomes)),
      () => resolve({ status: 'outage', code: 'evaluation_failed' }));
  });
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
