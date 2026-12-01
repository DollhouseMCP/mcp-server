import { describe, expect, it } from '@jest/globals';
import { MCPAQLHandler, type HandlerRegistry } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { Gatekeeper } from '../../../src/handlers/mcp-aql/Gatekeeper.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { createStdioSession } from '../../../src/context/StdioSession.js';
import { evaluateConnectionHookPolicy } from '../../../src/utils/permissionHookEvaluation.js';

const input = { tool_name: 'Bash', input: { command: 'make deploy' } };
const denied = { type: 'skill', name: 'live-policy', metadata: { gatekeeper: {
  externalRestrictions: { description: 'owner policy', denyPatterns: ['Bash:make deploy*'] },
} } };
function fixture(currentDenies: boolean, persistedDenies: boolean) {
  let currentReads = 0, reportReads = 0;
  const tracker = new ContextTracker();
  const handler = new MCPAQLHandler({ memoryManager: {}, gatekeeper: new Gatekeeper(undefined, { enableAuditLogging: false }),
    elementCRUD: {
      getActiveElementsForPolicy: async () => { currentReads++; return currentDenies ? [denied] : []; },
      getPolicyElementsForReport: async () => { reportReads++; return { items: persistedDenies ? [denied] : [], failures: [], complete: true }; },
    } } as unknown as HandlerRegistry, tracker);
  const context = tracker.createSessionContext('llm-request', createStdioSession(), { source: 'permission-hook' });
  return { handler, evaluate: () => tracker.runAsync(context, () => evaluateConnectionHookPolicy(handler, input)),
    counts: () => ({ currentReads, reportReads }) };
}

describe('connection-local hook authority', () => {
  it.each([true, false])('uses live policy (deny=%s), never the opposite persisted report', async currentDenies => {
    const f = fixture(currentDenies, !currentDenies);
    expect(await f.evaluate()).toMatchObject({ decision: currentDenies ? 'deny' : 'allow' });
    expect(f.counts().currentReads).toBeGreaterThan(0);
    expect(f.counts().reportReads).toBe(0);
  });
  it('includes the bound handler’s currently executing agent policy', async () => {
    const f = fixture(false, false);
    // Only the execution state is a fixture; the real handler must append it
    // through its live collector, which reporting-by-session-ID would omit.
    (f.handler as unknown as { executingAgents: Map<string, unknown> }).executingAgents.set('current:agent', {
      name: 'running-agent', metadata: denied.metadata,
    });
    expect(await f.evaluate()).toMatchObject({ decision: 'deny' });
    expect(f.counts().reportReads).toBe(0);
  });
});
