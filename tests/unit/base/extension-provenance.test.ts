import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { betaMemoryFixture } from '../../helpers/betaMemoryFixture.js';
import { createTestElementManagerLookup } from '../../helpers/elementManagerLookup.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';

let root: string;
let owners: ReturnType<typeof createTestElementManagerLookup>;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'extension-provenance-'));
  await Promise.all(Object.values(ElementType).map(type => mkdir(path.join(root, type))));
  owners = createTestElementManagerLookup(root);
});
afterEach(async () => { jest.restoreAllMocks(); await owners.dispose(); await rm(root, {recursive: true, force: true}); });
const document = (type: ElementType, extensions?: Record<string, unknown>) => {
  const metadata = { name: 'Authored', description: 'Extension provenance fixture', format_version: 'v2', instructions: 'Root instructions', elements: [] };
  return type === ElementType.MEMORY
    ? yaml.dump({metadata, entries: [], ...(extensions === undefined ? {} : {extensions})})
    : `---\n${yaml.dump({...metadata, ...(extensions === undefined ? {} : {extensions})})}---\nReference body\n`;
};
const collision = (type: ElementType) => ({instructions: 'Preserved extension instructions', custom: 'kept',
  ...(type === ElementType.AGENT ? {decisionFramework: 'authored-value', riskTolerance: 'authored-risk'} : {}),
  ...(type === ElementType.ENSEMBLE ? {elementCount: 99, lastActivation: 'authored-time', activationStrategy: 'authored-strategy'} : {}),
  ...(type === ElementType.MEMORY ? {storageBackend: 'file', retentionDays: 7, privacyLevel: 'public', searchable: false, maxEntries: 12, encryptionEnabled: true} : {}),
});

it.each(Object.values(ElementType))('%s persists every authored collision independently of runtime edits', async type => {
  const manager = owners.lookup.managerFor(type);
  const authored = collision(type);
  const element = await manager.importElement(document(type, authored));
  expect((element as any).persistedExtensionFields()).toEqual({extensions: authored});
  if (type === ElementType.AGENT) expect(element.extensions).toMatchObject({instructions: 'Root instructions', decisionFramework: 'rule_based', riskTolerance: 'moderate'});
  if (type === ElementType.ENSEMBLE) expect(element.extensions).toMatchObject({elementCount: 0, lastActivation: null, activationStrategy: 'sequential'});
  if (type === ElementType.MEMORY) expect(element.extensions).toEqual(authored);
  if ([ElementType.PERSONA, ElementType.SKILL, ElementType.TEMPLATE].includes(type)) expect(element.extensions).toEqual(authored);
  element.extensions.lateRuntime = {session: 'ephemeral'};
  const filename = type === ElementType.MEMORY ? 'authored.yaml' : 'authored.md';
  await manager.save(element, filename);
  const bytes = await readFile(path.join(root, type, filename), 'utf8');
  const data = type === ElementType.MEMORY ? yaml.load(bytes) as any : SecureYamlParser.safeMatter(bytes).data;
  expect(data.extensions).toEqual(authored);
  expect((element as any).persistedExtensionFields()).toEqual({extensions: authored});
});

it.each(['apply', 'recovery', 'synchronize'] as const)('keeps runtime extensions out of actual agent %s state copies', async operation => {
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const agent = await manager.importElement(document(ElementType.AGENT, {custom: 'kept'}));
  agent.extensions.lateRuntime = {session: 'ephemeral'};
  agent.markStatePersisted();
  jest.spyOn(manager.stateStore, 'load').mockResolvedValue(undefined);
  let result = agent;
  if (operation === 'apply') manager.applyPersistedAgentState(agent, agent.getState());
  else {
    const recovery = await manager.createRecoveryAgent(agent, 'Authored', false, 'authored.md');
    if (operation === 'recovery') result = recovery;
    else manager.synchronizeRecoveryState(recovery, 1, 'finished');
  }
  expect(result.persistedExtensionFields()).toEqual({extensions: {custom: 'kept'}});
  expect(result.extensions.lateRuntime).toEqual({session: 'ephemeral'});
  await manager.save(result, 'authored.md');
  expect(SecureYamlParser.safeMatter(await readFile(path.join(root, 'agents', 'authored.md'), 'utf8')).data.extensions)
    .toEqual({custom: 'kept'});
});

