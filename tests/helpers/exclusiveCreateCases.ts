import { expect, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecurityMonitor } from '../../src/security/securityMonitor.js';
import { logger } from '../../src/utils/logger.js';
import { ElementType } from '../../src/portfolio/types.js';
import { MemoryManager } from '../../src/elements/memories/MemoryManager.js';
import { ElementEventDispatcher } from '../../src/events/ElementEventDispatcher.js';
import { MemoryUpgradeLifecycle } from '../../src/lifecycle/MemoryUpgradeLifecycle.js';
import type { UserIdResolver } from '../../src/database/UserContext.js';
import { isWritableStorageLayer } from '../../src/storage/IStorageLayer.js';
import type { IStorageLayerFactory } from '../../src/storage/IStorageLayerFactory.js';
import { createTestStorageFactory } from './createTestStorageFactory.js';
import { createRealManagerSuite } from './di-mocks.js';

type Suite = ReturnType<typeof createRealManagerSuite>;
type Backend = { storageLayerFactory: IStorageLayerFactory; getCurrentUserId?: UserIdResolver };
export const labels = ['skill', 'template', 'persona', 'ensemble', 'agent', 'memory'] as const;
type Label = typeof labels[number];

export async function create(suite: Suite, label: Label, name: string, description: string) {
  const data = { name, description, content: 'Follow these detailed instructions.' };
  switch (label) {
    case 'skill': return suite.skillManager.create(data);
    case 'template': return suite.templateManager.create(data);
    case 'persona': return suite.personaManager.create({ ...data, instructions: 'You are a careful assistant persona.' });
    case 'ensemble': return suite.ensembleManager.create({ ...data, elements: [] });
    case 'memory': return suite.memoryManager.create(data);
    case 'agent': {
      const result = await suite.agentManager.create(name, description, data.content);
      expect(result).toHaveProperty('success');
      if (!result.success) throw new Error(result.message);
      return result.element;
    }
  }
}

export async function dispose(suite: Suite) {
  await Promise.all(labels.map(label => suite[`${label}Manager`].dispose()));
}

async function withManagers(label: Label, backend: Backend, check: (suite: Suite, other: Suite) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'exclusive-create-'));
  const suite = createRealManagerSuite(root, backend);
  const other = createRealManagerSuite(root, backend);
  const lifecycle = new MemoryUpgradeLifecycle();
  const writes = jest.spyOn(lifecycle, 'runWrite');
  await suite.memoryManager.dispose();
  suite.memoryManager = new MemoryManager({
    ...suite, ...backend, memoryUpgradeLifecycle: lifecycle, eventDispatcher: new ElementEventDispatcher(),
  });
  try {
    await check(suite, other);
    if (label !== 'memory') return;
    // Only the winning concurrent create or the interposed loser enters this lifecycle.
    expect(writes).toHaveBeenCalledTimes(1);
    expect(lifecycle.getSummary().failedWrites).toBe(0);
    const next = await suite.memoryManager.create({ name: 'later-memory', description: 'Another memory after refusal' });
    await suite.memoryManager.save(next);
    await lifecycle.quiesceAndDrain();
    expect(lifecycle.getSummary()).toMatchObject({ state: 'drained', failedWrites: 0 });
  } finally {
    jest.restoreAllMocks();
    await Promise.all([dispose(suite), dispose(other)]);
    await rm(root, { recursive: true, force: true });
  }
}

function fileBackend(): Promise<Backend> {
  return Promise.resolve({ storageLayerFactory: createTestStorageFactory() });
}

function observeCreations() {
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  return {
    clear: () => events.mockClear(),
    created: () => events.mock.calls.map(([event]) => event).filter(event =>
      event.type === 'ELEMENT_CREATED' || (event.type === 'MEMORY_CREATED' && event.source !== 'MemorySearchIndex.buildIndex')),
  };
}

// Seed bytes directly so the first construction of this name happens during the observed load.
async function seedUnloadedMemory(suite: Suite) {
  const name = `unloaded-${randomUUID()}`;
  const description = 'Fresh load fixture';
  const content = `metadata:\n  name: ${name}\n  description: ${description}\nentries: []\n`;
  const layer = suite.memoryManager['storageLayer'];
  if (isWritableStorageLayer(layer)) {
    const reference = await layer.writeContent(ElementType.MEMORY, name, content, { description, author: '', version: '1.0.0', tags: [] });
    return { name, reference };
  }
  const directory = suite.portfolioManager.getElementDir(ElementType.MEMORY);
  const reference = `${name}.yaml`;
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, reference), content);
  return { name, reference };
}

