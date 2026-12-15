import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { PortfolioSyncManager } from '../../../src/portfolio/PortfolioSyncManager.js';
import { PortfolioSyncComparer, type SyncAction } from '../../../src/sync/PortfolioSyncComparer.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { ElementInstaller } from '../../../src/collection/ElementInstaller.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { PortfolioElementVersionConflictError } from '../../../src/web-console/stores/IPortfolioElementStore.js';
import type { IStorageLayerFactory } from '../../../src/storage/IStorageLayerFactory.js';
import { MigrationManager } from '../../../src/portfolio/MigrationManager.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const type = ElementType.PERSONA;
const definition = (body: string) => `---\nname: My Persona\ndescription: Test persona\nversion: 1.0.0\n---\n${body}\n`;

describe('Database portfolio download identity', () => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let layer: DatabaseStorageLayer;
  let pull: PortfolioPullHandler;
  let sync: PortfolioSyncManager;
  let download: jest.Mock<() => Promise<{ content: string }>>;

  beforeEach(async () => {
    env = await createIntegrationContainer();
    const user = await ensureTestUser();
    const factory = new DatabaseStorageLayerFactory(getTestDb(), () => user);
    layer = new DatabaseStorageLayer(getTestDb(), () => user, type);
    env.container.replace('StorageLayerFactory', () => factory);
    env.container.register('UserIdResolver', () => () => user, { override: true });
    download = jest.fn(async () => ({ content: definition('remote body') }));
    const entry = { name: 'My Persona', type, path: path.join(type, 'my-persona.md'),
      downloadUrl: 'https://example.test/my-persona.md', version: '2.0.0' };
    const indexer = { getIndex: jest.fn(async () => ({ totalElements: 1, elements: new Map([[type, [entry]]]) })) };
    const shared = {
      portfolioManager: env.portfolioManager,
      portfolioRepoManager: { setToken: jest.fn() },
      tokenManager: { getGitHubTokenAsync: jest.fn(async () => 'test-token') },
      fileOperations: env.container.resolve('FileOperationsService'),
      managerLookup: env.container.resolve('ElementManagerLookup'),
      // Baseline replay must exercise its DB branch, not its filesystem fallback.
      storageLayerFactory: factory,
    };
    pull = new PortfolioPullHandler({ ...shared, githubIndexer: indexer,
      indexManager: env.container.resolve('PortfolioIndexManager'),
      syncComparer: new PortfolioSyncComparer(), downloader: { downloadFromGitHub: download },
    } as unknown as ConstructorParameters<typeof PortfolioPullHandler>[0]);
    sync = new PortfolioSyncManager({ ...shared, indexer,
      configManager: { getConfig: () => ({ sync: { enabled: true, individual: { require_confirmation: true } } }) },
    } as unknown as ConstructorParameters<typeof PortfolioSyncManager>[0]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(definition('remote body')));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await env?.dispose();
    await cleanupAllTestData();
  });
  afterAll(closeTestDb);

  function seed(body: string) {
    return layer.writeContent(type, 'My Persona', definition(body),
      { author: 'test', description: 'Test persona', version: '1.0.0', tags: [] });
  }

  it.each(['pull', 'sync'])('%s replicates source identity on create and replace', async operation => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    let remote = definition('remote body').replace('version:', 'unique_id: first_source_id\nversion:');
    download.mockImplementation(async () => ({content: remote}));
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(remote));
    for (const action of ['add', 'update'] as const) {
      if (action === 'update') remote = remote.replace('first_source_id', 'second_source_id');
      if (operation === 'pull') await pullDownload(action);
      else expect((await sync.handleSyncOperation({operation: 'download', element_name: 'My Persona', element_type: type, force: true})).success).toBe(true);
      const target = (await manager.findForUpdate('My Persona'))!;
      expect(target.content).toBe(remote);
      expect(target.element.id).toBe(action === 'add' ? 'first_source_id' : 'second_source_id');
    }
  });

  it('second unchanged authored download performs no publication', async () => {
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(definition('remote body')));
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const publish = jest.spyOn(manager, 'writeDefinitionContent');
    const request = { operation: 'download' as const, element_name: 'My Persona', element_type: type, force: true };
    expect((await sync.handleSyncOperation(request)).success).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await sync.handleSyncOperation(request)).toMatchObject({ success: true, message: expect.stringContaining('already up to date') });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  function pullDownload(action: 'add' | 'update') {
    const operation: SyncAction = { type, name: 'My Persona', path: path.join(type, 'my-persona.md'), action };
    return (pull as unknown as { downloadAndSaveElement(a: SyncAction, user: string, repo: string): Promise<void> })
      .downloadAndSaveElement(operation, 'test-user', 'test-portfolio');
  }

  it('sync reports a real committed row with failed return hydration as success', async () => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type) as any;
    const hydrate = manager.hydrateDefinitionFromContent.bind(manager);
    jest.spyOn(manager, 'hydrateDefinitionFromContent').mockImplementation(async (...args: any[]) => {
      if (args[2]?.captureReadSnapshot !== false) throw new Error('return hydration failed');
      return hydrate(...args);
    });
    const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'My Persona', element_type: type, force: true });
    expect(result).toMatchObject({ success: true, message: expect.stringMatching(/warning.*committed/i) });
    const rows = await layer.listSummaries();
    expect(rows).toHaveLength(1);
    expect(await layer.readContent(rows[0].filePath)).toBe(definition('remote body'));
  });

  it('the database refuses concurrent exclusive writes of the same authored name', async () => {
    const metadata = { author: 'test', description: 'Test persona', version: '1.0.0', tags: [] };
    const results = await Promise.allSettled(['one', 'two'].map(body =>
      layer.writeContent(type, 'My Persona', definition(body), metadata, { exclusive: true })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'EEXIST' } });
    expect(await layer.listSummaries()).toHaveLength(1);
  });

  it('creates the row under the authored element name, not the remote file stem', async () => {
    await pullDownload('add');
    expect((await layer.listSummaries()).map(row => row.name)).toEqual(['My Persona']);
  });

  it('replaces the matched row without inserting a second row', async () => {
    const id = await seed('local body');
    await pullDownload('update');
    expect(await layer.readContent(id)).toContain('remote body');
    expect((await layer.listSummaries()).map(row => row.filePath)).toEqual([id]);
  });

  it('refuses an add when the name is occupied and retains the existing row', async () => {
    const id = await seed('keep existing');
    await expect(pullDownload('add')).rejects.toMatchObject({ code: 'EEXIST', message: expect.stringContaining('My Persona') });
    expect(await layer.readContent(id)).toContain('keep existing');
  });

  it('deletes the matched database row in mirror mode', async () => {
    const id = await seed('remove existing');
    const actions = new PortfolioSyncComparer().compareElements(new Map(), new Map([[type,
      [{ name: 'My Persona', filePath: id }]]]), 'mirror');
    await (pull as unknown as { deleteLocalElement(a: SyncAction): Promise<void> }).deleteLocalElement(actions.toDelete[0]);
    expect(await layer.listSummaries()).toEqual([]);
  });

  it('refuses a database replacement changed during fetch', async () => {
    const id = await seed('observed body');
    download.mockImplementationOnce(async () => {
      await seed('concurrent writer');
      return { content: definition('remote body') };
    });
    await expect(pullDownload('update')).rejects.toMatchObject({ code: 'ECONTENTCONFLICT' });
    expect(await layer.readContent(id)).toContain('concurrent writer');
  });

  it('sync requests confirmation for an existing database element', async () => {
    const id = await seed('local body');
    const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'My Persona', element_type: type });
    expect(result.data).toMatchObject({ requiresConfirmation: true });
    expect(await layer.readContent(id)).toContain('local body');
  });

  it('forced sync refuses a database replacement changed after observation', async () => {
    const id = await seed('observed body');
    jest.mocked(globalThis.fetch).mockImplementationOnce(async () => {
      await seed('concurrent writer');
      return new Response(definition('remote body'));
    });
    const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'My Persona', element_type: type, force: true });
    expect(result.success).toBe(false);
    expect(await layer.readContent(id)).toContain('concurrent writer');
  });

  it('GitHub installation creates a database row with the authored name', async () => {
    const installer = new ElementInstaller({} as any, {
      portfolioManager: env.portfolioManager,
      managerLookup: env.container.resolve('ElementManagerLookup'),
      fileOperations: env.container.resolve('FileOperationsService'),
      unifiedIndexManager: { search: async () => [{ source: 'github', entry: {
        name: 'My Persona', githubDownloadUrl: 'https://example.test/my-persona.md',
      } }] } as any,
    });
    const result = await installer['installFromGitHub']('my-persona', type);
    expect(result.success).toBe(true);
    expect((await layer.listSummaries()).map(row => row.name)).toEqual(['My Persona']);
  });

  it('migration creates its row under the authored name rather than the legacy file stem', async () => {
    const legacy = env.portfolioManager.getLegacyPersonasDir();
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, 'legacy-stem.md'), definition('legacy body'));
    const lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    const factory = env.container.resolve<IStorageLayerFactory>('StorageLayerFactory');
    const persistence = { managerFor: lookup.managerFor, createForElement: factory.createForElement.bind(factory) };
    const migration = new MigrationManager(env.portfolioManager, env.container.resolve('FileLockManager'),
      env.container.resolve('FileOperationsService'), persistence);
    await migration['migratePersona']('legacy-stem.md');
    expect((await layer.listSummaries()).map(row => row.name)).toEqual(['My Persona']);
  });

  it('console rejects a non-skill row changed during replacement preparation', async () => {
    const id = await seed('local body');
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const originalWrite = manager.writeOrdinaryDefinitionContent.bind(manager);
    jest.spyOn(manager, 'writeOrdinaryDefinitionContent').mockImplementationOnce(async (...args) => {
      await seed('concurrent writer');
      return originalWrite(...args);
    });
    const store = new ManagerBackedPortfolioElementStore({ managers: { personas: manager } as any,
      getCurrentUserId: () => '018f3d47-73ae-7f10-a0de-0742618d4fb1' });
    await expect(store.update({ userId: '018f3d47-73ae-7f10-a0de-0742618d4fb1', type: 'personas', canonicalName: 'my persona',
      content: 'remote body', now: new Date() })).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
    expect(await layer.readContent(id)).toContain('concurrent writer');
  });
  it.each([['pull', 'Bar'], ['sync', 'Bar'], ['github', 'Bar'], ['pull', 'my persona']])('%s refuses a replacement authored as %s', async (caller, incoming) => {
    const id = await seed('unchanged body');
    const original = await layer.readContent(id);
    const remote = definition('remote body').replace('name: My Persona', `name: ${incoming}`);
    download.mockResolvedValue({ content: remote });
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(remote));
    if (caller === 'pull') {
      await expect(pullDownload('update')).rejects.toMatchObject({ code: 'EIDENTITYCHANGE', expectedName: 'My Persona', incomingName: incoming });
    } else if (caller === 'sync') {
      const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'My Persona', element_type: type, force: true });
      expect(result.success).toBe(false);
      expect(result.message).toContain('My Persona');
      expect(result.message).toContain(incoming);
      expect(result.message).toContain('EIDENTITYCHANGE');
    } else {
      const installer = new ElementInstaller({} as any, {
        portfolioManager: env.portfolioManager, managerLookup: env.container.resolve('ElementManagerLookup'),
        fileOperations: env.container.resolve('FileOperationsService'),
        unifiedIndexManager: { search: async () => [{ source: 'github', entry: {
          name: 'My Persona', githubDownloadUrl: 'https://example.test/definition.md',
        } }] } as any,
      });
      const result = await installer['installFromGitHub']('my-persona', type, true);
      expect(result.success).toBe(false);
      expect(result.message).toContain('My Persona');
      expect(result.message).toContain(incoming);
      expect(result.message).toContain('EIDENTITYCHANGE');
    }
    expect(await layer.readContent(id)).toBe(original);
    expect((await layer.listSummaries()).map(row => row.name)).toEqual(['My Persona']);
  });

  it.each(['pull', 'sync', 'github'])('%s replacement permits fresh edits and refuses stale ones', async caller => {
    const id = await seed('local body');
    if (caller === 'pull') await pullDownload('update');
    else if (caller === 'sync') {
      expect((await sync.handleSyncOperation({operation: 'download', element_name: 'My Persona', element_type: type, force: true})).success).toBe(true);
    } else {
      const installer = new ElementInstaller({} as any, {
        portfolioManager: env.portfolioManager, managerLookup: env.container.resolve('ElementManagerLookup'),
        fileOperations: env.container.resolve('FileOperationsService'),
        unifiedIndexManager: {search: async () => [{source: 'github', entry: {
          name: 'My Persona', githubDownloadUrl: 'https://example.test/definition.md',
        }}]} as any,
      });
      expect((await installer['installFromGitHub']('my-persona', type, true)).success).toBe(true);
    }
    expect(await layer.readContent(id)).toContain('remote body');
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const fresh = await manager.findForUpdate('My Persona');
    fresh!.element.instructions = 'following edit';
    await manager.save(fresh!.element, fresh!.path, fresh!.options);
    expect(await layer.readContent(id)).toContain('following edit');
    const stale = await manager.findForUpdate('My Persona');
    await seed('concurrent writer');
    const concurrent = await layer.readContent(id);
    stale!.element.instructions = 'stale edit';
    await expect(manager.save(stale!.element, stale!.path, stale!.options)).rejects.toMatchObject({code: 'ECONTENTCONFLICT'});
    expect(await layer.readContent(id)).toBe(concurrent);
  });

});