it.each([undefined, {}, collision(ElementType.MEMORY)])('agrees on memory ordinary and snapshot hydration with extensions=%j', async extensions => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  const content = document(ElementType.MEMORY, extensions);
  await writeFile(path.join(root, 'memories', 'authored.yaml'), content);
  const loaded = await manager.load('authored.yaml');
  const snapshot = await manager.hydrateDefinitionFromContent(content, 'authored.yaml', {suppressLoadPolicy: true, quietMemory: true});
  expect(loaded.extensions).toEqual(snapshot.extensions);
  expect(loaded.persistedExtensionFields()).toEqual(snapshot.persistedExtensionFields());
  // IDs and constructor timestamps are not stored extension data.
  for (const element of [loaded, snapshot]) { element.id = 'fixed'; element.metadata.unique_id = 'fixed'; element.metadata.modified = '2020-01-01'; }
  const ordinary = yaml.load(await manager.exportElement(loaded)) as any;
  const captured = yaml.load(await manager.exportElement(snapshot)) as any;
  expect(ordinary).toEqual(captured);
});

it('keeps beta memory defaults on fresh create and the stored block after append', async () => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  const memory = await manager.create({name: 'Fresh', description: 'Beta memory compatibility'});
  const before = yaml.load(await readFile(path.join(root, 'memories', memory.getFilePath()), 'utf8')) as any;
  expect(before.extensions).toEqual(memory.extensions);
  expect(before.extensions).toHaveProperty('storageBackend');
  const loaded = await manager.load(memory.getFilePath());
  await loaded.addEntry('Appended content');
  await manager.save(loaded);
  const after = yaml.load(await readFile(path.join(root, 'memories', memory.getFilePath()), 'utf8')) as any;
  expect(after.extensions).toEqual(before.extensions);
});

it.each(Object.values(ElementType))('%s distinguishes explicitly empty extensions from absent', async type => {
  const manager = owners.lookup.managerFor(type);
  expect((await manager.importElement(document(type, {})) as any).persistedExtensionFields()).toEqual({extensions: {}});
  expect((await manager.importElement(document(type)) as any).persistedExtensionFields()).toEqual({});
});

it.each([ElementType.PERSONA, ElementType.SKILL])('%s constructor clone preserves authored provenance without runtime additions', async type => {
  const manager = owners.lookup.managerFor(type) as any;
  const element = await manager.importElement(document(type, {custom: 'kept'}));
  element.extensions.lateRuntime = 'ephemeral';
  const clone = type === ElementType.SKILL ? element.clone() : manager.clonePersona(element);
  expect(clone.persistedExtensionFields()).toEqual({extensions: {custom: 'kept'}});
  expect(clone.extensions.lateRuntime).toBe('ephemeral');
  const bytes = await manager.serializeElement(clone);
  expect(SecureYamlParser.safeMatter(bytes).data.extensions).toEqual({custom: 'kept'});
});

it.each(['createAppendCandidate', 'createPersistenceCandidate', 'createRuntimePublication'])('memory %s carries authored provenance independently of runtime', async method => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  const memory = await manager.importElement(document(ElementType.MEMORY, {custom: 'kept'}));
  memory.extensions.lateRuntime = 'ephemeral';
  const copy = memory[method]();
  expect(copy.persistedExtensionFields()).toEqual({extensions: {custom: 'kept'}});
  expect((yaml.load(await manager.serializeElement(copy)) as any).extensions).toEqual({custom: 'kept'});
});

it('memory populateLoadedMemory treats its entries hydration as a runtime copy', async () => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  const memory = await manager.importElement(document(ElementType.MEMORY, {custom: 'kept'}));
  memory.extensions.lateRuntime = 'ephemeral';
  await manager.afterLoad(memory, 'sample.yaml', {data: {entries: [{id: 'entry', content: 'Body', timestamp: '2020-01-01T00:00:00Z'}]}, content: ''});
  expect(memory.persistedExtensionFields()).toEqual({extensions: {custom: 'kept'}});
  expect((yaml.load(await manager.serializeElement(memory)) as any).extensions).toEqual({custom: 'kept'});
});

