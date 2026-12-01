import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTestElementManagerLookup } from '../../helpers/elementManagerLookup.js';
import { ElementType } from '../../../src/portfolio/types.js';

let root: string;
let owners: ReturnType<typeof createTestElementManagerLookup>;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'manager-summary-'));
  await Promise.all(Object.values(ElementType).map(type => mkdir(path.join(root, type))));
  owners = createTestElementManagerLookup(root);
});
afterEach(async () => { jest.restoreAllMocks(); await owners.dispose(); await rm(root, {recursive: true, force: true}); });

it('memory summaries preserve newest-owner shadowing without hydration or activation', async () => {
  const manager: any = owners.lookup.managerFor(ElementType.MEMORY);
  for (const date of ['2026-01-01', '2026-01-02']) await mkdir(path.join(root, 'memories', date));
  await writeFile(path.join(root, 'memories', '2026-01-01', 'foo.yaml'), 'metadata:\n  name: Foo\n  description: Old copy\nentries: []\n');
  await writeFile(path.join(root, 'memories', '2026-01-02', 'foo.yaml'), 'metadata: [broken');
  const load = jest.spyOn(manager, 'load');
  const decorate = jest.spyOn(manager, 'decorateListed');
  const summary = await manager.summaryReport();
  expect(load).not.toHaveBeenCalled();
  expect(decorate).not.toHaveBeenCalled();
  expect(summary.items).toEqual([]);
  expect(summary.failures).toEqual([expect.objectContaining({reference: '2026-01-02/foo.yaml', shadowsSurvivors: true})]);
  const hydrated = await manager.listReport();
  expect(hydrated.items).toEqual([]);
  expect(hydrated.failures.map((f: any) => f.reference)).toEqual(summary.failures.map((f: any) => f.reference));
  await expect(manager.listSummaries()).rejects.toThrow('2026-01-02/foo.yaml');
  await expect(manager.list()).rejects.toThrow('2026-01-02/foo.yaml');
});

it('summary failures preserve nonauthority even alongside attributed records', async () => {
  const manager: any = owners.lookup.managerFor(ElementType.SKILL);
  jest.spyOn(manager.storageLayer, 'readCollection').mockResolvedValue({entries: [], complete: false, authoritative: false,
    includesPublic: false, diff: {added: [], modified: [], removed: [], unchanged: []},
    unindexed: new Map([['x.md', {name: 'Error', reason: 'Failed', candidateNames: ['X'], unattributed: false}]])});
  expect(await manager.summaryReport()).toMatchObject({complete: false, authoritative: false, failures: [{reference: 'x.md'}]});
});
