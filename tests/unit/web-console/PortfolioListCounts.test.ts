import { expect, it } from '@jest/globals';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { DatabaseInstance } from '../../../src/database/connection.js';
import { DatabaseMemoryStorageLayer } from '../../../src/storage/DatabaseMemoryStorageLayer.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { ALL_TYPES } from '../../helpers/counting/CacheFixture.js';
import { consoleListCounts } from '../../helpers/counting/ConsoleListCounts.js';

it.each(ALL_TYPES)('lists 50 %s with no projection reads', async type => {
  await consoleListCounts('file', type, 50);
});

const owner = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';
const cards = { verifySources: true, includeMemoryEntryCounts: false };

// Exercise the generated SQL, transaction boundaries and row projection without a PostgreSQL service.
function hostedFixture(type: string, rowOwner = owner) {
  const queries: string[] = [];
  const tx = drizzle(async (sql, params, method) => {
    if (method !== 'all') return { rows: [] };
    queries.push(sql);
    expect(params).toContain(owner);
    if (sql.includes('from "element_tags"')) return { rows: [[id, 'review']] };
    expect(params).toContain(type);
    const source = type === 'memories' ? 'metadata: {name: Example}\nentries: []' : '---\nname: Example\n---\nPrivate body';
    return { rows: [[id, 'Example', source, 'Indexed', null, '1.0.0', 'Reviewer',
      '2026-01-01T00:00:00Z', 64, null, null, null, rowOwner]] };
  });
  const db = { transaction: (read: (t: typeof tx) => Promise<unknown>) => read(tx) } as unknown as DatabaseInstance;
  const layer = type === 'memories' ? new DatabaseMemoryStorageLayer(db, () => owner)
    : new DatabaseStorageLayer(db, () => owner, type);
  return { layer, queries };
}

it.each(ALL_TYPES)('indexes hosted %s from just the summary and tag queries', async type => {
  const { layer, queries } = hostedFixture(type);
  const cold = await layer.readCollection(cards);
  expect(cold).toMatchObject({ complete: true, diff: { added: [id] },
    entries: [{ name: 'Example', description: 'Indexed', tags: ['review'] }] });
  expect(JSON.stringify(cold.entries)).not.toContain('Private body');
  expect(layer.getPathByName('Example')).toBe(id);
  expect(queries).toHaveLength(2);
  expect(queries[0]).toContain('from "elements"');
  expect(queries[1]).toContain('from "element_tags"');
  queries.length = 0;
  expect(await layer.readCollection(cards)).toMatchObject({ diff: { added: [], modified: [] }, entries: cold.entries });
  expect(queries).toHaveLength(2);
});

it('refuses a foreign summary before indexing it or querying its tags', async () => {
  const { layer, queries } = hostedFixture('skills', '33333333-3333-4333-8333-333333333333');
  await expect(layer.readCollection(cards)).rejects.toThrow('index owner');
  expect(layer.getPathByName('Example')).toBeUndefined();
  expect(queries).toHaveLength(1);
});
