import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { createServer, type Server } from 'node:http';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabaseConnection } from '../../../src/database/connection.js';
import { withUserContext } from '../../../src/database/rls.js';
import { hookDeviceAuthorizations } from '../../../src/database/schema/hookDeviceAuthorizations.js';
import { hookCredentials } from '../../../src/database/schema/hookCredentials.js';
import { AeadSecretEncryptionService } from '../../../src/web-console/security/SecretEncryption.js';
import { createHookDeviceRouter } from '../../../src/web-console/modules/hooks/HookDeviceRouter.js';
import { hashHookDeviceCode } from '../../../src/web-console/modules/hooks/HookDeviceProtocol.js';
import { createHookConsoleModule } from '../../../src/web-console/modules/hooks/HookConsoleModule.js';
import { PostgresApprovalAuditQuery } from '../../../src/web-console/modules/audit/PostgresProductionAuditQueries.js';
import { parseListQuery } from '../../../src/web-console/modules/audit/AuditBrowse.js';
import { PostgresHookDeviceStore } from '../../../src/web-console/modules/hooks/PostgresHookDeviceStore.js';
import { PostgresHookStore } from '../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { parseHookCredentialInput } from '../../../src/web-console/modules/hooks/HookTypes.js';
import { PostgresHookWindowStore } from '../../../src/web-console/modules/hooks/PostgresHookWindowStore.js';
import { logger } from '../../../src/utils/logger.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { assembleSecuredConsoleRouter, ConsoleModuleRegistry, HmacConsoleOpaqueValueService,
  InMemoryConsoleIdentityResolver, InMemoryAdminAuditWriter, InMemoryConsoleSessionStore, InMemoryIdempotencyStore } from '../../../src/web-console/index.js';
import { hostedHookFixture } from '../../helpers/hostedHookFixture.js';
import { closeTestDb, ensureTestUser, ensureTestUserB, getTestAdminDb, getTestDb, isDatabaseAvailable,
  TEST_DB_ADMIN_URL } from './test-db-helpers.js';

const origin = 'https://console.example.test';
const endpoint = origin + '/hooks/v1/evaluate';
const approvePath = '/api/v1/me/hooks/device/approve';
const startPath = '/api/v1/hooks/device/start';
const pollPath = '/api/v1/hooks/device/poll';
const browser = { Origin: origin, 'X-Console-Request': '1', 'X-CSRF-Token': 'csrf',
  Cookie: 'dh_session=fixture-session; dh_csrf=csrf' };

