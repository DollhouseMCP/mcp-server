import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { withUserContext } from '../../../src/database/rls.js';
import { companionAlertReplies as replies, companionIngestTokens, companionPushDevices } from '../../../src/database/schema/index.js';
import { PostgresCompanionReplyStore, pruneExpired } from '../../../src/web-console/modules/companion/CompanionReplyStore.js';
import { closeTestDb, ensureTestUser, ensureTestUserB, getTestAdminDb, getTestDb } from './test-db-helpers.js';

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

describePg('0080 Companion encrypted reply mailbox', () => {
  let owner: string;
  let other: string;
  let store: PostgresCompanionReplyStore;
  const alertId = randomUUID();
  const replyId = randomUUID();
  const input = {
    reply_id: replyId, source: 'zulip', key_id: 'bridge-1', alg: 'x25519-hkdf-sha256-aes256gcm-v1',
    epk: Buffer.alloc(32, 1).toString('base64url'), nonce: Buffer.alloc(12, 2).toString('base64url'),
    ct: Buffer.alloc(16, 3).toString('base64url'),
  } as const;
  const read = (userId = owner) => withUserContext(getTestDb(), userId, tx =>
    tx.select().from(replies).where(eq(replies.replyId, replyId)));

  beforeAll(async () => {
    owner = await ensureTestUser();
    other = await ensureTestUserB();
    store = new PostgresCompanionReplyStore(getTestDb());
  });
  afterEach(async () => {
    for (const user of [owner, other]) {
      await withUserContext(getTestDb(), user, tx => tx.delete(replies).where(eq(replies.alertId, alertId)));
    }
  });
  afterAll(closeTestDb);

  it('forces owner-only reads and writes even when two mailboxes use the same reply ID', async () => {
    const db = getTestDb();
    const flags = await db.execute(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE oid = 'companion_alert_replies'::regclass`);
    expect(flags[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    expect(await store.submit(owner, alertId, input)).toMatchObject({ accepted: true, deduplicated: false });
    const [original] = await read();
    expect(await db.select().from(replies)).toHaveLength(0);
    await withUserContext(db, other, async tx => {
      expect(await tx.select().from(replies).where(eq(replies.replyId, replyId))).toHaveLength(0);
      expect(await tx.delete(replies).where(eq(replies.replyId, replyId)).returning()).toHaveLength(0);
    });
    await expect(withUserContext(db, owner, tx =>
      tx.update(replies).set({ userId: other }).where(eq(replies.replyId, replyId)),
    )).rejects.toMatchObject({ cause: { code: '42501' } });
    const otherInput = { ...input, ct: Buffer.alloc(16, 4).toString('base64url') };
    expect(await store.submit(other, alertId, otherInput)).toMatchObject({
      accepted: true, deduplicated: false, reply_id: replyId, status: 'queued',
    });
    expect(await read(other)).toMatchObject([{ userId: other, replyId, ct: otherInput.ct }]);
    expect(await read()).toEqual([original]);
  });

  it('rejects unknown sources, invalid states, incomplete envelopes and partial wipes', async () => {
    await store.submit(owner, alertId, input);
    const cleared = { epk: null, nonce: null, ct: null, status: 'acked' as const };
    for (const patch of [
      { source: sql`'unknown'` }, { status: sql`'sent'` }, { epk: null }, { nonce: null }, { ct: null },
      cleared, ...['epk', 'nonce', 'ct'].map(key => ({ ...cleared, ackedAt: new Date(), [key]: 'retained' })),
    ]) {
      await expect(withUserContext(getTestDb(), owner, tx =>
        tx.update(replies).set(patch).where(eq(replies.replyId, replyId)),
      )).rejects.toMatchObject({ cause: { code: '23514' } });
    }
  });

  it('rejects expiry at or before creation and ACK timestamps on queued replies', async () => {
    await store.submit(owner, alertId, input);
    for (const patch of [
      { expiresAt: replies.createdAt }, { expiresAt: sql`created_at - interval '1 second'` }, { ackedAt: new Date() },
    ]) {
      await expect(withUserContext(getTestDb(), owner, tx =>
        tx.update(replies).set(patch).where(eq(replies.replyId, replyId)),
      )).rejects.toMatchObject({ cause: { code: '23514' } });
    }
  });

  it('serializes retries, preserves the original envelope and enforces all three conflict fields', async () => {
    const results = await Promise.all([store.submit(owner, alertId, input), store.submit(owner, alertId, input)]);
    expect(results).toEqual(expect.arrayContaining([false, true].map(deduplicated =>
      expect.objectContaining({ accepted: true, deduplicated }))));
    const [row] = await read();
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(86_400_000);
    const retry = await store.submit(owner, alertId, { ...input, ct: Buffer.alloc(16, 4).toString('base64url') });
    expect(retry).toEqual({ accepted: true, deduplicated: true, reply_id: replyId, alert_id: alertId,
      created_at: row.createdAt, acked_at: null, status: 'queued' });
    expect(await store.submit(owner, randomUUID(), input)).toEqual({ code: 'reply_conflict' });
    expect(await store.submit(owner, alertId, { ...input, source: 'agent' })).toEqual({ code: 'reply_conflict' });
    expect(await store.submit(owner, alertId, { ...input, key_id: 'new' })).toEqual({ code: 'reply_conflict' });
    expect(await read()).toEqual([row]);
  });

  it('scopes polling and ACK, wipes all encrypted fields once, and never resurrects an ACK on retry', async () => {
    await store.submit(owner, alertId, input);
    await withUserContext(getTestDb(), owner, tx => tx.update(replies).set({
      createdAt: sql`now() - interval '1 hour'`, expiresAt: sql`now() + interval '23 hours'`,
    }).where(eq(replies.replyId, replyId)));
    const [row] = await read();
    const agent = { ...input, reply_id: randomUUID(), source: 'agent' as const };
    await store.submit(owner, alertId, agent);
    const first = { ...input, alert_id: alertId, created_at: row.createdAt };
    expect(await store.listPendingForProducer(owner, 'zulip')).toEqual([first]);
    expect(await store.listPendingForProducer(owner, 'generic')).toEqual([first,
      { ...agent, alert_id: alertId, created_at: expect.any(Date) }]);
    expect(await store.listPendingForProducer(other, 'generic')).toEqual([]);
    expect(await store.listForAlert(other, alertId)).toEqual([]);
    expect(await store.listForAlert(owner, randomUUID())).toEqual([]);
    expect(await store.ack(other, 'generic', replyId)).toBeNull();
    expect(await store.ack(owner, 'agent', replyId)).toBeNull();
    expect(await store.ack(owner, 'generic', randomUUID())).toBeNull();
    expect(await read()).toEqual([row]);
    const acks = await Promise.all([store.ack(owner, 'zulip', replyId), store.ack(owner, 'generic', replyId)]);
    const [wiped] = await read();
    expect(wiped).toEqual({ ...row, status: 'acked', ackedAt: expect.any(Date), epk: null, nonce: null, ct: null });
    expect(acks).toEqual(expect.arrayContaining([false, true].map(already_acked =>
      ({ acked: true, already_acked, reply_id: replyId, acked_at: wiped.ackedAt }))));
    const status = { reply_id: replyId, alert_id: alertId, status: 'acked', created_at: row.createdAt, acked_at: wiped.ackedAt };
    expect(await store.submit(owner, alertId, input)).toEqual({ accepted: true, deduplicated: true, ...status });
    expect(await store.listPendingForProducer(owner, 'zulip')).toEqual([]);
    expect(await store.listForAlert(owner, alertId)).toEqual([
      { reply_id: agent.reply_id, alert_id: alertId, status: 'queued', created_at: expect.any(Date), acked_at: null },
      status,
    ]);
  });

  it('bounds concurrent submissions and orders equal timestamps deterministically at both read limits', async () => {
    const ids = Array.from({ length: 199 }, () => randomUUID()).sort();
    await withUserContext(getTestDb(), owner, tx => tx.insert(replies).values(ids.map(id => ({
      userId: owner, alertId, replyId: id, source: input.source, keyId: input.key_id, alg: input.alg,
      epk: input.epk, nonce: input.nonce, ct: input.ct, createdAt: sql`now() - interval '1 hour'`,
      expiresAt: sql`now() + interval '23 hours'`,
    }))));
    const last = await Promise.all([replyId, randomUUID()].map(id => store.submit(owner, alertId, { ...input, reply_id: id })));
    expect(last).toEqual(expect.arrayContaining([{ code: 'reply_queue_full' }, expect.objectContaining({ accepted: true })]));
    const retry = { ...input, reply_id: ids[0] };
    expect(await store.submit(owner, alertId, retry)).toMatchObject({ deduplicated: true });
    expect((await store.listPendingForProducer(owner, 'generic')).map(row => row.reply_id)).toEqual(ids.slice(0, 20));
    expect((await store.listForAlert(owner, alertId)).map(row => row.reply_id))
      .toEqual([expect.any(String), ...ids.slice(-49).reverse()]);
    const extra = { ...input, reply_id: randomUUID() };
    expect(await store.submit(other, alertId, { ...input, reply_id: randomUUID() })).toMatchObject({ accepted: true });
    await store.ack(owner, 'generic', ids[0]);
    expect(await store.submit(owner, alertId, extra)).toMatchObject({ accepted: true });
  });

  it('prunes on submit and sweeps expired ACKs without deleting live replies with the same ID', async () => {
    await store.submit(owner, alertId, input);
    await store.submit(other, alertId, input);
    expect(await store.ack(other, 'generic', replyId)).toMatchObject({ acked: true });
    for (const user of [owner, other]) {
      await withUserContext(getTestDb(), user, tx => tx.update(replies).set({
        createdAt: sql`now() - interval '24 hours'`, expiresAt: sql`now()`,
      }).where(eq(replies.alertId, alertId)));
      expect(await store.listForAlert(user, alertId)).toEqual([]);
      expect(await store.listPendingForProducer(user, 'generic')).toEqual([]);
    }
    expect(await store.ack(owner, 'generic', replyId)).toBeNull();
    expect(await store.submit(owner, alertId, input)).toMatchObject({ deduplicated: false });
    expect(await pruneExpired(getTestAdminDb())).toBeGreaterThanOrEqual(1);
    expect(await read(other)).toHaveLength(0);
    expect(await read()).toHaveLength(1);
  });
});
