import type { HookEvaluationInput, HookPolicyResult } from './permissionHookSessions.js';
import type { MCPAQLHandler } from '../handlers/mcp-aql/MCPAQLHandler.js';

/** The internal canonical formatter preserves confirm (deny-only clients are formatted last). */
export async function evaluateConnectionHookPolicy(
  handler: MCPAQLHandler, input: HookEvaluationInput,
): Promise<HookPolicyResult> {
  const results: unknown = await handler.handleRead({ operation: 'evaluate_permission', params: {
    // No session_id parameter: reporting-by-logical-ID also reads persisted
    // snapshots and omits executing agents. This bound handler's live collector
    // is authoritative, under the captured verified connection context.
    ...input, platform: 'antigravity',
  } });
  const result = Array.isArray(results) && results.length === 1 ? results[0] : results;
  if (!result || typeof result !== 'object' || !('success' in result) || result.success !== true || !('data' in result)) {
    return { status: 'outage', code: 'evaluation_failed' };
  }
  const data = result.data as Record<string, unknown> | null;
  if (data?.status === 'outage') return { status: 'outage', code: data.code === 'rate_limited' ? 'rate_limited' : 'evaluation_failed' };
  if (!data || !['allow', 'deny', 'ask'].includes(data.decision as string) ||
      (data.reason !== undefined && typeof data.reason !== 'string')) return { status: 'outage', code: 'invalid_decision' };
  return { decision: data.decision as 'allow' | 'deny' | 'ask', ...(typeof data.reason === 'string' ? { reason: data.reason } : {}) };
}
