import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { createTestElementManagerLookup } from '../../helpers/elementManagerLookup.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';

let directory: string;
let owners: ReturnType<typeof createTestElementManagerLookup>;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'definition-contract-'));
  await Promise.all(Object.values(ElementType).map(type => mkdir(path.join(directory, type))));
  owners = createTestElementManagerLookup(directory);
});
afterEach(async () => { jest.restoreAllMocks(); await owners.dispose(); await rm(directory, { recursive: true, force: true }); });
const definition = (name: string) => `---\nname: ${name}\ndescription: Contract fixture\nformat_version: v2\ninstructions: Follow the contract\n---\n# ${name}\n\nReference body\n`;

it.each(Object.values(ElementType))('%s preserves source bytes and loaded v2 runtime', async type => {
  const manager = owners.lookup.managerFor(type);
  const seed = type === ElementType.MEMORY ? 'metadata:\n  name: Roundtrip\n  description: Contract fixture\nentries: []\n'
    : definition('Roundtrip');
  const specimen = await manager.importElement(seed);
  specimen.instructions = 'Preserve this instruction';
  specimen.metadata.created = '2020-01-01T00:00:00.000Z';
  if (type === ElementType.MEMORY) await (specimen as any).addEntry('Reference body');
  else specimen.content = '# Roundtrip\n\nReference body';
  if (type === ElementType.AGENT) specimen.extensions.instructions = specimen.instructions;
  const serialized = await (manager as any).serializeElement(specimen);
  const parsed = type === ElementType.MEMORY ? { data: yaml.load(serialized) as any, content: '' }
    : SecureYamlParser.safeMatter(serialized);
  parsed.data.extensions = { roundtripProbe: { enabled: true, values: ['a', 2, null], optional: null } };
  // This is every field emitted by the type serializer, plus root extensions.
  const input = type === ElementType.MEMORY ? yaml.dump(parsed.data)
    : `---\n${yaml.dump(parsed.data)}---\n${parsed.content}`;

  const filename = type === ElementType.MEMORY ? 'roundtrip.yaml' : 'roundtrip.md';
  const imported = await manager.importElement(input);
  expect(imported.extensions.roundtripProbe).toEqual(parsed.data.extensions.roundtripProbe);
  const comparisonRoot = path.join(directory, 'canonical-comparison');
  await mkdir(path.join(comparisonRoot, type), {recursive: true});
  await writeFile(path.join(comparisonRoot, type, filename), input);
  const comparison = createTestElementManagerLookup(comparisonRoot);
  try {
    const diskManager = comparison.lookup.managerFor(type);
    const loaded = await diskManager.load(filename);
    await diskManager.save(loaded, filename);
    const written = await manager.writeDefinitionContent(input, { kind: 'create', path: filename });
    expect(written.instructions).toBe(loaded.instructions);
    expect(written.content).toBe(loaded.content);
  } finally { await comparison.dispose(); }
  const expected = type === ElementType.MEMORY ? {data: yaml.load(input) as any, content: ''}
    : SecureYamlParser.safeMatter(input);
  const saved = await readFile(path.join(directory, type, filename), 'utf8');
  expect(saved).toBe(input);
  const actual = type === ElementType.MEMORY ? { data: yaml.load(saved) as any, content: '' }
    : SecureYamlParser.safeMatter(saved);
  // Save timestamps and generated IDs are not imported definition content.
  for (const data of [expected.data, actual.data]) {
    delete data.unique_id; delete data.modified;
    if (data.metadata) { delete data.metadata.unique_id; delete data.metadata.modified; }
  }
  expect(actual.data).toEqual(expected.data);
  expect(actual.content.trim()).toBe(expected.content.trim());
});

it.each([['one.md', 'two.md'], ['two.md', 'one.md']])('claims the name once for concurrent %s / %s creates', async (first, second) => {
  const manager = owners.lookup.managerFor(ElementType.PERSONA);
  const publisher = (manager as any)._persister;
  const original = publisher.saveAndCache.bind(publisher);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  jest.spyOn(publisher, 'saveAndCache').mockImplementationOnce(async (...args) => { entered(); await held; return original(...args); });
  const one = manager.writeDefinitionContent(definition('Same'), { kind: 'create', path: first });
  await started;
  const two = manager.writeDefinitionContent(definition('Same'), { kind: 'create', path: second });
  // Let the second availability read run while the first is held before publication.
  await new Promise(resolve => setTimeout(resolve, 40));
  release();
  const result = await Promise.allSettled([one, two]);
  expect(result.map(item => item.status)).toEqual(['fulfilled', 'rejected']);
  expect(result[1]).toMatchObject({ reason: { code: 'EEXIST', message: expect.stringContaining('Same') } });
  expect((await readdir(path.join(directory, ElementType.PERSONA))).filter(file => file.endsWith('.md'))).toEqual([first]);
});