describe('Hosted hook device authorization with PostgreSQL', () => {
  let primary: Server, replica: Server, user: string, other: string, home: string;
  let available: boolean, credentials: PostgresHookStore;
  let replicaConnection: ReturnType<typeof createDatabaseConnection>;
  const encryption = () => new AeadSecretEncryptionService({ keyId: 'fixture', key: Buffer.alloc(32, 5) });

  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL fixture unavailable');
    if (!available) return;
    home = await mkdtemp(join(tmpdir(), 'hosted-hook-device-'));
    const fixture = await hostedHookFixture(home);
    const db = getTestAdminDb();
    user = await ensureTestUser(); other = await ensureTestUserB();
    credentials = new PostgresHookStore(db);
    const limits = new PostgresHookWindowStore(db);
    const store = new PostgresHookDeviceStore(db, credentials, encryption(), endpoint);
    const opaque = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 7));
    const sessions = new InMemoryConsoleSessionStore();
    const now = new Date();
    await sessions.create({ idHash: opaque.hashOpaqueValue('fixture-session'), userId: user, authSub: 'fixture-sub',
      csrfTokenHash: opaque.hashOpaqueValue('csrf'), grantedCapabilities: ['console:self'], elevation: null, createdAt: now,
      lastUsedAt: now, idleExpiresAt: new Date(now.getTime() + 60_000), absoluteExpiresAt: new Date(now.getTime() + 3600000),
      revokedAt: null, lastIp: null, userAgent: null });
    const registry = new ConsoleModuleRegistry();
    registry.register(createHookConsoleModule(credentials, fixture.service, endpoint, { store, limits }));
    const app = express();
    app.use(createHookDeviceRouter(store, limits, origin)).use(express.json());
    app.use(assembleSecuredConsoleRouter(registry, { sessionStore: sessions,
      identityResolver: new InMemoryConsoleIdentityResolver([{ sub: 'fixture-sub', userId: user, disabledAt: null, authzVersion: 1 }]),
      opaqueValues: opaque, consoleOrigin: origin, adminAuditWriter: new InMemoryAdminAuditWriter(),
      idempotencyStore: new InMemoryIdempotencyStore(), runtimeStore: fixture.runtime, idleTimeoutMs: 60_000 }));
    replicaConnection = createDatabaseConnection({ connectionUrl: TEST_DB_ADMIN_URL, poolSize: 4, ssl: 'disable' });
    const secondDb = replicaConnection.db;
    const replicaApp = express().use(createHookDeviceRouter(
      new PostgresHookDeviceStore(secondDb, new PostgresHookStore(secondDb), encryption(), endpoint),
      new PostgresHookWindowStore(secondDb), origin));
    [primary, replica] = await Promise.all([listen(app), listen(replicaApp)]);
  });

  async function listen(app: express.Express) {
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
  }

  beforeEach(async () => {
    if (!available) return;
    await getTestAdminDb().execute(sql`DELETE FROM rate_limit_state WHERE scope LIKE 'hook:device:%'`);
    await getTestAdminDb().delete(hookDeviceAuthorizations);
    await getTestAdminDb().delete(hookCredentials).where(eq(hookCredentials.userId, user));
  });

  afterAll(async () => {
    if (available) {
      await getTestAdminDb().delete(hookDeviceAuthorizations);
      await getTestAdminDb().delete(hookCredentials).where(eq(hookCredentials.userId, user));
      await Promise.all([primary, replica].map(server =>
        new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
      await replicaConnection.close();
      await rm(home, { recursive: true, force: true });
    }
    await closeTestDb();
  });

  async function start(platforms = ['claude-code', 'codex', 'claude_code']) {
    const response = await request(primary).post(startPath).send({ platforms, deviceLabel: 'Test MacBook' });
    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.body as { userCode: string; deviceCode: string; verificationUrl: string; expiresIn: number; interval: number };
  }

  it('issues all eight platforms together and exposes only metadata for custom decisions', async () => {
    if (!available) return;
    const device = await start(['claude_code', 'cursor', 'codex', 'windsurf', 'vscode', 'gemini', 'antigravity', 'generic', 'custom']);
    await request(primary).post(approvePath).set(browser).send({ userCode: device.userCode }).expect(200);
    const poll = await request(replica).post(pollPath).send({ deviceCode: device.deviceCode }).expect(200);
    expect(poll.body.installations).toHaveLength(8);
    const { token, installationId } = poll.body.installations.find((item: { platform: string }) => item.platform === 'custom');
    const credential = await credentials.verify('Bearer ' + token);
    expect(credential).toMatchObject({ userId: user, hostPlatform: 'custom', installationId });
    const id = randomUUID();
    await credentials.audit({ id, userId: user, credentialId: credential!.id, installationId,
      toolName: 'Bash', inputHash: 'PRIVATE_HASH', decision: 'ask', reasonCode: 'policy', sessionIds: ['one'], createdAt: new Date() });
    const query = new PostgresApprovalAuditQuery(getTestAdminDb());
    const filter = parseListQuery({ query: { decision_source: 'hook:custom', result: 'ask' } } as never, 'approvals');
    const event = await query.getApprovalAudit('hook-' + id);
    expect(event).toMatchObject({ decision_source: 'hook:custom', tool_name: 'Bash', result: 'ask', operation: 'evaluate_permission' });
    expect((await query.listApprovalAudit(filter)).items).toContainEqual(event);
    expect(JSON.stringify(event)).not.toContain('PRIVATE_HASH');
    expect(await credentials.revoke(other, credential!.id)).toBe(false);
    expect(await credentials.revoke(user, credential!.id)).toBe(true);
    expect(await credentials.verify('Bearer ' + token)).toBeNull();
  });

  it('authorizes both Grok aliases as one canonical cursor installation', async () => {
    if (!available) return;
    const device = await start(['grok-build', 'grok', 'cursor']);
    const preview = await request(primary).get('/api/v1/me/hooks/device/' + device.userCode).set('Cookie', browser.Cookie);
    expect(preview.body.platforms).toEqual(['cursor']);
    expect((await request(primary).post(approvePath).set(browser).send({ userCode: device.userCode })).status).toBe(200);
    const poll = await request(primary).post(pollPath).send({ deviceCode: device.deviceCode });
    expect(poll.status).toBe(200);
    expect(poll.body.installations.map((installation: { platform: string }) => installation.platform)).toEqual(['cursor']);
    expect((await credentials.list(user)).map(installation => installation.hostPlatform)).toEqual(['cursor']);
  });

  it.each(['revoked', 'expired'])('only purges a credential after it is %s through the Console API', async state => {
    if (!available) return;
    const issued = await credentials.issue(user, parseHookCredentialInput({ hostPlatform: 'cursor' }));
    const path = '/api/v1/me/hooks/' + issued.credential.id;
    const headers = () => ({ ...browser, 'Idempotency-Key': randomUUID() });
    const purge = () => request(primary).delete(path + '/purge').set(headers());
    expect((await purge()).status).toBe(409);
    if (state === 'revoked') expect((await request(primary).delete(path).set(headers())).status).toBe(204);
    else await getTestAdminDb().update(hookCredentials).set({ createdAt: new Date(0), expiresAt: new Date(1) })
      .where(eq(hookCredentials.id, issued.credential.id));
    expect((await purge()).status).toBe(204);
    expect((await purge()).status).toBe(404);
    expect(await credentials.list(user)).toEqual([]);
  });

  it('clears revoked and expired installations through the static Console route while preserving active tokens', async () => {
    if (!available) return;
    const input = parseHookCredentialInput({ hostPlatform: 'cursor' });
    const active = await credentials.issue(user, input);
    const revoked = await credentials.issue(user, input);
    const expired = await credentials.issue(user, input);
    await credentials.revoke(user, revoked.credential.id);
    await getTestAdminDb().update(hookCredentials).set({ createdAt: new Date(0), expiresAt: new Date(1) })
      .where(eq(hookCredentials.id, expired.credential.id));
    const result = await request(primary).delete('/api/v1/me/hooks/inactive')
      .set({ ...browser, 'Idempotency-Key': randomUUID() });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ deletedCount: 2 });
    expect((await credentials.list(user)).map(row => row.id)).toEqual([active.credential.id]);
    expect(await credentials.verify('Bearer ' + active.token)).not.toBeNull();
  });

  it('authorizes each host once and atomically consumes the encrypted handoff across replicas', async () => {
    if (!available) return;
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const device = await start();
    expect(device).toMatchObject({ verificationUrl: origin + '/ui?hook_device=' + device.userCode, expiresIn: 600, interval: 3 });
    expect(device.userCode).toMatch(/^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/u);
    expect(device.verificationUrl).not.toContain(device.deviceCode);
    const preview = await request(primary).get('/api/v1/me/hooks/device/' + device.userCode.toLowerCase()).set('Cookie', browser.Cookie);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ status: 'pending', userCode: device.userCode, deviceLabel: 'Test MacBook',
      platforms: ['claude_code', 'codex'], highRiskOnly: false });
    expect(preview.body).not.toHaveProperty('deviceHash');
    expect((await request(primary).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(202);
    expect((await request(replica).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(429);

    const body = { userCode: device.userCode, bindingMode: 'strict-single', zeroSessionPolicy: 'baseline',
      baselineElements: [{ name: 'safe-coding', type: 'skills' }], expiresInDays: 90 };
    const decisions = await Promise.all([1, 2].map(() => request(primary).post(approvePath).set(browser).send(body)));
    expect(decisions.map(r => r.status).sort()).toEqual([200, 404]);
    const approved = decisions.find(r => r.status === 200)!;
    expect(approved.body.installations).toHaveLength(2);
    const [row] = await getTestAdminDb().select().from(hookDeviceAuthorizations);
    expect(row).toMatchObject({ status: 'approved', deviceHash: hashHookDeviceCode(device.deviceCode), userId: user });
    expect(row.sealedHandoff).toBeTruthy();
    const polls = await Promise.all([primary, replica, replica, primary].map(target => request(target).post(pollPath)
      .send({ deviceCode: device.deviceCode })));
    expect(polls.map(r => r.status).sort()).toEqual([200, 410, 410, 410]);
    const handoff = polls.find(r => r.status === 200)!.body as { installations: { token: string; installationId: string }[] };
    expect(handoff.installations).toHaveLength(2);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      details: 'Hook device authorization approved', additionalData: { userId: user,
        installationIds: handoff.installations.map(installation => installation.installationId) },
    }));
    const messages = JSON.stringify([log.mock.calls, audit.mock.calls]);
    expect(messages).not.toContain(device.deviceCode);
    for (const install of handoff.installations) {
      const verified = await credentials.verify('Bearer ' + install.token);
      expect(verified).toMatchObject({ userId: user, installationId: install.installationId, bindingMode: 'strict-single',
        zeroSessionPolicy: 'baseline', baselineElements: body.baselineElements });
      expect(verified!.expiresAt.getTime() - verified!.createdAt.getTime()).toBe(30 * 86400000);
      expect(JSON.stringify(approved.body)).not.toContain(install.token);
      expect(JSON.stringify(row)).not.toContain(install.token);
      expect(messages).not.toContain(install.token);
    }
    expect(JSON.stringify(row)).not.toContain(device.deviceCode);
    expect(await getTestAdminDb().select().from(hookDeviceAuthorizations)).toEqual([]);
    expect((await request(replica).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(410);
  });

  it('denies without minting a credential and closes the device code after one poll', async () => {
    if (!available) return;
    const device = await start(['vscode']);
    const denied = await request(primary).post(approvePath).set(browser).send({ userCode: device.userCode, action: 'deny' });
    expect(denied.status).toBe(200);
    expect(denied.body).toEqual({ status: 'denied' });
    expect((await request(replica).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(403);
    expect((await request(primary).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(410);
    expect(await credentials.list(user)).toEqual([]);
  });

  it('rejects unauthenticated, CSRF-free, wrong and expired requests', async () => {
    if (!available) return;
    const device = await start(['cursor']);
    expect((await request(primary).post(approvePath).send({ userCode: device.userCode })).status).toBe(401);
    expect((await request(primary).post(approvePath).set('Cookie', browser.Cookie).send({ userCode: device.userCode })).status).toBe(403);
    expect((await request(primary).post(approvePath).set(browser).send({ userCode: '0000-OOOO' })).status).toBe(404);
    await getTestAdminDb().update(hookDeviceAuthorizations).set({ expiresAt: new Date(0) })
      .where(eq(hookDeviceAuthorizations.userCode, device.userCode));
    expect((await request(primary).get('/api/v1/me/hooks/device/' + device.userCode).set('Cookie', browser.Cookie)).status).toBe(404);
    expect((await request(primary).post(approvePath).set(browser).send({ userCode: device.userCode })).status).toBe(404);
    expect((await request(replica).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(410);
    expect(await credentials.list(user)).toEqual([]);
  });

  it('rejects expired approved handoffs and prunes them when a new setup starts', async () => {
    if (!available) return;
    const previous = await start(['cursor']);
    const approved = await request(primary).post(approvePath).set(browser).send({ userCode: previous.userCode });
    expect(approved.status).toBe(200);
    await getTestAdminDb().update(hookDeviceAuthorizations).set({ expiresAt: new Date(0) })
      .where(eq(hookDeviceAuthorizations.userCode, previous.userCode));
    expect((await request(replica).post(pollPath).send({ deviceCode: previous.deviceCode })).status).toBe(410);
    await start(['gemini-cli']);
    expect(await getTestAdminDb().select().from(hookDeviceAuthorizations)
      .where(eq(hookDeviceAuthorizations.userCode, previous.userCode))).toEqual([]);
  });

  it('forces RLS and exposes neither pending rows nor approved handoffs to either app-role tenant', async () => {
    if (!available) return;
    const device = await start(['antigravity']);
    const db = getTestAdminDb();
    const flags = await db.execute(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'hook_device_authorizations'::regclass`);
    expect(flags[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    expect(await withUserContext(getTestDb(), user, tx => tx.select().from(hookDeviceAuthorizations))).toEqual([]);
    expect((await request(primary).post(approvePath).set(browser).send({ userCode: device.userCode })).status).toBe(200);
    for (const id of [user, other]) {
      expect(await withUserContext(getTestDb(), id, tx => tx.select().from(hookDeviceAuthorizations))).toEqual([]);
    }
  });

  it('rolls back credential issuance if sealing fails and logs only fixed metadata', async () => {
    if (!available) return;
    const device = await start(['gemini']);
    const trap = 'fixture-bearer-in-exception';
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const seal = jest.spyOn(AeadSecretEncryptionService.prototype, 'encrypt').mockImplementationOnce(() => {
      throw new Error(device.deviceCode + trap);
    });
    const denied = await request(primary).post(approvePath).set(browser).send({ userCode: device.userCode });
    expect(denied.status).toBe(503);
    expect(seal).toHaveBeenCalled();
    expect(await credentials.list(user)).toEqual([]);
    expect((await request(replica).post(pollPath).send({ deviceCode: device.deviceCode })).status).toBe(202);
    const reply = JSON.stringify([denied.body, log.mock.calls]);
    expect(reply).not.toContain(device.deviceCode);
    expect(reply).not.toContain(trap);
  });

  it('validates start requests and enforces the shared start IP budget', async () => {
    if (!available) return;
    for (const platforms of [[], ['__proto__'], ['unsupported']]) {
      expect((await request(primary).post(startPath).send({ platforms })).status).toBe(400);
    }
    for (let i = 0; i < 17; i++) await start(['claude_code']);
    const throttled = await request(replica).post(startPath).send({ platforms: ['claude_code'] });
    expect(throttled.status).toBe(429);
    expect(throttled.headers['retry-after']).toBe('60');
  });
});
