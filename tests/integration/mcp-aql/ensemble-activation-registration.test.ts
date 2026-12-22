/**
 * Regression test for Issue #1769: Ensemble activation must register
 * member elements with their type managers.
 *
 * Reproduces the exact bug scenario:
 * 1. Create elements of multiple types
 * 2. Create an ensemble containing them
 * 3. Activate the ensemble
 * 4. Call get_active_elements per type — must show the members
 *
 * Before the fix, step 4 returned empty results because the ensemble
 * only called instance.activate() (status flag) without registering
 * elements in the type manager's active set.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { env as serverEnv } from '../../../src/config/env.js';
import { UnifiedEndpoint } from '../../../src/handlers/mcp-aql/UnifiedEndpoint.js';
import { DollhouseMCPServer } from '../../../src/index.js';
import { DollhouseContainer } from '../../../src/di/Container.js';
import { MCPAQLHandler } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { PersonaManager } from '../../../src/persona/PersonaManager.js';
import { ElementCRUDHandler } from '../../../src/handlers/ElementCRUDHandler.js';
import type { IActivationStateStore } from '../../../src/state/IActivationStateStore.js';
import type { EnsembleManager } from '../../../src/elements/ensembles/EnsembleManager.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import type { SkillManager } from '../../../src/elements/skills/SkillManager.js';
import type { PolicyExportService } from '../../../src/services/PolicyExportService.js';
import { createPortfolioTestEnvironment, preConfirmAllOperations, type PortfolioTestEnvironment } from '../../helpers/portfolioTestHelper.js';

describe('Ensemble Activation Registration (Issue #1769)', () => {
  let env: PortfolioTestEnvironment;
  let container: DollhouseContainer;
  let server: DollhouseMCPServer;
  let mcpAqlHandler: MCPAQLHandler;

  beforeEach(async () => {
    process.env.DOLLHOUSE_SESSION_ID = 'ensemble-reg-test';
    env = await createPortfolioTestEnvironment('ensemble-registration');
    container = new DollhouseContainer();
    server = new DollhouseMCPServer(container);
    await server.listPersonas();
    preConfirmAllOperations(container);
    mcpAqlHandler = container.resolve<MCPAQLHandler>('mcpAqlHandler');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.dispose();
    await env.cleanup();
    delete process.env.DOLLHOUSE_SESSION_ID;
  });

  describe('allowlist recovery (#3527)', () => {
    const target = { element_name: 'restricted-team', element_type: 'ensemble' };
    const member = { element_name: 'restricted-member', element_type: 'skill' };
    const deactivation = { operation: 'deactivate_element', params: target };

    async function createTeam({ denyPatterns = [], memberDenials = [], memberOnly = false, allowedTypes, activationStrategy = 'all' }: {
      denyPatterns?: string[]; memberDenials?: string[]; memberOnly?: boolean; allowedTypes?: string[]; activationStrategy?: string;
    } = {}) {
      const externalRestrictions = { description: 'Allow only reads', allowPatterns: ['Read:*'], denyPatterns };
      expect(await mcpAqlHandler.handleCreate({ operation: 'create_element', params: {
        ...member, description: 'Policy fixture member', instructions: 'Review the checklist.',
        metadata: { gatekeeper: {
          ...(memberOnly ? { externalRestrictions } : { deny: memberDenials }),
          ...(allowedTypes && { scopeRestrictions: { allowedTypes } }),
        } },
      } })).toMatchObject({ success: true });
      expect(await mcpAqlHandler.handleCreate({ operation: 'create_element', params: {
        ...target, description: 'Policy fixture team', metadata: {
          activationStrategy, elements: [{ ...member, role: 'primary' }],
          ...(!memberOnly && { gatekeeper: { allow: ['deactivate_element'], externalRestrictions } }),
        },
      } })).toMatchObject({ success: true });
    }

    async function preview(tool_name: string, tool_input: Record<string, unknown>) {
      const result = await mcpAqlHandler.handleRead({ operation: 'get_effective_cli_policies', params: { tool_name, tool_input } });
      if ('results' in result || !result.success) throw new Error(JSON.stringify(result));
      return (result.data as { evaluation: { finalBehavior: string } }).evaluation.finalBehavior;
    }

    describe('Single recovery', () => {
      const single = 'mcp__dollhousemcp__mcp_aql';
      beforeEach(() => { jest.replaceProperty(serverEnv, 'MCP_AQL_ENDPOINT_MODE', 'single'); });

      it.each([false, true])('preflights the owning ensemble with member policy = %s', async memberOnly => {
        await createTeam({ memberOnly, denyPatterns: [single] });
        const unified = new UnifiedEndpoint(mcpAqlHandler);
        const activation = await unified.handle({ operation: 'activate_element', params: target });
        expect(activation).toMatchObject({ success: false, error: expect.stringContaining('deactivate_element') });
        const manager = container.resolve<EnsembleManager>('EnsembleManager');
        const lookup = container.resolve<ElementManagerLookup>('ElementManagerLookup');
        await expect(manager.restoreEnsemble(target.element_name, lookup)).rejects.toThrow('deactivate_element');
        expect(manager.isActivationKeyActive(target.element_name)).toBe(false);
        expect(container.resolve<SkillManager>('SkillManager').isActivationKeyActive(member.element_name)).toBe(false);
      });

      it.each([false, true])('checks standalone activation and persisted session recovery with deny = %s', async deny => {
        await createTeam({ memberOnly: true, denyPatterns: [deny ? single : single + '_read'] });
        const unified = new UnifiedEndpoint(mcpAqlHandler);
        const activate = await unified.handle({ operation: 'activate_element', params: member });
        expect(activate).toMatchObject({ success: !deny });
        if (!deny) await unified.handle({ operation: 'deactivate_element', params: member });
        const skills = container.resolve<SkillManager>('SkillManager');
        expect(skills.isActivationKeyActive(member.element_name)).toBe(false);
        const store = container.resolve<IActivationStateStore>('ActivationStore');
        jest.spyOn(store, 'getActivations').mockImplementation(type => type === 'skill'
          ? [{ name: member.element_name, activatedAt: new Date().toISOString() }] : []);
        await container['restoreActivations'](store);
        expect(skills.isActivationKeyActive(member.element_name)).toBe(!deny);
      });

      it('recovers a restored ensemble through separate summary and owner removal calls', async () => {
        await createTeam({ memberOnly: true });
        const manager = container.resolve<EnsembleManager>('EnsembleManager');
        const lookup = container.resolve<ElementManagerLookup>('ElementManagerLookup');
        await expect(manager.restoreEnsemble(target.element_name, lookup)).resolves.toMatchObject({ success: true });
        const unified = new UnifiedEndpoint(mcpAqlHandler);
        const summary = { operation: 'get_active_elements' };
        expect(await preview(single, summary)).toBe('allow');
        expect(await preview(single, deactivation)).toBe('allow');
        expect(await preview(single, { operation: 'delete_element', params: target })).toBe('deny');
        expect(JSON.stringify(await unified.handle(summary))).toContain(target.element_name);
        expect(await unified.handle(deactivation)).toMatchObject({ success: true });
        expect(manager.isActivationKeyActive(target.element_name)).toBe(false);
      });
    });

    it('previews the real policy before and after activation and recovers through dispatch', async () => {
      await createTeam();
      const tool = 'mcp__dollhousemcp__mcp_aql_read';
      expect(await preview('Bash', { command: 'pwd' })).toBe('allow');
      const activation = await mcpAqlHandler.handleRead({ operation: 'activate_element', params: target });
      expect(JSON.stringify(activation)).toContain('limits or blocks Glob');
      expect(JSON.stringify(activation)).toContain('reply helper');
      expect(await preview('Read', { file_path: '/workspace/file' })).toBe('allow');
      expect(await preview('Bash', { command: 'pwd' })).toBe('deny');
      expect(await preview(tool, { operation: 'get_element_details', params: target })).toBe('deny');
      expect(await preview(tool, deactivation)).toBe('allow');
      expect(await mcpAqlHandler.handleRead(deactivation)).toMatchObject({ success: true });
      expect(await preview('Bash', { command: 'pwd' })).toBe('allow');
    });

    it('recovers the owning ensemble when its definition keeps a deactivated member policy in force', async () => {
      await createTeam({ memberOnly: true, allowedTypes: ['skill', 'ensemble'] });
      const tool = 'mcp__dollhousemcp__mcp_aql_read';
      await mcpAqlHandler.handleRead({ operation: 'activate_element', params: target });
      expect(await preview(tool, deactivation)).toBe('allow');
      await mcpAqlHandler.handleRead({ operation: 'deactivate_element', params: member });
      expect(await preview('Bash', { command: 'pwd' })).toBe('deny');
      expect(await preview(tool, deactivation)).toBe('allow');
      expect(await mcpAqlHandler.handleRead(deactivation)).toMatchObject({ success: true });
      expect(await preview('Bash', { command: 'pwd' })).toBe('allow');
    });

    it.each([
      { reason: 'an explicit external denial', options: { denyPatterns: ['mcp__*'] } },
      { reason: 'a skill-only allowlist scope', options: { memberOnly: true, allowedTypes: ['skill'] } },
      { reason: 'a lazy member restriction on the owner allowlist', options: { activationStrategy: 'lazy', allowedTypes: ['skill'] } },
    ])('rejects activation and restore when $reason blocks ensemble removal', async ({ options }) => {
      await createTeam(options);
      const manager = container.resolve<EnsembleManager>('EnsembleManager');
      const skills = container.resolve<SkillManager>('SkillManager');
      const prepare = jest.spyOn(skills, 'activateForEnsemble');
      const result = await mcpAqlHandler.handleRead({ operation: 'activate_element', params: target });
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('deactivate_element') });
      const lookup = container.resolve<ElementManagerLookup>('ElementManagerLookup');
      await expect(manager.restoreEnsemble(target.element_name, lookup)).rejects.toThrow('deactivate_element');
      expect(prepare).not.toHaveBeenCalled();
      expect(manager.isActivationKeyActive(target.element_name)).toBe(false);
      expect(skills.isActivationKeyActive(member.element_name)).toBe(false);
      expect(container.resolve<IActivationStateStore>('ActivationStore').getActivations('ensembles')).toHaveLength(0);
      expect(await preview('Bash', { command: 'pwd' })).toBe('allow');
    });

    it('rolls back the root and its earlier member when a grandchild skill blocks nested ensemble removal', async () => {
      await createTeam({ memberOnly: true, allowedTypes: ['skill'] });
      const root = { element_name: 'root-team', element_type: 'ensemble' };
      const first = { element_name: 'first-skill', element_type: 'skill' };
      expect(await mcpAqlHandler.handleCreate({ operation: 'create_element', params: {
        ...first, description: 'Earlier root member', instructions: 'Review the checklist.',
      } })).toMatchObject({ success: true });
      expect(await mcpAqlHandler.handleCreate({ operation: 'create_element', params: {
        ...root, description: 'Nested recovery fixture', metadata: {
          activationStrategy: 'sequential', allowNested: true,
          elements: [{ ...first, role: 'primary' }, { ...target, role: 'support' }],
        },
      } })).toMatchObject({ success: true });

      const ensembles = container.resolve<EnsembleManager>('EnsembleManager');
      const skills = container.resolve<SkillManager>('SkillManager');
      const release = jest.spyOn(skills, 'deactivateByActivationKey');
      const result = await mcpAqlHandler.handleRead({ operation: 'activate_element', params: root });
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('deactivate_element') });
      expect(release).toHaveBeenCalledWith(first.element_name, expect.anything());
      expect(ensembles.isActivationKeyActive(root.element_name)).toBe(false);
      expect(ensembles.isActivationKeyActive(target.element_name)).toBe(false);
      expect(skills.isActivationKeyActive(first.element_name)).toBe(false);
      expect(skills.isActivationKeyActive(member.element_name)).toBe(false);
      expect(ensembles['resolveSessionState']().ensembleReceipts.size).toBe(0);
      const store = container.resolve<IActivationStateStore>('ActivationStore');
      expect(store.getActivations('ensemble')).toHaveLength(0);
      expect(store.getActivations('skill')).toHaveLength(0);
      expect(await preview('Bash', { command: 'pwd' })).toBe('allow');
    });

    it('keeps a refused member policy out of the active session, even through partial activation', async () => {
      await createTeam({ memberDenials: ['deactivate_element'] });
      for (const params of [member, target]) {
        const result = await mcpAqlHandler.handleRead({ operation: 'activate_element', params });
        expect(result).toMatchObject({ success: false, error: expect.stringContaining('deactivate_element') });
      }
      expect(container.resolve<EnsembleManager>('EnsembleManager').isActivationKeyActive(target.element_name)).toBe(false);
      expect(container.resolve<SkillManager>('SkillManager').isActivationKeyActive(member.element_name)).toBe(false);
    });
  });

  describe('instruction recovery (#3495)', () => {
    const names = ['persona', 'skill', 'template', 'agent', 'memory'];
    const directive = (type: string) => `Follow the ${type} checklist.`;
    const team = { element_name: 'recovery-team', element_type: 'ensemble' };

    async function read(operation: string, params: Record<string, unknown>) {
      const result = await mcpAqlHandler.handleRead({ operation, params });
      if ('results' in result || !result.success) throw new Error(JSON.stringify(result));
      return JSON.stringify(result.data);
    }

    beforeEach(async () => {
      for (const type of names) {
        const result = await mcpAqlHandler.handleCreate({
          operation: 'create_element',
          params: {
            element_type: type, element_name: 'recover-' + type, description: 'Context recovery fixture',
            instructions: directive(type), content: 'Separate reference or private entry for ' + type,
          },
        });
        expect(result).toMatchObject({ success: true });
      }
      const created = await mcpAqlHandler.handleCreate({
        operation: 'create_element',
        params: {
          ...team, description: 'Team for post-compaction recovery',
          metadata: {
            elements: names.map(type => ({ element_name: 'recover-' + type, element_type: type, role: 'primary' })),
          },
        },
      });
      expect(created).toMatchObject({ success: true });
    });

    it.each(['get_element', 'get_element_details'])('expands %s only on request without activating members', async operation => {
      const summary = await read(operation, team);
      expect(summary).toContain('recover-skill');
      expect(summary).not.toContain(directive('skill'));
      expect(await read(operation, { ...team, expand_members: false })).toBe(summary);
      const expanded = await read(operation, { ...team, expand_members: true });
      for (const type of names) expect(expanded).toContain(directive(type));
      expect(expanded).not.toContain('Separate reference or private entry');
      expect(await read('get_active_elements', { include_instructions: true })).not.toContain('recover-skill');
    });

    it('applies type restrictions to indirect reads and unfiltered refreshes', async () => {
      const guard = { element_name: 'recovery-guard', element_type: 'persona' };
      const created = await mcpAqlHandler.handleCreate({
        operation: 'create_element', params: {
          ...guard, description: 'Recovery scope fixture', instructions: 'Check the response.',
          gatekeeper: { scopeRestrictions: { blockedTypes: ['skill'] } },
        },
      });
      expect(created.success).toBe(true);
      await read('activate_element', guard);
      const expanded = await read('get_element', { ...team, expand_members: true });
      const activation = await read('activate_element', { ...team, expand_members: true });
      const all = await read('get_active_elements', { include_instructions: true });
      for (const result of [expanded, activation, all]) {
        expect(result).toContain('withheld by element policy');
        expect(result).not.toContain(directive('skill'));
        expect(result).toContain(directive('persona'));
      }
    });

    it('recovers active instructions by type or together without repeating ensemble members', async () => {
      const activation = await read('activate_element', { ...team, expand_members: true });
      expect(activation).toContain('**Failed**: 0');
      expect(activation).toContain(directive('persona'));
      expect(activation).not.toContain('private entry');
      const summary = await read('get_active_elements', {});
      expect(summary).toContain('recovery-team');
      expect(summary).not.toContain(directive('skill'));

      const all = await read('get_active_elements', { include_instructions: true });
      const ensemble = await read('get_active_elements', { element_type: 'ensemble', include_instructions: true });
      for (const type of names) {
        expect(all.split(directive(type))).toHaveLength(2);
        expect(ensemble).toContain(directive(type));
        const one = await read('get_active_elements', { element_type: type, include_instructions: true });
        expect(one).toContain(directive(type));
        expect(one).not.toContain('recovery-team');
      }
      expect(all).not.toContain('Separate reference or private entry');
      await read('deactivate_element', { element_name: 'recover-skill', element_type: 'skill' });
      const refreshed = await read('get_active_elements', { element_type: 'ensemble', include_instructions: true });
      expect(refreshed).toContain('recover-skill [Not active]');
      expect(refreshed).not.toContain(directive('skill'));
    });
  });

  it('should make ensemble-activated skills visible via get_active_elements', async () => {
    // Create a skill
    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'skill',
      params: {
        element_name: 'ensemble-test-skill',
        description: 'Skill for ensemble activation test',
        content: 'Test skill content.',
      },
    });

    // Create an ensemble containing the skill
    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'ensemble',
      params: {
        element_name: 'test-ensemble',
        description: 'Test ensemble for activation registration',
        metadata: {
          elements: [
            { element_name: 'ensemble-test-skill', element_type: 'skill', role: 'primary' },
          ],
        },
      },
    });

    // Activate the ensemble
    const activateResult = await mcpAqlHandler.handleRead({
      operation: 'activate_element',
      element_type: 'ensemble',
      params: { element_name: 'test-ensemble', element_type: 'ensemble' },
    });
    const activateText = JSON.stringify(activateResult);
    expect(activateText).toContain('activated');

    // REGRESSION CHECK: get_active_elements for skills must include the ensemble member
    const activeSkills = await mcpAqlHandler.handleRead({
      operation: 'get_active_elements',
      params: { element_type: 'skill' },
    });
    const activeSkillsText = JSON.stringify(activeSkills);
    expect(activeSkillsText).toContain('ensemble-test-skill');
  });

  it('should make ensemble-activated personas visible via get_active_elements', async () => {
    // Create a persona
    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'persona',
      params: {
        element_name: 'ensemble-test-persona',
        description: 'Persona for ensemble activation test',
        instructions: 'You are a test persona.',
      },
    });

    // Create an ensemble containing the persona
    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'ensemble',
      params: {
        element_name: 'persona-ensemble',
        description: 'Ensemble with a persona',
        metadata: {
          elements: [
            { element_name: 'ensemble-test-persona', element_type: 'persona', role: 'primary' },
          ],
        },
      },
    });

    // Activate the ensemble
    await mcpAqlHandler.handleRead({
      operation: 'activate_element',
      element_type: 'ensemble',
      params: { element_name: 'persona-ensemble', element_type: 'ensemble' },
    });

    // REGRESSION CHECK
    const activePersonas = await mcpAqlHandler.handleRead({
      operation: 'get_active_elements',
      params: { element_type: 'persona' },
    });
    const activeText = JSON.stringify(activePersonas);
    expect(activeText).toContain('ensemble-test-persona');
  });

  it('should activate a stored persona after its manager cache is cleared (Issue #2800)', async () => {
    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'persona',
      params: {
        element_name: 'uncached-ensemble-persona',
        description: 'Stored persona for cold-cache ensemble activation',
        instructions: 'You are a test persona.',
      },
    });

    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'ensemble',
      params: {
        element_name: 'uncached-persona-ensemble',
        description: 'Ensemble whose primary persona is not cached',
        metadata: {
          elements: [
            { element_name: 'uncached-ensemble-persona', element_type: 'persona', role: 'primary' },
          ],
        },
      },
    });

    const personaManager = container.resolve<PersonaManager>('PersonaManager');
    expect(personaManager.findPersona('uncached-ensemble-persona')).toBeDefined();
    personaManager.clearCache();
    expect(personaManager.findPersona('uncached-ensemble-persona')).toBeUndefined();

    const activateResult = await mcpAqlHandler.handleRead({
      operation: 'activate_element',
      element_type: 'ensemble',
      params: { element_name: 'uncached-persona-ensemble', element_type: 'ensemble' },
    });
    const activateText = JSON.stringify(activateResult);
    expect(activateText).toContain('**Failed**: 0 elements');
    expect(activateText).toContain('**Activated**: 1 elements');

    const activePersonas = await mcpAqlHandler.handleRead({
      operation: 'get_active_elements',
      params: { element_type: 'persona' },
    });
    expect(JSON.stringify(activePersonas)).toContain('uncached-ensemble-persona');
  });

  async function createDeactivationEnsemble(): Promise<void> {
    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'persona',
      params: {
        element_name: 'ensemble-deactivate-persona',
        description: 'Persona for ensemble deactivation test',
        instructions: 'You are a test persona.',
      },
    });

    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'skill',
      params: {
        element_name: 'ensemble-deactivate-skill',
        description: 'Skill for ensemble deactivation test',
        content: 'Test skill content.',
      },
    });

    await mcpAqlHandler.handleCreate({
      operation: 'create_element',
      element_type: 'ensemble',
      params: {
        element_name: 'deactivation-ensemble',
        description: 'Ensemble for deactivation registration',
        metadata: {
          elements: [
            { element_name: 'ensemble-deactivate-persona', element_type: 'persona', role: 'primary' },
            { element_name: 'ensemble-deactivate-skill', element_type: 'skill', role: 'support' },
          ],
        },
      },
    });

  }

  it('completes handler deactivation when a persona member is missing from storage', async () => {
    await createDeactivationEnsemble();
    const handler = container.resolve<ElementCRUDHandler>('ElementCRUDHandler');
    const personaManager = container.resolve<PersonaManager>('PersonaManager');
    await handler.activateElement('deactivation-ensemble', 'ensembles');
    expect(personaManager.getActivePersonaIds()).toContain('ensemble-deactivate-persona.md');

    // Observe the real lifecycle collaborators without replacing their behavior.
    const lifecycle = handler as unknown as {
      getSessionActivationStore(): IActivationStateStore;
      invalidateActivePolicySnapshot(): void;
    };
    const recordDeactivation = jest.spyOn(lifecycle.getSessionActivationStore(), 'recordDeactivation');
    const invalidatePolicy = jest.spyOn(lifecycle, 'invalidateActivePolicySnapshot');
    const exportPolicies = jest.spyOn(container.resolve<PolicyExportService>('PolicyExportService'), 'exportPolicies');

    personaManager.clearCache();
    expect(personaManager.findPersona('ensemble-deactivate-persona')).toBeUndefined();
    // Model external removal at the storage-lookup boundary, preserving the real sync deactivator.
    jest.spyOn(personaManager, 'findPersonaAsync').mockResolvedValue(undefined);
    const response = await handler.deactivateElement('deactivation-ensemble', 'ensembles');

    expect(response.content[0].text).toContain("✅ Ensemble 'deactivation-ensemble' deactivated");
    expect(personaManager.getActivePersonaIds()).not.toContain('ensemble-deactivate-persona.md');
    expect(await container.resolve<EnsembleManager>('EnsembleManager').getActiveEnsembles()).toHaveLength(0);
    expect(await container.resolve<SkillManager>('SkillManager').getActiveSkills()).toHaveLength(0);
    expect(recordDeactivation).toHaveBeenCalledWith('ensembles', 'deactivation-ensemble', undefined, undefined);
    expect(invalidatePolicy).toHaveBeenCalledTimes(1);
    expect(exportPolicies).toHaveBeenCalled();
  });

  it.each(['MCP-AQL', 'direct handler'])('should remove ensemble-activated members after %s deactivation with a cold persona cache', async (route) => {
    await createDeactivationEnsemble();

    const personaManager = container.resolve<PersonaManager>('PersonaManager');
    const handler = container.resolve<ElementCRUDHandler>('ElementCRUDHandler');
    if (route === 'direct handler') {
      await handler.activateElement('deactivation-ensemble', 'ensembles');
      expect(personaManager.getActivePersonaIds()).toContain('ensemble-deactivate-persona.md');
    } else {
      await mcpAqlHandler.handleRead({
        operation: 'activate_element',
        element_type: 'ensemble',
        params: { element_name: 'deactivation-ensemble', element_type: 'ensemble' },
      });
      const activeBefore = await mcpAqlHandler.handleRead({
        operation: 'get_active_elements',
        params: { element_type: 'persona' },
      });
      expect(JSON.stringify(activeBefore)).toContain('ensemble-deactivate-persona');
    }
    personaManager.clearCache();
    expect(personaManager.findPersona('ensemble-deactivate-persona')).toBeUndefined();

    if (route === 'direct handler') {
      await handler.deactivateElement('deactivation-ensemble', 'ensembles');
    } else {
      await mcpAqlHandler.handleRead({
        operation: 'deactivate_element',
        element_type: 'ensemble',
        params: { element_name: 'deactivation-ensemble', element_type: 'ensemble' },
      });
    }

    // Inspect the active IDs directly so an empty cache cannot hide a retained activation.
    expect(personaManager.getActivePersonaIds()).not.toContain('ensemble-deactivate-persona.md');

    const activePersonas = await mcpAqlHandler.handleRead({
      operation: 'get_active_elements',
      params: { element_type: 'persona' },
    });
    expect(JSON.stringify(activePersonas)).not.toContain('ensemble-deactivate-persona');

    const activeSkills = await mcpAqlHandler.handleRead({
      operation: 'get_active_elements',
      params: { element_type: 'skill' },
    });
    expect(JSON.stringify(activeSkills)).not.toContain('ensemble-deactivate-skill');
  });
});
