import { formatOperationCall } from '../../../src/utils/operationCall.js';
import { env } from '../../../src/config/env.js';
import { generateCompactRecovery, generatePrescriptiveDigest, ActiveElementSummary } from '../../../src/server/PrescriptiveDigest.js';

describe('PrescriptiveDigest', () => {
  describe('verified compact recovery', () => {
    const element = { id: 'skill-123', type: 'skill', version: '1.2.3' };
    const manifest = { elements: [element], truncated: false };

    it('uses all policy contributors without injecting their names or actions', () => {
      const current = generateCompactRecovery(manifest, []);
      expect(current.additionalContext).toContain('{ operation: "get_active_elements", params: { include_instructions: true } }');
      const restricted = generateCompactRecovery(manifest, [{
        type: 'agent', name: 'inactive-contributor',
        metadata: { gatekeeper: { externalRestrictions: { description: 'private', allowPatterns: ['Read:*'] } } },
      }]);
      expect(restricted.policyRevision).not.toBe(current.policyRevision);
      expect(restricted.additionalContext).toContain('Summary only');
      expect(restricted.additionalContext).not.toMatch(/include_instructions|inactive-contributor|deactivate_element|private/);
    });

    it.each(['crude', 'single'])('checks the selected endpoint and carried rules in %s mode', mode => {
      const settings = env as unknown as Record<string, unknown>;
      const original = settings.MCP_AQL_ENDPOINT_MODE;
      try {
        settings.MCP_AQL_ENDPOINT_MODE = mode;
        const endpoint = mode === 'single' ? 'mcp_aql' : 'mcp_aql_read';
        const active = formatOperationCall('get_active_elements');
        const expanded = formatOperationCall('get_active_elements', { include_instructions: true });
        const deactivate = formatOperationCall('deactivate_element', { element_type: '<type>', element_name: '<name>' });
        expect(generateCompactRecovery(manifest, []).additionalContext).toContain(expanded);
        const digest = generatePrescriptiveDigest([{
          type: 'skill', name: 'guard', metadata: { gatekeeper: { externalRestrictions: {
            description: 'Guard', allowPatterns: ['Read:*'],
          } } },
        }]);
        expect(digest).toContain(`On ${endpoint} send ${active}`);
        expect(digest).toContain(deactivate);
        expect(digest).not.toContain('include_instructions');
        const recover = (tool: string) => generateCompactRecovery(manifest, [{
          type: 'skill', name: 'guard', metadata: { gatekeeper: { externalRestrictions: {
            description: 'Guard', denyPatterns: ['mcp__dollhousemcp__' + tool],
          } } },
        }]).additionalContext;
        expect(recover(endpoint)).toContain('Summary only');
        expect(recover(mode === 'single' ? 'mcp_aql_read' : 'mcp_aql')).toContain('include_instructions: true');
        expect(recover('get_active_elements')).toContain('Summary only');
      } finally {
        settings.MCP_AQL_ENDPOINT_MODE = original;
      }
    });

    it('bounds complete entries and reserves the directive and revision', () => {
      const elements = Array.from({ length: 64 }, (_, i) => ({ ...element, id: 'a-'.repeat(100) + i }));
      const { additionalContext, policyRevision } = generateCompactRecovery({ elements, truncated: false }, []);
      expect(additionalContext).toContain('list truncated');
      expect(additionalContext).toContain(policyRevision);
      expect(additionalContext).toContain('include_instructions: true');
      expect(Buffer.byteLength(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))).toBeLessThanOrEqual(4096);
      expect(additionalContext).not.toContain(elements.at(-1)!.id);
    });

    it.each([
      { id: 'ghp_' + 'X'.repeat(36) }, { id: 'dhh1_' + 'x'.repeat(43) },
      { version: '1.0.0\nunsafe' }, { type: 'skill\nunsafe' },
    ])('rejects unsafe metadata', fields => {
      expect(() => generateCompactRecovery({ ...manifest, elements: [{ ...element, ...fields }] }, [])).toThrow('Unsafe recovery identity');
    });
  });

  describe('generatePrescriptiveDigest', () => {
    it('should return empty string for empty array', () => {
      expect(generatePrescriptiveDigest([])).toBe('');
    });

    it('should generate digest for a single active element', () => {
      const elements: ActiveElementSummary[] = [
        { type: 'persona', name: 'agentic-loop-architect' }
      ];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest).toContain('Active elements:');
      expect(digest).toContain('persona: agentic-loop-architect');
      expect(digest).toContain('get_active_elements');
    });

    it('should group elements by type', () => {
      const elements: ActiveElementSummary[] = [
        { type: 'persona', name: 'architect' },
        { type: 'skill', name: 'code-reviewer' },
        { type: 'persona', name: 'teacher' },
      ];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest).toContain('persona: architect, teacher');
      expect(digest).toContain('skill: code-reviewer');
    });

    it('should include recovery instructions', () => {
      const elements: ActiveElementSummary[] = [
        { type: 'skill', name: 'test-skill' }
      ];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest).toContain('{ operation: "get_active_elements", params: { include_instructions: true } }');
    });

    it('keeps ensembles, core personas and the recovery call visible in long sessions', () => {
      const elements = [
        ...Array.from({ length: 50 }, (_, i) => ({ type: 'skill', name: 'skill-' + i })),
        { type: 'persona', name: 'architect' },
        { type: 'ensemble', name: 'team' },
        ...Array.from({ length: 5 }, () => ({ type: 'ensemble', name: 'x'.repeat(500) })),
      ];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest).toMatch(/^\[Active elements: ensemble: team/);
      expect(digest).toContain('persona: architect');
      expect(digest).toMatch(/\+\d+ more/);
      expect(digest).toContain('include_instructions: true');
      expect(digest.length).toBeLessThanOrEqual(330);
      expect(elements[0].type).toBe('skill');
    });

    it('should handle all element types', () => {
      const elements: ActiveElementSummary[] = [
        { type: 'persona', name: 'p1' },
        { type: 'skill', name: 's1' },
        { type: 'ensemble', name: 'e1' },
      ];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest).toContain('persona: p1');
      expect(digest).toContain('skill: s1');
      expect(digest).toContain('ensemble: e1');
    });

    it('should be wrapped in brackets for visual separation', () => {
      const elements: ActiveElementSummary[] = [
        { type: 'persona', name: 'test' }
      ];
      const digest = generatePrescriptiveDigest(elements);
      expect(digest.startsWith('[')).toBe(true);
      expect(digest.endsWith(']')).toBe(true);
    });
  });
});
