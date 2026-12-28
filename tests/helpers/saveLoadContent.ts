import type { EnsembleManager } from '../../src/elements/ensembles/EnsembleManager.js';
import { validationUnavailable } from '../../src/services/validation/ElementRequestValidationError.js';
import { FileAgentStateStore } from '../../src/storage/FileAgentStateStore.js';
import type { TemplateManager } from '../../src/elements/templates/TemplateManager.js';
import { AgentManager } from '../../src/elements/agents/AgentManager.js';
import { isWritableStorageLayer } from '../../src/storage/IStorageLayer.js';
import { ElementInstaller } from '../../src/collection/ElementInstaller.js';
import { ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers } from '../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { logger } from '../../src/utils/logger.js';
import { LRUCache } from '../../src/cache/LRUCache.js';
import { SecurityMonitor } from '../../src/security/securityMonitor.js';
import { visitSequentially } from '../../src/utils/visitSequentially.js';
import { markContentRejection } from '../../src/security/contentRejection.js';
import { isReviewedImportRule, withReviewedImportRules } from '../../src/security/reviewedImportRules.js';
import { ElementCache } from '../../src/elements/base/ElementCache.js';
import { ElementLoader } from '../../src/elements/base/ElementLoader.js';
import { jest, afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MCPAQLHandler, type HandlerRegistry } from '../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { Gatekeeper } from '../../src/handlers/mcp-aql/Gatekeeper.js';
import { PermissionLevel } from '../../src/handlers/mcp-aql/GatekeeperTypes.js';
import type { ElementCrudContext } from '../../src/handlers/element-crud/types.js';
import { createElement } from '../../src/handlers/element-crud/createElement.js';
import { editElement } from '../../src/handlers/element-crud/editElement.js';
import type { ElementManagerLookup } from '../../src/elements/ElementManagerLookup.js';
import { ElementType } from '../../src/portfolio/types.js';
import { createIntegrationContainer, type IntegrationContainer } from './integration-container.js';

type Stored = { reference: string; raw: string };
type ReadStored = (type: ElementType, name: string) => Promise<Stored | undefined>;

function handlerFor(env: IntegrationContainer, lookup: ElementManagerLookup, tracked = false) {
  const context = {
    ensureInitialized: async () => {}, getPersonaIndicator: () => '',
    getManagerForType: (type: ElementType) => lookup.managerFor(type),
    portfolioManager: env.portfolioManager,
    personaManager: lookup.managerFor(ElementType.PERSONA),
    skillManager: lookup.managerFor(ElementType.SKILL),
    templateManager: lookup.managerFor(ElementType.TEMPLATE),
    agentManager: lookup.managerFor(ElementType.AGENT),
    ensembleManager: lookup.managerFor(ElementType.ENSEMBLE),
    memoryManager: lookup.managerFor(ElementType.MEMORY),
  } as ElementCrudContext;
  const gatekeeper = new Gatekeeper(undefined, { enableAuditLogging: false });
  gatekeeper.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);
  gatekeeper.recordConfirmation('addEntry', PermissionLevel.CONFIRM_SESSION);
  gatekeeper.recordConfirmation('edit_element', PermissionLevel.CONFIRM_SESSION);
  gatekeeper.recordConfirmation('execute_agent', PermissionLevel.CONFIRM_SESSION);
  return new MCPAQLHandler({ gatekeeper, agentManager: context.agentManager, memoryUpgradeLifecycle: tracked ? env.container.resolve('MemoryUpgradeLifecycle') : undefined, memoryManager: context.memoryManager, elementCRUD: {
    createElement: (args: Parameters<typeof createElement>[1]) => createElement(context, args),
    editElement: (args: Parameters<typeof editElement>[1]) => editElement(context, args),
    getActiveElementsForPolicy: () => Promise.resolve([]),
    getPolicyElementsForReport: () => Promise.resolve({ items: [], failures: [], complete: true }),
  }} as unknown as HandlerRegistry);
}

function fileReader(env: IntegrationContainer): ReadStored {
  return async (type, name) => {
    const directory = env.portfolioManager.getElementDir(type);
    const files = await readdir(directory, { recursive: true });
    const reference = files.find(file => path.basename(file) === name + (type === ElementType.MEMORY ? '.yaml' : '.md'));
    if (!reference) return undefined;
    return { reference, raw: await readFile(path.join(directory, reference), 'utf8') };
  };
}

function failure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message + (error.cause ? ' / ' + failure(error.cause) : '');
}