it.each(['definition', 'ordinary'] as const)('shares the agent name claim with %s create first', async firstCaller => {
  const manager = owners.lookup.managerFor(ElementType.AGENT);
  const publisher = (manager as any)._persister;
  const original = publisher.saveAndCache.bind(publisher);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  jest.spyOn(publisher, 'saveAndCache').mockImplementationOnce(async (...args) => { entered(); await held; return original(...args); });
  const create = (caller: 'definition' | 'ordinary') => caller === 'definition'
    ? manager.writeDefinitionContent(definition('Same'), { kind: 'create', path: 'alternate.md' })
    : (manager as any).create('same', 'Contract fixture', 'Follow the contract');
  const first = create(firstCaller);
  await started;
  const second = create(firstCaller === 'definition' ? 'ordinary' : 'definition');
  await new Promise(resolve => setTimeout(resolve, 40));
  release();
  const results = await Promise.allSettled([first, second]);
  expect(results[0].status).toBe('fulfilled');
  if (firstCaller === 'definition') {
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { success: false, message: expect.stringContaining('Same') } });
  } else {
    expect(results[0]).toMatchObject({ value: { success: true } });
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'EEXIST', occupantName: 'same' } });
  }
  expect((await readdir(path.join(directory, ElementType.AGENT))).filter(file => file.endsWith('.md')))
    .toEqual([firstCaller === 'definition' ? 'alternate.md' : 'same.md']);
});

it.each(Object.values(ElementType).filter(type => type !== ElementType.MEMORY))('%s does not persist unauthored runtime extensions', async type => {
  const manager = owners.lookup.managerFor(type);
  const seed = type === ElementType.MEMORY ? 'metadata:\n  name: Clean\n  description: Contract fixture\nentries: []\n' : definition('Clean');
  const element = await manager.importElement(seed);
  const filename = type === ElementType.MEMORY ? 'clean.yaml' : 'clean.md';
  await manager.save(element, filename);
  const bytes = await readFile(path.join(directory, type, filename), 'utf8');
  const data = type === ElementType.MEMORY ? yaml.load(bytes) as any : SecureYamlParser.safeMatter(bytes).data;
  expect(data).not.toHaveProperty('extensions');
  expect(data.metadata ?? {}).not.toHaveProperty('extensions');
});

it('keeps root agent instructions authoritative over legacy extension instructions', async () => {
  const manager = owners.lookup.managerFor(ElementType.AGENT);
  const source = definition('Edited').replace('---\n#', 'extensions:\n  instructions: stale\n  authored: kept\n---\n#');
  const element = await manager.importElement(source);
  expect(element.instructions).toBe('Follow the contract');
  expect(element.extensions.instructions).toBe(element.instructions);
  const serialized = await (manager as any).serializeElement(element);
  expect(SecureYamlParser.safeMatter(serialized).data.extensions).toEqual({instructions: 'stale', authored: 'kept'});
});

it.each([['FooBar', 'foobar'], ['foobar', 'FooBar'], ['My Skill', 'my-skill'], ['my-skill', 'My Skill']])(
  'reserves both selector keys for %s then %s', async (first, second) => {
  const manager = owners.lookup.managerFor(ElementType.PERSONA);
  const publisher = (manager as any)._persister;
  const save = publisher.saveAndCache.bind(publisher);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  jest.spyOn(publisher, 'saveAndCache').mockImplementationOnce(async (...args) => { entered(); await held; return save(...args); });
  const one = manager.writeDefinitionContent(definition(first), {kind: 'create', path: 'one.md'});
  await started;
  const two = manager.writeDefinitionContent(definition(second), {kind: 'create', path: 'two.md'});
  await new Promise(resolve => setTimeout(resolve, 40));
  release();
  const results = await Promise.allSettled([one, two]);
  expect(results[0].status).toBe('fulfilled');
  expect(results[1]).toMatchObject({status: 'rejected', reason: {code: 'EEXIST', occupantName: first}});
});

