import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { InMemoryRateLimitStore } from '../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { PostgresAuthStorageLayer } from '../../../src/auth/embedded-as/storage/PostgresAuthStorageLayer.js';
import { PostgresRateLimitStore } from '../../../src/auth/embedded-as/storage/PostgresRateLimitStore.js';
import { env } from '../../../src/config/env.js';
import { withSystemContext } from '../../../src/database/admin.js';
import { withUserContext } from '../../../src/database/rls.js';
import { purgeUserScopedData } from '../../../src/database/userDataPurge.js';
import { users } from '../../../src/database/schema/users.js';
import { userAdminRoles } from '../../../src/database/schema/webConsole.js';
import { PostgresConsoleAccountAdminStore } from '../../../src/web-console/stores/PostgresConsoleAccountAdminStore.js';
import { companionAuthChallenges as challenges, companionPushDevices as devices } from '../../../src/database/schema/companion.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { HmacConsoleOpaqueValueService } from '../../../src/web-console/security/ConsoleOpaqueValues.js';
import { AuthChallenges } from '../../../src/web-console/modules/companion/AuthChallenges.js';
import { CompanionAuthChallengeStore, CompanionChallengeRetentionStore } from '../../../src/web-console/modules/companion/CompanionAuthChallengeStore.js';
import { signingPublicKey } from '../../../src/web-console/modules/companion/authChallengeCrypto.js';
import { CompanionDeviceStore } from '../../../src/web-console/modules/companion/CompanionDeviceStore.js';
import { pushKey } from '../../helpers/web-console/companionPush.js';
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

  it('restricts encrypted delivery targets by owner, environment and device and clears keys on APNs revocation', async () => {
    const key = pushKey();
    const { device_id } = await store.register(owner, { ...input, push_encryption_key: key });
    const guest = await store.register(other, { ...input, push_encryption_key: key });
    await store.register(owner, { ...input, bundle_id: 'org.example.other', push_encryption_key: key });
    const ids = [guest.device_id, device_id];
    expect(await store.deliveryTargets(owner, 'production', false, ids)).toEqual([]);
    const targets = () => store.deliveryTargets(owner, 'sandbox', false, ids);
    const before = await targets();
    expect(before).toEqual([expect.objectContaining({ id: device_id, pushKey: key })]);
    const rotated = pushKey();
    await store.register(owner, { ...input, push_encryption_key: rotated });
    expect(await before[0].revoke()).toBe(false);
    const [active] = await targets();
    expect(active.pushKey).toEqual(rotated);
    expect(await active.revoke()).toBe(true);
    expect(await targets()).toEqual([]);
    expect((await read()).find(row => row.id === device_id)?.pushEncryptionKey).toBeNull();
  });

  it('audits signing key enrollment and rotation once each, without disclosing key material', async () => {
    SecurityMonitor.clearAllEventsForTesting();
    const publicKey = () => signingPublicKey.parse(
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }),
    );
    const registration = { ...input, device_signing_key_id: randomUUID(), device_signing_public_key: publicKey() };
    expect(await store.hasSigningKey(owner)).toBe(false);
    const device = await store.register(owner, registration);
    expect(await store.hasSigningKey(owner)).toBe(true);
    await store.register(owner, input);
    await store.register(owner, registration);
    const replacement = publicKey();
    await store.register(owner, { ...registration, device_signing_public_key: replacement });
    expect((await read())[0].deviceSigningPublicKey).toEqual(replacement);
    const second = await store.register(other, registration);
    await store.register(other, { ...registration, device_signing_public_key: replacement });
    const events = SecurityMonitor.getRecentEvents().filter(event => event.details.startsWith('Companion signing key'));
    expect(events).toHaveLength(4);
    for (const [user, id] of [[owner, device.device_id], [other, second.device_id]]) {
      const changes = events.filter(event => event.metadata?.user_id === user);
      expect(changes.map(event => event.details)).toEqual(['Companion signing key enrolled', 'Companion signing key rotated']);
      for (const event of changes) expect(event.metadata).toEqual({ user_id: user, device_id: id });
    }
    expect(JSON.stringify(SecurityMonitor.getRecentEvents())).not.toContain(replacement.x);
    await store.revoke(owner, device.device_id);
    await store.revoke(other, second.device_id);
    expect(await store.hasSigningKey(owner)).toBe(false);
    const revoked = SecurityMonitor.getRecentEvents().filter(event => event.details === 'Companion device revoked');
    expect(revoked.map(event => event.metadata)).toEqual([
      { user_id: owner, device_id: device.device_id }, { user_id: other, device_id: second.device_id },
    ]);
  });

  it('exchanges the winning QR subject across replicas and prevents a replay from changing it', async () => {
    const db = getTestAdminDb();
    const storage = new PostgresAuthStorageLayer({ db });
    const opaqueValues = new HmacConsoleOpaqueValueService(randomBytes(32));
    const replica = () => new AuthChallenges(new CompanionAuthChallengeStore(getTestDb(), db), 'https://example.test',
      new InMemoryRateLimitStore(), { dispatch: async () => 1 }, { storage, opaqueValues });
    const browser = replica();
    const uid = randomUUID();
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const keyId = randomUUID();
    const device = await store.register(owner, { ...input, device_signing_key_id: keyId,
      device_signing_public_key: signingPublicKey.parse(pair.publicKey.export({ format: 'jwk' })) });
    const { challenge_id: id, expires_at: expiry } = await browser.createQr('Browser', 'US', uid);
    try {
      const message = ['dollhouse-auth-v1', id, browser.origin, 'approve', expiry, ''].join('\n');
      const decision = {
        action: 'approve' as const, device_id: device.device_id, key_id: keyId, confirmation_method: 'biometric' as const,
        idempotencyKey: randomUUID(),
        signature: sign('sha256', Buffer.from(message), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
      };
      expect((await replica().decide(owner, id, decision, 'first')).status).toBe(200);
      expect((await replica().decide(owner, id, decision, 'second')).status).toBe(200);
      expect((await browser.inspect(other, id)).status).toBe(404);
      expect(await browser.poll(id, { uid })).toMatchObject({ accountId: 'first', body: { user_id: owner, status: 'consumed' } });
      expect((await replica().poll(id, { uid })).status).toBe(409);
    } finally {
      await storage.genericDestroy('CompanionQrApproval', id);
      await db.delete(challenges).where(eq(challenges.challengeId, id));
    }
  });

  it('purges both RLS tables through production tombstone deletion and preserves other owners', async () => {
    const db = getTestAdminDb();
    const [target, peer] = await db.insert(users).values([{ username: randomUUID() }, { username: randomUUID() }]).returning();
    const service = new AuthChallenges(new CompanionAuthChallengeStore(getTestDb(), db),
      'https://example.test', new InMemoryRateLimitStore(), { dispatch: async () => 1 });
    const ids = [target.id, peer.id];
    const deletion = { userId: target.id, deletedByUserId: owner, deletedAt: new Date() };
    try {
      // A retained grant forces the production savepoint down its anonymization path.
      await db.insert(userAdminRoles).values({ userId: peer.id, role: 'auditor', grantedByUserId: target.id });
      for (const userId of ids) {
        await store.register(userId, input);
        await service.createPushMfaChallenge(userId, 'Browser');
      }
      await expect(new PostgresConsoleAccountAdminStore(getTestDb()).deletePrincipal(deletion)).rejects.toThrow('BYPASSRLS');
      const accounts = new PostgresConsoleAccountAdminStore(db);
      expect(await accounts.deletePrincipal(deletion)).toMatchObject({ outcome: 'anonymized' });
      expect(await db.select({ id: devices.userId }).from(devices).where(inArray(devices.userId, ids))).toEqual([{ id: peer.id }]);
      expect(await db.select({ id: challenges.userId }).from(challenges).where(inArray(challenges.userId, ids))).toEqual([{ id: peer.id }]);
    } finally {
      await db.delete(userAdminRoles).where(eq(userAdminRoles.userId, peer.id));
      await db.delete(users).where(inArray(users.id, ids));
    }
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
    const foreignDevice = await store.register(other, input);
    await expect(withSystemContext(getTestDb(), tx => purgeUserScopedData(tx, id))).rejects.toThrow('BYPASSRLS');
    await withSystemContext(db, tx => purgeUserScopedData(tx, id));
    expect(await store.list(id)).toEqual([]);
    expect(await store.list(other)).toEqual([expect.objectContaining(foreignDevice)]);
    expect(await rows.inspect(id, first.challenge_id)).toBeUndefined();
    expect(await rows.inspect(id, second.challenge_id)).toBeUndefined();
    expect(await rows.inspect(other, foreign.challenge_id)).toMatchObject({ status: 'pending' });
    await db.delete(challenges).where(eq(challenges.challengeId, foreign.challenge_id));
    await db.delete(users).where(eq(users.id, id));
  });

  it('shares the last hourly push slot across hosted instances', async () => {
    const db = getTestAdminDb();
    const [{ id }] = await db.insert(users).values({ username: randomUUID() }).returning();
    const rates = new PostgresRateLimitStore(db);
    const rows = new CompanionAuthChallengeStore(getTestDb(), db);
    const send = jest.fn(async () => 1);
    const start = () => new AuthChallenges(rows, 'https://example.test', new PostgresRateLimitStore(db),
      { dispatch: send }).createPushMfaChallenge(id, 'Browser');
    jest.replaceProperty(env, 'DOLLHOUSE_COMPANION_PUSH_MFA_PER_HOUR', 2);
    try {
      await rates.update('companion:push-mfa', id, () => ({ state: [Date.now() - 300_000] }));
      const results = await Promise.all([start(), start()]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await rates.reset('companion:push-mfa', id);
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('sweeps old anonymous and owned challenges while retaining pending and recently expired rows', async () => {
    const db = getTestAdminDb();
    const sweep = new CompanionChallengeRetentionStore(db);
    const now = new Date('1990-01-01T00:00:00Z');
    const seed = (age: number) => ({
      challengeId: randomUUID(), origin: 'https://example.test', requesterSummary: 'Browser',
      approximateLocation: 'Unknown', kind: 'qr_login' as const, pollTokenHash: hash,
      createdAt: new Date(now.getTime() - age - 90_000), expiresAt: new Date(now.getTime() - age),
    });
    const keep = [seed(-30_000), { ...seed(1), status: 'expired' as const }, seed(3_600_000)];
    const old = [seed(3_600_001), { ...seed(3_600_002), userId: other, status: 'consumed' as const },
      { ...seed(3_600_003), userId: owner, kind: 'push_mfa' as const, pollTokenHash: null,
        expectedNumber: '21', numberChoices: ['12', '21', '01'] }];
    const rows = [...old, ...keep];
    const seeded = inArray(challenges.challengeId, rows.map(row => row.challengeId));
    await db.insert(challenges).values(rows);
    try {
      await expect(new CompanionChallengeRetentionStore(getTestDb()).sweepExpired(now)).rejects.toThrow('BYPASSRLS');
      expect(await sweep.sweepExpired(now)).toBe(old.length);
      const remaining = await db.select().from(challenges).where(seeded);
      expect(remaining.map(row => row.challengeId).sort()).toEqual(keep.map(row => row.challengeId).sort());
      expect(await sweep.sweepExpired(now)).toBe(0);
    } finally {
      await db.delete(challenges).where(seeded);
    }
  });

  it('bounds a large challenge backlog to ten batches and resumes on the next sweep', async () => {
    const db = getTestAdminDb();
    const sweep = new CompanionChallengeRetentionStore(db);
    const now = new Date('1980-01-01T00:00:00Z');
    const origin = 'https://' + randomUUID() + '.test';
    await db.execute(sql`
      INSERT INTO companion_auth_challenges
        (challenge_id, kind, origin, requester_summary, approximate_location, poll_token_hash, created_at, expires_at)
      SELECT gen_random_uuid()::text, 'qr_login', ${origin}, 'Browser', 'Unknown', ${hash},
             '1979-01-01 00:00:00+00', '1979-01-01 00:01:00+00' FROM generate_series(1, 5001)
    `);
    try {
      expect(await sweep.sweepExpired(now)).toBe(5000);
      expect(await sweep.sweepExpired(now)).toBe(1);
    } finally {
      await db.delete(challenges).where(eq(challenges.origin, origin));
    }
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
