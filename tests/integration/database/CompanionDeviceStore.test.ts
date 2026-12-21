import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { withUserContext } from '../../../src/database/rls.js';
import { purgeUserScopedData } from '../../../src/database/userDataPurge.js';
import { users } from '../../../src/database/schema/users.js';
import { companionPushDevices as devices } from '../../../src/database/schema/companion.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { AuthChallenges } from '../../../src/web-console/modules/companion/AuthChallenges.js';
import { CompanionAuthChallengeStore } from '../../../src/web-console/modules/companion/CompanionAuthChallengeStore.js';
import { signingPublicKey } from '../../../src/web-console/modules/companion/authChallengeCrypto.js';
import { CompanionDeviceStore } from '../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import { createCompanionRouter } from '../../../src/web-console/modules/companion/CompanionRouter.js';
import { closeTestDb, ensureTestUser, ensureTestUserB, getTestAdminDb, getTestDb } from './test-db-helpers.js';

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

  it('audits signing key enrollment and rotation once each, without disclosing key material', async () => {
    const log = jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
    const publicKey = () => signingPublicKey.parse(
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }),
    );
    const registration = { ...input, device_signing_key_id: randomUUID(), device_signing_public_key: publicKey() };
    const device = await store.register(owner, registration);
    await store.register(owner, input);
    await store.register(owner, registration);
    const replacement = publicKey();
    await store.register(owner, { ...registration, device_signing_public_key: replacement });
    expect((await read())[0].deviceSigningPublicKey).toEqual(replacement);
    const events = log.mock.calls.map(([event]) => event).filter(event => event.details.startsWith('Companion signing key'));
    expect(events.map(event => event.details)).toEqual(['Companion signing key enrolled', 'Companion signing key rotated']);
    for (const event of events) expect(event.metadata).toEqual({ user_id: owner, device_id: device.device_id });
    expect(JSON.stringify(log.mock.calls)).not.toContain(replacement.x);
  });

  it('commits a signed wrong choice even with a reused key and purges only the owner’s challenges', async () => {
    const db = getTestAdminDb();
    const [{ id }] = await db.insert(users).values({ username: randomUUID(), displayName: 'Purge test' }).returning();
    const rows = new CompanionAuthChallengeStore(getTestDb(), db);
    const service = new AuthChallenges(rows, 'https://example.test', new InMemoryRateLimitStore(), { dispatch: async () => 1 });
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const keyId = randomUUID();
    const device = await store.register(id, { ...input, device_signing_key_id: keyId,
      device_signing_public_key: signingPublicKey.parse(pair.publicKey.export({ format: 'jwk' })) });
    const key = randomUUID();
    const create = () => service.createPushMfaChallenge(id, 'Browser');
    const decide = (challenge: NonNullable<Awaited<ReturnType<typeof create>>>, choice: string) => {
      const message = ['dollhouse-auth-v1', challenge.challenge_id, service.origin, 'approve', challenge.expires_at, choice].join('\n');
      return service.decide(id, challenge.challenge_id, {
        action: 'approve', device_id: device.device_id, key_id: keyId, confirmation_method: 'biometric',
        idempotencyKey: key, number_choice: choice,
        signature: sign('sha256', Buffer.from(message), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
      });
    };
    const first = (await create())!;
    expect((await decide(first, first.expected_number)).status).toBe(200);
    const second = (await create())!;
    const wrong = second.expected_number === '00' ? '01' : '00';
    expect((await decide(second, wrong)).status).toBe(400);
    expect(await rows.inspect(id, second.challenge_id)).toMatchObject({ status: 'denied', resolvedAt: expect.any(Date) });
    expect((await decide(second, second.expected_number)).status).toBe(409);
    const foreign = (await service.createPushMfaChallenge(other, 'Browser'))!;
    await db.transaction(tx => purgeUserScopedData(tx, id));
    expect(await rows.inspect(id, first.challenge_id)).toBeUndefined();
    expect(await rows.inspect(id, second.challenge_id)).toBeUndefined();
    expect(await rows.inspect(other, foreign.challenge_id)).toMatchObject({ status: 'pending' });
    await db.delete(users).where(eq(users.id, id));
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