it.each([false, true])('saves memory bytes identical to captured beta serializer output (stored=%s)', async stored => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  jest.useFakeTimers({now: new Date('2020-01-01T00:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout']});
  try {
    const memory = await betaMemoryFixture(manager, stored);
    const expected = await readFile(path.resolve('tests/fixtures/memories', `beta-${stored ? 'stored' : 'fresh'}.yaml`), 'utf8');
    await manager.save(memory, 'beta-fixture.yaml');
    expect(await readFile(path.join(root, 'memories', 'beta-fixture.yaml'), 'utf8')).toBe(expected);
  } finally { jest.useRealTimers(); }
});

it.each(Object.values(ElementType))('%s explicit definition deserialization records authored keys', async type => {
  const manager = owners.lookup.managerFor(type);
  const element = await manager.importElement(document(type));
  const authored = collision(type);
  const serialized = type === ElementType.PERSONA ? document(type, authored)
    : JSON.stringify({id: element.id, type, metadata: element.metadata, version: element.version,
      extensions: authored, instructions: 'Root instructions', content: 'Reference body', entries: []});
  element.deserialize(serialized);
  expect((element as any).persistedExtensionFields()).toEqual({extensions: authored});
});

it('memory replacement transfers the new definition provenance to its persistence candidate', async () => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  const memory = await manager.importElement(document(ElementType.MEMORY, {custom: 'old'}));
  const candidate = memory.createPersistenceCandidate();
  candidate.applyPersistenceReplacement({...memory.metadata}, [], {custom: 'replacement'}, 'Changed instructions');
  candidate.extensions.lateRuntime = 'ephemeral';
  expect(candidate.persistedExtensionFields()).toEqual({extensions: {custom: 'replacement'}});
  expect((yaml.load(await manager.serializeElement(candidate)) as any).extensions).toEqual({custom: 'replacement'});
});

it.each(['json-state', 'json', 'markdown'])('agent %s import keeps computed instructions authoritative', async format => {
  const manager = owners.lookup.managerFor(ElementType.AGENT);
  const extensions = {instructions: 'Authored shadow', custom: 'kept'};
  const data = {id: 'agent-fixture', type: ElementType.AGENT, metadata: {name: 'Authored', description: 'Fixture'},
    instructions: 'Root instructions', extensions, ...(format === 'json-state' ? {state: {goals: [], decisions: []}} : {})};
  const agent = await manager.importElement(format === 'markdown' ? document(ElementType.AGENT, extensions) : JSON.stringify(data), format === 'markdown' ? 'markdown' : 'json');
  expect(agent.instructions).toBe('Root instructions');
  expect(agent.extensions.instructions).toBe('Root instructions');
  expect((agent as any).persistedExtensionFields()).toEqual({extensions});
});

it.each(['json-state', 'json', 'markdown'])('ensemble %s repeated imports retain computed count authority', async format => {
  const manager = owners.lookup.managerFor(ElementType.ENSEMBLE);
  const extensions = {elementCount: 99, custom: 'kept'};
  const data = {name: 'Authored', description: 'Fixture', elements: [], extensions, ...(format === 'json-state' ? {state: {}} : {})};
  const ensemble = await manager.importElement(format === 'markdown' ? document(ElementType.ENSEMBLE, extensions) : JSON.stringify(data), format === 'markdown' ? 'markdown' : 'json') as any;
  ensemble.importDefinitionExtensions(extensions);
  expect(ensemble.extensions.elementCount).toBe(0);
  expect(ensemble.persistedExtensionFields()).toEqual({extensions});
});

it.each(Object.values(ElementType))('%s edit_element persists authored extension edits after storage reload', async type => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const manager = owners.lookup.managerFor(type) as any;
  const element = await manager.importElement(document(type, {custom: {keep: true, change: 'old'}}));
  const filename = type === ElementType.MEMORY ? 'authored.yaml' : 'authored.md';
  await manager.save(element, filename);
  const context = {ensureInitialized: async () => {}, getPersonaIndicator: () => '',
    memoryManager: owners.lookup.managerFor(ElementType.MEMORY), getManagerForType: (kind: ElementType) => owners.lookup.managerFor(kind)} as any;
  const result = await editElement(context, {name: element.metadata.name, type, input: {extensions: {custom: {change: 'new'}}}});
  expect(result.content[0].text).not.toContain('❌');
  const fresh = createTestElementManagerLookup(root);
  try {
    const loaded = await fresh.lookup.managerFor(type).load(filename);
    expect(loaded.extensions.custom).toEqual({keep: true, change: 'new'});
    expect(result.content[0].text).not.toContain('may not persist');
    expect(result.content[0].text).not.toContain("Unknown property 'extensions'");
  } finally { await fresh.dispose(); }
});

