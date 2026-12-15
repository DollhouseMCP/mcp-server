import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { canonicalElementName } from '../../../src/storage/ElementNameKeys.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const names = ['  Beta Persona  ', 'Cafe\u0301 Persona', 'Control\u0001 Persona'];
afterAll(closeTestDb);
describe.each(['file', 'database'])('%s source persona identity gate', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let layer: DatabaseStorageLayer | undefined;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    layer = undefined;
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, { override: true });
      layer = new DatabaseStorageLayer(getTestDb(), () => user, ElementType.PERSONA);
    }
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); await cleanupAllTestData(); });

  it('keeps the existing security refusal for literal zero-width YAML', async () => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.PERSONA);
    const source = '---\nname: Zero\u200bWidth Persona\ndescription: Identity gate\n---\nBody';
    expect(() => (manager as any).parseContent(source)).toThrow('Malicious YAML');
    await expect(manager.writeDefinitionContent(source, { kind: 'create', path: 'refused.md' })).rejects.toThrow('Malicious YAML');
    expect(await manager.list()).toEqual([]);
  });

  it('characterizes HEAD ordinary preparation for an escaped zero-width name', async () => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.PERSONA);
    const name = 'Zero\u200bWidth Persona';
    const source = `---\nname: ${JSON.stringify(name).replaceAll('\u200b', '\\u200b')}\ndescription: Identity gate\ninstructions: Follow the contract\n---\nReference body\n`;
    const { element: written } = await manager.writeOrdinaryDefinitionContent(source, { kind: 'create', path: 'ordinary.md' });
    expect(written.metadata.name).toBe(canonicalElementName(name));
    expect((await manager.findByName(canonicalElementName(name)))?.metadata.name).toBe(canonicalElementName(name));
  });

  it('refuses an escaped zero-width runtime name before publication', async () => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.PERSONA);
    const source = '---\nname: "Zero\\u200bWidth Persona"\ndescription: Identity gate\n---\nBody';
    expect((manager as any).parseContent(source).data.name).toBe('Zero\u200bWidth Persona');
    await expect(manager.writeDefinitionContent(source, { kind: 'create', path: 'refused.md' })).rejects.toThrow('malicious YAML');
    expect(await manager.list()).toEqual([]);
    if (layer) expect(await layer.listSummaries()).toEqual([]);
    else await expect(readFile(path.join(env.portfolioDir, ElementType.PERSONA, 'refused.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['absent', 'blank'])('nameless skill (%s) stores its derived identity and replaces the same cold-resolved target', async form => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.SKILL);
    const source = `---\n${form === 'blank' ? 'name: "   "\n' : ''}description: Nameless skill\ninstructions: Follow the contract\n---\nReference body\n`;
    await manager.writeDefinitionContent(source, { kind: 'create', path: 'legacy-skill.md' });
    manager.clearCache();
    expect((await manager.findByName('legacy-skill'))?.metadata.name).toBe('legacy-skill');
    const target = (await manager.findForUpdate('legacy-skill'))!;
    expect(target.content).toContain('name: legacy-skill');
    await manager.writeDefinitionContent(source, { kind: 'replace', target });
    expect((await manager.findForUpdate('legacy-skill'))?.path).toBe(target.path);
    const authored = source.replace('name: "   "\n', '').replace('description:', 'name: legacy-skill\ndescription:');
    await manager.writeDefinitionContent(authored, { kind: 'replace', target: (await manager.findForUpdate('legacy-skill'))! });
    expect((await manager.findForUpdate('legacy-skill'))?.content).toBe(authored);
  });

  it.each(Object.values(ElementType))('%s preserves exact source through create, guarded replace and cold read', async type => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const source = type === ElementType.MEMORY
      ? '# authored comment\nmetadata:\n  name: Matrix\n  description: Source matrix\ninstructions: Keep facts\nentries: []\nextensions: {optional: null}\n'
      : '---\n# authored comment\nname: Matrix\ndescription: Source matrix\ninstructions: Follow the contract\nextensions: {optional: null}\n---\nReference body\n';
    const filename = type === ElementType.MEMORY ? 'matrix.yaml' : 'matrix.md';
    const written = await manager.writeDefinitionContent(source, { kind: 'create', path: filename });
    const target = (await manager.findForUpdate('Matrix'))!;
    expect(target.content).toBe(source);
    if (type === ElementType.AGENT) expect((manager as any).agentStorageIdentities.get(written)).toBe(target.path);
    if (type === ElementType.MEMORY) expect((written as any).getFilePath()).toBe(target.path);
    const replacement = source.replace('authored comment', 'revised comment');
    await manager.writeDefinitionContent(replacement, { kind: 'replace', target });
    manager.clearCache();
    expect((await manager.findForUpdate('Matrix'))?.content).toBe(replacement);
    expect(await manager.readDefinitionContent((await manager.findByName('Matrix'))!)).toBe(replacement);
    const stale = await manager.writeDefinitionContent(source, { kind: 'replace', target }).catch(error => error);
    expect(stale).toMatchObject({ code: 'ECONTENTCONFLICT' });
  });

  it.each(names)('creates, replaces and resolves authored name %j', async name => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(ElementType.PERSONA);
    const source = `---\nname: ${JSON.stringify(name).replaceAll('\u200b', '\\u200b')}\ndescription: Identity gate\ninstructions: Follow the contract\n---\nReference body\n`;
    expect(canonicalElementName(name)).not.toBe(name);
    const created = await manager.writeDefinitionContent(source, { kind: 'create', path: 'identity.md' });
    expect(created.metadata.name).toBe(name);
    const target = await manager.findForUpdate(name);
    expect(target).toBeDefined();
    expect(target!.element.metadata.name).toBe(name);
    if (layer) {
      const rows = await layer.listSummaries();
      expect(rows).toHaveLength(1);
      expect(rows[0].filePath).toBe(target!.path);
      expect(rows[0].name).toBe(canonicalElementName(name));
    }
    await expect(manager.writeDefinitionContent(source, { kind: 'replace', target: target! })).resolves.toMatchObject({ metadata: { name } });
    const again = await manager.findForUpdate(name);
    expect(again?.path).toBe(target!.path);
    expect(again?.content).toBe(source);
    for (const query of [name, canonicalElementName(name)]) {
      expect((await manager.findByName(query))?.metadata.name).toBe(name);
      expect((await manager.findByName(query, { refreshed: true }))?.metadata.name).toBe(name);
    }
    expect((await manager.list()).map(element => element.metadata.name)).toEqual([name]);
  });
});