it('does not persist ensemble activation fields or overwrite computed counts', async () => {
  const manager = owners.lookup.managerFor(ElementType.ENSEMBLE);
  const source = definition('Stable').replace('---\n#', 'activationStrategy: lazy\nextensions:\n  elementCount: 99\n  lastActivation: stale\n  authored: kept\n---\n#');
  const element = await manager.importElement(source);
  expect(element.extensions.elementCount).toBe(0);
  const now = new Date('2026-01-01T00:00:00Z');
  jest.useFakeTimers({now, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout']});
  try {
    await manager.save(element, 'stable.md');
    const before = await readFile(path.join(directory, ElementType.ENSEMBLE, 'stable.md'), 'utf8');
    await (element as any).runActivation(async () => {});
    expect(element.extensions.lastActivation).not.toBe('stale');
    await manager.save(element, 'stable.md');
    expect(await readFile(path.join(directory, ElementType.ENSEMBLE, 'stable.md'), 'utf8')).toBe(before);
  } finally { jest.useRealTimers(); }
});

it.each(Object.values(ElementType))('%s retains authored extensions through a fresh manager load and save', async type => {
  const manager = owners.lookup.managerFor(type);
  const source = type === ElementType.MEMORY
    ? 'metadata:\n  name: Authored\n  description: Fixture\nentries: []\nextensions:\n  authored: {value: null}\n'
    : definition('Authored').replace('---\n#', 'extensions:\n  authored: {value: null}\n---\n#');
  const filename = type === ElementType.MEMORY ? 'authored.yaml' : 'authored.md';
  await manager.writeDefinitionContent(source, {kind: 'create', path: filename});
  const fresh = createTestElementManagerLookup(directory);
  try {
    const next = fresh.lookup.managerFor(type);
    const loaded = await next.findByName('Authored');
    expect(loaded).toBeDefined();
    await next.save(loaded!, filename);
    const bytes = await readFile(path.join(directory, type, filename), 'utf8');
    const data = type === ElementType.MEMORY ? yaml.load(bytes) as any : SecureYamlParser.safeMatter(bytes).data;
    expect(data.extensions).toEqual({authored: {value: null}});
  } finally { await fresh.dispose(); }
});


it.each([
  ['system_prompt', 'Keep the prompt', {systemPrompt: 'Keep the prompt'}],
  ['goals', 'Keep the goal', {goal: 'Keep the goal'}],
  ['maxAutonomousSteps', 7, {autonomy: {maxAutonomousSteps: 7}}],
  ['max_autonomous_steps', 7, {autonomy: {maxAutonomousSteps: 7}}],
  ['maxSteps', 7, {autonomy: {maxAutonomousSteps: 7}}],
  ['riskTolerance', 'conservative', {autonomy: {riskTolerance: 'conservative'}}],
  ['risk_tolerance', 'conservative', {autonomy: {riskTolerance: 'conservative'}}],
])('download preserves legacy agent %s bytes and normalizes runtime', async (key, value, expected) => {
  const content = `---\n${yaml.dump({name: 'Legacy', description: 'Legacy download', [key as string]: value,
    extensions: {custom: 'kept'}})}---\nInstructions\n`;
  const comparisonRoot = path.join(directory, 'comparison');
  await mkdir(path.join(comparisonRoot, 'agents'), {recursive: true});
  await writeFile(path.join(comparisonRoot, 'agents', 'original.md'), content);
  const comparison = createTestElementManagerLookup(comparisonRoot);
  const original = await comparison.lookup.managerFor(ElementType.AGENT).load('original.md');
  await comparison.dispose();
  const handler = new PortfolioPullHandler({portfolioManager: {}, githubIndexer: {}, indexManager: {},
    managerLookup: owners.lookup, downloader: {downloadFromGitHub: async () => ({content})},
  } as any);
  await (handler as any).downloadAndSaveElement({type: ElementType.AGENT, name: 'Legacy',
    path: 'agents/legacy.md', action: 'add'}, 'owner', 'repo', 'test-token');
  const saved = SecureYamlParser.safeMatter(await readFile(path.join(directory, 'agents', 'legacy.md'), 'utf8')).data;
  expect(saved[key as string]).toEqual(value);
  expect(await readFile(path.join(directory, 'agents', 'legacy.md'), 'utf8')).toBe(content);
  expect(saved.extensions).toEqual({custom: 'kept'});
  const loaded = await owners.lookup.managerFor(ElementType.AGENT).load('legacy.md');
  expect(loaded.metadata).toMatchObject(expected as object);
  for (const field of Object.keys(expected as object)) {
    expect((loaded.metadata as any)[field]).toEqual((original.metadata as any)[field]);
  }
});

it.each([ElementType.SKILL, ElementType.TEMPLATE])(
  '%s definition writes retain empty instructions and reference content', async type => {
    const manager = owners.lookup.managerFor(type);
    const source = definition('Empty').replace('instructions: Follow the contract', 'instructions: ""');
    const element = await manager.writeDefinitionContent(source, {kind: 'create', path: 'empty.md'});
    expect(element.instructions).toBe('');
    expect(element.content.trim()).toBe('# Empty\n\nReference body');
    const saved = SecureYamlParser.safeMatter(await readFile(path.join(directory, type, 'empty.md'), 'utf8'));
    expect(saved.content.trim()).toBe('# Empty\n\nReference body');
  });

it.each([undefined, 'definition-only.md'])('definition hydration reads but never writes or serializes agent state (path=%s)', async reference => {
  const manager = owners.lookup.managerFor(ElementType.AGENT) as any;
  const seed = await manager.importElement(definition('Definition only'));
  const state = seed.getState();
  const load = jest.spyOn(manager.stateStore, 'load').mockResolvedValue(state);
  const save = jest.spyOn(manager.stateStore, 'save');
  await manager.writeDefinitionContent(definition('Definition only'), {kind: 'create', path: reference});
  expect(load).toHaveBeenCalledWith(expect.objectContaining({name: 'definition-only'}));
  expect(save).not.toHaveBeenCalled();
  const data = SecureYamlParser.safeMatter(await readFile(path.join(directory, 'agents', 'definition-only.md'), 'utf8')).data;
  expect(data).not.toHaveProperty('state');
});

it.each(Object.values(ElementType))('%s source publication matches disk load runtime without serializing', async type => {
  const source = type === ElementType.MEMORY
    ? yaml.dump({metadata: {name: 'Parity', description: 'Parity fixture'}, entries: [], extensions: {custom: 'kept'}})
    : definition('Parity').replace('---\n#', 'created: "2020-01-01"\nextensions: {custom: kept}\n---\n#');
  const extension = type === ElementType.MEMORY ? '.yaml' : '.md';
  const diskRoot = await mkdtemp(path.join(os.tmpdir(), 'definition-parity-'));
  const diskOwners = createTestElementManagerLookup(diskRoot);
  try {
    await mkdir(path.join(diskRoot, type), {recursive: true});
    await writeFile(path.join(diskRoot, type, 'parity' + extension), source);
    const diskManager = diskOwners.lookup.managerFor(type);
    const diskElement = await diskManager.load('parity' + extension);
    const written = await owners.lookup.managerFor(type).writeDefinitionContent(source, {kind: 'create', path: 'parity' + extension});
    expect(written.instructions).toBe(diskElement.instructions);
    expect(written.content).toBe(diskElement.content);
    expect(await readFile(path.join(directory, type, 'parity' + extension), 'utf8')).toBe(source);
    const parse = (bytes: string) => type === ElementType.MEMORY
      ? {data: yaml.load(bytes) as any, content: ''} : SecureYamlParser.safeMatter(bytes);
    const actual = parse(await readFile(path.join(directory, type, 'parity' + extension), 'utf8'));
    const expected = parse(await readFile(path.join(diskRoot, type, 'parity' + extension), 'utf8'));
    for (const parsed of [actual, expected]) {
      for (const metadata of [parsed.data, parsed.data.metadata].filter(Boolean)) {
        delete metadata.unique_id; delete metadata.modified; delete metadata.created;
      }
    }
    expect(actual.data).toEqual(expected.data);
    expect(actual.content).toEqual(expected.content);
  } finally { await diskOwners.dispose(); await rm(diskRoot, {recursive: true, force: true}); }
});


it.each([ElementType.PERSONA, ElementType.AGENT])('%s empty-instruction runtime matches original disk load', async type => {
  const source = definition('Empty runtime').replace('instructions: Follow the contract', 'instructions: ""');
  const diskRoot = path.join(directory, 'runtime-comparison');
  await mkdir(path.join(diskRoot, type), {recursive: true});
  await writeFile(path.join(diskRoot, type, 'empty.md'), source);
  const diskOwners = createTestElementManagerLookup(diskRoot);
  try {
    const original = await diskOwners.lookup.managerFor(type).load('empty.md');
    const manager = owners.lookup.managerFor(type);
    await manager.writeDefinitionContent(source, {kind: 'create', path: 'empty.md'});
    const reloaded = await manager.load('empty.md');
    expect(reloaded.instructions).toBe(original.instructions);
    expect(reloaded.content).toBe(original.content);
    expect(original.instructions.trim()).toBe('# Empty runtime\n\nReference body');
  } finally { await diskOwners.dispose(); }
});
