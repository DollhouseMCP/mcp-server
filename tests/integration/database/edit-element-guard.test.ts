import { createHash } from 'node:crypto';
import { logger } from '../../../src/utils/logger.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import path from 'node:path';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { ForkOnEditStrategy } from '../../../src/collection/shared-pool/ForkOnEditStrategy.js';
import type { IProvenanceStore } from '../../../src/collection/shared-pool/IProvenanceStore.js';
import type { PersonaManager } from '../../../src/persona/PersonaManager.js';
import type { Memory } from '../../../src/elements/memories/Memory.js';
import type { AgentManager } from '../../../src/elements/agents/AgentManager.js';
import type { Agent } from '../../../src/elements/agents/Agent.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { createElement } from '../../../src/handlers/element-crud/createElement.js';
import { editElement } from '../../../src/handlers/element-crud/editElement.js';
import { upgradeElement } from '../../../src/handlers/element-crud/upgradeElement.js';
import type { ElementCrudContext } from '../../../src/handlers/element-crud/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const original = '---\nname: Guarded Skill\ndescription: Original\nversion: 1.0.0\ninstructions: Follow the steps\n---\nReference body\n';
afterAll(closeTestDb);
describe.each(['file', 'database'])('%s edited object guard', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let manager: ReturnType<ElementManagerLookup['managerFor']>;
  let context: ElementCrudContext;
  let layer: DatabaseStorageLayer | undefined;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    layer = undefined;
    if (backend === 'database') {
      const user = await ensureTestUser();
      layer = new DatabaseStorageLayer(getTestDb(), () => user, ElementType.SKILL);
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, { override: true });
    }
    const lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    manager = lookup.managerFor(ElementType.SKILL);
    context = { ensureInitialized: async () => {}, getManagerForType: type => lookup.managerFor(type),
      memoryManager: lookup.managerFor(ElementType.MEMORY), portfolioManager: env.portfolioManager,
    } as ElementCrudContext;
    await manager.writeDefinitionContent(original, { kind: 'create', path: 'guarded-skill.md' });
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); await cleanupAllTestData(); });

  it('rechecks stored validation dependencies after the fork window', async () => {
    const memories = context.getManagerForType(ElementType.MEMORY);
    await memories.create({name: 'fork-dependency', description: 'Fork dependency fixture', autoLoad: false, priority: 5});
    context.forkOnEditStrategy = new ForkOnEditStrategy({save: jest.fn(), update: jest.fn()} as unknown as IProvenanceStore, path.join(env.portfolioDir, 'shared'));
    jest.spyOn(context.forkOnEditStrategy, 'evaluateAndFork').mockImplementationOnce(async () => {
      const current = (await memories.findForUpdate('fork-dependency'))!;
      current.element.metadata.autoLoad = true;
      await memories.replaceEditedElement(current.element, current);
      return {forked: false};
    });
    await expect(editElement(context, {name: 'fork-dependency', type: 'memories', input: {priority: 999}}))
      .rejects.toMatchObject({code: 'element_request_invalid'});
    expect(context.forkOnEditStrategy.evaluateAndFork).not.toHaveBeenCalled();
    const check = memories.validateEditRequest.bind(memories);
    jest.spyOn(memories, 'validateEditRequest').mockImplementation(async (element, changes, options) => {
      if (element.metadata.autoLoad) return {isValid: false, errors: ['Changed auto-load configuration'], warnings: []};
      return check(element, changes, options);
    });
    await expect(editElement(context, {name: 'fork-dependency', type: 'memories', input: {priority: 8}}))
      .rejects.toMatchObject({code: 'element_request_invalid'});
    expect(context.forkOnEditStrategy.evaluateAndFork).toHaveBeenCalledTimes(1);
    expect((await memories.findForUpdate('fork-dependency'))!.element.metadata).toMatchObject({autoLoad: true, priority: 5});
  });

  it('rebuilds a fork-path ensemble plan from the post-fork snapshot', async () => {
    const ensembles = context.getManagerForType(ElementType.ENSEMBLE);
    await ensembles.create({name: 'fork-plan', description: 'Fork plan fixture', elements: [{element_name: 'first', element_type: 'skill', role: 'support', priority: 10}]});
    const store = {save: jest.fn(), update: jest.fn()} as unknown as IProvenanceStore;
    context.forkOnEditStrategy = new ForkOnEditStrategy(store, path.join(env.portfolioDir, 'shared'));
    jest.spyOn(context.forkOnEditStrategy, 'evaluateAndFork').mockImplementationOnce(async () => {
      const current = (await ensembles.findForUpdate('fork-plan'))!;
      current.element.metadata.elements.push({element_name: 'concurrent', element_type: 'skill', role: 'support', priority: 30});
      current.element.syncElementsFromMetadata();
      await ensembles.replaceEditedElement(current.element, current);
      return {forked: false};
    });
    const result = await editElement(context, {name: 'fork-plan', type: 'ensembles', input: {elements: [{element_name: 'first', priority: 90}]}});
    expect(result.content[0].text).toContain('✅');
    expect((await ensembles.findForUpdate('fork-plan'))!.element.metadata.elements).toEqual(expect.arrayContaining([
      expect.objectContaining({element_name: 'first', priority: 90}), expect.objectContaining({element_name: 'concurrent', priority: 30}),
    ]));
  });

  it.each(Object.values(ElementType))('%s keeps its persisted id through fresh load and edit', async type => {
    const typedManager = context.getManagerForType(type);
    const id = `${type}_persisted_123`;
    const source = type === ElementType.MEMORY
      ? `metadata:\n  name: Identity Matrix\n  description: Identity fixture\n  unique_id: ${id}\nentries: []\n`
      : `---\nname: Identity Matrix\ndescription: Identity fixture\nunique_id: ${id}\ninstructions: Follow the instructions carefully\n---\nReference material\n`;
    await typedManager.writeDefinitionContent(source, { kind: 'create', path: type === ElementType.MEMORY ? 'identity.yaml' : 'identity.md' });
    typedManager.clearCache();
    expect((await typedManager.findByName('Identity Matrix'))!.id).toBe(id);
    expect((await typedManager.findForUpdate('Identity Matrix'))!.element.id).toBe(id);
    const result = await editElement(context, { name: 'Identity Matrix', type, input: { description: 'Edited identity fixture' } });
    expect(result.content[0].text).toContain('✅');
    const after = (await typedManager.findForUpdate('Identity Matrix'))!;
    expect(after.element.id).toBe(id);
    expect(after.content).toContain(`unique_id: ${id}`);
  });

  it.each(Object.values(ElementType).flatMap(type => ['absent', 'malformed'].map(form => ({ type, form }))))(
    '$type loads a definition with $form identity', async ({ type, form }) => {
      const typedManager = context.getManagerForType(type);
      const identity = form === 'malformed' ? 'unique_id: "invalid id"\n' : '';
      const source = type === ElementType.MEMORY
        ? `metadata:\n  name: Legacy Identity\n  description: Legacy identity fixture\n${identity ? `  ${identity}` : ''}entries: []\n`
        : `---\nname: Legacy Identity\ndescription: Legacy identity fixture\n${identity}instructions: Follow the instructions carefully\n---\nReference material\n`;
      await typedManager.writeDefinitionContent(source, { kind: 'create', path: type === ElementType.MEMORY ? 'legacy-identity.yaml' : 'legacy-identity.md' });
      const loaded = (await typedManager.findForUpdate('Legacy Identity'))!.element;
      // Persona's legacy override still restores its string verbatim; loader cleanup is separate.
      if (type === ElementType.PERSONA && form === 'malformed') expect(loaded.id).toBe('invalid id');
      else expect(loaded.id).toMatch(/^[a-zA-Z0-9_-]{1,256}$/);
    });

  it.each(Object.values(ElementType))('%s create ignores caller-supplied identity', async type => {
    const lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    const createContext = {
      ...context, getPersonaIndicator: () => '',
      personaManager: lookup.managerFor(ElementType.PERSONA), skillManager: lookup.managerFor(ElementType.SKILL),
      templateManager: lookup.managerFor(ElementType.TEMPLATE), agentManager: lookup.managerFor(ElementType.AGENT),
      ensembleManager: lookup.managerFor(ElementType.ENSEMBLE),
    } as ElementCrudContext;
    const result = await createElement(createContext, { name: 'New-Identity', type, description: 'New identity fixture',
      instructions: 'Follow the instructions carefully', content: 'Reference material for this element', metadata: { unique_id: 'caller_chosen_id' } });
    expect(result.content[0].text).toContain('✅');
    const created = (await lookup.managerFor(type).findByName('New-Identity'))!;
    expect(created.id).toBeTruthy();
    expect(created.id).not.toBe('caller_chosen_id');
    const expectedPattern = type === ElementType.PERSONA
      ? /^new-identity_\d{8}-\d{9}-[a-z0-9]+_.+$/
      : new RegExp(`^${type}_new-identity_\\d+$`);
    expect(created.id).toMatch(expectedPattern);
    const sharedRoot = path.join(env.portfolioDir, 'identity-shared');
    const source = (await lookup.managerFor(type).readDefinitionContent(created)).replaceAll(created.metadata.name, 'Fork-Identity');
    const provenance = {save: jest.fn(async () => {}), update: jest.fn(async () => {})} as unknown as IProvenanceStore;
    const fork = await new ForkOnEditStrategy(provenance, sharedRoot).evaluateAndFork({
      elementType: type, manager: lookup.managerFor(type), element: {
        id: created.id, metadata: {name: 'Fork-Identity'}, rawContent: source,
        getFilePath: () => path.join(sharedRoot, type, type === ElementType.MEMORY ? 'fork-identity.yaml' : 'fork-identity.md'),
      },
    });
    expect(fork.forked).toBe(true);
    const forked = (await lookup.managerFor(type).findForUpdate('Fork-Identity'))!.element;
    expect(forked.id).not.toBe(created.id);
    expect(forked.id).toMatch(type === ElementType.PERSONA
      ? /^fork-identity_\d{8}-\d{9}-[a-z0-9]+_.+$/
      : new RegExp(`^${type}_fork-identity_\\d+$`));

  });

  it.each(['present', 'absent', 'different'])('authoring replacements restore observed id when incoming id is %s', async form => {
    await manager.writeDefinitionContent(original.replace('version:', 'unique_id: target_id\nversion:'),
      { kind: 'replace', target: (await manager.findForUpdate('Guarded Skill'))! });
    const replace = manager.replaceEditedElement.bind(manager);
    const sabotage = jest.spyOn(manager, 'replaceEditedElement').mockImplementation(async (element, target) => {
      element.id = form === 'present' ? target.observed.id : 'incoming_id';
      if (form === 'absent') delete element.metadata.unique_id;
      else element.metadata.unique_id = element.id;
      return replace(element, target);
    });
    for (const operation of ['edit', 'upgrade']) {
      const result = operation === 'edit'
        ? await editElement(context, { name: 'Guarded Skill', type: ElementType.SKILL,
          input: { description: 'Identity edit', unique_id: 'input_id' } })
        : await upgradeElement(context, { name: 'Guarded Skill', type: ElementType.SKILL, content_override: 'Identity upgrade body' });
      expect(result.content[0].text).toContain('✅');
      if (operation === 'edit') expect(result.content[0].text).toMatch(/Skipped.*unique_id/s);
      const after = (await manager.findForUpdate('Guarded Skill'))!;
      expect(after.element.id).toBe('target_id');
      expect(after.content).toContain('unique_id: target_id');
    }
    sabotage.mockRestore();
  });

  it('replication create and replace keep source bytes and source identity', async () => {
    const source = original.replace('version:', 'unique_id: source_id\nversion:');
    const created = await manager.writeDefinitionContent(source.replace('Guarded Skill', 'Replicated Skill'), { kind: 'create', path: 'replicated.md' });
    expect(created.id).toBe('source_id');
    const target = (await manager.findForUpdate('Replicated Skill'))!;
    const replacement = source.replace('Guarded Skill', 'Replicated Skill').replace('source_id', 'remote_id');
    await manager.writeDefinitionContent(replacement, { kind: 'replace', target });
    const after = (await manager.findForUpdate('Replicated Skill'))!;
    expect(after.element.id).toBe('remote_id');
    expect(after.content).toBe(replacement);
  });

  it.each(['unauthored name', 'unsupported source'])('replication fallback for %s does not apply authoring identity', async reason => {
    if (reason === 'unsupported source') jest.spyOn(manager as any, 'supportsSourcePublication').mockReturnValue(false);
    const source = original.replace('version:', 'unique_id: replicated_id\nversion:');
    const incoming = reason === 'unauthored name' ? source.replace('name: Guarded Skill\n', '') : source.replace('Guarded Skill', 'Fallback Skill');
    const created = await manager.writeDefinitionContent(incoming, { kind: 'create', path: 'fallback-skill.md' });
    expect(created.id).toBe('replicated_id');
    const target = (await manager.findForUpdate(created.metadata.name))!;
    await manager.writeDefinitionContent(incoming.replace('replicated_id', 'replacement_id'), { kind: 'replace', target });
    expect((await manager.findForUpdate(created.metadata.name))!.element.id).toBe('replacement_id');
  });

  it.each([{ name: 'Renamed Skill' }, { metadata: { name: 'Renamed Skill' } }])('refuses rename %j without changing storage or cache', async input => {
    const before = (await manager.findForUpdate('Guarded Skill'))!;
    const cached = (await manager.findByName('Guarded Skill'))!;
    await expect(editElement(context, { name: 'Guarded Skill', type: ElementType.SKILL, input })).rejects.toMatchObject({
      code:'element_request_invalid',issues:[{path:Object.hasOwn(input,'name')?'name':'metadata.name',message:expect.stringMatching(/renam.*not supported/i)}],
    });
    const after = (await manager.findForUpdate('Guarded Skill'))!;
    expect(after.content).toBe(before.content);
    if (layer) {
      const rows = await layer.listSummaries();
      expect(rows).toHaveLength(1);
      expect(rows[0].filePath).toBe(before.path);
    } else {
      expect((await readdir(path.join(env.portfolioDir, 'skills'))).filter(file => file.endsWith('.md'))).toEqual(['guarded-skill.md']);
    }
    expect(after.path).toBe(before.path);
    expect((await manager.list()).map(element => element.metadata.name)).toEqual(['Guarded Skill']);
    expect(cached.metadata.name).toBe('Guarded Skill');
    expect((await manager.findByName('Guarded Skill'))!.metadata.name).toBe('Guarded Skill');
  });

  it('uses immutable read-time identity even when the target object itself is changed', async () => {
    const target = (await manager.findForUpdate('Guarded Skill'))!;
    target.element.metadata.name = 'Renamed Skill';
    await expect(manager.replaceEditedElement(target.element, target)).rejects.toMatchObject({ code: 'EIDENTITYCHANGE' });
    expect((await manager.findForUpdate('Guarded Skill'))!.content).toBe(original);
  });

  it('refuses replacement without the captured storage snapshot', async () => {
    const target = (await manager.findForUpdate('Guarded Skill'))!;
    await expect(manager.replaceEditedElement(target.element, { ...target, options: {} })).rejects.toThrow('requires an observed storage snapshot');
    expect((await manager.findForUpdate('Guarded Skill'))!.content).toBe(original);
  });

  it('keeps the stored reference on a valid edit and bumps version', async () => {
    const before = (await manager.findForUpdate('Guarded Skill'))!;
    const result = await editElement(context, { name: 'Guarded Skill', type: ElementType.SKILL, input: { description: 'Edited' } });
    expect(result.content[0].text).toContain('✅');
    const after = (await manager.findForUpdate('Guarded Skill'))!;
    expect(after.path).toBe(before.path);
    expect(after.element.metadata).toMatchObject({ name: 'Guarded Skill', description: 'Edited', version: '1.0.1' });
  });

  it.each(['write', 'delete'])('refuses a concurrent %s without overwriting or resurrecting', async mutation => {
    const replace = manager.replaceEditedElement.bind(manager);
    jest.spyOn(manager, 'replaceEditedElement').mockImplementationOnce(async (element, target) => {
      if (mutation === 'delete') await manager.deleteResolved(await manager.resolveDeletionTarget('Guarded Skill'));
      else await manager.writeDefinitionContent(original.replace('Original', 'External'), {
        kind: 'replace', target: (await manager.findForUpdate('Guarded Skill'))!,
      });
      return replace(element, target);
    });
    const result = await editElement(context, { name: 'Guarded Skill', type: ElementType.SKILL, input: { description: 'Mine' } });
    expect(result.content[0].text).toMatch(/changed since read|not found|moved/i);
    const final = await manager.findForUpdate('Guarded Skill');
    if (mutation === 'delete') expect(final).toBeUndefined();
    else expect(final!.element.metadata.description).toBe('External');
  });

  it('refuses an upgrade racing an external write', async () => {
    const replace = manager.replaceEditedElement.bind(manager);
    jest.spyOn(manager, 'replaceEditedElement').mockImplementationOnce(async (element, target) => {
      await manager.writeDefinitionContent(original.replace('Original', 'External'), {
        kind: 'replace', target: (await manager.findForUpdate('Guarded Skill'))!,
      });
      return replace(element, target);
    });
    const result = await upgradeElement(context, { name: 'Guarded Skill', type: ElementType.SKILL, content_override: 'Upgrade body' });
    expect(result.content[0].text).toContain('❌');
    expect((await manager.findForUpdate('Guarded Skill'))!.element.metadata.description).toBe('External');
  });
  it('accepts an unchanged normalisable authored name', async () => {
    const name = '  Normalisable Skill  ';
    await manager.writeDefinitionContent(original.replace('Guarded Skill', JSON.stringify(name)), { kind: 'create', path: 'normalisable.md' });
    const before = (await manager.findForUpdate(name))!;
    expect(before.content).toContain(JSON.stringify(name));
    expect(before.observed.name).toBe(before.element.metadata.name);
    const result = await editElement(context, { name, type: ElementType.SKILL, input: { description: 'Edited' } });
    expect(result.content[0].text).toContain('✅');
    expect((await manager.findForUpdate(name))!.element.metadata.description).toBe('Edited');
  });

  it('upgrades normally at the captured reference', async () => {
    const target = (await manager.findForUpdate('Guarded Skill'))!;
    const result = await upgradeElement(context, { name: 'Guarded Skill', type: ElementType.SKILL, content_override: 'Upgrade body' });
    expect(result.content[0].text).toContain('✅');
    const after = (await manager.findForUpdate('Guarded Skill'))!;
    expect(after.path).toBe(target.path);
    expect(after.element.content).toBe('Upgrade body\n');
  });

  it('imports a persona through guarded create and refuses a stale overwrite', async () => {
    const personas = context.getManagerForType(ElementType.PERSONA) as PersonaManager;
    const source = JSON.stringify({ metadata: { name: 'Imported Persona', description: 'Original import', unique_id: 'imported_persona_id' },
      content: 'You are a helpful assistant with careful instructions.', filename: 'imported-persona.md' });
    expect((await personas.importPersona(source)).success).toBe(true);
    const before = (await personas.findForUpdate('Imported Persona'))!;
    expect(before.element.id).toBe('imported_persona_id');
    const write = personas.writeDefinitionContent.bind(personas);
    jest.spyOn(personas, 'writeDefinitionContent').mockImplementationOnce(async (content, intent) => {
      await write(before.content.replace('Original import', 'External import'), { kind: 'replace', target: before });
      return write(content, intent);
    });
    await expect(personas.importPersona(source.replace('Original import', 'My import'), true)).rejects.toMatchObject({ code: 'ECONTENTCONFLICT' });
    const after = (await personas.findForUpdate('Imported Persona'))!;
    expect(after.path).toBe(before.path);
    expect(after.element.metadata.description).toBe('External import');
  });

  it('publishes a fork exclusively, edits its own snapshot, and leaves the shared original intact', async () => {
    const sharedDir = path.join(env.portfolioDir, 'shared');
    const sharedPath = path.join(sharedDir, 'skills', 'forked.md');
    await mkdir(path.dirname(sharedPath), { recursive: true });
    const source = original.replace('Guarded Skill', 'Forked Skill').replace('version:', 'unique_id: shared_skill_id\nversion:');
    await writeFile(sharedPath, source);
    const store = { save: jest.fn(async () => {}), update: jest.fn(async () => {}) } as unknown as IProvenanceStore;
    context.forkOnEditStrategy = new ForkOnEditStrategy(store, sharedDir);
    const fork = jest.spyOn(context.forkOnEditStrategy, 'evaluateAndFork');
    const log = jest.spyOn(logger, 'info');
    const security = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const shared = Object.assign(await manager.importElement(source), {getFilePath: () => sharedPath, rawContent: source});
    jest.spyOn(manager, 'findByName').mockResolvedValueOnce(shared as any);
    const publish = jest.spyOn(manager, 'writeOrdinaryDefinitionContent');
    const replace = jest.spyOn(manager, 'replaceEditedElement');
    const result = await editElement(context, { name: 'Forked Skill', type: ElementType.SKILL, input: { description: 'Private edit' } });
    expect(result.content[0].text).toContain('✅');
    expect(publish).toHaveBeenCalledWith(source, { kind: 'create', path: 'forked.md' });
    const forkTarget = replace.mock.calls[0][1];
    expect(forkTarget.observed.id).not.toBe('shared_skill_id');
    expect(forkTarget.content).toContain(`unique_id: ${forkTarget.observed.id}`);
    expect(store.save).toHaveBeenCalledWith(expect.objectContaining({ forkedFrom: 'shared_skill_id',
      contentHash: createHash('sha256').update(forkTarget.content, 'utf8').digest('hex') }));
    expect(replace.mock.calls[0][1].path).not.toBe(sharedPath);
    const locator = replace.mock.calls[0][1].path;
    expect(await fork.mock.results[0].value).toMatchObject({ forked: true, forkedElementPath: locator });
    expect(log).toHaveBeenCalledWith('[ForkOnEditStrategy] Element forked from shared pool', expect.objectContaining({ forkPath: locator }));
    expect(security).toHaveBeenCalledWith(expect.objectContaining({ source: 'ForkOnEditStrategy.materializeFork', additionalData: expect.objectContaining({ forkPath: locator }) }));
    expect((await manager.findForUpdate('Forked Skill'))!.element.metadata.description).toBe('Private edit');
    expect(await readFile(sharedPath, 'utf8')).toBe(source);
    await expect(context.forkOnEditStrategy.evaluateAndFork({ element: shared, elementType: ElementType.SKILL,
      manager })).rejects.toThrow();
    expect((await manager.findForUpdate('Forked Skill'))!.element.metadata.description).toBe('Private edit');
    expect(store.save).toHaveBeenCalledTimes(1);
  });

  it('serializes competing forks with the same name at different references', async () => {
    const sharedDir = path.join(env.portfolioDir, 'shared');
    const store = { save: jest.fn(async () => {}), update: jest.fn(async () => {}) } as unknown as IProvenanceStore;
    const strategy = new ForkOnEditStrategy(store, sharedDir);
    const attempts = await Promise.allSettled(['first.md', 'second.md'].map(file => strategy.evaluateAndFork({
      element: { metadata: { name: 'Concurrent Fork' }, getFilePath: () => path.join(sharedDir, 'skills', file),
        rawContent: original.replace('Guarded Skill', 'Concurrent Fork') },
      elementType: ElementType.SKILL, manager,
    })));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((await manager.list()).filter(element => element.metadata.name === 'Concurrent Fork')).toHaveLength(1);
    expect(store.save).toHaveBeenCalledTimes(1);
  });

  it.each(['write', 'delete'])('fork hashes its publication even after an intervening %s', async mutation => {
    const sharedRoot = path.join(env.portfolioDir, 'racing-shared');
    const source = original.replace('Guarded Skill', 'Racing Fork').replace('version:', 'unique_id: original_id\nversion:');
    const store = {save: jest.fn(async () => {}), update: jest.fn(async () => {})} as unknown as IProvenanceStore;
    const ordinary = manager.writeOrdinaryDefinitionContent.bind(manager);
    let writtenContent = '';
    let writtenLocator = '';
    jest.spyOn(manager, 'writeOrdinaryDefinitionContent').mockImplementationOnce(async (...args) => {
      const result = await ordinary(...args);
      writtenContent = result.publication.content;
      writtenLocator = result.publication.locator;
      const target = (await manager.findForUpdate('Racing Fork'))!;
      expect(result.publication).toEqual({content: target.content, locator: target.path});
      if (mutation === 'delete') await manager.deleteResolved(await manager.resolveDeletionTarget('Racing Fork'));
      else await manager.writeDefinitionContent(target.content.replace('Reference body', 'Concurrent content'), {kind: 'replace', target});
      // Mutable element aliases must not override the publication's authoritative locator.
      Object.assign(result.element, {filePath: 'wrong-locator.md', filename: 'wrong-locator.md', getFilePath: () => 'wrong-locator.md'});
      return result;
    });
    const read = jest.spyOn(manager, 'readDefinitionContent').mockRejectedValue(new Error('Publication must not be re-read'));
    const result = await new ForkOnEditStrategy(store, sharedRoot).evaluateAndFork({
      elementType: ElementType.SKILL, manager, element: {id: 'original_id', metadata: {name: 'Racing Fork'}, rawContent: source,
        getFilePath: () => path.join(sharedRoot, 'skills', 'racing-fork.md')},
    });
    expect(result.forked).toBe(true);
    expect(result.forkedElementPath).toBe(writtenLocator);
    expect(read).not.toHaveBeenCalled();
    expect(store.save).toHaveBeenCalledWith(expect.objectContaining({
      contentHash: createHash('sha256').update(writtenContent, 'utf8').digest('hex'), forkedFrom: 'original_id',
    }));
    const after = await manager.findForUpdate('Racing Fork');
    if (mutation === 'delete') expect(after).toBeUndefined();
    else expect(after!.content).not.toBe(writtenContent);
  });

  it('contains a throwing publication observer without skipping save bookkeeping', async () => {
    const target = (await manager.findForUpdate('Guarded Skill'))!;
    target.element.metadata.description = 'Committed despite observer failure';
    const afterSave = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    manager['afterSave'] = afterSave;
    const cache = jest.spyOn(manager['_cache'], 'cacheElement');
    const events = jest.spyOn(manager['_events'].eventDispatcher, 'emitAsync');
    const errorHook = jest.fn();
    manager['onSaveError'] = errorHook;
    const observer = jest.fn((_publication: {content: string; locator: string}) => {
      throw new Error('Observer failure after commit');
    });
    await expect(manager.save(target.element, target.path, {onPublished: observer})).resolves.toBeUndefined();
    expect(observer).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(observer.mock.calls[0][0])).toBe(true);
    expect(afterSave).toHaveBeenCalledWith(target.element, target.path);
    expect(cache.mock.calls.some(([element, locator]) => element === target.element && locator === target.path)).toBe(true);
    expect(events).toHaveBeenCalledWith('element:save:success', expect.objectContaining({filePath: target.path}));
    expect(events).not.toHaveBeenCalledWith('element:save:error', expect.anything());
    expect(errorHook).not.toHaveBeenCalled();
    const persisted = (await manager.findForUpdate('Guarded Skill'))!;
    expect(persisted.element.metadata.description).toBe('Committed despite observer failure');
    expect(observer.mock.calls[0][0]).toEqual({content: persisted.content, locator: persisted.path});
    expect((await manager.findByName('Guarded Skill'))!.metadata.description).toBe('Committed despite observer failure');
  });

  it.each(Object.values(ElementType))('%s ordinary publication returns the exact persisted bytes', async type => {
    const typedManager = context.getManagerForType(type);
    const source = type === ElementType.MEMORY
      ? 'metadata:\n  name: Receipt Fixture\n  description: Receipt fixture\nentries: []\n'
      : '---\nname: Receipt Fixture\ndescription: Receipt fixture\ninstructions: Follow the detailed instructions\n---\nReference body\n';
    const result = await typedManager.writeOrdinaryDefinitionContent(source, {kind: 'create', path: type === ElementType.MEMORY ? 'receipt.yaml' : 'receipt.md'});
    const target = (await typedManager.findForUpdate('Receipt Fixture'))!;
    expect(result.publication).toEqual({locator: target.path, content: target.content});
    expect(result.element.id).toBe(target.element.id);
    expect(Object.isFrozen(result.publication)).toBe(true);
  });

  it('preserves memory entries when editing metadata', async () => {
    const memories = context.getManagerForType(ElementType.MEMORY) as typeof manager;
    const source = JSON.stringify({ metadata: { name: 'Kept Memory', retentionDays: 999999 }, entries: [
      { id: 'kept-entry', content: 'Preserved entry', timestamp: new Date().toISOString(), tags: ['kept'] },
    ] });
    await memories.writeDefinitionContent(source, { kind: 'create', path: 'kept-memory.yaml' });
    const result = await editElement(context, { name: 'Kept Memory', type: ElementType.MEMORY, input: { description: 'Edited metadata' } });
    expect(result.content[0].text).toContain('✅');
    memories.clearCache();
    const memory = (await memories.findForUpdate('Kept Memory'))!.element as Memory;
    expect(memory.getEntries().get('kept-entry')!.content).toBe('Preserved entry');
  });

  it('preserves agent runtime state when editing metadata', async () => {
    const agents = context.getManagerForType(ElementType.AGENT) as AgentManager;
    const agent = await agents.writeDefinitionContent(original.replace('Guarded Skill', 'Kept Agent'), { kind: 'create', path: 'kept-agent.md' }) as Agent;
    agent.addGoal({ description: 'Keep this runtime goal' });
    await agents.save(agent, (await agents.findForUpdate('Kept Agent'))!.path);
    const before = (await agents.read('Kept Agent'))!;
    expect(before.getState().goals).toHaveLength(1);
    const result = await editElement(context, { name: 'Kept Agent', type: ElementType.AGENT, input: { description: 'Edited metadata' } });
    expect(result.content[0].text).toContain('✅');
    agents.clearCache();
    const after = (await agents.read('Kept Agent'))!;
    expect(after.getState().goals).toEqual(before.getState().goals);
  });

});