export function saveLoadCases(setup: (env: IntegrationContainer) => Promise<ReadStored> | ReadStored = fileReader,
  replaceStoredMemory?: (reference: string, raw: string) => Promise<void>) {
  let env: IntegrationContainer;
  let read: ReadStored;
  let lookup: ElementManagerLookup;
  let handler: MCPAQLHandler;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    read = await setup(env);
    lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    handler = handlerFor(env, lookup);
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); });
  async function seedDefinition(type: ElementType, name: string, raw: string) {
    const storage = lookup.managerFor(type)['storageLayer'];
    if (isWritableStorageLayer(storage)) {
      await storage.writeContent(type, name, raw, {author: 'tester', version: '1.0.0', description: 'Stored definition', tags: []});
    } else {
      const extension = type === ElementType.MEMORY ? '.yaml' : '.md';
      await writeFile(path.join(env.portfolioManager.getElementDir(type), name + extension), raw);
    }
  }

  it('loads a memory with directional marks around spaces in its description', async () => {
    const name = 'directional-spacing';
    const type = ElementType.MEMORY;
    const raw = 'metadata:\n  name: directional-spacing\n  description: "\\u200e   \\u200e"\nentries: []\n';
    // Seed the legacy bytes below current authoring and index validation.
    await seedDefinition(type, name, raw.replaceAll(String.raw`\u200e`, 'x'));
    const {reference} = (await read(type, name))!;
    if (replaceStoredMemory) await replaceStoredMemory(reference, raw);
    else await writeFile(path.join(env.portfolioManager.getElementDir(type), reference), raw);
    expect((await read(type, name))?.raw).toBe(raw);
    const manager = lookup.managerFor(type);
    expect((await manager['loadElementDefinition'](reference)).metadata.name).toBe(name);
  });

  it('loads a memory with nonprinting characters around spaces via the ordinary index', async () => {
    const type = ElementType.MEMORY;
    const name = 'nonprinting-spacing';
    await seedDefinition(type, name, 'metadata:\n  name: nonprinting-spacing\n  description: "\\u0081   \\u0081"\nentries: []\n');
    const {reference} = (await read(type, name))!;
    expect((await lookup.managerFor(type).load(reference)).metadata.name).toBe(name);
  });

  it('rolls back the new execution goal when a stored agent version fails save validation', async () => {
    const type = ElementType.AGENT;
    const name = 'legacy-version';
    const manager = lookup.managerFor(type) as AgentManager;
    // A quoted numeric version passes YAML validation but normalizes to exponent notation.
    await seedDefinition(type, name, '---\nname: legacy-version\nversion: "1000000000000000000000.0"\ndescription: Run check\n' +
      'goal:\n  template: Complete the task\n  parameters: []\ninstructions: Follow these detailed instructions.\n---\nBody\n');
    const loaded = (await manager.findForUpdate(name))!.element;
    expect(loaded.version).toBe('1e+21.0.0');
    const before = await read(type, name);
    expect(before).toBeDefined();
    const goals = structuredClone(loaded.getState().goals);
    const persist = manager.save.bind(manager);
    let countAtSave = 0;
    const save = jest.spyOn(manager, 'save').mockImplementation((agent, ...args) => {
      countAtSave = agent.getState().goals.length;
      return persist(agent, ...args);
    });
    const stateWrite = jest.spyOn(manager['stateStore'], 'save');
    const result = await handler.handleExecute({operation: 'execute_agent', params: {element_name: name, parameters: {}}});
    expect(result).toMatchObject({success: false, issues: [{path: 'version',
      message: 'Version must start with numbers in a supported version format.'}]});
    expect(save).toHaveBeenCalledTimes(1);
    expect(countAtSave).toBe(goals.length + 1);
    const [[attempted]] = save.mock.calls;
    expect(attempted.getState().goals).toEqual(goals);
    expect(stateWrite).not.toHaveBeenCalled();
    expect(await read(type, name)).toEqual(before);
  });

  it.each(['cycle', 'missing'])('repairs a stored %s through edit_element and refuses a new cycle before save', async defect => {
    const type = ElementType.ENSEMBLE;
    const manager = lookup.managerFor(type) as EnsembleManager;
    const name = 'repair-' + defect;
    const members = (dependency: string) => [
      {element_name: 'alpha', element_type: 'skill', dependencies: dependency ? [dependency] : []},
      {element_name: 'beta', element_type: 'skill', dependencies: ['alpha']},
    ];
    const broken = members(defect === 'cycle' ? 'beta' : 'missing');
    const raw = '---\nname: ' + name + '\ndescription: Graph repair\nelements: ' + JSON.stringify(broken) + '\n---\nBody\n';
    await seedDefinition(type, name, raw);
    const edit = (dependency: string) => handler.handleUpdate({operation: 'edit_element',
      params: {element_type: type, element_name: name, input: {elements: members(dependency)}}});
    const save = jest.spyOn(manager, 'replaceEditedElement');
    const prepared = jest.spyOn(manager, 'validatePreparedRequest');
    expect((await manager.findForUpdate(name))!.element.validate().valid).toBe(false);
    expect(await edit('')).toMatchObject({success: true});
    expect(save).toHaveBeenCalled();
    const repaired = await read(type, name);
    expect(repaired?.raw).not.toBe(raw);
    manager.clearCache();
    const live = (await manager.findForUpdate(name))!;
    expect(live.element.getElements().map(member => ({...member, dependencies: member.dependencies ?? []}))).toMatchObject(members(''));
    const original = structuredClone(live.element.getElements());
    jest.spyOn(manager, 'findForUpdate').mockResolvedValue(live);
    save.mockClear();
    prepared.mockClear();
    const refusal = {success: false, code: 'element_request_invalid',
      issues: [{path: 'elements[0].dependencies', message: 'Circular dependencies detected in ensemble members.'}]};
    expect(await edit('beta')).toMatchObject(refusal);
    expect(prepared).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(live.element.getElements()).toEqual(original);
    // Isolate prepared validation from the earlier request validator, which also detects cycles.
    jest.spyOn(manager, 'validateEditRequest').mockResolvedValueOnce({isValid: true, errors: [], warnings: []});
    expect(await edit('beta')).toMatchObject(refusal);
    expect(prepared).toHaveBeenCalledTimes(1);
    const [[candidate]] = prepared.mock.calls;
    expect(candidate.getElements()).toMatchObject(members('beta'));
    expect(candidate.getElements()[0]).not.toBe(live.element.getElements()[0]);
    expect(save).not.toHaveBeenCalled();
    expect(live.element.getElements()).toEqual(original);
    expect(await read(type, name)).toEqual(repaired);
  });

  it('checks internal and exact-source ensemble graphs without changing a stored definition on refusal', async () => {
    const manager = lookup.managerFor(ElementType.ENSEMBLE);
    const name = 'graph-probe';
    const userId = '00000000-0000-4000-8000-000000000041';
    const managers = Object.fromEntries(Object.values(ElementType).map(type => [type, lookup.managerFor(type)]));
    const store = new ManagerBackedPortfolioElementStore({
      managers: managers as unknown as ManagerBackedPortfolioManagers, getCurrentUserId: () => userId,
    });
    const members = (edges: string[][]) => edges.map((dependencies, index) => ({
      element_name: ['alpha', 'beta', 'gamma'][index], element_type: 'skill', dependencies,
    }));
    const source = (edges: string[][]) => '---\nname: graph-probe\ndescription: Graph example\nelements: ' +
      JSON.stringify(members(edges)) + '\n---\nReference material\n';
    await manager.writeDefinitionContent(source([]), {kind: 'create', path: name + '.md'});
    const empty = (await manager.findForUpdate(name))!;
    expect(empty.element.validate().valid).toBe(true);
    const dag = [[], ['alpha'], ['alpha', 'beta']];
    await manager.writeDefinitionContent(source(dag), {kind: 'replace', target: empty});
    const original = await read(ElementType.ENSEMBLE, name);
    expect(original?.raw).toBe(source(dag));
    await visitSequentially([
      [['alpha']], [['beta'], ['alpha']], [['beta'], ['gamma'], ['alpha']], [[], ['missing']], [[], ['gamma'], ['beta']],
    ].values(), async edges => {
      const target = (await manager.findForUpdate(name))!;
      const element = target.element;
      expect(element.validate().valid).toBe(true);
      const metadata = structuredClone(element.metadata.elements);
      Object.assign(element, {elements: members(edges)});
      expect(element.metadata.elements).toEqual(metadata);
      expect(element.validate().valid).toBe(false);
      const path = `metadata.elements[${edges.findIndex(deps => deps.length > 0)}].dependencies`;
      const message = edges.flat().includes('missing') ? 'A member dependency was not found.' : 'Circular dependencies detected in ensemble members.';
      const refusal = {code: 'element_request_invalid', issues: [expect.objectContaining({reason: 'definition_invalid', path, message})]};
      const saveAttempt = {};
      await expect(manager.save(element, target.path, {...target.options, saveAttempt})).rejects.toMatchObject(refusal);
      expect(saveAttempt).toMatchObject({refusedBeforeWrite: true});
      expect(await read(ElementType.ENSEMBLE, name)).toEqual(original);
      manager.clearCache();
      const clean = (await manager.findForUpdate(name))!;
      const attempt = {};
      await expect(manager.writeDefinitionContent(source(edges), {kind: 'replace', target: clean}, attempt)).rejects.toMatchObject(refusal);
      expect(attempt).toMatchObject({refusedBeforeWrite: true});
      await expect(manager.assertDefinitionReadable(source(edges), target.path)).rejects.toMatchObject(refusal);
      const current = (await store.findImportTarget(userId, 'ensembles', name))!;
      await expect(store.update({userId, type: 'ensembles', canonicalName: current.canonicalName,
        expectedVersion: current.version, expectedContentHash: current.contentHash, displayName: null,
        metadata: {description: 'Graph example', elements: members(edges)}, tags: [], content: 'Reference material',
        now: new Date()})).rejects.toMatchObject(refusal);
      expect(await read(ElementType.ENSEMBLE, name)).toEqual(original);
    });
  });

  it('projects mixed ensemble member refusals without caller text', async () => {
    const userId = '00000000-0000-4000-8000-000000000041';
    const managers = Object.fromEntries(Object.values(ElementType).map(type => [type, lookup.managerFor(type)]));
    const store = new ManagerBackedPortfolioElementStore({
      managers: managers as unknown as ManagerBackedPortfolioManagers, getCurrentUserId: () => userId,
    });
    const input = {userId, type: 'ensembles' as const, name: 'member-check', displayName: null,
      metadata: {description: 'Member example'}, tags: [], content: 'Example member content', now: new Date()};
    const current = await store.create(input);
    const elements = [{element_name: 'PrivateMember', element_type: 'skill', role: 'PrivateRole', dependencies: ['PrivateMember']}];
    const failure = await store.update({...input, canonicalName: current.canonicalName, expectedVersion: current.version,
      expectedContentHash: current.contentHash, metadata: {...input.metadata, elements}}).catch(error => error);
    expect(failure).toMatchObject({code: 'element_request_invalid', issues: [
      expect.objectContaining({path: 'metadata.elements[0].role'}),
      expect.objectContaining({path: 'metadata.elements[0].dependencies'}),
    ]});
    expect(JSON.stringify(failure) + failure.message).not.toMatch(/PrivateMember|PrivateRole/u);
  });

  it('uses the same delimiters on authored template create, edit and save admission', async () => {
    const userId = '00000000-0000-4000-8000-000000000041';
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const store = new ManagerBackedPortfolioElementStore({
      managers: {templates: manager} as unknown as ManagerBackedPortfolioManagers, getCurrentUserId: () => userId,
    });
    const input = {userId, type: 'templates' as const, name: 'delimiter-check', displayName: null,
      metadata: {description: 'Delimiter example'}, tags: [], content: '{"u":{"s":"}","name":"{{name}}"}}', now: new Date()};
    const trial = (content: string) => manager.assertDefinitionReadable('---\nname: delimiter-check\n---\n' + content, 'delimiter-check.md');
    await trial(input.content);
    const authored = manager as TemplateManager;
    const definition = {name: 'delimiter-manager', description: 'Delimiter example', content: input.content};
    await expect(authored.create({...definition, content: '}}{{name'})).rejects.toMatchObject({code: 'element_request_invalid'});
    await expect(authored.create(definition)).resolves.toMatchObject({content: input.content});
    const created = await store.create(input);
    const edit = {canonicalName: created.canonicalName, expectedVersion: created.version, expectedContentHash: created.contentHash};
    await visitSequentially([
      '}}{{name', '{{unfinished', '{{a {{b}}}}', '{{{{raw}}}}', '{"s":"{{"}',
      '<template>{{name}}</template><template>{{unfinished</template>', '<style>{{unfinished</script>',
    ].values(), async content => {
      const invalid = {...input, content};
      const refusal = {code: 'element_request_invalid', issues: [expect.objectContaining({path: 'content'})]};
      await expect(store.create({...invalid, name: 'invalid-delimiters'})).rejects.toMatchObject(refusal);
      await expect(store.update({...invalid, ...edit})).rejects.toMatchObject(refusal);
      await expect(trial(content)).rejects.toMatchObject(refusal);
    });
    let previous = created;
    let index = 0;
    await visitSequentially([
      '{{name}} }}', '}}{{name}}', '}}{{name}} {{other}}', input.content,
      '<script>const example = "<template>{{unfinished</template>";</script><template>{{name}}</template>',
      '<template>{{unfinished</template><template>{{name}}</template>', '<style>{{unfinished</style>',
    ].values(), async content => {
      await trial(content);
      await store.create({...input, name: 'valid-delimiters-' + index++, content});
      const updated = await store.update({...input, ...edit, content, expectedVersion: previous.version, expectedContentHash: previous.contentHash});
      if (!updated) throw new Error('Missing template after edit');
      expect(updated.name).toBe(input.name);
      previous = updated;
    });
    const decomposed = 'Cafe\u0301 {{name}}';
    await trial(decomposed);
    await expect(authored.create({...definition, name: 'normalized-template', content: decomposed}))
      .resolves.toMatchObject({content: 'Café {{name}}'});
  });

  it('rejects invalid source policy on create and portable import before any write', async () => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const raw = '---\nname: policy\ndescription: Policy example\ngatekeeper:\n  deny: 42\n---\nbody';
    const write = {kind: 'create' as const, path: 'policy.md'};
    const refusal = {code: 'element_request_invalid', issues: [{reason: 'security_content_rejected', path: 'metadata.gatekeeper.deny',
      message: 'Invalid gatekeeper policy: deny must be an array'}]};
    const attempt = {};
    await expect(manager.writeDefinitionContent(raw, write, attempt)).rejects.toMatchObject(refusal);
    expect(attempt).toMatchObject({refusedBeforeWrite: true});
    await expect(manager.prepareDefinitionImport(raw, write, true)).rejects.toMatchObject(refusal);
    expect(await read(ElementType.TEMPLATE, 'policy')).toBeUndefined();
  });

  it('keeps malformed YAML excerpts out of source refusal diagnostics', async () => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const raw = '---\nname: [PRIVATE_MARKER\ndescription: demo\n---\nbody';
    const attempt = {};
    const error = await manager.validatePortableDefinition(raw, {kind: 'create', path: 'private.md'}, attempt).catch(e => e);
    expect(error).toMatchObject({code: 'element_request_invalid', issues: [{
      reason: 'security_content_rejected', path: 'metadata', message: 'Invalid definition metadata. Check the YAML syntax and field values.',
    }]});
    expect(attempt).toMatchObject({refusedBeforeWrite: true});
    expect(error.message).not.toMatch(/PRIVATE_MARKER|description: demo|\^/u);
    expect(JSON.stringify(error)).not.toContain('PRIVATE_MARKER');
  });

  it.each(['defaultScope: PRIVATE_MARKER', 'requireApproval: [PRIVATE_MARKER]', 'ttlSeconds: 99999'])(
    'reports only the violated approval policy rule (%#)', async setting => {
      const manager = lookup.managerFor(ElementType.TEMPLATE);
      const raw = '---\nname: policy\ndescription: Policy example\ngatekeeper:\n  externalRestrictions:\n' +
        '    description: Local policy\n    approvalPolicy:\n      ' + setting + '\n---\nbody';
      const error = await manager.writeDefinitionContent(raw, {kind: 'create', path: 'policy.md'}).catch(e => e);
      expect(error).toMatchObject({code: 'element_request_invalid', issues: [{
        path: expect.stringContaining('metadata.gatekeeper.externalRestrictions.approvalPolicy.' + setting.split(':')[0]),
      }]});
      expect(error.message + JSON.stringify(error)).not.toMatch(/PRIVATE_MARKER|99999/u);
    });

  it('classifies oversized frames but keeps unrelated failures operational', async () => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const write = {kind: 'create' as const, path: 'large.md'};
    const attempt = {};
    await expect(manager.writeDefinitionContent('x'.repeat(1024 * 1024 + 1), write, attempt)).rejects.toMatchObject({
      code: 'element_request_invalid', issues: [{path: 'content', reason: 'content_too_large'}],
    });
    expect(attempt).toMatchObject({refusedBeforeWrite: true});
    const failure = new Error('frame operation unavailable');
    jest.spyOn(manager as unknown as {definitionSourceFrame(): unknown}, 'definitionSourceFrame')
      .mockImplementationOnce(() => { throw failure; });
    const preview = {};
    await expect(manager.validatePortableDefinition('body', write, preview)).rejects.toBe(failure);
    expect(preview).toEqual({});
    expect(await read(ElementType.TEMPLATE, 'large')).toBeUndefined();
  });

  it.each(Object.values(ElementType))('refuses lost live fields before publishing %s', async type => {
    const manager = lookup.managerFor(type);
    const name = 'field-check';
    const path = name + (type === ElementType.MEMORY ? '.yaml' : '.md');
    const source = type === ElementType.MEMORY ? 'metadata:\n  name: field-check\n  description: Field check\nentries: []\n'
      : '---\nname: field-check\ndescription: Field check\ninstructions: Follow these directions\n---\nReference text\n';
    await manager.writeDefinitionContent(source, {kind: 'create', path});
    const stored = await read(type, name);
    expect(stored).toBeDefined();
    const target = (await manager.findForUpdate(name))!;
    const element = target.element;
    await visitSequentially(([
      ['id', '', 'id'], ['version', 'bad', 'version'], ['version', '', 'version'],
      ['references', [{uri: ''}], 'references[0].uri'],
      ['ratings', {aiRating: 6}, 'ratings.aiRating'],
      ['ratings', {aiRating: 1, userRating: -1}, 'ratings.userRating'],
    ] as const).values(), async ([key, value, field]) => {
      const initial = element[key];
      try {
        Object.assign(element, {[key]: value});
        const saveAttempt = {};
        await expect(manager.save(element, target.path, {...target.options, saveAttempt})).rejects.toMatchObject({
          code: 'element_request_invalid', issues: [expect.objectContaining({path: field})],
        });
        expect(saveAttempt).toMatchObject({refusedBeforeWrite: true});
      } finally { Object.assign(element, {[key]: initial}); }
    });
    element.metadata.name = '';
    const nameAttempt = {};
    await expect(manager.save(element, target.path, {...target.options, saveAttempt: nameAttempt})).rejects.toMatchObject({
      code: 'element_request_invalid', issues: [expect.objectContaining({path: 'name'})],
    });
    expect(nameAttempt).toMatchObject({refusedBeforeWrite: true});
    element.metadata.name = name;

    const invalid = {
      [ElementType.PERSONA]: {instructions: '', content: ''},
      [ElementType.SKILL]: {instructions: '', content: 'Reference only'},
      [ElementType.TEMPLATE]: {content: ''},
      [ElementType.AGENT]: {extensions: {decisionFramework: 'unknown', riskTolerance: 'unknown'}},
      [ElementType.MEMORY]: {maxEntries: -1},
      [ElementType.ENSEMBLE]: {elements: [{element_name: 'member', dependencies: ['absent']}]},
    };
    Object.assign(element, invalid[type]);
    expect(element.validate().valid).toBe(false);
    const attempt = {};
    await expect(manager.save(element, target.path, {...target.options, saveAttempt: attempt})).rejects.toMatchObject({
      code: 'element_request_invalid', issues: expect.arrayContaining([expect.objectContaining({reason: 'definition_invalid'})]),
    });
    expect(attempt).toMatchObject({refusedBeforeWrite: true});
    manager.clearCache();
    expect(await read(type, name)).toEqual(stored);
  });

  it.each([false, true])('blocks an unmatched opener before preview and publication (portable=%s)', async portable => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const content = '---\nname: broken\ndescription: Broken template\n---\nhello {{broken';
    const write = {kind: 'create' as const, path: 'broken.md'};
    const refusal = {code: 'element_request_invalid', issues: [{path: 'content', reason: 'definition_invalid'}]};
    await expect(manager.prepareDefinitionImport(content, write, portable)).rejects.toMatchObject(refusal);
    await expect(portable ? manager.writeDefinitionContent(content, write)
      : manager.writeOrdinaryDefinitionContent(content, write)).rejects.toMatchObject(refusal);
    expect(await read(ElementType.TEMPLATE, 'broken')).toBeUndefined();
  });

  it('marks a fault inside the trial without exposing its message', async () => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const reader = manager as unknown as {parseMetadata(data: unknown): Promise<unknown>};
    jest.spyOn(reader, 'parseMetadata').mockRejectedValue(new TypeError('private reader detail'));
    const attempt = {};
    const result = await manager.assertDefinitionReadable('---\nname: sample\n---\nbody', 'sample.md', attempt).catch(error => error);
    expect(result).toMatchObject({code: 'element_request_invalid', issues: [{reason: 'definition_unreadable', message: validationUnavailable}]});
    expect(JSON.stringify(result)).not.toContain('private reader detail');
    expect(attempt).toMatchObject({refusedBeforeWrite: true});
    const preview = {};
    await expect(manager.validatePortableDefinition('---\nname: sample\n---\nbody', {kind: 'create', path: 'sample.md'}, preview))
      .rejects.toMatchObject({code: 'element_request_invalid', issues: [{reason: 'definition_unreadable', message: validationUnavailable}]});
    expect(preview).toMatchObject({refusedBeforeWrite: true});
    expect(await read(ElementType.TEMPLATE, 'sample')).toBeUndefined();
  });

  it.each(['timestamp','expiresAt'])('reports invalid entry %s at its wire index', async field => {
    const manager = lookup.managerFor(ElementType.MEMORY);
    const attempt = {};
    const date = field === 'timestamp' ? '' : '    timestamp: 123\n';
    const source = '---\nname: Bad\nentries:\n  - id: hi\n    content: hello\n' + date + '    ' + field + ': {toString: abc}\n---\n';
    const refusal = {code: 'element_request_invalid', issues: [{path: 'entries[0].' + field, reason: 'definition_unreadable', message: 'The saved definition could not be loaded.'}]};
    await expect(manager.assertDefinitionReadable(source, 'bad.yaml', attempt)).rejects.toMatchObject(refusal);
    const preview = {};
    await expect(manager.validatePortableDefinition(source, {kind: 'create', path: 'bad.yaml'}, preview)).rejects.toMatchObject(refusal);
    expect(preview).toMatchObject({refusedBeforeWrite: true});
    expect(attempt).toMatchObject({refusedBeforeWrite: true});
  });


  it.each(Object.values(ElementType))('keeps normalized %s lookup at the length boundary', async type => {
    const manager = lookup.managerFor(type);
    await visitSequentially([
      ['C'.repeat(98) + 'e\u0301x', 'C'.repeat(98) + 'éx'],
      ['𝐚'.repeat(51), 'a'.repeat(51)],
      [' ' + 'a'.repeat(98) + '𝐚', 'a'.repeat(99)],
      ['\t ' + 'b'.repeat(98) + '𝐚', 'b'.repeat(98) + 'a'],
      ['  ' + 'c'.repeat(97) + '𝐚', 'c'.repeat(97) + 'a'],
      ['𝐂'.repeat(51), '𝐂'.repeat(50)],
      [' ' + 'd'.repeat(99) + '𠀀', 'd'.repeat(99)],
      ['  ' + 'f'.repeat(98) + '\u0958', 'f'.repeat(98)],
      [' \t' + 'g'.repeat(99) + '😀', 'g'.repeat(99)],
      ['\n ' + 'h'.repeat(99) + '𠀀', 'h'.repeat(99)],
    ].values(), async ([requested, stored]) => {
      const result = await handler.handleCreate({operation: 'create_element', params: {
        element_type: type, element_name: requested, metadata: {name: 'unrelated'},
        description: 'Name normalization fixture', instructions: 'Follow the steps.', content: 'Some text.',
      }});
      expect(result).toMatchObject({success: true});
      manager.clearCache();
      expect((await manager.findForUpdate(requested))?.element.metadata.name).toBe(stored);
      expect(await manager.findForUpdate('unrelated')).toBeFalsy();
    });
  });

  it.each([
    ['𝐚'.repeat(51), '\u037e', ';'],
    ['𝐚'.repeat(50), '\u1fef', '\x60'],
    ['e\u0301'.repeat(50), '\u0387', '\t'],
    ['e\u0301'.repeat(50), '\u037e', ';'],
  ])('distinguishes generated punctuation from removable input after normalization (%#)', async (prefix, generated, literal) => {
    const create = (separator: string) => handler.handleCreate({operation: 'create_element', params: {
      element_type: ElementType.SKILL, element_name: prefix + separator + 'x',
      description: 'Name example', instructions: 'Follow the steps.',
    }});
    await expect(create(generated)).resolves.toMatchObject({success: false, code: 'element_request_invalid'});
    await expect(create(literal)).resolves.toMatchObject({success: true});
    const manager = lookup.managerFor(ElementType.SKILL);
    manager.clearCache();
    const stored = prefix.normalize('NFKC') + 'x';
    expect((await manager.findForUpdate(stored))?.element.metadata.name).toBe(stored);
  });

  it.each(['\u0958', '\u0f43', '\u09dc'])('rejects a disallowed mark expanded at the name boundary (%#)', async ending => {
    const name = 'a'.repeat(99) + ending;
    const result = await handler.handleCreate({operation: 'create_element', params: {
      element_type: ElementType.SKILL, element_name: name, description: 'Name example', instructions: 'Follow the steps.',
    }});
    expect(result).toMatchObject({success: false, code: 'element_request_invalid'});
    expect(await lookup.managerFor(ElementType.SKILL).findForUpdate(name)).toBeFalsy();
  });

  it.each([' ' + 'a'.repeat(98) + '\ufa6c', ' ' + 'a'.repeat(98) + '𠀀', 'a'.repeat(99) + '\ufa6c', 'a\u037e', 'a\u1fef', 'b'.repeat(99) + '𝐂'])('refuses invalid normalized names before claiming an alias (%#)', async name => {
    const result = await handler.handleCreate({operation: 'create_element', params: {
      element_type: ElementType.SKILL, element_name: name, description: 'Name fixture', instructions: 'Follow the steps.',
    }});
    expect(result).toMatchObject({success: false, code: 'element_request_invalid'});
    expect(await read(ElementType.SKILL, 'a')).toBeUndefined();
  });

  it('refuses a backup suffix that erases the entire authored name', async () => {
    const manager = lookup.managerFor(ElementType.MEMORY);
    await expect(manager.create({name: '.backup-2025-11-14-22-40-57-303', description: 'An empty repaired name'}))
      .rejects.toMatchObject({code: 'element_request_invalid', issues: [{path:'name'}]});
    expect(await manager.findForUpdate('Unnamed Memory')).toBeFalsy();
  });

  it.each(['authoring', 'replication'] as const)('refuses invalid templates on console %s create and update', async intent => {
    const userId = '00000000-0000-4000-8000-000000000041';
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const store = new ManagerBackedPortfolioElementStore({
      managers: {templates: manager} as ManagerBackedPortfolioManagers, getCurrentUserId: () => userId,
    });
    const input = {userId, type: 'templates' as const, name: 'template-probe', displayName: null,
      ...(intent === 'replication' ? {writeIntent: intent} : {}),
      metadata: {description: 'Template example'}, tags: [], content: 'hello {{broken', now: new Date()};
    const refusal = {code: 'element_request_invalid', issues: [{path: 'content'}]};
    await expect(store.create(input)).rejects.toMatchObject(refusal);
    expect(await read(ElementType.TEMPLATE, input.name)).toBeUndefined();
    const good = await store.create({...input, content: 'hello there'});
    const original = await read(ElementType.TEMPLATE, input.name);
    await expect(store.update({...input, canonicalName: good.canonicalName, expectedVersion: good.version,
      expectedContentHash: good.contentHash})).rejects.toMatchObject(refusal);
    expect(await read(ElementType.TEMPLATE, input.name)).toEqual(original);
  });

  function inspectReply(response: Awaited<ReturnType<MCPAQLHandler['handleCreate']>>, type: ElementType,
    operation: string, refuse: boolean, changes: Record<string, unknown>) {
    const data = 'data' in response ? response.data : undefined;
    // Some CRUD failures are returned as text inside a successful MCP-AQL envelope.
    const reply = data as { isError?: boolean; content?: { text?: string }[] } | undefined;
    const message = reply?.content?.[0]?.text ?? '';
    const refused = !response.success || reply?.isError === true || message.startsWith('❌ Failed to save element:');
    if (type === ElementType.AGENT && refuse || Object.hasOwn(changes, 'metadata')) {
      expect(response).toMatchObject({success: false, code: 'element_request_invalid'});
      expect('issues' in response && response.issues).toEqual([{
        path: type === ElementType.AGENT ? 'content' : 'metadata.includes', message: expect.any(String),
      }]);
    }
    if (operation === 'create' && type === ElementType.TEMPLATE && refuse) {
      expect(response.success).toBe(true);
      expect(reply?.isError).toBe(true);
      expect(message).toContain('Template content exceeds maximum size');
    }
    return {refused, message};
  }

  async function probe(type: ElementType, operation: 'create' | 'edit', content: string, refuse: boolean, fields?: Record<string, unknown>) {
    const changes = fields ?? { content };
    const name = `size-${type}`;
    const params = { element_name: name, element_type: type };
    const create = (body: string) => handler.handleCreate({ operation: 'create_element', params: {
      ...params, description: 'Content round trip fixture', instructions: 'Follow these detailed instructions.', content: body,
    }});
    if (operation === 'edit') expect(await create('Original reference text.')).toMatchObject({ success: true });
    const before = await read(type, name);
    expect(Boolean(before)).toBe(operation === 'edit');
    const response = operation === 'create' ? await create(content) :
      await handler.handleUpdate({ operation: 'edit_element', params: { ...params, input: changes } });
    const stored = await read(type, name);
    const manager = lookup.managerFor(type);
    manager.clearCache();
    let cold: string;
    let loadedBody: unknown;
    try {
      const loaded = stored ? await manager.load(stored.reference) : await manager.findByName(name);
      loadedBody = loaded?.content;
      cold = loaded ? loaded.metadata.name : 'absent';
    } catch (error) {
      cold = failure(error);
    }
    const unchanged = before?.raw === stored?.raw;
    const {refused, message} = inspectReply(response, type, operation, refuse, changes);
    const observed = { refused, cold, unchanged, stored: Boolean(stored) };
    const expectedStored = !refuse || operation === 'edit';
    expect(observed).toEqual({ refused: refuse, cold: expectedStored ? name : 'absent', unchanged: refuse, stored: expectedStored });
    if (!refuse) {
      expect(message).toContain(operation === 'create' ? '✅ Created' : '✅ Updated');
      expect(stored?.raw.includes(content)).toBe(true);
      if (type === ElementType.TEMPLATE) expect(loadedBody).toBe(content);
    }
  }

  describe.each(Object.values(ElementType))('%s publication', type => {
    const name = 'round-trip';
    const reference = name + (type === ElementType.MEMORY ? '.yaml' : '.md');
    const body = 'A plain reference paragraph.';
    const source = type === ElementType.MEMORY
      ? 'metadata:\n  name: round-trip\n  description: A portable memory\nentries: []\n'
      : `---\nname: ${name}\ndescription: A portable definition\ninstructions: Follow these detailed instructions.\n---\n${body}`;

    it.each([true, false])('refuses only at publication and preserves the original, reviewed=%s', async reviewed => {
      const manager = lookup.managerFor(type);
      const write = {kind: 'create', path: reference} as const;
      await manager.writeDefinitionContent(source, write);
      const before = await read(type, name);
      expect(before?.raw).toBe(source);
      const target = (await manager.findForUpdate(name))!;
      await manager.load(before!.reference);
      const cache = jest.spyOn(ElementCache.prototype, 'cacheElement');
      await manager.validatePreparedRequest(target.element, target.path);
      const parse = manager as unknown as {parseContent(text: string, observer?: unknown): {data: object; content: string}};
      const original = parse.parseContent.bind(manager);
      const checked: string[] = [];
      const rejectTrial = (text: string): never => {
        expect(isReviewedImportRule('External command execution')).toBe(false);
        checked.push(text);
        throw markContentRejection(new Error('private diagnostic'), 'content');
      };
      jest.spyOn(parse, 'parseContent').mockImplementation((text, observer) =>
        observer ? rejectTrial(text) : original(text));
      // A stored memory uses a different decoder during the publication trial.
      const trial = manager.assertDefinitionReadable.bind(manager);
      jest.spyOn(manager, 'assertDefinitionReadable').mockImplementation((text, locator, attempt, stored) => {
        if (stored) jest.spyOn(manager as unknown as {parseStoredContent(source: string): unknown}, 'parseStoredContent')
          .mockImplementationOnce(rejectTrial);
        return trial(text, locator, attempt, stored);
      });
      const exercise = async () => {
        const refusal = {code: 'element_request_invalid', issues: [{reason: 'definition_unreadable', path: 'content'}]};
        const edited = source.replace('portable', 'changed');
        // Avoid formatting the entire manager and database graph if publication unexpectedly succeeds.
        await expect(manager.writeDefinitionContent(edited, {kind: 'replace', target}).then(() => undefined)).rejects.toMatchObject(refusal);
        expect(checked.at(-1)).toBe(edited);
        await expect(manager.save(target.element, target.path, target.options)).rejects.toMatchObject(refusal);
        expect(checked.at(-1)).not.toBe(edited);
      };
      if (reviewed) await withReviewedImportRules(['command_reference'], exercise);
      else await exercise();
      expect(await read(type, name)).toEqual(before);
      expect(cache).not.toHaveBeenCalled();
      expect((await manager.load(before!.reference)).metadata.name).toBe(name);
    });

    it('checks the actual output on three successive cold reads', async () => {
      const manager = lookup.managerFor(type);
      const identity = 'unique_id: retained-id\nmodified: "2026-04-01T00:00:00.000Z"\n';
      const agentFields = type === ElementType.AGENT ? 'format_version: v2\nautonomy:\n  riskTolerance: moderate\n' : '';
      const fixed = type === ElementType.MEMORY
        ? source.replace('metadata:\n', 'metadata:\n  unique_id: retained-id\n  modified: "2026-04-01T00:00:00.000Z"\n')
        : source.replace('---\n', '---\n' + identity + agentFields);
      await manager.writeDefinitionContent(fixed, { kind: 'create', path: reference });
      const trial = jest.spyOn(ElementLoader.prototype, 'assertDefinitionReadable');
      manager.clearCache();
      const initial = await manager.load((await read(type, name))!.reference);
      const metadata = structuredClone(initial.metadata);
      let expectedBody = initial.content;
      if (type === ElementType.PERSONA) expectedBody = `\n# ${name}\n\n${initial.content}`;
      if (type === ElementType.SKILL) expectedBody += '\n';
      let canonicalLength: number | undefined;
      await visitSequentially([0, 1, 2].values(), async () => {
        manager.clearCache();
        const prior = (await read(type, name))!;
        const element = await manager.load(prior.reference);
        const started = Date.now();
        await manager.save(element, prior.reference);
        const next = (await read(type, name))!;
        expect(trial.mock.calls.at(-1)?.[0]).toBe(next.raw);
        canonicalLength ??= next.raw.length;
        expect(next.raw.length).toBe(canonicalLength);
        manager.clearCache();
        const cold = await manager.load(next.reference);
        expect(cold.content).toBe(expectedBody);
        const current = structuredClone(cold.metadata);
        if (type === ElementType.TEMPLATE || type === ElementType.ENSEMBLE) {
          const modified = Date.parse(current.modified);
          expect(modified).toBeGreaterThanOrEqual(started);
          // Templates regenerate modified during hydration, ensembles during serialization.
          expect(modified).toBeLessThanOrEqual(Date.now());
          current.modified = metadata.modified;
        }
        expect(current).toEqual(metadata);
      });
    });
  });

  it('changes only the ensemble modification time between serializations', async () => {
    const manager = lookup.managerFor(ElementType.ENSEMBLE);
    const body = '\n  Preserve this indentation.';
    const raw = '---\nname: clocked\ndescription: Ensemble example\nformat_version: v2\ninstructions: Apply these settings.\n---\n' + body;
    await manager.writeDefinitionContent(raw, {kind: 'create', path: 'clocked.md'});
    const element = await manager.load((await read(ElementType.ENSEMBLE, 'clocked'))!.reference);
    jest.useFakeTimers({now: new Date('2026-01-02T09:00:00Z')});
    try {
      const first = await manager['serializeElement'](element);
      jest.setSystemTime(new Date('2026-01-02T10:00:00Z'));
      const second = await manager['serializeElement'](element);
      expect(first.split('\n---\n').at(-1)).toBe(body);
      expect(second).not.toBe(first);
      expect(second.replace('T10:00:00.000Z', 'T09:00:00.000Z')).toBe(first);
    } finally { jest.useRealTimers(); }
  });

  it.each([ElementType.PERSONA, ElementType.SKILL])('preserves legacy %s instructions through field promotion', async type => {
    const manager = lookup.managerFor(type);
    const body = 'Keep this as the original instruction.';
    const raw = '---\nname: promoted\ndescription: Legacy description\n---\n' + body;
    await manager.writeDefinitionContent(raw, {kind: 'create', path: 'promoted.md'});
    const locator = (await read(type, 'promoted'))!.reference;
    await manager.save(await manager.load(locator), locator);
    const current = (await read(type, 'promoted'))!;
    expect(current.raw).toContain('format_version: v2');
    manager.clearCache();
    expect((await manager.load(current.reference)).instructions.trim()).toBe(body);
  });

  it.each(['', '\n'])('normalizes the skill terminal newline once from %j', async ending => {
    const manager = lookup.managerFor(ElementType.SKILL);
    const raw = '---\nname: terminal\ndescription: A skill\ninstructions: Work carefully.\n---\nExample body' + ending;
    await manager.writeDefinitionContent(raw, {kind: 'create', path: 'terminal.md'});
    const locator = (await read(ElementType.SKILL, 'terminal'))!.reference;
    await manager.save(await manager.load(locator), locator);
    expect((await read(ElementType.SKILL, 'terminal'))!.raw.split('\n---\n').at(-1)).toBe('Example body\n');
  });

  it.each(['description', 'metadata.description'])('prefixes a create reader issue once for %s', async field => {
    const manager = lookup.managerFor(ElementType.SKILL);
    const parse = manager as unknown as {parseContent(text: string, observer?: unknown): {data: object; content: string}};
    const original = parse.parseContent.bind(manager);
    jest.spyOn(parse, 'parseContent').mockImplementation((text, observer) => {
      if (observer) throw markContentRejection(new Error('refused description'), field);
      return original(text);
    });
    await expect(manager.create({name: 'new-skill', description: 'A skill description', instructions: 'Follow these steps carefully.'}))
      .rejects.toMatchObject({code: 'element_request_invalid', issues: [{path: 'metadata.description', reason: 'definition_unreadable'}]});
    expect(await read(ElementType.SKILL, 'new-skill')).toBeUndefined();
  });

  it('keeps the original leading newline in a legacy full-size template', async () => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const body = '\n' + 'x'.repeat(102399);
    const source = '---\nname: legacy\n---\n' + body;
    await manager.writeDefinitionContent(source, { kind: 'create', path: 'legacy.md' });
    const stored = (await read(ElementType.TEMPLATE, 'legacy'))!;
    manager.clearCache();
    await manager.save(await manager.load(stored.reference), stored.reference);
    manager.clearCache();
    expect((await manager.load(stored.reference)).content).toBe(body);
  });

  it('accepts compact agent source and refuses expanded authoring output', async () => {
    const manager = lookup.managerFor(ElementType.AGENT);
    const source = '---\nname: compact\ninstructions: Follow these detailed instructions.\n---\n'.padEnd(102400, 'a');
    const create = {kind: 'create', path: 'compact.md'} as const;
    await manager.writeDefinitionContent(source, create);
    const before = (await read(ElementType.AGENT, 'compact'))!;
    expect(before.raw).toBe(source);
    manager.clearCache();
    const element = await manager.load(before.reference);
    expect((await manager['serializeElement'](element)).length).toBeGreaterThan(102400);
    await expect(manager.save(element, before.reference)).rejects.toMatchObject({code: 'element_request_invalid'});
    expect(await read(ElementType.AGENT, 'compact')).toEqual(before);
    await expect(manager.assertDefinitionReadable(source + 'a', before.reference)).rejects.toMatchObject({code: 'element_request_invalid'});
    await manager.assertDefinitionReadable(source.slice(0, -1), before.reference);
  });

  it.each(['collection', 'portable', 'ordinary', 'collection-refusal', 'portable-refusal'])('checks the chosen compact agent form via %s', async scenario => {
    const [route, refuse] = scenario.split('-');
    const manager = lookup.managerFor(ElementType.AGENT);
    const source = '---\nname: pocket\ndescription: A compact agent\ninstructions: Follow these detailed instructions.\n---\n'.padEnd(refuse ? 200 : 102360, 'x');
    const content = 'x'.repeat(refuse ? 100 : 102180);
    const preview = jest.spyOn(ElementLoader.prototype, 'assertDefinitionReadable');
    let chosenBytes = Buffer.byteLength(source);
    if (refuse) {
      const parse = manager as unknown as {parseContent(text: string, observer?: unknown): {data: object; content: string}};
      const original = parse.parseContent.bind(manager);
      jest.spyOn(parse, 'parseContent').mockImplementation((text, observer) => {
        if (observer && Buffer.byteLength(text) === chosenBytes) throw markContentRejection(new Error('reader fault'), 'content');
        return original(text);
      });
    }
    if (route === 'collection') {
      const installer = new ElementInstaller({fetchFromGitHub: () => Promise.resolve({type: 'file',
        content: Buffer.from(source).toString('base64')})} as any, {
        portfolioManager: env.portfolioManager, managerLookup: lookup, unifiedIndexManager: {search: () => Promise.resolve([])},
        fileOperations: env.container.resolve('FileOperationsService'),
      } as any);
      const publication = installer.installContent('library/agents/test/pocket.md');
      if (refuse) await expect(publication).rejects.toMatchObject({code: 'element_request_invalid'});
      else await expect(publication).resolves.toMatchObject({success: true});
    } else {
      const store = new ManagerBackedPortfolioElementStore({
        managers: { agents: manager } as ManagerBackedPortfolioManagers, getCurrentUserId: () => '00000000-0000-4000-8000-000000000041',
      });
      const preparing = store.prepareImport({userId: '00000000-0000-4000-8000-000000000041', type: 'agents', name: 'pocket', displayName: null,
        metadata: {description: 'A compact agent', instructions: 'Follow these detailed instructions.'},
        tags: [], content, now: new Date()}, null, route === 'portable');
      if (route === 'ordinary') {
        await expect(preparing).rejects.toMatchObject({code: 'element_request_invalid'});
        expect(await read(ElementType.AGENT, 'pocket')).toBeUndefined();
        return;
      }
      const prepared = await preparing;
      chosenBytes = prepared.storageBytes;
      if (refuse) await expect(prepared.publish()).rejects.toMatchObject({code: 'element_request_invalid'});
      else await prepared.publish();
    }
    if (refuse) {
      expect(Buffer.byteLength(preview.mock.calls.at(-1)![0])).toBe(chosenBytes);
      expect(await read(ElementType.AGENT, 'pocket')).toBeUndefined();
      return;
    }
    const stored = (await read(ElementType.AGENT, 'pocket'))!;
    expect(stored.raw).toBe(preview.mock.calls.at(-1)?.[0]);
    if (route === 'collection') expect(stored.raw).toBe(source);
    manager.clearCache();
    expect((await manager.load(stored.reference)).metadata.name).toBe('pocket');
  });

  it('does not bind agent sidecars, consume legacy warnings or suppress the first cache notice', async () => {
    const agent = lookup.managerFor(ElementType.AGENT);
    const sidecar = jest.spyOn(agent['stateStore'], 'load').mockRejectedValue(new Error('Trial opened an agent sidecar'));
    const scan = jest.spyOn(FileAgentStateStore.prototype, 'warnIfOrphanedStateFiles').mockRejectedValue(new Error('Trial scanned for orphans'));
    const flags = AgentManager as unknown as {warnedDbModeOrphanedStateFiles: boolean};
    jest.replaceProperty(flags, 'warnedDbModeOrphanedStateFiles', false);
    const state = jest.spyOn(agent as any, 'bindAgentStorageIdentity');
    const source = '---\nname: detached\ninstructions: An agent that does nothing.\n---\nBody';
    await agent.assertDefinitionReadable(source, 'detached.md');
    expect(state).not.toHaveBeenCalled();
    expect(sidecar).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    sidecar.mockRestore();
    scan.mockRestore();
    await agent.writeDefinitionContent(source, {kind: 'create', path: 'detached.md'});
    agent.clearCache();
    const readState = jest.spyOn(agent['stateStore'], 'load');
    flags.warnedDbModeOrphanedStateFiles = false;
    const checkOrphans = jest.spyOn(FileAgentStateStore.prototype, 'warnIfOrphanedStateFiles');
    await agent.load((await read(ElementType.AGENT, 'detached'))!.reference);
    expect(state).toHaveBeenCalled();
    if (!isWritableStorageLayer(agent['storageLayer'])) expect(readState).toHaveBeenCalled();
    else expect(checkOrphans).toHaveBeenCalled();
    const ensemble = lookup.managerFor(ElementType.ENSEMBLE);
    const legacy = '---\nname: assembled\nelements:\n  - name: legacy-member\n    type: skill\n---\n';
    const warning = jest.spyOn(logger, 'warn');
    await ensemble.assertDefinitionReadable(legacy, 'assembled.md');
    expect(warning.mock.calls.filter(([message]) => message.includes('uses deprecated'))).toHaveLength(0);
    await ensemble.writeDefinitionContent(legacy, {kind: 'create', path: 'assembled.md'});
    expect(warning.mock.calls.some(([message]) => message.includes('uses deprecated'))).toBe(true);
    const memory = lookup.managerFor(ElementType.MEMORY);
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    LRUCache.resetStaticState();
    await memory.assertDefinitionReadable('name: isolated\nentries: []', 'system/isolated.yaml');
    const notices = () => audit.mock.calls.filter(([event]) => event.source === 'LRUCache.constructor');
    expect(notices()).toHaveLength(0);
    const live = new LRUCache({maxSize: 1});
    expect(notices()).toHaveLength(1);
    live.clear();
  });

  it('checks raw persona length even when the normalized body fits', async () => {
    const manager = lookup.managerFor(ElementType.PERSONA);
    const raw = '---\nname: normalized\ndescription: Reference body\n---\n# normalized\nBody';
    await manager.writeDefinitionContent(raw, {kind: 'create', path: 'normalized.md'});
    const before = (await read(ElementType.PERSONA, 'normalized'))!;
    const candidate = await manager.load(before.reference);
    candidate.content = 'e\u0301'.repeat(495000);
    candidate.instructions = 'i'.repeat(60000);
    const check = jest.spyOn(ElementLoader.prototype, 'assertDefinitionReadable');
    const text = await manager['serializeElement'](candidate);
    await expect(manager.save(candidate, before.reference)).rejects.toThrow('max: 500000 for medium complexity pattern');
    expect(check).not.toHaveBeenCalled();
    expect(text.length).toBeGreaterThan(1048576);
    expect(Buffer.byteLength(text)).toBeLessThan(2097152);
    await expect(manager.assertDefinitionReadable(text, before.reference)).rejects.toMatchObject({code: 'element_request_invalid'});
    expect(await read(ElementType.PERSONA, 'normalized')).toEqual(before);
  });

  it.each(['', '\nindented', '\r\n\nsecond', '  body'])('reproduces the loaded template body %j without growth', async body => {
    const manager = lookup.managerFor(ElementType.TEMPLATE);
    const raw = '---\nname: exact\ndescription: Exact template\n---\n' + body;
    if (!body) {
      await expect(manager.writeDefinitionContent(raw, {kind: 'create', path: 'exact.md'})).rejects.toMatchObject({
        code: 'element_request_invalid', issues: [{path: 'content', reason: 'definition_invalid'}],
      });
      expect(await read(ElementType.TEMPLATE, 'exact')).toBeUndefined();
      return;
    }
    await manager.writeDefinitionContent(raw, {kind: 'create', path: 'exact.md'});
    const {reference} = (await read(ElementType.TEMPLATE, 'exact'))!;
    manager.clearCache();
    const template = await manager.load(reference);
    expect(template.content).toBe(body);
    await manager.save(template, reference);
    manager.clearCache();
    const content = (await manager.load(reference)).content;
    expect(content).toBe(body);
  });

  it.each(['preview', 'publication'])('returns one prefixed request failure at append %s', async phase => {
    if (phase === 'publication') handler = handlerFor(env, lookup, true);
    const manager = lookup.managerFor(ElementType.MEMORY);
    const name = 'append-target';
    await manager.writeDefinitionContent('name: append-target\nentries: []\n', {kind: 'create', path: name + '.yaml'});
    const before = await read(ElementType.MEMORY, name);
    const parse = manager as unknown as {parseContent(text: string, observer?: unknown): {data: object; content: string}};
    const original = parse.parseContent.bind(manager);
    const write = jest.spyOn(manager as unknown as {saveMemoryKnown(): Promise<void>}, 'saveMemoryKnown');
    jest.spyOn(parse, 'parseContent').mockImplementation((text, observer) => {
      if (observer && text.includes('New note') && (phase === 'preview' || write.mock.calls.length)) throw markContentRejection(new Error('not public'), 'content');
      return original(text);
    });
    const reply = await handler.handleCreate({operation: 'addEntry', params: {element_name: name, content: 'New note'}});
    expect(Boolean(write.mock.calls.length)).toBe(phase === 'publication');
    expect(reply).toMatchObject({success: false, code: 'element_request_invalid',
      error: expect.stringMatching(/^Entry NOT saved to memory 'append-target': Invalid element request/),
      issues: [{path: 'content', message: 'The saved definition could not be loaded.'}]});
    expect(await read(ElementType.MEMORY, name)).toEqual(before);
    expect((await manager.load(before!.reference)).getAllEntries()).toHaveLength(0);
  });

  it.each(['create', 'edit'])('keeps unexpected reader faults out of request validation on %s', async operation => {
    const type = ElementType.AGENT;
    const name = 'unexpected-reader-fault';
    const params = {element_type: type, element_name: name, description: 'An example agent',
      instructions: 'Follow these detailed instructions.', content: 'Original text'};
    const create = () => handler.handleCreate({operation: 'create_element', params});
    if (operation === 'edit') expect(await create()).toMatchObject({success: true});
    const before = await read(type, name);
    const check = jest.spyOn(ElementLoader.prototype, 'assertDefinitionReadable').mockRejectedValue(new Error('reader unavailable'));
    const result = operation === 'create' ? await create() : await handler.handleUpdate({operation: 'edit_element',
      params: {element_type: type, element_name: name, input: {content: 'Different text'}}});
    expect(check).toHaveBeenCalled();
    expect(result).not.toHaveProperty('code', 'element_request_invalid');
    expect(JSON.stringify(result)).toContain('reader unavailable');
    expect(await read(type, name)).toEqual(before);
  });

  it('refuses template edits with an invalid include path', async () => {
    await probe(ElementType.TEMPLATE, 'edit', '', true, { metadata: { includes: ['example~draft'] } });
  });
  it('refuses template edits above the variable count limit', async () => {
    const variables = Array.from({ length: 101 }, (_, index) => ({ name: 'field' + index, type: 'string' }));
    await probe(ElementType.TEMPLATE, 'edit', '', true, { variables });
  });
  it('round trips a memory entry larger than 256 KiB in UTF-8', async () => {
    await probe(ElementType.MEMORY, 'create', '界'.repeat(100000), false);
  });

  describe.each(['create', 'edit'] as const)('%s', operation => {
    it.each([ElementType.TEMPLATE, ElementType.AGENT])('refuses %s beyond its reader limit before writing', async type => {
      await probe(type, operation, 'a'.repeat(110 * 1024), true);
    });
    it.each([ElementType.TEMPLATE, ElementType.AGENT])('round trips %s below the character limit but above 100 KiB in UTF-8', async type => {
      await probe(type, operation, 'é'.repeat(60 * 1024), false);
    });
    it.each([ElementType.PERSONA, ElementType.SKILL, ElementType.ENSEMBLE])('round trips a large %s reference body', async type => {
      await probe(type, operation, 'a'.repeat(110 * 1024), false);
    });
    it('round trips the exact template body limit', async () => {
      await probe(ElementType.TEMPLATE, operation, 'a'.repeat(102400), false);
    });
    it('refuses one character over the template body limit', async () => {
      await probe(ElementType.TEMPLATE, operation, 'a'.repeat(102401), true);
    });
    it('round trips one character below the template limit', async () => {
      await probe(ElementType.TEMPLATE, operation, 'a'.repeat(102399), false);
    });
    it('refuses an agent when metadata pushes the file over the limit', async () => {
      await probe(ElementType.AGENT, operation, 'a'.repeat(102300), true);
    });
    it.each([ElementType.PERSONA, ElementType.SKILL, ElementType.ENSEMBLE])('refuses %s when framing exceeds the body budget', async type => {
      await probe(type, operation, 'a'.repeat(500000), true);
    });
    it('checks the UTF-8 request budget for skill reference text', async () => {
      await probe(ElementType.SKILL, operation, '界'.repeat(170000), operation === 'create');
    });
    it('refuses oversized or replaced memory content', async () => {
      await probe(ElementType.MEMORY, operation, 'a'.repeat(110 * 1024), true);
    });
  });
}
