import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { drizzle } from 'drizzle-orm/pg-proxy';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import type { IngestOptions } from '../../../../src/web-console/modules/companion/CompanionIngestRouter.js';
import { PostgresCompanionReplyStore } from '../../../../src/web-console/modules/companion/CompanionReplyStore.js';
import { createCompanionRouter } from '../../../../src/web-console/modules/companion/CompanionRouter.js';
import { RecentAlerts } from '../../../../src/web-console/modules/companion/RecentAlerts.js';

const owner = 'b45af816-cdba-4377-a8c0-5b6a7f612f90';
const other = 'c58e8425-7fc5-4295-aa29-e2a73106403d';
const alert = '1569fd4b-cd25-4ed2-a8a1-2c604513219b';
const id = '8676e36b-45ef-4b06-aecc-7e1545585069';
const created = '2026-12-24T12:34:00.000Z';
const acked = '2026-12-24T12:35:00.000Z';
const envelope = {
  reply_id: id, key_id: 'bridge.01_x', alg: 'x25519-hkdf-sha256-aes256gcm-v1', source: 'zulip',
  epk: Buffer.alloc(32, 1).toString('base64url'), nonce: Buffer.alloc(12, 2).toString('base64url'),
  ct: Buffer.alloc(16, 3).toString('base64url'),
};
const receipt = { reply_id: id, alert_id: alert, status: 'queued', created_at: created, acked_at: null };
const metadata = [id, alert, 'queued', created, null];
const previous = [...metadata, envelope.source, envelope.key_id];
const base = '/api/v1/companion';
const post = base + '/alerts/' + alert.toUpperCase() + '/reply';
const history = base + '/alerts/' + alert.toUpperCase() + '/replies';
const poll = base + '/events/replies';
const ack = poll + '/' + id.toUpperCase() + '/ack';
const mobile = { Authorization: 'Bearer mobile' };
const token = 'dhc_ing_' + 'p'.repeat(43);
const producer = { Authorization: 'Bearer ' + token };

// Exercise the real store and its parameterized Drizzle queries. PostgreSQL integration
// tests verify the resulting rows, constraints, RLS policies and concurrent transactions.
function mailbox() {
  const statements: { sql: string; params: unknown[] }[] = [];
  const rows = jest.fn<() => Promise<unknown[][]>>().mockResolvedValue([]);
  const tx = drizzle(async (sql, params, method) => {
    statements.push({ sql, params });
    return { rows: method === 'all' ? await rows() : [] };
  });
  const db = { transaction: (work: (t: typeof tx) => Promise<unknown>) => work(tx) } as unknown as DatabaseInstance;
  return { store: new PostgresCompanionReplyStore(db), statements, rows };
}

function fixture(available = true, withIngest = true) {
  const { store, rows, statements } = mailbox();
  const principal = { userId: owner, sourceScope: 'zulip' };
  const tokens: IngestOptions['tokens'] = {
    authenticate: async value => value === token ? principal : null,
    mint: jest.fn<IngestOptions['tokens']['mint']>(), list: jest.fn<IngestOptions['tokens']['list']>(),
    revoke: jest.fn<IngestOptions['tokens']['revoke']>(),
  };
  const push = {
    dispatch: jest.fn<IngestOptions['push']['dispatch']>(),
    dispatchEncrypted: jest.fn<IngestOptions['push']['dispatchEncrypted']>(),
  };
  const app = express();
  const windows = new InMemoryRateLimitStore();
  app.use(base, createCompanionRouter({
    auth: {
      name: 'fixture',
      validate: async sub => ({ ok: true, claims: {
        sub, scopes: sub === 'mobile' ? ['companion:mobile'] : ['mcp'],
        credentialBinding: { clientId: 'dollhouse-companion' },
      } }),
      isCredentialActive: async () => true,
    },
    identity: {
      linkAccount: async () => {},
      resolveEnabledPrincipal: async sub => ({ sub, userId: owner, disabledAt: null, authzVersion: 1 }),
    },
    windows,
    replies: available ? store : undefined,
    ingest: withIngest ? { tokens, push, alerts: new RecentAlerts() } : undefined,
  }));
  const client = request(app);
  return {
    rows, statements, principal, client, windows,
    submit: () => client.post(post).set(mobile),
    list: () => client.get(history).set(mobile),
    poll: () => client.get(poll).set(producer),
    ack: () => client.post(ack).set(producer),
  };
}

