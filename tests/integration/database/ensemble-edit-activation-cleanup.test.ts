import { afterAll, afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import type { EnsembleManager } from '../../../src/elements/ensembles/EnsembleManager.js';
import type { SkillManager } from '../../../src/elements/skills/SkillManager.js';
import type { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import type { TemplateManager } from '../../../src/elements/templates/TemplateManager.js';
import type { AgentManager } from '../../../src/elements/agents/AgentManager.js';
import type { PersonaManager } from '../../../src/persona/PersonaManager.js';
import { EnsembleActivationStrategy } from '../../../src/handlers/strategies/EnsembleActivationStrategy.js';
import { editElement } from '../../../src/handlers/element-crud/editElement.js';
import { upgradeElement } from '../../../src/handlers/element-crud/upgradeElement.js';
import type { ElementCrudContext } from '../../../src/handlers/element-crud/types.js';

afterAll(closeTestDb);

describe.each(['file', 'database'])('%s ensemble cleanup after guarded replacement', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let lookup: ElementManagerLookup;

  beforeEach(async () => {
    env = await createIntegrationContainer();
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, { override: true });
    }
    lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
  });

  afterEach(async () => {
    await env.dispose();
    await cleanupAllTestData();
  });

  it.each(['edit', 'upgrade'])('%s of an active ensemble preserves member deactivation', async operation => {
    const ensembles = lookup.managerFor(ElementType.ENSEMBLE) as EnsembleManager;
    const skills = lookup.managerFor(ElementType.SKILL) as SkillManager;
    const memories = lookup.managerFor(ElementType.MEMORY) as MemoryManager;
    await skills.writeDefinitionContent(
      '---\nname: cleanup-skill\ndescription: Cleanup skill fixture\ninstructions: Follow the cleanup steps\n---\nReference material\n',
      { kind: 'create', path: 'cleanup-skill.md' },
    );
    await memories.writeDefinitionContent(
      'metadata:\n  name: cleanup-memory\n  description: Cleanup memory fixture\nentries: []\n',
      { kind: 'create', path: 'cleanup-memory.yaml' },
    );
    await ensembles.writeDefinitionContent(
      '---\nname: Cleanup Ensemble\ndescription: Original ensemble description\nactivationStrategy: sequential\nelements:\n' +
      '  - element_name: cleanup-skill\n    element_type: skill\n    role: primary\n    priority: 50\n    activation: always\n' +
      '  - element_name: cleanup-memory\n    element_type: memory\n    role: support\n    priority: 40\n    activation: always\n' +
      '---\nLegacy ensemble reference material\n',
      { kind: 'create', path: 'cleanup-ensemble.md' },
    );
    const strategy = new EnsembleActivationStrategy(
      ensembles, env.portfolioManager, skills,
      lookup.managerFor(ElementType.TEMPLATE) as TemplateManager,
      lookup.managerFor(ElementType.AGENT) as AgentManager, memories,
      lookup.managerFor(ElementType.PERSONA) as PersonaManager,
    );
    const activated = await strategy.activate('Cleanup Ensemble');
    expect(activated.content[0].text).toContain('**Failed**: 0 elements');
    expect((await skills.getActiveSkills()).map(member => member.metadata.name)).toContain('cleanup-skill');
    expect((await memories.getActiveMemories()).map(member => member.metadata.name)).toContain('cleanup-memory');
    const activeDefinition = await ensembles.findByName('Cleanup Ensemble');
    const context = {
      ensureInitialized: async () => {}, getManagerForType: type => lookup.managerFor(type),
      memoryManager: memories, portfolioManager: env.portfolioManager,
    } as ElementCrudContext;

    const changed = operation === 'edit'
      ? await editElement(context, { name: 'Cleanup Ensemble', type: ElementType.ENSEMBLE,
        input: { description: 'Edited ensemble description' } })
      : await upgradeElement(context, { name: 'Cleanup Ensemble', type: ElementType.ENSEMBLE,
        instructions_override: 'Coordinate the configured members carefully' });
    expect(changed.content[0].text).toContain('✅');
    const replacement = await ensembles.findByName('Cleanup Ensemble');
    expect(replacement).not.toBe(activeDefinition);
    if (operation === 'edit') expect(replacement!.metadata.description).toBe('Edited ensemble description');
    else expect(replacement!.instructions).toBe('Coordinate the configured members carefully');
    // An edit/upgrade must not itself deactivate members. Verify the normal MCP strategy does it.
    expect((await skills.getActiveSkills()).map(member => member.metadata.name)).toContain('cleanup-skill');
    expect((await memories.getActiveMemories()).map(member => member.metadata.name)).toContain('cleanup-memory');

    const deactivated = await strategy.deactivate('Cleanup Ensemble');
    expect(deactivated.content[0].text).toContain('deactivated');
    expect(await skills.getActiveSkills()).toEqual([]);
    expect(await memories.getActiveMemories()).toEqual([]);
    expect(await ensembles.getActiveEnsembles()).toEqual([]);
  });
});
