import type { MemoryManager } from '../../src/elements/memories/MemoryManager.js';

/** Deterministic input for the golden output captured from beta 81812845's serializer. */
export async function betaMemoryFixture(manager: MemoryManager, stored: boolean) {
  const memory = await manager.create({name: 'Beta Fixture', description: 'Beta compatibility', retentionDays: 36500});
  memory.id = 'beta-fixture';
  memory.metadata = {name: 'Beta Fixture', description: 'Beta compatibility', author: 'fixture',
    version: '1.0.0', created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z',
    retentionDays: 36500, tags: []} as typeof memory.metadata;
  if (stored) {
    memory.importDefinitionExtensions({...memory.extensions, compatibility: {kept: true}});
    const entry = await memory.addEntry('Stored entry', ['fixture']);
    entry.id = 'fixture-entry';
  }
  return memory;
}