describe('Companion encrypted replies', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
    jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts only a mobile submission, normalizes UUIDs and retries without replacing the envelope', async () => {
    await f.client.post(post).send(envelope).expect(401);
    await f.client.get(history).set(producer).expect(403);
    expect(f.statements).toHaveLength(0);
    f.rows.mockResolvedValueOnce([]).mockResolvedValueOnce([[199]]).mockResolvedValueOnce([metadata]);
    const accepted = { accepted: true, deduplicated: false, ...receipt };
    await f.submit().send({ ...envelope, reply_id: id.toUpperCase() }).expect('Cache-Control', 'no-store').expect(202, accepted);
    const insert = f.statements.find(s => s.sql.startsWith('insert'));
    expect(insert?.params).toEqual(expect.arrayContaining([id, owner, alert, envelope.ct]));
    expect(insert?.sql).toContain("interval '24 hours'");
    f.rows.mockResolvedValueOnce([previous]);
    await f.submit().send({ ...envelope, ct: 'A'.repeat(2800) }).expect(202, { ...accepted, deduplicated: true });
    f.rows.mockResolvedValueOnce([[id, alert, 'acked', created, acked, envelope.source, envelope.key_id]]);
    await f.submit().send(envelope).expect(202, { ...accepted, deduplicated: true, status: 'acked', acked_at: acked });
    expect(f.statements.filter(s => s.sql.startsWith('insert'))).toHaveLength(1);
  });

  it.each([{ alert_id: other }, { source: 'agent' }, { key_id: 'rotated' }])('rejects a conflicting retry %j', async patch => {
    f.rows.mockResolvedValueOnce([previous]);
    const { alert_id, ...fields } = { alert_id: alert.toUpperCase(), ...patch };
    await f.client.post(post.replace(alert.toUpperCase(), alert_id)).set(mobile)
      .send({ ...envelope, ...fields }).expect(409, { code: 'reply_conflict' });
    expect(f.rows).toHaveBeenCalledTimes(1);
  });

  it('prunes first and refuses a 201st queued reply', async () => {
    f.rows.mockResolvedValueOnce([]).mockResolvedValueOnce([[200]]);
    await f.submit().send(envelope).expect(429, { code: 'reply_queue_full' });
    const prune = f.statements.find(s => s.sql.startsWith('delete'));
    expect(prune?.sql).toContain('"expires_at" <= now()');
    expect(prune?.params).toEqual([owner]);
    expect(f.statements.at(-1)?.params).toEqual([owner, 'queued']);
  });

  it('shares the existing user and producer rate limits before accessing the mailbox', async () => {
    const full = Array.from({ length: 60 }, () => Date.now());
    for (const scope of ['companion:user', 'companion:ingest']) {
      await f.windows.update(scope, owner, () => ({ state: full, result: true }), { expiresAt: Date.now() + 120_000 });
    }
    await f.submit().send(envelope).expect(429, { code: 'companion_rate_limited' });
    await f.list().expect(429, { code: 'companion_rate_limited' });
    await f.poll().expect(429, { code: 'ingest_rate_limited' });
    await f.ack().expect(429, { code: 'ingest_rate_limited' });
    expect(f.statements).toHaveLength(0);
  });

  it('rejects malformed IDs, plaintext, noncanonical encodings and oversized or compressed bodies', async () => {
    await f.client.post(base + '/alerts/bad/reply').set(mobile).send(envelope).expect(400, { code: 'invalid_alert_id' });
    await f.client.get(base + '/alerts/bad/replies').set(mobile).expect(400, { code: 'invalid_alert_id' });
    await f.submit().type('json').send('{"ct":').expect(400, { code: 'invalid_reply' });
    await f.submit().type('text').send(JSON.stringify(envelope)).expect(400, { code: 'invalid_reply' });
    for (const patch of [
      { reply_id: 'bad' }, { source: 'email' }, { key_id: '' }, { key_id: 'bad/key' }, { key_id: 'k'.repeat(65) },
      { alg: 'other' }, { epk: 'A'.repeat(43) }, { epk: envelope.epk + '=' }, { epk: 'B'.repeat(43) },
      { nonce: 'A'.repeat(15) }, { nonce: envelope.nonce + '=' }, { nonce: '+'.repeat(16) },
      { ct: 'A'.repeat(21) }, { ct: 'A'.repeat(2801) }, { ct: 'B'.repeat(22) }, { ct: envelope.ct + '=' },
      { body: 'private' }, { target: 'private' }, { thread_id: 'private' }, { user_id: other }, { alert_id: alert },
    ]) {
      await f.submit().send({ ...envelope, ...patch }).expect(400, { code: 'invalid_reply' });
    }
    await f.submit().set('Content-Encoding', 'gzip').send(envelope).expect(415);
    await f.submit().send({ ...envelope, ct: 'A'.repeat(8192) }).expect(413, { code: 'request_too_large' });
    expect(f.statements).toHaveLength(0);
  });

  it('selects only unexpired status metadata for the mobile alert history, newest first', async () => {
    f.rows.mockResolvedValueOnce([[id, alert, 'acked', created, acked]]);
    await f.list().expect('Cache-Control', 'no-store')
      .expect(200, { replies: [{ ...receipt, status: 'acked', acked_at: acked }] });
    const query = f.statements.at(-1);
    expect(query?.params).toEqual([owner, alert, 50]);
    expect(query?.sql).not.toMatch(/"(epk|nonce|ct|key_id|source|alg)"/u);
    expect(query?.sql).toContain('"expires_at" > now()');
    expect(query?.sql).toContain('"created_at" desc');
  });

  it('polls queued envelopes with the authenticated user, source and bounded limit', async () => {
    await f.client.get(poll).set(mobile).expect(401);
    await f.client.post(ack).expect(401);
    for (const query of ['limit=0', 'limit=51', 'limit=1.5', 'limit=-1', 'limit=1&limit=2', 'limit=', 'source=zulip']) {
      await f.poll().query(query).expect(400, { code: 'invalid_query' });
    }
    expect(f.statements).toHaveLength(0);
    const { source, key_id, alg, epk, nonce, ct } = envelope;
    f.rows.mockResolvedValueOnce([[id, alert, source, key_id, alg, epk, nonce, ct, created]]);
    await f.poll().expect('Cache-Control', 'no-store').expect(200, { replies: [{ ...envelope, alert_id: alert, created_at: created }] });
    const scoped = f.statements.at(-1);
    expect(scoped?.params).toEqual([owner, 'zulip', 'queued', 20]);
    expect(scoped?.sql).toContain('"expires_at" > now()');
    expect(scoped?.sql).toMatch(/"created_at" asc, .*"reply_id" asc/u);
    f.principal.sourceScope = 'generic';
    await f.poll().query({ limit: 50 }).expect(200);
    expect(f.statements.at(-1)?.params).toEqual([owner, 'queued', 50]);
    f.principal.userId = other;
    await f.poll().query({ limit: 1 }).expect(200, { replies: [] });
    expect(f.statements.at(-1)?.params).toEqual([other, 'queued', 1]);
  });

  it('accepts empty and strict JSON ACKs, wipes all three encrypted fields and preserves the first ACK time', async () => {
    const result = { acked: true, already_acked: false, reply_id: id, acked_at: acked };
    f.rows.mockResolvedValueOnce([['queued', null]]).mockResolvedValueOnce([[acked]]);
    await f.ack().expect('Cache-Control', 'no-store').expect(200, result);
    const update = f.statements.at(-1);
    expect(update?.sql).toMatch(/set "epk" = \$1, "nonce" = \$2, "ct" = \$3/u);
    expect(update?.sql).toContain('coalesce(');
    expect(update?.params).toEqual([null, null, null, 'acked', owner, 'zulip', id]);
    f.rows.mockResolvedValueOnce([['acked', acked]]);
    await f.ack().send({}).expect(200, { ...result, already_acked: true });
    expect(f.statements.filter(s => s.sql.startsWith('update'))).toHaveLength(1);
    f.principal.sourceScope = 'agent';
    await f.ack().expect(404, { code: 'reply_not_found' });
    expect(f.statements.at(-1)?.params).toEqual([owner, 'agent', id]);
    f.principal.userId = other;
    f.principal.sourceScope = 'generic';
    await f.ack().expect(404, { code: 'reply_not_found' });
    expect(f.statements.at(-1)?.params).toEqual([other, id]);
  });

  it('rejects malformed or nonempty ACKs before touching the mailbox', async () => {
    await f.client.post(poll + '/bad/ack').set(producer).expect(400, { code: 'invalid_reply_id' });
    await f.ack().type('text').send('{}').expect(415, { code: 'json_required' });
    await f.ack().send({ user_id: owner }).expect(400, { code: 'invalid_request' });
    await f.ack().send([]).expect(400);
    await f.ack().type('json').send('null').expect(400);
    await f.ack().type('json').send('{').expect(400);
    expect(f.statements).toHaveLength(0);
  });

  it.each([true, false])('fails closed with no reply store (ingest enabled = %s)', async withIngest => {
    const missing = fixture(false, withIngest);
    for (const call of [missing.submit().send(envelope), missing.list(), missing.poll(), missing.ack()]) {
      await call.expect('Cache-Control', 'no-store').expect(503, { code: 'companion_unavailable' });
    }
  });

  it('keeps producer tokens and encrypted data out of errors and audit events', async () => {
    f.rows.mockRejectedValue(new Error(token + JSON.stringify(envelope)));
    for (const call of [f.submit().send(envelope), f.poll(), f.ack()]) {
      await call.expect('Cache-Control', 'no-store').expect(503, { code: 'companion_unavailable' });
    }
    const audit = JSON.stringify(jest.mocked(SecurityMonitor.logSecurityEvent).mock.calls);
    for (const secret of [token, envelope.epk, envelope.nonce, envelope.ct]) expect(audit).not.toContain(secret);
  });
});
