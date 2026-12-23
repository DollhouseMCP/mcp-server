import { refusedElementContent } from '../../../src/services/validation/ElementRequestValidationError.js';
import { createIntegrationContainer, type IntegrationContainer } from '../../helpers/integration-container.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import { SEED_MEMORY_FILENAME } from '../../../src/elements/memories/constants.js';
import { refuseMemoryPublication } from '../../helpers/refuseMemoryPublication.js';
import type { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { afterAll, afterEach, it, expect, jest } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { elements, elementTags } from '../../../src/database/schema/elements.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { saveLoadCases } from '../../helpers/saveLoadContent.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

afterEach(cleanupAllTestData);
afterAll(closeTestDb);

async function prepareDatabase({ container }: IntegrationContainer) {
  const user = await ensureTestUser();
  container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
  container.register('UserIdResolver', () => () => user, { override: true });
  return async (type: ElementType, name: string) => {
    const rows = await withUserContext(getTestDb(), user, tx => tx.select({ reference: elements.id, raw: elements.rawContent, revision: elements.storageRevision })
      .from(elements).where(and(eq(elements.userId, user), eq(elements.elementType, type), eq(elements.name, name))));
    expect(rows.length).toBeLessThanOrEqual(1);
    const row = rows[0];
    if (!row) return undefined;
    const tags = await withUserContext(getTestDb(), user, tx => tx.select({tag: elementTags.tag}).from(elementTags)
      .where(eq(elementTags.elementId, row.reference)).orderBy(elementTags.tag));
    return {...row, tags};
  };
}

saveLoadCases(prepareDatabase, async (id, rawContent) => {
  const user = await ensureTestUser();
  await withUserContext(getTestDb(), user, tx => tx.update(elements).set({rawContent})
    .where(and(eq(elements.userId, user), eq(elements.id, id))));
});

it('preserves a same-name seed row on refusal and upserts the original ID on success', async () => {
  const env = await createIntegrationContainer();
  try {
    const read = await prepareDatabase(env);
    const manager = env.container.resolve<MemoryManager>('MemoryManager');
    const files = env.container.resolve<FileOperationsService>('FileOperationsService');
    const name = SEED_MEMORY_FILENAME.slice(0, -5);
    const raw = `metadata:\n  name: ${name}\n  description: Original\nentries: []\n`;
    await manager.writeDefinitionContent(raw, {kind: 'create', path: SEED_MEMORY_FILENAME});
    const before = await read(ElementType.MEMORY, name);
    expect(before.raw).toBe(raw);
    const remove = jest.spyOn(manager, 'delete');
    const copy = jest.spyOn(files, 'copyFile');
    const readFile = files.readFile.bind(files);
    let replacement = 'name: [';
    jest.spyOn(files, 'readFile').mockImplementation((file, options) =>
      file.includes('seed-elements') ? Promise.resolve(replacement) : readFile(file, options));
    const install = () => { manager.clearCache(); return manager.installSeedMemories(); };
    await install();
    expect(await read(ElementType.MEMORY, name)).toEqual(before);
    replacement = `name: ${name}\nretentionDays: 1000000\n`;
    await install();
    expect(await read(ElementType.MEMORY, name)).toEqual(before);
    replacement = `name: ${name}\ndescription: Updated\nentries: []\n`;
    const check = refuseMemoryPublication(manager, refusedElementContent({path: 'content', reason: 'definition_unreadable', message: 'final refusal'}), text => text.includes('Updated'));
    await install();
    expect(await read(ElementType.MEMORY, name)).toEqual(before);
    expect(check.rejected()).toContain('Updated');
    await install();
    expect(await read(ElementType.MEMORY, name)).toMatchObject({reference: before.reference, raw: expect.stringContaining('Updated')});
    expect(remove).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
  } finally { jest.restoreAllMocks(); await env.dispose(); }
});
