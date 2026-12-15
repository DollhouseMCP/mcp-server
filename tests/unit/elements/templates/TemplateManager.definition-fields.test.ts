import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { createTestElementManagerLookup } from '../../../helpers/elementManagerLookup.js';
import { ElementType } from '../../../../src/portfolio/types.js';
import { SecureYamlParser } from '../../../../src/security/secureYamlParser.js';

let directory: string;
let owners: ReturnType<typeof createTestElementManagerLookup>;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'template-fields-'));
  await mkdir(path.join(directory, ElementType.TEMPLATE));
  owners = createTestElementManagerLookup(directory);
});
afterEach(async () => { await owners.dispose(); await rm(directory, {recursive: true, force: true}); });
const formats = ['json', 'yaml', 'markdown'] as const;
function definition(format: typeof formats[number], instructions: unknown, created: unknown): string {
  const metadata = {name: 'Typed Template', description: 'Definition fixture', instructions, created};
  return format === 'json' ? JSON.stringify({metadata, instructions, content: 'Reference body'})
    : `---\n${yaml.dump(metadata, {noRefs: true})}---\nReference body`;
}

describe.each(formats)('%s template import field types', format => {
  it.each([5, {unexpected: true}])('ignores non-string instructions/created %p', async value => {
    const manager = owners.lookup.managerFor(ElementType.TEMPLATE);
    const template = await manager.importElement(definition(format, value, value), format);
    expect(template.instructions).toBe('');
    expect(typeof template.metadata.created).toBe('string');
    expect(template.metadata.created).not.toEqual(value);
  });

  it('preserves authored string instructions and created', async () => {
    const manager = owners.lookup.managerFor(ElementType.TEMPLATE);
    const template = await manager.importElement(definition(format, 'Render a concise report.', '2020-02-03'), format);
    expect(template.instructions).toBe('Render a concise report.');
    expect(template.metadata.created).toBe('2020-02-03');
    const output = JSON.parse(await manager.exportElement(template, 'json'));
    const roundtrip = await manager.importElement(JSON.stringify(output), 'json');
    expect(roundtrip.instructions).toBe(template.instructions);
    expect(roundtrip.metadata.created).toBe(template.metadata.created);
  });
});

it.each(['markdown', 'yaml'] as const)('%s export preserves declared nulls like ordinary save', async format => {
  const manager = owners.lookup.managerFor(ElementType.TEMPLATE);
  const template = await manager.importElement(definition('json', 'Render the report.', '2020-02-03'), 'json');
  const extensions = {optional: null, values: [null, 2], nested: {x: null}};
  template.importDefinitionExtensions(extensions);
  await manager.save(template, 'typed-template.md');
  const saved = SecureYamlParser.safeMatter(await readFile(path.join(directory, ElementType.TEMPLATE, 'typed-template.md'), 'utf8'));
  const exported = await manager.exportElement(template, format);
  const data = format === 'markdown' ? SecureYamlParser.safeMatter(exported).data : yaml.load(exported, {schema: yaml.JSON_SCHEMA}) as any;
  expect((format === 'markdown' ? data : data.metadata).extensions).toEqual(extensions);
  expect((format === 'markdown' ? data : data.metadata).extensions).toEqual(saved.data.extensions);
  if (format === 'markdown') {
    const imported = await manager.importElement(exported, format);
    expect(imported.definitionExportData().metadata.extensions).toEqual(extensions);
  }
  // YAML export keeps nulls already; its separate content-envelope importer behavior is unchanged.
});

it.each(['markdown', 'yaml'] as const)('%s export preserves instructions and omits cleared instructions', async format => {
  const manager = owners.lookup.managerFor(ElementType.TEMPLATE);
  const template = await manager.importElement(definition('json', 'Render a concise report.', '2020-02-03'), 'json');
  const exported = await manager.exportElement(template, format);
  const data = format === 'markdown' ? SecureYamlParser.safeMatter(exported).data : yaml.load(exported, {schema: yaml.JSON_SCHEMA}) as any;
  expect(data.instructions).toBe('Render a concise report.');
  if (format === 'markdown') {
    expect((await manager.importElement(exported, format)).instructions).toBe('Render a concise report.');
  } else {
    // YAML envelope import is unchanged.
    expect(data.metadata).toEqual(JSON.parse(JSON.stringify(template.definitionExportData().metadata)));
    expect(data.content).toBe(template.content);
  }
  template.instructions = '';
  const cleared = await manager.exportElement(template, format);
  const clearedData = format === 'markdown' ? SecureYamlParser.safeMatter(cleared).data : yaml.load(cleared, {schema: yaml.JSON_SCHEMA}) as any;
  expect(clearedData).not.toHaveProperty('instructions');
  if (format === 'yaml') expect(clearedData.metadata).toEqual(data.metadata);
});

it.each([
  {root: undefined, metadata: 'X', expected: 'X'},
  {root: 'R', metadata: 'X', expected: 'R'},
  {root: '', metadata: 'X', expected: 'X'},
  {root: undefined, metadata: 5, expected: ''},
  {root: undefined, metadata: {unexpected: true}, expected: ''},
])('create checks supplied instructions $root / $metadata', async ({root, metadata, expected}) => {
  const manager = owners.lookup.managerFor(ElementType.TEMPLATE);
  if (metadata !== undefined && typeof metadata !== 'string') {
    await expect(manager.create({name: 'Created Template', description: 'Create fixture', content: 'Reference body',
      instructions: root, metadata: {instructions: metadata as any}})).rejects.toThrow('Content must be a string');
    expect(await manager.findForUpdate('Created Template')).toBeUndefined();
    return;
  }
  const template = await manager.create({name: 'Created Template', description: 'Create fixture', content: 'Reference body',
    instructions: root, metadata: {instructions: metadata as any}});
  expect(template.instructions).toBe(expected);
  expect(template.metadata.instructions).toBeUndefined();
  const saved = SecureYamlParser.safeMatter(await readFile(path.join(directory, ElementType.TEMPLATE, 'created-template.md'), 'utf8'));
  if (expected) expect(saved.data.instructions).toBe(expected);
  else expect(saved.data).not.toHaveProperty('instructions');
  manager.clearCache();
  const reloaded = await manager.load('created-template.md');
  expect(reloaded.instructions).toBe(expected);
  expect(reloaded.metadata.instructions).toBeUndefined();
});