it('agent computed extension edit persists the shadow without changing runtime authority', async () => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const element = await manager.importElement(document(ElementType.AGENT, {custom: 'kept'}));
  await manager.save(element, 'authored.md');
  const context = {ensureInitialized: async () => {}, getPersonaIndicator: () => '',
    memoryManager: owners.lookup.managerFor(ElementType.MEMORY), getManagerForType: (kind: ElementType) => owners.lookup.managerFor(kind)} as any;
  const result = await editElement(context, {name: element.metadata.name, type: ElementType.AGENT,
    input: {instructions: 'Updated root', extensions: {instructions: 'Edited shadow'}}});
  expect(result.content[0].text).not.toContain('❌');
  expect((await manager.findByName(element.metadata.name)).extensions.instructions).toBe('Updated root');
  const fresh = createTestElementManagerLookup(root);
  try {
    const loaded = await fresh.lookup.managerFor(ElementType.AGENT).load('authored.md') as any;
    expect(loaded.extensions.instructions).toBe('Updated root');
    expect(loaded.persistedExtensionFields()).toEqual({extensions: {custom: 'kept', instructions: 'Edited shadow'}});
  } finally { await fresh.dispose(); }
});

const editContext = () => ({ensureInitialized: async () => {}, getPersonaIndicator: () => '',
  memoryManager: owners.lookup.managerFor(ElementType.MEMORY),
  getManagerForType: (kind: ElementType) => owners.lookup.managerFor(kind)}) as any;

it.each(['cached-create', 'extensionless-file'])('memory %s extension edit retains defaults and beta-compatible bytes', async source => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  jest.useFakeTimers({now: new Date('2020-01-01T00:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout']});
  try {
    const betaBytes = await readFile(path.resolve('tests/fixtures/memories/beta-fresh.yaml'), 'utf8');
    let memory;
    if (source === 'cached-create') {
      memory = await betaMemoryFixture(manager, false);
      // Persist the deterministic fixture; edits now read storage, not unsaved cache changes.
      await manager.save(memory, 'beta-fixture.yaml');
    } else {
      const data = yaml.load(betaBytes) as any;
      delete data.extensions;
      await writeFile(path.join(root, 'memories', 'beta-fixture.yaml'), yaml.dump(data));
      memory = await manager.load('beta-fixture.yaml');
    }
    expect(memory.persistedExtensionFields()).toEqual({});
    expect(await manager.findByName(memory.metadata.name)).toBe(memory);
    const defaults = {...memory.extensions};
    const result = await editElement(editContext(), {name: memory.metadata.name, type: ElementType.MEMORY,
      input: {extensions: {custom: 1}, version: '1.0.1'}});
    expect(result.content[0].text).not.toContain('❌');
    expect(memory.extensions).toEqual(defaults);
    expect((await manager.findByName(memory.metadata.name)).extensions).toEqual({...defaults, custom: 1});
    const bytes = await readFile(path.join(root, 'memories', memory.getFilePath()), 'utf8');
    // Keep beta's cold-loaded bytes except for its regenerated id: edits now preserve the stored id.
    const expected = await readFile(path.resolve('tests/fixtures/memories', 'beta-edit-extensionless-file.yaml'), 'utf8');
    expect(bytes).toBe(expected.replace('unique_id: memories_beta-fixture_1577836800000', 'unique_id: beta-fixture'));
    const fresh = createTestElementManagerLookup(root);
    try { expect((await fresh.lookup.managerFor(ElementType.MEMORY).load(memory.getFilePath())).extensions).toEqual({...defaults, custom: 1}); }
    finally { await fresh.dispose(); }
  } finally { jest.useRealTimers(); }
});

