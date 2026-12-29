import { afterAll, afterEach, beforeAll, expect, it, jest } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { elements } from '../../../src/database/schema/elements.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { InMemoryPortfolioSyncJobStore, InMemoryUserIntegrationStore, type ConsoleRequest } from '../../../src/web-console/index.js';
import { PortfolioService } from '../../../src/web-console/modules/portfolio/PortfolioService.js';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { ALL_TYPES, cacheFixture } from '../../helpers/counting/CacheFixture.js';
import { consoleListCounts } from '../../helpers/counting/ConsoleListCounts.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb, TEST_DB_URL } from './test-db-helpers.js';

let userId: string;
beforeAll(async () => { userId = await ensureTestUser(); });
afterEach(async () => { await cleanupAllTestData(); });
afterAll(async () => { await closeTestDb(); });

it.each(ALL_TYPES)('lists 50 %s with linear SQL cost and no projection queries', async type => {
  const small = await consoleListCounts('db', type, 10, {url: TEST_DB_URL, userId});
  await cleanupAllTestData();
  const large = await consoleListCounts('db', type, 50, {url: TEST_DB_URL, userId});
  expect(large.browse.dataStatements).toBe(small.browse.dataStatements);
  expect(large.dataStatements).toBeLessThanOrEqual(5 * small.dataStatements + 10);
});

it.each([
  [ElementType.AGENT, '---\nname: agents-00\ndescription: "secret\\u202eend"\n---\nBody',
    'description contains a hidden text-direction control'],
  [ElementType.MEMORY, 'metadata: {name: memories-00, description: [secret]}\nentries: []',
    'description has an invalid field value'],
] as const)('checks stored %s before the first browse and recognizes a repair without reloading', async (type, raw, reason) => {
  const fixture = await cacheFixture('db', {url: TEST_DB_URL, userId}, true);
  try {
    await fixture.seed(type, 2);
    const store = new ManagerBackedPortfolioElementStore({managers: fixture.managers, getCurrentUserId: () => userId});
    const service = new PortfolioService(store, new InMemoryUserIntegrationStore(), new InMemoryPortfolioSyncJobStore());
    const req = {consoleAuthentication: {userId}, query: {type}} as unknown as ConsoleRequest;
    const manager = fixture.managers[type];
    manager.clearCache();
    const reference = fixture.location(type, 0)!;
    const change = (rawContent: string) => withUserContext(getTestDb(), userId, tx => tx.update(elements)
      .set({rawContent}).where(eq(elements.id, reference)).returning({description: elements.description}));
    expect(await change(raw)).toEqual([{description: 'Counting fixture'}]);
    expect(manager.getInvalidElements()).toEqual([]);
    const reload = jest.spyOn(manager, 'listReport');
    fixture.counter.reset();
    const result = await service.listElements(req);
    expect(fixture.counter.snapshot().dataStatements).toBeLessThanOrEqual(type === ElementType.MEMORY ? 4 : 3);
    expect(reload).not.toHaveBeenCalled();
    expect(result).toMatchObject({status: 200, body: {complete: false, failures: [{reference, reason}],
      elements: [{name: fixture.name(type, 1), description: 'Counting fixture'}]}});
    expect(JSON.stringify(result)).not.toContain('secret');
    expect((await manager['storageLayer'].listSummaries()).map(row => row.name)).toEqual([fixture.name(type, 1)]);

    await manager.listReport();
    expect(manager.getInvalidElements()).toContainEqual(expect.objectContaining({filePath: reference, clientSafeReason: reason}));
    expect(await service.listElements(req)).toEqual(result);
    await change(type === ElementType.AGENT ? '---\nname: agents-00\ndescription: Safe\n---\nBody'
      : 'metadata: {name: memories-00, description: Safe}\nentries: []');
    expect(await service.listElements(req)).toMatchObject({body: {complete: true, failures: [],
      elements: [{name: fixture.name(type, 0)}, {name: fixture.name(type, 1)}]}});
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.dispose();
  }
});
