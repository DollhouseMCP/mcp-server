import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { Template } from '../../../src/elements/templates/Template.js';
import { TemplateManager } from '../../../src/elements/templates/TemplateManager.js';
import { MetadataService } from '../../../src/services/MetadataService.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const created = '2020-02-03T04:05:06.000Z';
const instructions = 'Render the supplied reference as a concise report.';
const body = '# Reference\n\nAuthored template body';
const filename = 'authored-template.md';

afterAll(closeTestDb);
describe.each(['file', 'database'])('%s template authored definition round trip', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let manager: TemplateManager;
  let layer: DatabaseStorageLayer | undefined;
  let serialized: string;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    layer = undefined;
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
      layer = new DatabaseStorageLayer(getTestDb(), () => user, ElementType.TEMPLATE);
    }
    manager = env.container.resolve('TemplateManager');
    const metadata = env.container.resolve<MetadataService>('MetadataService');
    // Stabilize generated IDs/dates only; compare every serialized byte without deleting fields.
    jest.spyOn(Date, 'now').mockReturnValue(1893456000000);
    jest.spyOn(metadata, 'generateDate').mockReturnValue('2030-01-01T00:00:00.000Z');
    const template = new Template({name: 'Authored Template', description: 'Round trip fixture', created}, body, metadata);
    template.instructions = instructions;
    serialized = await (manager as any).serializeElement(template);
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); await cleanupAllTestData(); });

  async function stored(): Promise<string> {
    if (!layer) return readFile(path.join(env.portfolioDir, ElementType.TEMPLATE, filename), 'utf8');
    const rows = await layer.listSummaries();
    expect(rows).toHaveLength(1);
    return layer.readContent(rows[0].filePath);
  }

  function expectRoundTrip(actual: string, expected: string): void {
    // Beta template load+save adds one separator newline before the body (#759).
    // Remove exactly that one newline; every metadata and remaining body byte stays exact.
    const delimiter = actual.indexOf('\n---\n');
    expect(delimiter).toBeGreaterThan(0);
    const bodyStart = delimiter + '\n---\n'.length;
    expect(actual[bodyStart]).toBe('\n');
    expect(actual.slice(0, bodyStart) + actual.slice(bodyStart + 1)).toBe(expected);
  }

  it('preserves exact authored serialized bytes through create and replace', async () => {
    const element = await manager.writeDefinitionContent(serialized, {kind: 'create', path: filename});
    expect(element.instructions).toBe(instructions);
    expect(element.metadata.created).toBe(created);
    expect(await stored()).toBe(serialized);
    const target = await manager.findForUpdate('Authored Template');
    expect(target).toBeDefined();
    const replacement = serialized.replace(instructions, 'Render the revised reference as a detailed report.');
    await manager.writeDefinitionContent(replacement, {kind: 'replace', target: target!});
    expect(await stored()).toBe(replacement);
  });

  it('loads instructions outside metadata and does not restore them after clearing', async () => {
    await manager.writeDefinitionContent(serialized, {kind: 'create', path: filename});
    const reference = layer ? (await layer.listSummaries())[0].filePath : filename;
    const element = await manager.load(reference);
    expect(element.instructions).toBe(instructions);
    expect(element.metadata.instructions).toBeUndefined();
    element.instructions = '';
    await manager.save(element, reference);
    expect(SecureYamlParser.safeMatter(await stored()).data).not.toHaveProperty('instructions');
    manager.clearCache();
    const reloaded = await manager.load(reference);
    expect(reloaded.instructions).toBe('');
    expect(reloaded.metadata.instructions).toBeUndefined();
  });

  it.each([undefined, ''])('retains beta behavior for instructions=%s', async value => {
    const seed = `---\nname: Authored Template\ndescription: Round trip fixture\n${value === undefined ? '' : "instructions: ''\n"}---\n${body}`;
    const element = await manager.writeDefinitionContent(seed, {kind: 'create', path: filename});
    expect(element.instructions).toBe('');
    expect(element.content).toBe(body);
    expect(await stored()).toBe(seed);
    const data = SecureYamlParser.safeMatter(await stored()).data;
    if (value === undefined) expect(data).not.toHaveProperty('instructions');
    else expect(data.instructions).toBe('');
  });

  if (backend === 'file') it('preserves exact authored serialized bytes through plain disk load and save', async () => {
    await writeFile(path.join(env.portfolioDir, ElementType.TEMPLATE, filename), serialized);
    const element = await manager.load(filename);
    expect(element.instructions).toBe(instructions);
    expect(element.metadata.created).toBe(created);
    await manager.save(element, filename);
    expectRoundTrip(await stored(), serialized);
  });
});