export function exclusiveCreateCases(backend: () => Promise<Backend> = fileBackend) {
  return labels.map(label => {
    const name = `shared-${label}`;
    const subject = `${/^[aeiou]/u.test(label) ? 'An' : 'A'} ${label}`;
    const refusal = `${subject} named "${name}" already exists`;
    const key = `${label}Manager` as const;

    const concurrent = async () => {
      await withManagers(label, await backend(), async (suite, other) => {
        const descriptions = ['First candidate description', 'Second candidate description'];
        const results = await Promise.allSettled(descriptions.map(description => create(suite, label, name, description)));
        const winners = results.filter(result => result.status === 'fulfilled');
        expect(winners).toHaveLength(1);
        const winner = results.indexOf(winners[0]);
        expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: new Error(refusal) });
        expect((await other[key].findForUpdate(name))?.content).toContain(descriptions[winner]);
        const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
        const errors = jest.spyOn(logger, 'error');
        const prepared = jest.spyOn(suite[key], 'validatePreparedRequest').mockRejectedValue(new Error('Invalid prepared content'));
        await expect(create(suite, label, name, 'Duplicate after publication')).rejects.toThrow(new Error(refusal));
        expect(prepared).not.toHaveBeenCalled();
        const eventTypes = events.mock.calls.map(([event]) => event.type);
        for (const type of ['ELEMENT_CREATED', 'MEMORY_CREATED', 'MEMORY_ADDED']) {
          expect(eventTypes).not.toContain(type);
        }
        if (label === 'agent') expect(errors).not.toHaveBeenCalled();
        prepared.mockRestore();
      });
    };

    const equivalent = async () => {
      await withManagers(label, await backend(), async (suite, other) => {
        const names = ['Shared_Thing', 'shared-thing'];
        const results = await Promise.allSettled(names.map(spelling => create(suite, label, spelling, 'Equivalent name candidate')));
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        const winner = results.findIndex(result => result.status === 'fulfilled');
        const stored = names[winner];
        const requested = names[1 - winner];
        const duplicate = new Error(`${subject} named "${requested}" already exists (stored as "${stored}")`);
        expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: duplicate });
        await expect(create(suite, label, requested, 'Sequential duplicate')).rejects.toThrow(duplicate);
        expect((await other[key].list()).map(element => element.metadata.name)).toEqual([stored]);
      });
    };

    const published = async () => {
      await withManagers(label, await backend(), async (suite, other) => {
        const events = observeCreations();
        const manager = suite[key] as { save: (...args: unknown[]) => Promise<void> };
        const save = manager.save.bind(manager);
        const spy = jest.spyOn(manager, 'save').mockImplementationOnce(async (...args) => {
          await save(...args);
          expect(events.created()).toHaveLength(0);
        });
        await create(suite, label, name, 'Successfully published definition');
        expect(spy).toHaveBeenCalledTimes(1);
        expect(events.created()).toEqual([expect.objectContaining({
          type: label === 'memory' ? 'MEMORY_CREATED' : 'ELEMENT_CREATED',
          source: `${label[0].toUpperCase()}${label.slice(1)}Manager.create`,
          details: expect.stringContaining(name),
        })]);
        if (label === 'ensemble' || label === 'memory') {
          const fixture = label === 'memory'
            ? await seedUnloadedMemory(suite)
            : { name, reference: (await suite.ensembleManager.findForUpdate(name))!.path };
          events.clear();
          expect((await other[key].load(fixture.reference)).metadata.name).toBe(fixture.name);
          expect(events.created()).toHaveLength(0);
        }
      });
    };

    const intervening = async () => {
      await withManagers(label, await backend(), async (suite, other) => {
        // A separate lock manager represents an independent writer. Interpose before
        // save so the memory path selection also sees the newly occupied target.
        const manager = suite[key] as { save: (...args: unknown[]) => Promise<void> };
        const save = manager.save.bind(manager);
        const winner = 'Independent writer description';
        const events = observeCreations();
        const contested = `contested-${label}`;
        let beforeWinner: ReturnType<typeof events.created> = [];
        const spy = jest.spyOn(manager, 'save').mockImplementationOnce(async (...args) => {
          // Capture the losing candidate's construction, then exclude only the independent writer.
          beforeWinner = events.created();
          await create(other, label, contested, winner);
          events.clear();
          return save(...args);
        });
        const errors = jest.spyOn(logger, 'error');
        await expect(create(suite, label, contested, 'Late candidate description'))
          .rejects.toThrow(new Error(`${subject} named "${contested}" already exists`));
        expect(beforeWinner).toEqual([]);
        expect(events.created()).toHaveLength(0);
        if (label === 'agent') expect(errors).not.toHaveBeenCalled();
        expect(spy).toHaveBeenCalledTimes(1);
        expect((await suite[key].findForUpdate(contested))?.content).toContain(winner);
      });
    };
    return { label, concurrent, equivalent, intervening, published };
  });
}

