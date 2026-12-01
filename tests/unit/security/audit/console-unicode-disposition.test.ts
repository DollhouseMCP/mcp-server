import { beforeEach, describe, expect, it } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { SecurityRules } from '../../../../src/security/audit/rules/SecurityRules.js';
import { clearSuppressionCache, shouldSuppress } from '../../../../src/security/audit/config/suppressions.js';

const ruleId = 'DMCP-SEC-004';
const canaryFile = 'src/web-console/canary/CanaryRun.ts';
const recoveryFile = 'src/web-console/modules/security-admin/SecurityAdminBlockRecovery.ts';
const rule = new SecurityRules().getDollhouseMCPRules().find(candidate => candidate.id === ruleId)!;

beforeEach(() => clearSuppressionCache());

describe('reviewed Console Unicode input boundaries', () => {
  it('retains the raw canary detection and scopes its synthetic-request disposition to one file/rule', async () => {
    const source = await readFile(new URL('../../../../src/web-console/canary/CanaryRun.ts', import.meta.url), 'utf8');
    expect(rule.check!(source)).toEqual([expect.objectContaining({ ruleId })]);
    expect(shouldSuppress(ruleId, canaryFile)).toBe(true);
    expect(shouldSuppress('DMCP-SEC-006', canaryFile)).toBe(false);
    expect(shouldSuppress('CWE-89-001', canaryFile)).toBe(false);
  });

  it.each([
    recoveryFile,
    'src/web-console/canary/CanaryRunNeighbor.ts',
    'src/web-console/canary/nested/CanaryRun.ts',
    'src/web-console/canary/CanaryMonitor.ts',
  ])('does not exempt other input boundaries in %s', file => {
    expect(shouldSuppress(ruleId, file)).toBe(false);
  });

  it.each(['req.body', 'req.params', 'request.query'])(
    'still detects unnormalized real HTTP input at %s', expression => {
      expect(rule.check!(`function handler(req, request) { return ${expression}; }`))
        .toEqual([expect.objectContaining({ ruleId })]);
    },
  );
});
