import { PortfolioRepoManager } from '../../../src/portfolio/PortfolioRepoManager.js';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { PortfolioSyncManager } from '../../../src/portfolio/PortfolioSyncManager.js';
import { PortfolioSyncComparer, type SyncAction } from '../../../src/sync/PortfolioSyncComparer.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { ElementInstaller } from '../../../src/collection/ElementInstaller.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { PortfolioElementVersionConflictError } from '../../../src/web-console/stores/IPortfolioElementStore.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import type { IStorageLayerFactory } from '../../../src/storage/IStorageLayerFactory.js';
import { MigrationManager } from '../../../src/portfolio/MigrationManager.js';

const definition = (name: string, body: string) => `---\nname: ${name}\ndescription: Test persona\nversion: 1.0.0\n---\n${body}\n`;

describe('Portfolio download storage identity', () => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let pull: PortfolioPullHandler;
  let sync: PortfolioSyncManager;
  let directory: string;
  const type = ElementType.PERSONA;
  let download: jest.Mock<() => Promise<{ content: string }>>;

  beforeEach(async () => {
    env = await createIntegrationContainer();
    directory = env.portfolioManager.getElementDir(type);
    download = jest.fn(async () => ({ content: definition('Foo', 'remote body') }));
    const entry = { name: 'Foo', type, path: path.join(type, 'foo.md'), downloadUrl: 'https://example.test/foo.md', version: '2.0.0' };
    const indexer = { getIndex: jest.fn(async () => ({ totalElements: 1, elements: new Map([[type, [entry]]]) })) };
    const shared = {
      portfolioManager: env.portfolioManager,
      portfolioRepoManager: {},
      tokenManager: { getUserGitHubToken: jest.fn(async () => 'test-token') },
      fileOperations: env.container.resolve('FileOperationsService'),
      managerLookup: env.container.resolve('ElementManagerLookup'),
    };
    pull = new PortfolioPullHandler({ ...shared, githubIndexer: indexer,
      indexManager: env.container.resolve('PortfolioIndexManager'),
      syncComparer: new PortfolioSyncComparer(), downloader: { downloadFromGitHub: download },
    } as unknown as ConstructorParameters<typeof PortfolioPullHandler>[0]);
    sync = new PortfolioSyncManager({ ...shared, indexer,
      configManager: { getConfig: () => ({ sync: { enabled: true, individual: { require_confirmation: true } } }) },
    } as unknown as ConstructorParameters<typeof PortfolioSyncManager>[0]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(definition('Foo', 'remote body')));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await env?.dispose();
  });

  it('keeps malformed YAML private during individual downloads', async () => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const write = jest.spyOn(manager, 'writeDefinitionContent');
    const request = {operation: 'download' as const, element_name: 'Foo', element_type: type, force: true};
    const remote = '---\nname: [PRIVATE_MARKER\ndescription: demo\n---\nbody';
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(remote));
    const result = await sync.handleSyncOperation(request);
    expect(write).toHaveBeenCalledWith(remote, {kind: 'create', path: 'foo.md'});
    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid definition metadata');
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_MARKER|description: demo|\^/u);
    await expect(readFile(path.join(directory, 'foo.md'))).rejects.toMatchObject({code: 'ENOENT'});
    const valid = definition('Foo', 'remote body');
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(valid));
    expect((await sync.handleSyncOperation(request)).success).toBe(true);
    expect(write).toHaveBeenCalledWith(valid, {kind: 'create', path: 'foo.md'});
    expect(await readFile(path.join(directory, 'foo.md'), 'utf8')).toBe(valid);
  });

  it.each(['pull', 'sync'])('%s replicates source identity on create and replace', async operation => {
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    let remote = definition('Foo', 'remote body').replace('version:', 'unique_id: first_source_id\nversion:');
    download.mockImplementation(async () => ({content: remote}));
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(remote));
    for (const action of ['add', 'update'] as const) {
      if (action === 'update') remote = remote.replace('first_source_id', 'second_source_id');
      if (operation === 'pull') await pullDownload(action);
      else expect((await sync.handleSyncOperation({operation: 'download', element_name: 'Foo', element_type: type, force: true})).success).toBe(true);
      const target = (await manager.findForUpdate('Foo'))!;
      expect(target.content).toBe(remote);
      expect(target.element.id).toBe(action === 'add' ? 'first_source_id' : 'second_source_id');
    }
  });

  it('second unchanged authored download performs no publication', async () => {
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(definition('Foo', 'remote body')));
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const publish = jest.spyOn(manager, 'writeDefinitionContent');
    const request = { operation: 'download' as const, element_name: 'Foo', element_type: type, force: true };
    expect((await sync.handleSyncOperation(request)).success).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await sync.handleSyncOperation(request)).toMatchObject({ success: true, message: expect.stringContaining('already up to date') });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('sync push after pull and a later unchanged push both commit under fresh clocks', async () => {
    const remote = definition('Foo', 'remote body');
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(remote));
    expect((await sync.handleSyncOperation({ operation: 'download', element_name: 'Foo', element_type: type, force: true })).success).toBe(true);
    const repo = new PortfolioRepoManager({} as any);
    let stored = remote;
    const puts: string[] = [];
    jest.spyOn(repo as any, 'requestWithToken').mockImplementation(async (url: unknown, method: unknown, body: any) => {
      if (url === '/user') return { login: 'owner' };
      if (method === 'PUT') {
        stored = Buffer.from(body.content, 'base64').toString('utf8');
        puts.push(stored);
        return { content: { html_url: 'https://example.test/committed' }, commit: { sha: 'next' } };
      }
      return { content: Buffer.from(stored).toString('base64'), sha: 'current' };
    });
    (sync as any).repoManager = repo;
    (sync as any).configManager.getConfig = () => ({ sync: { enabled: true,
      individual: { require_confirmation: false }, privacy: { scan_for_secrets: false } } });
    const request = { operation: 'upload' as const, element_name: 'foo', element_type: type, confirm: true };
    expect((await sync.handleSyncOperation(request)).success).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await sync.handleSyncOperation(request)).success).toBe(true);
    expect(puts).toHaveLength(2);
    expect(puts[0]).not.toBe(remote);
    expect(puts[1]).not.toBe(puts[0]);
  });

  function pullDownload(action: 'add' | 'update') {
    const operation: SyncAction = { type, name: 'Foo', path: path.join(type, 'foo.md'), action };
    return (pull as unknown as { downloadAndSaveElement(a: SyncAction, user: string, repo: string, token: string): Promise<void> })
      .downloadAndSaveElement(operation, 'test-user', 'test-portfolio', 'test-token');
  }

  it('refuses an add whose remote filename holds Bar, naming the occupant', async () => {
    const original = definition('Bar', 'keep Bar');
    await writeFile(path.join(directory, 'foo.md'), original);
    await expect(pullDownload('add')).rejects.toMatchObject({ code: 'EEXIST', message: expect.stringContaining('Bar') });
    expect(await readFile(path.join(directory, 'foo.md'), 'utf8')).toBe(original);
  });

  it('updates the matched alternate filename without creating the remote basename', async () => {
    await writeFile(path.join(directory, 'alternate.md'), definition('Foo', 'local body'));
    await pullDownload('update');
    expect(await readFile(path.join(directory, 'alternate.md'), 'utf8')).toContain('remote body');
    await expect(readFile(path.join(directory, 'foo.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a replacement changed during the remote fetch', async () => {
    const file = path.join(directory, 'foo.md');
    await writeFile(file, definition('Foo', 'observed body'));
    const changed = definition('Foo', 'concurrent writer');
    download.mockImplementationOnce(async () => {
      await writeFile(file, changed);
      return { content: definition('Foo', 'remote body') };
    });
    await expect(pullDownload('update')).rejects.toMatchObject({ code: 'ECONTENTCONFLICT' });
    expect(await readFile(file, 'utf8')).toBe(changed);
  });

  it('mirror deletes the matched file and preserves the occupant of its derived name', async () => {
    await writeFile(path.join(directory, 'alternate.md'), definition('Foo', 'remove Foo'));
    const original = definition('Bar', 'keep Bar');
    await writeFile(path.join(directory, 'foo.md'), original);
    const actions = new PortfolioSyncComparer().compareElements(new Map(), new Map([[type, [
      { name: 'Foo', filePath: 'alternate.md', filename: 'alternate.md' },
    ]]]), 'mirror');
    await (pull as unknown as { deleteLocalElement(a: SyncAction): Promise<void> }).deleteLocalElement(actions.toDelete[0]);
    expect(await readFile(path.join(directory, 'foo.md'), 'utf8')).toBe(original);
    await expect(readFile(path.join(directory, 'alternate.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sync asks to overwrite an element stored under another filename', async () => {
    await writeFile(path.join(directory, 'alternate.md'), definition('Foo', 'local body'));
    const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'Foo', element_type: type });
    expect(result.data).toMatchObject({ requiresConfirmation: true });
    expect(await readFile(path.join(directory, 'alternate.md'), 'utf8')).toContain('local body');
  });

  it('forced sync replaces the alternate filename without a duplicate', async () => {
    await writeFile(path.join(directory, 'alternate.md'), definition('Foo', 'local body'));
    const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'Foo', element_type: type, force: true });
    expect(result.success).toBe(true);
    expect(await readFile(path.join(directory, 'alternate.md'), 'utf8')).toContain('remote body');
    await expect(readFile(path.join(directory, 'Foo.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  function consoleStore() {
    const lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    return new ManagerBackedPortfolioElementStore({ managers: Object.fromEntries(Object.values(ElementType)
      .map(elementType => [elementType, lookup.managerFor(elementType)])) as any, getCurrentUserId: () => '018f3d47-73ae-7f10-a0de-0742618d4fb1' });
  }

  it('console replaces a non-skill at its alternate filename without a duplicate', async () => {
    await writeFile(path.join(directory, 'alternate.md'), definition('Foo', 'local body'));
    await consoleStore().update({ userId: '018f3d47-73ae-7f10-a0de-0742618d4fb1', type: 'personas', canonicalName: 'foo', content: 'remote body', now: new Date() });
    expect(await readFile(path.join(directory, 'alternate.md'), 'utf8')).toContain('remote body');
    await expect(readFile(path.join(directory, 'foo.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('console rejects a non-skill whose snapshot changes during replacement preparation', async () => {
    const file = path.join(directory, 'alternate.md');
    await writeFile(file, definition('Foo', 'local body'));
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const originalWrite = manager.writeOrdinaryDefinitionContent.bind(manager);
    jest.spyOn(manager, 'writeOrdinaryDefinitionContent').mockImplementationOnce(async (...args) => {
      await writeFile(file, definition('Foo', 'concurrent writer'));
      return originalWrite(...args);
    });
    await expect(consoleStore().update({ userId: '018f3d47-73ae-7f10-a0de-0742618d4fb1', type: 'personas', canonicalName: 'foo',
      content: 'remote body', now: new Date() })).rejects.toBeInstanceOf(PortfolioElementVersionConflictError);
    expect(await readFile(file, 'utf8')).toContain('concurrent writer');
  });

  it.each([['collection', 'Bar'], ['github', 'Bar'], ['collection', 'Foo'], ['github', 'Foo']] as const)(
    '%s install refuses a reference occupied by %s', async (source, occupant) => {
    const file = path.join(directory, 'foo.md');
    const original = definition(occupant, 'keep occupant');
    await writeFile(file, original);
    const installer = new ElementInstaller({ fetchFromGitHub: async () => ({ type: 'file',
      content: Buffer.from(definition('Foo', 'remote body')).toString('base64') }) } as any, {
      portfolioManager: env.portfolioManager,
      managerLookup: env.container.resolve('ElementManagerLookup'),
      fileOperations: env.container.resolve('FileOperationsService'),
      unifiedIndexManager: { search: async () => [{ source: 'github', entry: {
        name: 'Foo', githubDownloadUrl: 'https://example.test/foo.md',
      } }] } as any,
    });
    const result = source === 'collection'
      ? await installer.installContent('library/personas/test/foo.md')
      : await installer['installFromGitHub']('foo', type);
    const detail = occupant === 'Foo' ? 'The element has already been installed.'
      : "The destination is occupied by 'Bar'.";
    expect(result).toMatchObject({ success: false, alreadyExists: true,
      message: `AI customization element already exists: foo.md\n\n${detail}` });
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('migration refuses an occupied destination rather than replacing Bar', async () => {
    const file = path.join(directory, 'foo.md');
    const original = definition('Bar', 'keep Bar');
    await writeFile(file, original);
    const legacy = env.portfolioManager.getLegacyPersonasDir();
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, 'foo.md'), definition('Foo', 'legacy body'));
    const lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    const factory = env.container.resolve<IStorageLayerFactory>('StorageLayerFactory');
    // Both ports let the identical test exercise the baseline's factory and the new owner path.
    const persistence = { managerFor: lookup.managerFor, createForElement: factory.createForElement.bind(factory) };
    const migration = new MigrationManager(env.portfolioManager, env.container.resolve('FileLockManager'),
      env.container.resolve('FileOperationsService'), persistence);
    await expect(migration['migratePersona']('foo.md')).rejects.toMatchObject({ code: 'EEXIST', message: expect.stringContaining('Bar') });
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('refuses unsafe downloaded memory bytes before publishing the named source', async () => {
    const memory = ElementType.MEMORY;
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(memory);
    const write = jest.spyOn(manager, 'writeDefinitionContent');
    const file = path.join(env.portfolioManager.getElementDir(memory), 'probe.yaml');
    const publish = (raw: string) => sync['persistDownloadedElement'](manager, memory, raw, undefined, 'memories/probe.yaml');
    for (const control of ['\0', '\u0081', '\u2028', '\uFEFF']) {
      const raw = definition('Probe', 'a' + control + 'b');
      await expect(publish(raw)).rejects.toThrow();
      expect(write).toHaveBeenCalledWith(raw, {kind: 'create', path: 'probe.yaml'});
      await expect(readFile(file)).rejects.toMatchObject({code: 'ENOENT'});
    }
    const valid = definition('Probe', 'می‌خواهم 👨‍👩 ✈️');
    await publish(valid);
    expect(await readFile(file, 'utf8')).toBe(valid);
  });

  it('non-head memory pull replaces its matched file with a snapshot guard', async () => {
    const memoryType = ElementType.MEMORY;
    const memoryDirectory = env.portfolioManager.getElementDir(memoryType);
    const raw = (instructions: string) => `metadata:\n  name: test-memory\n  description: Memory fixture\nentries: []\ninstructions: ${instructions}\n`;
    const file = path.join(memoryDirectory, 'alternate.yaml');
    await writeFile(file, raw('local instructions'));
    download.mockResolvedValueOnce({ content: raw('remote instructions') });
    const operation: SyncAction = { type: memoryType, name: 'test-memory', path: path.join(memoryType, 'test-memory.yaml'), action: 'update' };
    await pull['downloadAndSaveElement'](operation, 'test-user', 'test-portfolio', 'test-token');
    expect(await readFile(file, 'utf8')).toContain('remote instructions');
    await expect(readFile(path.join(memoryDirectory, 'test-memory.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    download.mockImplementationOnce(async () => {
      await writeFile(file, raw('concurrent instructions'));
      return { content: raw('remote instructions') };
    });
    await expect(pull['downloadAndSaveElement'](operation, 'test-user', 'test-portfolio', 'test-token')).rejects.toMatchObject({ code: 'ECONTENTCONFLICT' });
    expect(await readFile(file, 'utf8')).toContain('concurrent instructions');
  });
  it.each([['pull', 'Bar'], ['sync', 'Bar'], ['github', 'Bar'], ['pull', 'foo']])('%s refuses a replacement authored as %s', async (caller, incoming) => {
    const file = path.join(directory, 'alternate.md');
    const original = definition('Foo', 'unchanged body');
    await writeFile(file, original);
    const remote = definition(incoming, 'remote body');
    download.mockResolvedValue({ content: remote });
    jest.mocked(globalThis.fetch).mockImplementation(async () => new Response(remote));
    if (caller === 'pull') {
      await expect(pullDownload('update')).rejects.toMatchObject({ code: 'EIDENTITYCHANGE', expectedName: 'Foo', incomingName: incoming });
    } else if (caller === 'sync') {
      const result = await sync.handleSyncOperation({ operation: 'download', element_name: 'Foo', element_type: type, force: true });
      expect(result.success).toBe(false);
      expect(result.message).toContain('Foo');
      expect(result.message).toContain(incoming);
      expect(result.message).toContain('EIDENTITYCHANGE');
    } else {
      const installer = new ElementInstaller({} as any, {
        portfolioManager: env.portfolioManager, managerLookup: env.container.resolve('ElementManagerLookup'),
        fileOperations: env.container.resolve('FileOperationsService'),
        unifiedIndexManager: { search: async () => [{ source: 'github', entry: {
          name: 'Foo', githubDownloadUrl: 'https://example.test/definition.md',
        } }] } as any,
      });
      const result = await installer['installFromGitHub']('Foo', type, true);
      expect(result.success).toBe(false);
      expect(result.message).toContain('Foo');
      expect(result.message).toContain(incoming);
      expect(result.message).toContain('EIDENTITYCHANGE');
    }
    expect(await readFile(file, 'utf8')).toBe(original);
    await expect(readFile(path.join(directory, 'bar.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['pull', 'sync', 'github'])('%s replacement permits fresh edits and refuses stale ones', async caller => {
    const file = path.join(directory, 'foo.md');
    await writeFile(file, definition('Foo', 'local body'));
    if (caller === 'pull') await pullDownload('update');
    else if (caller === 'sync') {
      expect((await sync.handleSyncOperation({operation: 'download', element_name: 'Foo', element_type: type, force: true})).success).toBe(true);
    } else {
      const installer = new ElementInstaller({} as any, {
        portfolioManager: env.portfolioManager, managerLookup: env.container.resolve('ElementManagerLookup'),
        fileOperations: env.container.resolve('FileOperationsService'),
        unifiedIndexManager: {search: async () => [{source: 'github', entry: {
          name: 'Foo', githubDownloadUrl: 'https://example.test/definition.md',
        }}]} as any,
      });
      expect((await installer['installFromGitHub']('foo', type, true)).success).toBe(true);
    }
    expect(await readFile(file, 'utf8')).toContain('remote body');
    const manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    const fresh = await manager.findForUpdate('Foo');
    fresh!.element.instructions = 'following edit';
    await manager.save(fresh!.element, fresh!.path, fresh!.options);
    expect(await readFile(file, 'utf8')).toContain('following edit');
    const stale = await manager.findForUpdate('Foo');
    await writeFile(file, definition('Foo', 'concurrent writer'));
    const concurrent = await readFile(file, 'utf8');
    stale!.element.instructions = 'stale edit';
    await expect(manager.save(stale!.element, stale!.path, stale!.options)).rejects.toMatchObject({code: 'ECONTENTCONFLICT'});
    expect(await readFile(file, 'utf8')).toBe(concurrent);
  });

});
