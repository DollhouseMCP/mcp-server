import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { withUserContext } from '../../../src/database/rls.js';
import { companionPushDevices as devices } from '../../../src/database/schema/companion.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { CompanionDeviceStore } from '../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import { createCompanionRouter } from '../../../src/web-console/modules/companion/CompanionRouter.js';
import { closeTestDb, ensureTestUser, ensureTestUserB, getTestDb } from './test-db-helpers.js';

const describePg = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;

describePg('Companion device registrations under PostgreSQL RLS', () => {
  let owner: string;
  let other: string;
  let store: CompanionDeviceStore;
  const token = randomBytes(32).toString('hex');
  const hash = createHash('sha256').update(token).digest('hex');
  const input = { bundle_id: 'org.example.app', apns_token: token, apns_environment: 'sandbox' as const };
  const read = () => withUserContext(getTestDb(), owner, tx =>
    tx.select().from(devices).where(eq(devices.deviceTokenHash, hash)));

  beforeAll(async () => {
    owner = await ensureTestUser();
    other = await ensureTestUserB();
    store = new CompanionDeviceStore(getTestDb());
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    for (const user of [owner, other]) {
      if (user) await withUserContext(getTestDb(), user, tx => tx.delete(devices).where(eq(devices.deviceTokenHash, hash)));
    }
  });
  afterAll(closeTestDb);

  it('returns identical HTTP errors for foreign and unknown IDs and never serializes credentials', async () => {
    const path = '/api/v1/companion/devices';
    const app = express();
    app.use('/api/v1/companion', createCompanionRouter({
      devices: store, windows: new InMemoryRateLimitStore(),
      auth: {
        name: 'fixture',
        validate: async sub => ({ ok: true, claims: {
          sub, scopes: ['companion:mobile'], credentialBinding: { clientId: 'dollhouse-companion' },
        } }),
        isCredentialActive: async () => true,
      },
      identity: {
        linkAccount: async () => {},
        resolveEnabledPrincipal: async sub => ({ sub, userId: sub === 'owner' ? owner : other, disabledAt: null, authzVersion: 1 }),
      },
    }));
    const client = request(app);
    const own = { Authorization: 'Bearer owner' };
    const foreign = { Authorization: 'Bearer other' };
    const created = await client.post(path).set(own).send(input).expect(200);
    const url = path + '/' + created.body.device_id;
    const denied = await client.delete(url).set(foreign).expect(404);
    const missing = await client.delete(path + '/' + randomUUID()).set(foreign).expect(404);
    expect(denied.body).toEqual(missing.body);
    const listed = await client.get(path).set(own).expect(200);
    expect(listed.body.devices).toEqual([{ ...created.body, app_version: null, last_seen_at: expect.any(String) }]);
    expect(listed.text).not.toContain(token);
    expect(listed.text).not.toContain(hash);
    expect(listed.text).not.toContain('device_token');
    expect(listed.text).not.toContain('apns_token');
    await client.delete(url).set(own).expect(200);
    const empty = await client.get(path).set(own).expect(200);
    expect(empty.body).toEqual({ devices: [] });
  });

  it('seals tokens, deduplicates by normalized digest, refreshes metadata and reactivates on registration', async () => {
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const registered = await store.register(owner, { ...input, apns_token: token.toUpperCase() });
    const [initial] = await read();
    expect(initial.deviceToken).not.toContain(token);
    expect(initial.deviceTokenHash).toBe(hash);
    expect(registered).toEqual({
      device_id: initial.id, registered_at: initial.createdAt, bundle_id: input.bundle_id,
      device_label: null, apns_environment: 'sandbox',
    });
    const [old] = await store.deliveryTargets(owner, 'sandbox');
    expect(old.token).toBe(token);
    expect(await store.deliveryTargets(owner, 'production')).toEqual([]);
    const updated = await store.register(owner, { ...input, app_version: '2.0', device_label: 'Phone' });
    expect(updated).toEqual({ ...registered, device_label: 'Phone' });
    expect(await old.revoke()).toBe(false);
    const rows = await read();
    expect(rows).toHaveLength(1);
    expect(rows[0].lastSeenAt.getTime()).toBeGreaterThanOrEqual(initial.lastSeenAt.getTime());
    expect(await store.list(owner)).toEqual([{ ...updated, app_version: '2.0', last_seen_at: rows[0].lastSeenAt }]);
    const [current] = await store.deliveryTargets(owner, 'sandbox');
    expect(await current.revoke()).toBe(true);
    expect((await read())[0].revokedAt).toBeInstanceOf(Date);
    expect(await store.list(owner)).toEqual([]);
    expect(await store.deliveryTargets(owner, 'sandbox')).toEqual([]);
    expect(await store.register(owner, input)).toEqual(registered);
    expect((await read())[0].revokedAt).toBeNull();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ details: 'Companion device registered' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ details: 'Companion device revoked' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain(token);
  });

  it('isolates identifiers, delivery and revocation across users and bundles', async () => {
    const a = await store.register(owner, input);
    expect(await store.list(other)).toEqual([]);
    expect(await store.deliveryTargets(other, 'sandbox')).toEqual([]);
    expect(await store.revoke(other, a.device_id)).toBe(false);
    const b = await store.register(other, input);
    expect(b.device_id).not.toBe(a.device_id);
    const c = await store.register(owner, { ...input, bundle_id: 'org.example.other' });
    expect(await store.revoke(owner, a.device_id)).toBe(true);
    expect(await store.revoke(owner, a.device_id)).toBe(false);
    expect(await store.list(owner)).toEqual([expect.objectContaining(c)]);
    expect(await store.list(other)).toEqual([expect.objectContaining(b)]);
  });
});
