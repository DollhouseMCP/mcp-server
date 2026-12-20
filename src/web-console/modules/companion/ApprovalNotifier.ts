import type { ApprovalNotifier } from '../../../handlers/mcp-aql/GatekeeperSession.js';
import { containsSecretValue } from '../../../security/toolRedaction.js';
import type { ApnsPushDispatcher } from './ApnsPushDispatcher.js';

const risks = new Set(['safe', 'moderate', 'dangerous', 'blocked', 'low', 'medium', 'high', 'critical']);

export function createApprovalNotifier(push: Pick<ApnsPushDispatcher, 'dispatch'>): ApprovalNotifier {
  return userId => async ({ requestId, sessionId, toolName, riskLevel, expiresAt }) => {
    if (expiresAt <= Date.now()) return;
    // Hook clients supply the name. Never put arbitrary display text on a lock screen.
    const tool = /^[a-zA-Z][\w.-]{0,127}$/u.test(toolName) && !containsSecretValue(toolName) ? toolName : 'Tool';
    const risk = risks.has(riskLevel) ? riskLevel : 'unknown';
    await push.dispatch(userId, {
      title: 'Approval Required', body: `${tool} (${risk} risk)`,
      category: 'GATEKEEPER_APPROVAL', interruptionLevel: 'time-sensitive',
      collapseId: requestId.slice(0, 64), expiration: Math.floor(expiresAt / 1000),
      userInfo: { approval_id: requestId, session_id: sessionId, tool_name: tool,
        risk_level: risk, expires_at: new Date(expiresAt).toISOString() },
    });
  };
}
