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
    process.stdout.write(JSON.stringify({consoleListCounts: {mode, type, count, ...counts, discovery}}) + '\n');
    expect(report.items).toHaveLength(count);
    expect(report.failures).toEqual([]);
    expect(guarded).not.toHaveBeenCalled();
    expect(counts).toEqual(discovery);
    expect(report.items.every(item => item.contentHash === undefined)).toBe(true);
    expect(counts.fileReads).toBeLessThanOrEqual(count * 2);
    expect(counts.dataStatements).toBeLessThanOrEqual(count * 3 + 10);
    observed.mockRestore(); guarded.mockRestore();
    return counts;
  } finally { await fixture.dispose(); }
}