it.each([null, [], 'scalar'])('rejects top-level extensions=%j before any edit mutation', async extensions => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const manager = owners.lookup.managerFor(ElementType.SKILL) as any;
  const element = await manager.importElement(document(ElementType.SKILL, {custom: 'kept'}));
  await manager.save(element, 'authored.md');
  const before = await readFile(path.join(root, 'skills', 'authored.md'), 'utf8');
  await expect(editElement(editContext(), {name: element.metadata.name, type: ElementType.SKILL,
    input: {instructions: 'Must not mutate', extensions}})).rejects.toMatchObject({
      code:'element_request_invalid', issues:[{path:'extensions',message:expect.stringContaining("Field 'extensions' expects object")}],
    });
  expect(element.instructions).toBe('Root instructions');
  expect(element.persistedExtensionFields()).toEqual({extensions: {custom: 'kept'}});
  expect(await readFile(path.join(root, 'skills', 'authored.md'), 'utf8')).toBe(before);
});

it('persists nested extension null values through edit and reload', async () => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const manager = owners.lookup.managerFor(ElementType.SKILL) as any;
  const element = await manager.importElement(document(ElementType.SKILL, {custom: {kept: true, nullable: 'old'}}));
  await manager.save(element, 'authored.md');
  const result = await editElement(editContext(), {name: element.metadata.name, type: ElementType.SKILL,
    input: {extensions: {custom: {nullable: null}}}});
  expect(result.content[0].text).not.toContain('❌');
  const fresh = createTestElementManagerLookup(root);
  try { expect((await fresh.lookup.managerFor(ElementType.SKILL).load('authored.md')).extensions.custom).toEqual({kept: true, nullable: null}); }
  finally { await fresh.dispose(); }
});

it.each([['foundation', 'primary'], ['coordinator', 'primary'], ['output', 'support']])('source bytes keep ensemble role %s while runtime uses %s', async (legacy, canonical) => {
  const manager = owners.lookup.managerFor(ElementType.ENSEMBLE);
  const raw = `---\n${yaml.dump({name: 'Role contract', description: 'Legacy normalization',
    elements: [{element_name: 'member', element_type: 'skill', role: legacy}], extensions: {custom: 'kept'}})}---\nBody\n`;
  await manager.writeDefinitionContent(raw, {kind: 'create', path: 'role-contract.md'});
  const data = SecureYamlParser.safeMatter(await readFile(path.join(root, 'ensembles', 'role-contract.md'), 'utf8')).data as any;
  expect(data.elements[0].role).toBe(legacy);
  expect((await manager.load('role-contract.md')).metadata.elements?.[0].role).toBe(canonical);
  expect(await readFile(path.join(root, 'ensembles', 'role-contract.md'), 'utf8')).toBe(raw);
  expect(data.extensions).toEqual({custom: 'kept'});
});

it.each([false, true])('awaits ensemble display-name resolution with text and authored edits (nested=%s)', async nested => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const personas = owners.lookup.managerFor(ElementType.PERSONA);
  for (const [name, filename] of [['Code Reviewer', 'code-reviewer.md'], ['Report Writer', 'report-writer.md']]) {
    const persona = await personas.importElement(document(ElementType.PERSONA).replace('Authored', name));
    await personas.save(persona, filename);
  }
  const manager = owners.lookup.managerFor(ElementType.ENSEMBLE) as any;
  const ensemble = await manager.importElement(document(ElementType.ENSEMBLE, {custom: 'before'}));
  await manager.save(ensemble, 'authored.md');
  const members = [{element_name: 'Code Reviewer', element_type: 'persona', role: 'primary'},
    {element_name: 'Report Writer', element_type: 'persona', role: 'support', dependencies: ['Code Reviewer']}];
  const context = {...editContext(), personaManager: personas, ensembleManager: manager};
  const result = await editElement(context, {name: ensemble.metadata.name, type: ElementType.ENSEMBLE,
    input: {...(nested ? {metadata: {elements: members}} : {elements: members}),
      instructions: 'Updated instructions', content: 'Updated body', extensions: {custom: 'after'}}});
  expect(result.content[0].text).toContain('✅');
  const data = SecureYamlParser.safeMatter(await readFile(path.join(root, 'ensembles', 'authored.md'), 'utf8'));
  expect((data.data as any).elements.map((member: any) => member.element_name)).toEqual(['code-reviewer', 'report-writer']);
  expect((data.data as any).elements[1].dependencies).toEqual(['code-reviewer']);
  expect(data.data.extensions).toEqual({custom: 'after'});
  expect(data.data.instructions).toBe('Updated instructions');
  expect(data.content.trim()).toBe('Updated body');
});

