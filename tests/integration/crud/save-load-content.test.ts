import { PublicElementDiscovery } from '../../../src/collection/shared-pool/PublicElementDiscovery.js';
import type { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import { ElementMissingError } from '../../../src/elements/base/ElementReadError.js';
import { expect, it } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { DefinitionAdmission } from '../../../src/elements/base/ElementLoader.js';
import { FileSharedPoolWriteStrategy } from '../../../src/collection/shared-pool/SharedPoolInstaller.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { saveLoadCases } from '../../helpers/saveLoadContent.js';

saveLoadCases();

it('uses the actual shared basename before creating any directory', async () => {
  const env = await createIntegrationContainer();
  try {
    const directory = path.join(env.portfolioDir, 'shared');
    const admit = env.container.resolve<DefinitionAdmission>('DefinitionAdmission');
    const strategy = new FileSharedPoolWriteStrategy(directory, admit);
    const request = {name: 'a'.repeat(101), elementType: ElementType.ENSEMBLE, origin: 'deployment_seed' as const,
      sourceUrl: null, sourceVersion: null, content: '---\ndescription: A shared definition\nelements: []\n---\nBody'};
    await expect(strategy.writeElement(request, '')).rejects.toMatchObject({code: 'element_request_invalid'});
    await expect(stat(directory)).rejects.toMatchObject({code: 'ENOENT'});
    const file = await strategy.writeElement({...request, name: 'short'}, '');
    expect(file).toBe('ensembles/short.md');
    expect(await readFile(path.join(directory, file), 'utf8')).toBe(request.content);
  } finally { await env.dispose(); }
});

it('discovers shared markdown memories and reconstructs entries independently of local extensions', async () => {
  const env = await createIntegrationContainer();
  try {
    const directory = path.join(env.portfolioDir, 'shared');
    const discovery = new PublicElementDiscovery(directory, env.container.resolve('FileOperationsService'));
    env.container.register('PublicElementDiscovery', () => discovery, {override: true});
    const strategy = new FileSharedPoolWriteStrategy(directory, env.container.resolve('DefinitionAdmission'));
    const content = 'metadata:\n  name: public-note\nentries:\n  - id: note\n    content: Shared text\n    timestamp: 2026-04-01T00:00:00Z\n';
    const file = await strategy.writeElement({name: 'public-note', elementType: ElementType.MEMORY, origin: 'deployment_seed',
      sourceUrl: null, sourceVersion: null, content}, '');
    expect(file).toBe('memories/public-note.md');
    const manager = env.container.resolve<MemoryManager>('MemoryManager');
    manager.clearCache();
    const report = await manager.listReport({includePublic: true});
    expect(report.items.map(item => item.metadata.name)).toContain('public-note');
    await expect(manager.load('public-note.md')).rejects.toBeInstanceOf(ElementMissingError);
    const [reference] = await discovery.discoverPublicElements(ElementType.MEMORY, new Set());
    const raw = await discovery.readPublicElement(ElementType.MEMORY, reference);
    expect(raw).toBe(content);
    const reconstructed = await manager['hydrateDefinitionFromContent'](raw, path.basename(reference));
    expect(reconstructed.getAllEntries().map(entry => entry.content)).toEqual(['Shared text']);
  } finally { await env.dispose(); }
});
