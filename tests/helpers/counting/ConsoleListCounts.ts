import { expect, jest } from '@jest/globals';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { cacheFixture, type AllCountedType, type Backend } from './CacheFixture.js';

/** Measure only list discovery: projection must add no reads or identity queries. */
export async function consoleListCounts(mode: Backend, type: AllCountedType, count: number,
  dbOptions?: {url: string; userId: string}) {
  const fixture = await cacheFixture(mode, dbOptions, true);
  try {
    await fixture.seed(type, count);
    const userId = dbOptions?.userId ?? 'counted-user';
    const store = new ManagerBackedPortfolioElementStore({managers: fixture.managers, getCurrentUserId: () => userId});
    const manager = fixture.managers[type];
    const browse = await measureBrowse(fixture, store, userId, type, count);
    // Keep the independent validated-list budget for sync and export.
    manager.clearCache();
    const list = manager.listReport.bind(manager);
    let discovery = fixture.counter.snapshot();
    const observed = jest.spyOn(manager, 'listReport').mockImplementation(async () => {
      const report = await list();
      discovery = fixture.counter.snapshot();
      return report;
    });
    const guarded = jest.spyOn(manager, 'findForUpdate');
    fixture.counter.reset();
    const report = await store.listByUser(userId, {type});
    const counts = fixture.counter.snapshot();
    process.stdout.write(JSON.stringify({consoleListCounts: {mode, type, count, ...counts, discovery, browse}}) + '\n');
    expect(report.items).toHaveLength(count);
    expect(report.failures).toEqual([]);
    expect(guarded).not.toHaveBeenCalled();
    expect(counts).toEqual(discovery);
    expect(report.items.every(item => item.contentHash === undefined)).toBe(true);
    expect(counts.fileReads).toBeLessThanOrEqual(count * 2);
    expect(counts.dataStatements).toBeLessThanOrEqual(count * 3 + 10);
    observed.mockRestore(); guarded.mockRestore();
    return { ...counts, browse };

  } finally { await fixture.dispose(); }
}

async function measureBrowse(fixture: Awaited<ReturnType<typeof cacheFixture>>, store: ManagerBackedPortfolioElementStore,
  userId: string, type: AllCountedType, count: number) {
  const manager = fixture.managers[type];
  manager.clearCache();
  const fullList = jest.spyOn(manager, 'listReport');
  const summary = jest.spyOn(manager, 'summaryReport');
  try {
    fixture.counter.reset();
    const cold = await store.summarizeByUser(userId, { type });
    const coldCounts = fixture.counter.snapshot();
    expect(cold.complete).toBe(true);
    expect(cold.items).toHaveLength(count);
    expect(cold.items.every(item => item.description === 'Counting fixture' && item.elementVersion === '1.0.0')).toBe(true);
    expect(coldCounts.fileReads).toBeLessThanOrEqual(count);
    // Scan, summary rows, batched tags and (only for memories) grouped entry counts.
    expect(coldCounts.dataStatements).toBeLessThanOrEqual(4);
    expect(coldCounts.rawContentBytes).toBe(0);

    fixture.counter.reset();
    expect(await store.summarizeByUser(userId, { type })).toEqual(cold);
    const warmCounts = fixture.counter.snapshot();
    expect(warmCounts).toMatchObject({ fileReads: 0, indexParses: 0, yamlParses: 0, rawContentBytes: 0 });
    expect(warmCounts.dataStatements).toBeLessThanOrEqual(4);
    expect(summary).toHaveBeenCalledTimes(2);
    expect(fullList).not.toHaveBeenCalled();
    return coldCounts;
  } finally {
    summary.mockRestore();
    fullList.mockRestore();
  }
}