const exportCases = Object.values(ElementType).flatMap(type =>
  (['json', 'yaml', 'markdown'] as const).flatMap(format =>
    [undefined, {}, collision(type)].map(extensions => ({type, format, extensions}))));
it.each(exportCases)('$type $format export round trips declared extensions=$extensions', async ({type, format, extensions}) => {
  const manager = owners.lookup.managerFor(type);
  const element = await manager.importElement(document(type, extensions));
  element.extensions.lateRuntime = 'must not export';
  const exported = await manager.exportElement(element, format);
  const actualFormat = exported.startsWith('---') ? 'markdown' : exported.startsWith('{') ? 'json' : 'yaml';
  const data = actualFormat === 'markdown' ? SecureYamlParser.safeMatter(exported).data
    : actualFormat === 'json' ? JSON.parse(exported) : yaml.load(exported) as any;
  expect(data.extensions ?? data.metadata?.extensions).toEqual(extensions);
  if (data.metadata) expect(data.metadata.extensions).toEqual(extensions);
  expect(exported).not.toContain('must not export');
  if (actualFormat === 'json' && [ElementType.AGENT, ElementType.ENSEMBLE, ElementType.TEMPLATE].includes(type)) {
    expect(data.instructions).toBe(element.instructions);
    expect(data.content).toBe(element.content);
  }
  if (type === ElementType.MEMORY) {
    expect(data).not.toHaveProperty('content');
    expect(data).not.toHaveProperty('instructions');
    for (const key of ['storageBackend', 'retentionDays', 'privacyLevel', 'searchable', 'maxEntries', 'encryptionEnabled']) {
      expect(data.metadata[key]).toEqual((element.metadata as any)[key]);
    }
  }
  if (type === ElementType.ENSEMBLE && actualFormat === 'json') {
    expect(data.metadata.elements).toEqual((element.metadata as any).elements);
    expect(data).not.toHaveProperty('elementCount');
    expect(data).not.toHaveProperty('lastActivation');
    if (extensions === undefined) {
      expect(data).not.toHaveProperty('extensions');
      expect(data.metadata).not.toHaveProperty('elementCount');
      expect(data.metadata).not.toHaveProperty('lastActivation');
    }
    expect(data.metadata.activationStrategy).toEqual((element.metadata as any).activationStrategy);
    expect(data.metadata.conflictResolution).toEqual((element.metadata as any).conflictResolution);
  }
  // Beta's skill parameters, template content, and ensemble metadata envelopes
  // cannot round trip verbatim. Normalize only those parked shapes (#740/#741).
  let importable = exported;
  if (type === ElementType.SKILL && actualFormat === 'json') {
    importable = JSON.stringify({...data, parameters: Object.values(data.parameters)});
  } else if (type === ElementType.ENSEMBLE && actualFormat === 'json') {
    importable = JSON.stringify({...data, ...data.metadata});
  } else if (type === ElementType.TEMPLATE && actualFormat === 'yaml') {
    importable = `---\n${yaml.dump(data)}---\n${data.content}`;
  }
  const imported = await manager.importElement(importable, actualFormat);
  expect((imported as any).persistedExtensionFields()).toEqual(extensions === undefined ? {} : {extensions});
});


