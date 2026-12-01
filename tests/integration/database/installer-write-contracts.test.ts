import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { ElementInstaller } from '../../../src/collection/ElementInstaller.js';
import { ElementSource } from '../../../src/config/sourcePriority.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';

const type = ElementType.PERSONA;
const raw = (name: string, body: string) => `---\nname: ${name}\ndescription: Installer fixture\n---\n${body}\n`;

afterAll(closeTestDb);
describe.each(['file', 'database'])('%s installer write contracts', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let installer: ElementInstaller;
  let manager: ReturnType<ElementManagerLookup['managerFor']>;
  let layer: DatabaseStorageLayer;
  let remote: string;

  beforeEach(async () => {
    env = await createIntegrationContainer();
    const user = await ensureTestUser();
    const factory = new DatabaseStorageLayerFactory(getTestDb(), () => user);
    layer = new DatabaseStorageLayer(getTestDb(), () => user, type);
    if (backend === 'database') {
      env.container.replace('StorageLayerFactory', () => factory);
      env.container.register('UserIdResolver', () => () => user, { override: true });
    }
    manager = env.container.resolve<ElementManagerLookup>('ElementManagerLookup').managerFor(type);
    remote = raw('Foo', 'remote body');
    installer = new ElementInstaller({ fetchFromGitHub: async () => ({ type: 'file', content: Buffer.from(remote).toString('base64') }) } as any, {
      portfolioManager: env.portfolioManager,
      managerLookup: env.container.resolve('ElementManagerLookup'),
      fileOperations: env.container.resolve('FileOperationsService'),
      storageLayerFactory: backend === 'database' ? factory : undefined,
      unifiedIndexManager: { search: async () => [{ source: 'github', entry: { name: 'Foo', githubDownloadUrl: 'https://example.test/foo.md' } }] },
    } as any);
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(remote));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await env.dispose();
    await cleanupAllTestData();
  });

  async function seed(name: string, filename: string, body = 'local body') {
    await manager.save(await manager.importElement(raw(name, body)), filename);
  }
  async function stored(name: string, filename: string) {
    if (backend === 'file') return readFile(path.join(env.portfolioManager.getElementDir(type), filename), 'utf8');
    const identity = await layer.resolveContentIdentity(type, name);
    return layer.readContent(identity!.id);
  }
  function force() {
    return installer.installElement('foo', type, 'library/personas/test/foo.md', {
      force: true, preferredSource: ElementSource.GITHUB, fallbackOnError: false,
    });
  }

  it.each([ElementSource.GITHUB, ElementSource.COLLECTION])('%s public install returns occupied result without fallback', async source => {
    await seed('Bar', 'foo.md', 'keep Bar');
    if (backend === 'database') remote = raw('Bar', 'remote body');
    const attempt = jest.spyOn(installer as any, 'tryInstallFromSource');
    const result = await installer.installElement('foo', type, 'library/personas/test/foo.md',
      { preferredSource: source, fallbackOnError: true });
    expect(result).toMatchObject({ success: false, alreadyExists: true, source });
    expect(result.message).toContain('Source:');
    if (backend === 'file') expect(result.message).toContain('Bar');
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(await stored('Bar', 'foo.md')).toContain('keep Bar');
  });

  it('forced reinstall replaces the matched element without a duplicate', async () => {
    await seed('Foo', 'alternate.md');
    expect((await force()).success).toBe(true);
    expect(await stored('Foo', 'alternate.md')).toContain('remote body');
    if (backend === 'file') {
      await expect(readFile(path.join(env.portfolioManager.getElementDir(type), 'foo.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } else expect((await layer.listSummaries()).map(row => row.name)).toEqual(['Foo']);
  });

  it('force refuses a different occupant and names it', async () => {
    await seed('Bar', 'foo.md', 'keep Bar');
    // Database creates address authored names, not filenames: an incoming definition
    // naming Bar must still create exclusively when the requested Foo was absent.
    if (backend === 'database') remote = raw('Bar', 'remote body');
    await expect(force()).rejects.toThrow('Bar');
    expect(await stored('Bar', 'foo.md')).toContain('keep Bar');
  });

  it('forced reinstall refuses a change made during download', async () => {
    await seed('Foo', 'alternate.md');
    jest.mocked(globalThis.fetch).mockImplementationOnce(async () => {
      await seed('Foo', 'alternate.md', 'concurrent body');
      return new Response(remote);
    });
    await expect(force()).rejects.toThrow('changed');
    expect(await stored('Foo', 'alternate.md')).toContain('concurrent body');
  });

  it.each(['Foo', 'Bar'])('collection occupancy by %s returns alreadyExists', async occupant => {
    await seed(occupant, 'foo.md', 'keep occupant');
    if (backend === 'database' && occupant === 'Bar') remote = raw('Bar', 'remote body');
    const result = await installer.installContent('library/personas/test/foo.md');
    expect(result).toMatchObject({ success: false, alreadyExists: true });
    if (occupant === 'Foo') expect(result.message).toBe('AI customization element already exists: foo.md\n\nThe element has already been installed.');
    else if (backend === 'file') expect(result.message).toContain('Bar');
    // On DB, the authored Bar is the same occupied element; retain beta's same-name message.
    expect(await stored(occupant, 'foo.md')).toContain('keep occupant');
  });
});
