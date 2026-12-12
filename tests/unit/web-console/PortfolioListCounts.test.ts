import { it } from '@jest/globals';
import { ALL_TYPES } from '../../helpers/counting/CacheFixture.js';
import { consoleListCounts } from '../../helpers/counting/ConsoleListCounts.js';

it.each(ALL_TYPES)('lists 50 %s with no projection reads', async type => {
  await consoleListCounts('file', type, 50);
});
