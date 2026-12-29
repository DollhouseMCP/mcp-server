import { afterAll, afterEach, beforeAll, expect, it } from '@jest/globals';
import { ALL_TYPES } from '../../helpers/counting/CacheFixture.js';
import { consoleListCounts } from '../../helpers/counting/ConsoleListCounts.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, TEST_DB_URL } from './test-db-helpers.js';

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
