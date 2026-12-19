import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { companionIngestTokens, companionPushDevices } from '../../../src/database/schema/index.js';
import { closeTestDb, ensureTestUser, ensureTestUserB, getTestDb } from './test-db-helpers.js';

const describePg = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;

describePg('0074 Companion tenant isolation', () => {
  let owner: string;
  let other: string;
  const deviceId = randomUUID();
  const ingestId = randomUUID();
  const tokenHash = randomBytes(32).toString('hex');
  const device = {
    deviceToken: randomUUID(), deviceTokenHash: randomBytes(32).toString('hex'),
    apnsEnvironment: 'sandbox' as const, bundleId: 'test.companion',
  };
  const ingest = { tokenHash, label: 'mobile', sourceScope: 'generic', expiresAt: new Date(Date.now() + 60_000) };

  beforeAll(async () => {
    owner = await ensureTestUser();
    other = await ensureTestUserB();
    await withUserContext(getTestDb(), owner, async tx => {
      await tx.insert(companionPushDevices).values({ ...device, id: deviceId, userId: owner });
      await tx.insert(companionIngestTokens).values({ ...ingest, id: ingestId, userId: owner });
    });
  });

  afterAll(async () => {
    try {
      if (owner) await withUserContext(getTestDb(), owner, async tx => {
        await tx.delete(companionPushDevices).where(eq(companionPushDevices.id, deviceId));
        await tx.delete(companionIngestTokens).where(eq(companionIngestTokens.id, ingestId));
      });
    } finally {
      await closeTestDb();
    }
  });

  it.each([
    ['companion_push_devices', deviceId],
    ['companion_ingest_tokens', ingestId],
  ])('forces owner-only reads and writes on %s', async (table, id) => {
    const name = sql.identifier(table);
    const db = getTestDb();
    const flags = await db.execute(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ${table}::regclass`);
    expect(flags[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    const read = sql`SELECT user_id FROM ${name} WHERE id = ${id}`;
    expect(await db.execute(read)).toHaveLength(0);
    await withUserContext(db, other, async tx => {
      expect(await tx.execute(read)).toHaveLength(0);
      expect(await tx.execute(sql`UPDATE ${name} SET revoked_at = NOW() WHERE id = ${id} RETURNING id`)).toHaveLength(0);
      expect(await tx.execute(sql`DELETE FROM ${name} WHERE id = ${id} RETURNING id`)).toHaveLength(0);
    });
    await withUserContext(db, owner, async tx => {
      expect((await tx.execute(read))[0]).toMatchObject({ user_id: owner });
      expect(await tx.execute(sql`UPDATE ${name} SET revoked_at = NOW() WHERE id = ${id} RETURNING id`)).toHaveLength(1);
    });
    await expect(withUserContext(db, owner, tx =>
      tx.execute(sql`UPDATE ${name} SET user_id = ${other} WHERE id = ${id}`),
    )).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('enforces device uniqueness per user and bundle, and global ingest hash uniqueness', async () => {
    await expect(withUserContext(getTestDb(), owner, tx =>
      tx.insert(companionPushDevices).values({ ...device, userId: owner }),
    )).rejects.toMatchObject({ cause: { code: '23505' } });
    await expect(withUserContext(getTestDb(), other, tx =>
      tx.insert(companionIngestTokens).values({ ...ingest, userId: other }),
    )).rejects.toMatchObject({ cause: { code: '23505' } });
  });

  it('rejects non-digest ingest values', async () => {
    await expect(withUserContext(getTestDb(), owner, tx =>
      tx.insert(companionIngestTokens).values({ ...ingest, userId: owner, tokenHash: 'invalid' }),
    )).rejects.toMatchObject({ cause: { code: '23514' } });
  });
});