it.each(['json-import', 'manager-create'])('agent %s JSON export retains actual instructions and reference content', async source => {
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const extensions = {instructions: 'Authored shadow'};
  let agent;
  if (source === 'json-import') {
    agent = await manager.importElement(JSON.stringify({metadata: {name: 'directive', description: 'Export fixture'},
      instructions: 'Keep actual directive', content: 'Actual reference', extensions}), 'json');
  } else {
    const result = await manager.create('directive', 'Export fixture', 'Keep actual directive', {content: 'Actual reference'});
    expect(result.success).toBe(true);
    agent = await manager.findByName('directive');
    agent.importDefinitionExtensions(extensions);
  }
  expect(agent.instructions).toBe('Keep actual directive');
  expect(agent.content).toBe('Actual reference');
  const data = JSON.parse(await manager.exportElement(agent, 'json'));
  expect(data.instructions).toBe('Keep actual directive');
  expect(data.content).toBe('Actual reference');
  expect(data.extensions).toEqual(extensions);
  const imported = await manager.importElement(JSON.stringify(data), 'json');
  expect(imported.instructions).toBe(agent.instructions);
  expect(imported.content).toBe(agent.content);
});

it('agent JSON export retains updated rule configuration outside authored collisions', async () => {
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const agent = await manager.importElement(document(ElementType.AGENT, {ruleEngineConfig: {authored: true}}));
  const config = agent.getRuleEngineConfig();
  agent.updateRuleEngineConfig({...config, programmatic: {...config.programmatic, quickWinHours: 17}});
  const data = JSON.parse(await manager.exportElement(agent, 'json'));
  expect(data.metadata.ruleEngineConfig.programmatic.quickWinHours).toBe(17);
  expect(data.extensions.ruleEngineConfig).toEqual({authored: true});
  expect((await manager.importElement(JSON.stringify(data), 'json')).getRuleEngineConfig().programmatic.quickWinHours).toBe(17);
});

it.each(['json', 'yaml'] as const)('populated legacy memory %s export never renders display content', async format => {
  const manager = owners.lookup.managerFor(ElementType.MEMORY) as any;
  const memory = await manager.importElement(JSON.stringify({metadata: {name: 'Legacy', description: 'Fixture'},
    entries: [{id: 'legacy-entry', content: 'Retain legacy bytes', timestamp: 'not-a-date', tags: [], metadata: {}}]}), 'json');
  const entries = JSON.parse(memory.serialize()).entries;
  expect(entries).toHaveLength(1);
  const render = jest.spyOn(memory, 'content', 'get');
  const exported = await manager.exportElement(memory, format);
  const data = format === 'json' ? JSON.parse(exported) : yaml.load(exported) as any;
  expect(data.entries).toEqual(entries);
  expect(data).not.toHaveProperty('content');
  expect(data).not.toHaveProperty('instructions');
  expect(render).not.toHaveBeenCalled();
});
it('agent JSON export does not pin unauthored rule defaults', async () => {
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const agent = await manager.importElement(document(ElementType.AGENT));
  expect(JSON.parse(await manager.exportElement(agent, 'json')).metadata).not.toHaveProperty('ruleEngineConfig');
});

it.each([ElementType.ENSEMBLE, ElementType.TEMPLATE])('%s JSON omits absent additive text fields', async type => {
  const manager = owners.lookup.managerFor(type);
  const element = await manager.importElement(document(type));
  element.instructions = '';
  element.content = '';
  const data = JSON.parse(await manager.exportElement(element, 'json'));
  expect(data).not.toHaveProperty('instructions');
  if (type === ElementType.ENSEMBLE) expect(data).not.toHaveProperty('content');
  else expect(data.content).toBe(''); // Template beta JSON explicitly carried content.
});


it.each([undefined, {}, {custom: 'kept', instructions: 'Authored shadow'}])('agent instruction-only edit preserves authored extensions=%j', async extensions => {
  const {editElement} = await import('../../../src/handlers/element-crud/editElement.js');
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const agent = await manager.importElement(document(ElementType.AGENT, extensions));
  await manager.save(agent, 'authored.md');
  const result = await editElement(editContext(), {name: agent.metadata.name, type: ElementType.AGENT,
    input: {instructions: 'Updated root instructions'}});
  expect(result.content[0].text).not.toContain('❌');
  const bytes = await readFile(path.join(root, 'agents', 'authored.md'), 'utf8');
  const data = SecureYamlParser.safeMatter(bytes).data;
  expect(data.instructions).toBe('Updated root instructions');
  expect(data.extensions).toEqual(extensions);
  const loaded = await manager.load('authored.md');
  expect(loaded.instructions).toBe('Updated root instructions');
  expect(loaded.extensions.instructions).toBe('Updated root instructions');
});
