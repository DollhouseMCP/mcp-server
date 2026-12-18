import { db } from '../harness/pg.js';
import { setupWorld, type World } from '../harness/world.js';

let world: World;
beforeAll(async () => {
  world = await setupWorld();
  // Generate some admin audit events to read back (each admin mutation writes one).
  await world.clients.admin.post(`/api/v1/admin/accounts/users/${world.userB.id}/roles/grant`, { body: { role: 'account_admin' } });
  await world.clients.admin.post(`/api/v1/admin/accounts/users/${world.userB.id}/roles/revoke`, { body: { role: 'account_admin' } });
});

const admin = () => world.clients.admin;
const UNKNOWN = '00000000-0000-4000-8000-000000000000';

describe('admin/audit — admin action log (HMAC chain)', () => {
  it('lists admin audit events', async () => {
    const res = await admin().get('/api/v1/admin/audit/admin');
    expect(res.status).toBe(200);
    expect(res.body).toBeTruthy();
  });

  it('an unknown admin audit event is 404', async () => {
    const res = await admin().get(`/api/v1/admin/audit/admin/${UNKNOWN}`);
    expect([404, 400]).toContain(res.status);
  });

  it('streams the admin audit export (SSE)', async () => {
    const res = await admin().readStream('/api/v1/admin/audit/admin/export', { maxEvents: 1, timeoutMs: 5000 });
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/event-stream');
  });
});

describe('admin/audit — approvals & authentication logs', () => {
  it('lists approval audit events', async () => {
    const res = await admin().get('/api/v1/admin/audit/approvals');
    expect(res.status).toBe(200);
  });

  it('an unknown approval audit event is 404', async () => {
    const res = await admin().get(`/api/v1/admin/audit/approvals/${UNKNOWN}`);
    expect([404, 400]).toContain(res.status);
  });

  it('lists authentication audit events', async () => {
    const res = await admin().get('/api/v1/admin/audit/authentication');
    expect(res.status).toBe(200);
  });
});

describe('Audit browsing uses the same elevated admin boundary as detail and export', () => {
  it.each(['admin', 'approvals', 'authentication'])('denies self sessions on %s even with filters', async feed => {
    const path = `/api/v1/admin/audit/${feed}?sortBy=result&sortDir=asc&q=${world.userA.id}`;
    for (const client of [world.clients.userB, world.clients.adminUnelevated]) {
      const response = await client.get(path);
      expect(response.status).toBe(401);
      expect(response.body).not.toHaveProperty('items');
    }
  });

  it('preserves literal Greek letters in search and exact filters through the secured router', async () => {
    const sql = db();
    const actor = `audit_α_${world.userA.id}`;
    const event = 'auth.α';
    await sql`INSERT INTO auth_identity_events (sub, type, timestamp)
      VALUES (${actor}, ${event}, ${Date.now()}), (${actor.replace('α', 'a')}, 'auth.a', ${Date.now()})`;
    const params = new URLSearchParams({ q: event, actor, event });
    const response = await admin().get(`/api/v1/admin/audit/authentication?${params}`);
    expect(response.status).toBe(200);
    expect(response.body.items).toMatchObject([{ actor_sub: actor, event }]);
  });

  it('keeps the elevated user and search criteria bound to a paged audit read', async () => {
    const path = '/api/v1/admin/audit/admin?limit=1&sortBy=occurred_at&sortDir=desc';
    const first = await admin().get(path);
    expect(first.status).toBe(200);
    const cursor = first.body.page.next_cursor;
    expect(cursor).toEqual(expect.any(String));
    const nextPath = `${path}&cursor=${encodeURIComponent(cursor)}`;
    const second = await admin().get(nextPath);
    expect(second.status).toBe(200);
    expect(second.body.items[0].sequence_id).toBeLessThan(first.body.items[0].sequence_id);
    expect((await admin().get(`${nextPath}&q=changed`)).status).toBe(400);
    expect((await world.clients.userB.get(nextPath)).status).toBe(401);
    expect((await admin().get(`${path}&user_id=${world.userB.id}`)).status).toBe(400);
  });
});
