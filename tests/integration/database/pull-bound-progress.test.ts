import { ElementUnreadableError } from '../../../src/elements/base/ElementReadError.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { admittedMemoryContainer } from '../../helpers/storage/admitted-memory-container.js';
import { DatabaseTenantMemoryRegistry } from '../../../src/storage/DatabaseTenantMemoryRegistry.js';
import { TenantMemoryOperationProvider } from '../../../src/storage/TenantMemoryOperationProvider.js';
import { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import type { ElementManagerDeps } from '../../../src/elements/base/BaseElementManager.js';
import { DATABASE_MEMORY_LEGACY_PROFILE } from '../../../src/storage/DatabaseMemoryLegacyMutationGuard.js';
import { sql } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { PortfolioPullHandler } from '../../../src/handlers/PortfolioPullHandler.js';
import { PortfolioSyncComparer } from '../../../src/sync/PortfolioSyncComparer.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb, getTestAdminDb } from './test-db-helpers.js';

import { PortfolioPullAbortedError } from '../../../src/handlers/PortfolioPullError.js';
import { PortfolioHandler } from '../../../src/handlers/PortfolioHandler.js';
import { IndexConfigManager } from '../../../src/portfolio/config/IndexConfig.js';
import type { MemoryUpgradeLifecycle } from '../../../src/lifecycle/MemoryUpgradeLifecycle.js';
const definition = (name: string) => `---\nname: ${name}\ndescription: Partial inventory fixture\n---\nBody\n`;
afterAll(closeTestDb);
describe.each(['file', 'database'])('%s portfolio targets with DB-admitted memory scope: bound pull progress', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let lookup: ElementManagerLookup;
  let skills: any;
  let pull: PortfolioPullHandler;
  let entries: Map<ElementType, any[]>;
  let download: jest.Mock<any>;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
    }
    lookup = env.container.resolve('ElementManagerLookup');
    skills = lookup.managerFor(ElementType.SKILL);
    entries = new Map([[ElementType.PERSONA, [{name: 'New Persona', path: 'personas/new-persona.md'}]]]);
    download = jest.fn(async (_repo: unknown, remotePath: string) => ({content: definition(remotePath.includes('personas') ? 'New Persona' : 'Foo')}));
    pull = new PortfolioPullHandler({portfolioManager: env.portfolioManager,
      portfolioRepoManager: {}, githubIndexer: {getIndex: async () => ({elements: entries, totalElements: 1, username: 'u', repository: 'r'})},
      indexManager: env.container.resolve('PortfolioIndexManager'), managerLookup: lookup,
      syncComparer: new PortfolioSyncComparer(), downloader: {downloadFromGitHub: download},
      fileOperations: env.container.resolve('FileOperationsService'),
    } as any);
  });
  afterEach(async () => { jest.restoreAllMocks(); await env.dispose(); await cleanupAllTestData(); });

  async function withBoundPull(run: (bound: PortfolioPullHandler, context: any) => Promise<void>) {
      const user = await ensureTestUser();
      await getTestAdminDb().execute(sql`INSERT INTO memory_backend_modes
        (user_id, backend, protocol_version, profile, mode, generation)
        VALUES (${user}::uuid, 'database', 1, ${DATABASE_MEMORY_LEGACY_PROFILE}, 'legacy', 1)
        ON CONFLICT (user_id, backend) DO UPDATE SET profile = EXCLUDED.profile, mode = 'legacy'`);
      let deps!: ElementManagerDeps;
      const root = admittedMemoryContainer(getTestDb(), () => user, env.portfolioDir, factory => incoming => {
        deps = incoming; return factory.createAdmittedMemoryManager(incoming);
      });
      try {
        root.manager();
        const registry = new DatabaseTenantMemoryRegistry({db: getTestDb(), getEffectiveTenant: () => user,
          createManagerDeps: (factory, resolver) => ({...deps, fileWatchService: undefined, storageLayerFactory: factory, getCurrentUserId: resolver}),
          getAttribution: () => ({contextRoot: 'bound-pull-test', sessionId: 'bound-pull', transport: 'http'})});
        const tracker = root.container.resolve<ContextTracker>('ContextTracker');
        const provider = new TenantMemoryOperationProvider(registry, tracker);
        await tracker.runAsync(tracker.createSessionContext('test', {userId: user, sessionId: 'bound-pull', tenantId: null, transport: 'http', createdAt: 1}), async () => {
          const operation = await provider.resolve(provider.capture());
          await run(pull.bindMemoryOperation(provider, operation, env.container.resolve('PortfolioIndexManager')), {provider, operation, root, tracker});
        });
      } finally { await root.container.dispose(); }
  }


  async function seedTargets(operation: string) {
    for (const name of ['Foo', 'Later']) await skills.save(await skills.importElement(definition(name)), `${name.toLowerCase()}.md`);
    if (operation === 'update') entries.set(ElementType.SKILL, ['Foo', 'Later'].map(name => ({name, path: `skills/${name.toLowerCase()}.md`})));
    return skills.findForUpdate('Foo');
  }
  function checkProgress(error: any, operation: 'update' | 'delete', name = 'Foo') {
    expect(error).toBeInstanceOf(PortfolioPullAbortedError);
    expect(error.counts).toEqual({add: 1, update: 0, delete: 0});
    expect(error.committed.add).toEqual([{type: ElementType.PERSONA, name: 'New Persona'}]);
    expect(error.failedAction).toMatchObject({operation, type: ElementType.SKILL, name, reason: expect.any(String)});
    expect(error.notices.join(' ')).toContain('Fetching portfolio');
    expect(error.message).toContain('Committed add: 1');
    expect(error.message).toContain('personas/New Persona');
    expect(error.message).toContain(`Failed ${operation}: skills/${name}`);
    expect(error.message).toContain('was partially changed; the pull did not finish');
    expect(error.message).toContain('No later actions were run');
  }

  describe.each(['Foo', 'Later'])('%s first', firstName => {
    it.each([['update', 'delete'], ['update', 'replace'], ['delete', 'delete'], ['delete', 'replace']])('stops after %s target %s, preserving committed progress', async (operation, race) => {
      await seedTargets(operation);
      // Exercise both legal action orders without imposing an ordering contract on storage.
      const compare = PortfolioSyncComparer.prototype.compareElements;
      jest.spyOn(PortfolioSyncComparer.prototype, 'compareElements').mockImplementation(function (this: PortfolioSyncComparer, ...args) {
        const actions = compare.apply(this, args);
        for (const bucket of [actions.toUpdate, actions.toDelete]) {
          bucket.sort((a, b) => Number(b.name === firstName) - Number(a.name === firstName));
        }
        return actions;
      });
      let racedName: string | undefined;
      const mutate = async (name: string, storagePath: string) => {
        expect(racedName).toBeUndefined();
        racedName = name;
        if (backend === 'database') await withUserContext(getTestDb(), await ensureTestUser(), tx => race === 'delete'
          ? tx.execute(sql`DELETE FROM elements WHERE id = ${storagePath}::uuid`)
          : tx.execute(sql`UPDATE elements SET name = 'Replacement', raw_content = ${definition('Replacement')}, updated_at = NOW() WHERE id = ${storagePath}::uuid`));
        else if (race === 'delete') await unlink(path.join(env.portfolioDir, 'skills', storagePath));
        else await writeFile(path.join(env.portfolioDir, 'skills', storagePath), definition('Replacement'));
      };
      const deletes = jest.spyOn(skills, 'deleteResolved');
      if (operation === 'update') download.mockImplementation(async (_repo: unknown, remotePath: string) => {
        const name = entries.get(ElementType.SKILL)?.find(entry => entry.path === remotePath)?.name;
        if (name) {
          const target = await skills.findForUpdate(name);
          await mutate(name, target.path);
        }
        return {content: definition(name ?? 'New Persona')};
      });
      else {
        const original = deletes.getMockImplementation()!;
        deletes.mockImplementation(async (...args: any[]) => {
          const target = args[0];
          await mutate(target.element.metadata.name, target.storageIdentity);
          return original.apply(skills, args);
        });
      }
      await withBoundPull(async bound => {
        const failure = await bound.executePull({direction: 'pull', mode: operation === 'update' ? 'backup' : 'mirror', force: true}, '', 'test-token').catch(error => error);
        expect(racedName).toBe(firstName);
        checkProgress(failure, operation as 'update' | 'delete', firstName);
        const untouchedName = firstName === 'Foo' ? 'Later' : 'Foo';
        expect(download.mock.calls.filter(call => String(call[1]).startsWith('skills/'))).toHaveLength(operation === 'update' ? 1 : 0);
        expect(deletes).toHaveBeenCalledTimes(operation === 'delete' ? 1 : 0);
        expect(await lookup.managerFor(ElementType.PERSONA).findByName('New Persona')).toBeDefined();
        expect(await skills.findByName(untouchedName)).toBeDefined();
      });
    });
  });

  it('aborts on store failure and leaves a subsequent memory write and drain usable', async () => {
    await seedTargets('update');
    const cause = new ElementUnreadableError('Store unavailable');
    const find = jest.spyOn(skills, 'findForUpdate').mockRejectedValue(cause);
    await withBoundPull(async (bound, {operation, root}) => {
      const failure = await bound.executePull({direction: 'pull', mode: 'backup', force: true}, '', 'test-token').catch(error => error);
      checkProgress(failure, 'update');
      expect(failure.cause).toBe(cause);
      expect(find).toHaveBeenCalledTimes(1);
      const lifecycle = root.container.resolve('MemoryUpgradeLifecycle') as MemoryUpgradeLifecycle;
      expect(lifecycle.getSummary()).toMatchObject({failedWrites: 0, retainedOwners: 0, writes: 0});
      await operation.manager.writeDefinitionContent('metadata:\n  name: After abort\n  description: Lifecycle proof\nentries: []\n', {kind: 'create', path: 'after-abort.yaml'});
      expect(await operation.manager.findByName('After abort')).toBeDefined();
      await lifecycle.quiesceAndDrain();
      expect(lifecycle.getSummary()).toMatchObject({state: 'drained', failedWrites: 0, retainedOwners: 0});
    });
  });

  function publicHandler(provider: TenantMemoryOperationProvider) {
      const c = env.container;
      const files = c.resolve('FileOperationsService');
      const dependencies = {portfolioManager: env.portfolioManager,
        pathService: {getUserElementDir: (type: ElementType) => env.portfolioManager.getElementDir(type), getUserPortfolioDir: () => env.portfolioDir},
        indexConfig: new IndexConfigManager(), config: c.resolve('ConfigManager'), fileOperations: files,
        remote: {githubIndexer: c.resolve('GitHubPortfolioIndexer'), githubClient: c.resolve('GitHubClient'), apiCache: c.resolve('APICache'),
          collectionIndexCache: c.resolve('CollectionIndexCache'), rateLimitTracker: c.resolve('RateLimitTracker'),
          performanceMonitor: c.resolve('PerformanceMonitor'), fileOperations: files}};
      const args = [{getAuthStatus: async () => ({isAuthenticated: true, username: 'u'})}, env.portfolioManager, pull,
        undefined, undefined, {ensureInitialized: async () => {}}, {getPersonaIndicator: () => ''}, c.resolve('ConfigManager'), files, {},
        {acquireReadCredential: async () => 'test-token', checkPortfolioExists: async () => true, getRepositoryName: () => 'r'}, undefined, {provider, dependencies}];
      const handler = new PortfolioHandler(...args as ConstructorParameters<typeof PortfolioHandler>);
      return handler;
  }

  it.each(['rebuild', 'post-loop', 'captured-bound-check', 'captured-provider-check', 'captured-dispose', 'captured-final-provider'])('reports committed progress after %s failure through syncPortfolio', async site => {
    const cause = Object.assign(new Error('private driver details /secret/path'), {code: 'EMEMORYBINDING'});
    await withBoundPull(async (_bound, {provider}) => {
      const bind = pull.bindMemoryOperation.bind(pull);
      jest.spyOn(pull, 'bindMemoryOperation').mockImplementation((...args) => {
        const selected = bind(...args);
        if (site === 'rebuild') jest.spyOn(args[2], 'rebuildIndex').mockRejectedValue(cause);
        if (site === 'post-loop') {
          const execute = (selected as any).executeSyncActions.bind(selected);
          jest.spyOn(selected as any, 'executeSyncActions').mockImplementation(async (...values: unknown[]) => {
            const result = await execute(...values);
            jest.spyOn(selected as any, 'assertMemoryOperation').mockImplementation(() => { throw cause; });
            return result;
          });
        }
        return selected;
      });
      const handler = publicHandler(provider);
      if (site.startsWith('captured-')) {
        const bindHandler = (handler as any).bindMemoryOperation.bind(handler);
        jest.spyOn(handler as any, 'bindMemoryOperation').mockImplementation((...args: unknown[]) => {
          const selected = bindHandler(...args);
          if (site === 'captured-dispose' || site === 'captured-final-provider') {
            const view = args[2] as any;
            const dispose = view.enhancedIndex.dispose.bind(view.enhancedIndex);
            jest.spyOn(view.enhancedIndex, 'dispose').mockImplementation(async () => {
              await dispose();
              if (site === 'captured-dispose') throw cause;
              jest.spyOn(provider, 'assertOperation').mockImplementation(() => { throw cause; });
            });
          }
          const sync = selected.syncPortfolioBody.bind(selected);
          jest.spyOn(selected, 'syncPortfolioBody').mockImplementation(async (...values: unknown[]) => {
            const result = await sync(...values);
            if (site === 'captured-bound-check') jest.spyOn(selected, 'assertMemoryOperation').mockImplementation(() => { throw cause; });
            else if (site === 'captured-provider-check') {
              jest.spyOn(selected, 'assertMemoryOperation').mockImplementation(() => {});
              jest.spyOn(provider, 'assertOperation').mockImplementation(() => { throw cause; });
            }
            return result;
          });
          return selected;
        });
      }
      const response = await handler.syncPortfolio({direction: 'pull', force: true, dryRun: false});
      expect(response).toMatchObject({isError: true});
      const text = response.content[0].text;
      expect(text).toContain('Committed add: 1');
      expect(text).toContain('personas/New Persona');
      expect(text).toContain('All planned actions ran.');
      expect(text).toContain('Finalization failed');
      expect(text).toContain('EMEMORYBINDING');
      expect(text).toContain('pull did not finish');
      expect(text).not.toContain('Failed add:');
      expect(text).not.toContain('private driver details');
      expect(await lookup.managerFor(ElementType.PERSONA).findByName('New Persona')).toBeDefined();
    });
  });

  it('keeps a post-loop failure unchanged when no action committed', async () => {
    entries.clear();
    const cause = new Error('Operation check failed');
    await withBoundPull(async bound => {
      const execute = (bound as any).executeSyncActions.bind(bound);
      jest.spyOn(bound as any, 'executeSyncActions').mockImplementation(async (...args: unknown[]) => {
        const result = await execute(...args);
        jest.spyOn(bound as any, 'assertMemoryOperation').mockImplementation(() => { throw cause; });
        return result;
      });
      await expect(bound.executePull({direction: 'pull', force: true}, '', 'test-token')).rejects.toBe(cause);
    });
  });

  it('preserves the finalization cause and has no failed mutation', async () => {
    const cause = new Error('Index rebuild unavailable');
    await withBoundPull(async bound => {
      jest.spyOn(env.container.resolve<any>('PortfolioIndexManager'), 'rebuildIndex').mockRejectedValue(cause);
      const error = await bound.executePull({direction: 'pull', force: true}, '', 'test-token').catch(failure => failure);
      expect(error).toMatchObject({name: 'PortfolioPullAbortedError', stage: 'finalize', cause, counts: {add: 1, update: 0, delete: 0}});
      expect(error).not.toHaveProperty('failedAction');
    });
  });

  it('syncPortfolio returns MCP progress text after unwinding its selected scope', async () => {
    await seedTargets('update');
    jest.spyOn(skills, 'findForUpdate').mockRejectedValue(new ElementUnreadableError('Store unavailable'));
    await withBoundPull(async (_bound, {provider}) => {
      const handler = publicHandler(provider);
      const response = await handler.syncPortfolio({direction: 'pull', mode: 'backup', force: true, dryRun: false});
      expect(response).toMatchObject({isError: true});
      expect(response.content[0].text).toContain('Committed add: 1');
      expect(response.content[0].text).toContain('personas/New Persona');
      expect(response.content[0].text).toContain('Failed update: skills/Foo');
      expect(response.content[0].text).toContain('was partially changed; the pull did not finish');
      expect(await lookup.managerFor(ElementType.PERSONA).findByName('New Persona')).toBeDefined();
    });
  });
});