// Both storage owners must derive a missing authored name from the remote filename.
it.each(['file', 'database'])('sync hydrates a nameless remote persona on %s storage', async backend => {
  const env = await createIntegrationContainer();
  try {
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
    }
    const entry = {name: 'Legacy Persona', path: 'personas/legacy-file.md', downloadUrl: 'https://example.test/legacy-file.md'};
    const sync = new PortfolioSyncManager({
      portfolioManager: env.portfolioManager,
      portfolioRepoManager: {setToken: jest.fn()},
      tokenManager: {getGitHubTokenAsync: async () => 'token'},
      managerLookup: env.container.resolve('ElementManagerLookup'),
      fileOperations: env.container.resolve('FileOperationsService'),
      indexer: {getIndex: async () => ({totalElements: 1, elements: new Map([[type, [entry]]])})},
      configManager: {getConfig: () => ({sync: {enabled: true, individual: {require_confirmation: true}}})},
    } as unknown as ConstructorParameters<typeof PortfolioSyncManager>[0]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Legacy behavioral instructions.'));
    const result = await sync.handleSyncOperation({operation: 'download', element_name: entry.name, element_type: type});
    expect(result.success).toBe(true);
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const loaded = await manager.findByName('legacy-file');
    expect(loaded?.metadata.name).toBe('legacy-file');
    expect(await manager.readDefinitionContent(loaded!)).toContain('Legacy behavioral instructions.');
  } finally {
    jest.restoreAllMocks();
    await env.dispose();
    await cleanupAllTestData();
  }
});