function observeRepairs() {
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  return () => events.mock.calls.map(([event]) => event).filter(event =>
    event.type === 'MEMORY_SAVED' && event.details?.includes('Auto-repaired corrupted backup name'));
}

export function backupNameCases(backend: () => Promise<Backend> = fileBackend) {
  const plain = 'Notes';
  const backup = `${plain}.backup-2025-11-14-22-40-57-303`;
  const stacked = `${backup}.backup-2025-11-15-08-15-00-123-v2`;
  const description = 'Original memory description';

  const occupied = async (requested: string) => {
    const storage = await backend();
    await withManagers('memory', storage, async (suite, other) => {
      const stored = storage.getCurrentUserId ? 'notes' : plain;
      await suite.memoryManager.create({ name: stored, description });
      const directory = suite.portfolioManager.getElementDir(ElementType.MEMORY);
      if (!storage.getCurrentUserId) {
        const current = await suite.memoryManager.findForUpdate(stored);
        const earlier = path.join(directory, '2001-02-03');
        await mkdir(earlier, { recursive: true });
        await rename(path.join(directory, current!.path), path.join(earlier, path.basename(current!.path)));
      }
      const files = async () => storage.getCurrentUserId ? [] : (await readdir(directory, { recursive: true })).sort((a, b) => a.localeCompare(b));
      const before = await other.memoryManager.findForUpdate(stored);
      expect(before?.content).toContain(description);
      const paths = await files();
      const repairs = observeRepairs();
      const suffix = stored === plain ? '' : ` (stored as "${stored}")`;
      await expect(other.memoryManager.create({ name: requested, description: 'Must never replace the original' }).then(memory => memory.metadata.name))
        .rejects.toThrow(new Error(`A memory named "${plain}" already exists${suffix}`));
      expect(repairs()).toHaveLength(0);
      expect(await files()).toEqual(paths);
      expect(await other.memoryManager.findForUpdate(stored)).toMatchObject({ path: before!.path, content: before!.content });
      expect(await other.memoryManager.list()).toHaveLength(1);
    });
  };

  const free = async (requested: string) => {
    await withManagers('memory', await backend(), async (suite, other) => {
      const repairs = observeRepairs();
      const created = await suite.memoryManager.create({ name: requested, description });
      expect(created.metadata.name).toBe(plain);
      expect((await other.memoryManager.list()).map(memory => memory.metadata.name)).toEqual([plain]);
      expect(repairs().map(event => event.details)).toEqual([expect.stringContaining(`'${requested}' -> '${plain}'`)]);
    });
  };

  const race = async () => {
    await withManagers('memory', await backend(), async (suite, other) => {
      const repairs = observeRepairs();
      const results = await Promise.allSettled([plain, backup].map(name => suite.memoryManager.create({ name, description })));
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results).toContainEqual(expect.objectContaining({ status: 'rejected', reason: new Error('A memory named "Notes" already exists') }));
      expect((await other.memoryManager.list()).map(memory => memory.metadata.name)).toEqual([plain]);
      expect(repairs()).toHaveLength(results[1].status === 'fulfilled' ? 1 : 0);
    });
  };
  return {
    occupied: () => occupied(backup),
    free: () => free(backup),
    stackedOccupied: () => occupied(stacked),
    stackedFree: () => free(stacked),
    race,
  };
}
