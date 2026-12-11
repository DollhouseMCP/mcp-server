import { describe, expect, it, jest } from '@jest/globals';
import { bootWiredIntegration } from './wiredIntegrationHarness.js';
import { Gatekeeper } from '../../../src/handlers/mcp-aql/Gatekeeper.js';
import { UserScope } from '../../../src/di/UserScope.js';
import { SessionContainerRegistry } from '../../../src/di/SessionContainerRegistry.js';
import type { CliApprovalRecord } from '../../../src/handlers/mcp-aql/GatekeeperTypes.js';

const sessionNames = new Set(['ActivationStore', 'ConfirmationStore', 'ChallengeStore', 'VerificationStore', 'SessionElementEventDispatcher']);

describe('Integration discovery during session setup', () => {
  it('consumes a single-use discovery approval without resolving session names through the registry', async () => {
    const originalCheck = Gatekeeper.prototype.checkCliApprovalForInput;
    const originalResolve = UserScope.prototype.resolve;
    const scopedNames: string[] = [];
    const approvals: CliApprovalRecord[] = [];
    const lookups = jest.spyOn(SessionContainerRegistry.prototype, 'getActiveContainer');
    jest.spyOn(UserScope.prototype, 'resolve').mockImplementation(function<T>(this: UserScope, name: string): T {
      scopedNames.push(name);
      return originalResolve.call(this, name) as T;
    });
    jest.spyOn(Gatekeeper.prototype, 'checkCliApprovalForInput').mockImplementation(async function(this: Gatekeeper, toolName, input, options) {
      if (String(input.path).includes('remote_mcp_discovery')) {
        const id = await this.createCliApprovalRequest({ toolName, toolInput: input, riskLevel: 'safe', riskScore: 0,
          irreversible: false, denyReason: 'Fixture discovery approval', allowedScopes: ['single'] });
        const approved = await this.approveCliRequest(id, 'single');
        expect(approved?.consumed).toBe(false);
        const consumed = await originalCheck.call(this, toolName, input, options);
        expect(consumed?.consumed).toBe(true);
        if (consumed) approvals.push(consumed);
        return consumed;
      }
      return originalCheck.call(this, toolName, input, options);
    });
    let harness: Awaited<ReturnType<typeof bootWiredIntegration>> | undefined;
    try {
      harness = await bootWiredIntegration({ remoteMcp: { tools: ['echo'] } });
      expect(approvals.length).toBeGreaterThan(0);
      expect(harness.lastRemoteMcpBearerToken()).toBeDefined();
      expect(scopedNames.filter(name => sessionNames.has(name))).toEqual([]);
      expect(lookups.mock.results.some(result => result.type === 'return' && result.value instanceof UserScope)).toBe(true);
    } finally { await harness?.dispose(); jest.restoreAllMocks(); }
  }, 45000);
});
