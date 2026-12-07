import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../../../../src/utils/logger.js';
import { hostedHookFixture } from '../../../helpers/hostedHookFixture.js';
import { createHookConsoleModule } from '../../../../src/web-console/modules/hooks/HookConsoleModule.js';
import { createHostedHookRouter } from '../../../../src/web-console/modules/hooks/HostedHookRouter.js';
import { assembleSecuredConsoleRouter, ConsoleModuleRegistry, HmacConsoleOpaqueValueService,
  InMemoryConsoleIdentityResolver, InMemoryAdminAuditWriter, InMemoryConsoleSessionStore, InMemoryIdempotencyStore } from '../../../../src/web-console/index.js';

describe('hosted hook credentials cross the Console cookie/CSRF boundary only', () => {
  let home: string, f: Awaited<ReturnType<typeof hostedHookFixture>>, app: express.Express;
  let idempotency: InMemoryIdempotencyStore, complete: ReturnType<typeof jest.spyOn>;
  const user = randomUUID(), opaque = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 7));
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hook-console-')); f = await hostedHookFixture(home);
    const now = new Date(), sessions = new InMemoryConsoleSessionStore();
    await sessions.create({ idHash: opaque.hashOpaqueValue('fixture-session'), userId: user, authSub: 'fixture-sub',
      csrfTokenHash: opaque.hashOpaqueValue('csrf'), grantedCapabilities: ['console:self'], elevation: null, createdAt: now,
      lastUsedAt: now, idleExpiresAt: new Date(now.getTime() + 60000), absoluteExpiresAt: new Date(now.getTime() + 3600000), revokedAt: null, lastIp: null, userAgent: null });
    const registry = new ConsoleModuleRegistry(); registry.register(createHookConsoleModule(f.store, f.service, 'https://console.example.test/hooks/v1/evaluate'));
    idempotency = new InMemoryIdempotencyStore(); complete = jest.spyOn(idempotency, 'complete');
    app = express(); app.use(express.json()); app.use(createHostedHookRouter(f.store, f.service));
    app.use(assembleSecuredConsoleRouter(registry, { sessionStore: sessions, identityResolver: new InMemoryConsoleIdentityResolver([{ sub: 'fixture-sub', userId: user, disabledAt: null, authzVersion: 1 }]),
      opaqueValues: opaque, consoleOrigin: 'https://console.example.test', adminAuditWriter: new InMemoryAdminAuditWriter(), idempotencyStore: idempotency,
      runtimeStore: f.runtime, idleTimeoutMs: 60000 }));
  });
  afterEach(async () => { jest.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });
  const headers = () => ({ Origin: 'https://console.example.test', 'X-Console-Request': '1', 'X-CSRF-Token': 'csrf',
    Cookie: 'dh_session=fixture-session; dh_csrf=csrf', 'Idempotency-Key': randomUUID() });
  it('never grants a hook token Console mutation or approval authority', async () => {
    const issued = await f.issue(user);
    expect((await request(app).post('/api/v1/me/hooks').set('Authorization', 'Bearer ' + issued.token).send({ hostPlatform: 'codex' })).status).toBe(401);
    expect((await request(app).get('/api/v1/me/hooks').set('Authorization', 'Bearer ' + issued.token)).status).toBe(401);
    expect((await request(app).post('/api/v1/me/hooks').set('Cookie', 'dh_session=fixture-session; dh_csrf=csrf').send({ hostPlatform: 'codex' })).status).not.toBe(201);
  });
  it('mints and rotates one-time secrets without persisting idempotent response bodies; binds/revokes normally', async () => {
    const minted = await request(app).post('/api/v1/me/hooks').set(headers()).send({ hostPlatform: 'codex' });
    expect(minted.status).toBe(201); expect(minted.body.profile.mode).toBe('remote'); expect(complete).not.toHaveBeenCalled();
    const id = minted.body.credential.id;
    const list = await request(app).get('/api/v1/me/hooks').set('Cookie', 'dh_session=fixture-session');
    expect(list.status).toBe(200); expect(JSON.stringify(list.body)).not.toContain(minted.body.token);
    const rotated = await request(app).post(`/api/v1/me/hooks/${id}/rotate`).set(headers()).send({ hostPlatform: 'codex' });
    expect(rotated.status).toBe(200); expect(rotated.body.token).not.toBe(minted.body.token); expect(complete).not.toHaveBeenCalled();
    expect(await f.store.verify('Bearer ' + minted.body.token)).toBeNull();
    const bound = await request(app).patch(`/api/v1/me/hooks/${id}`).set(headers()).send({ hostPlatform: 'codex', bindingMode: 'strict-single' });
    expect(bound.status).toBe(200); expect(complete).toHaveBeenCalled();
    const revoked = await request(app).delete(`/api/v1/me/hooks/${id}`).set(headers());
    expect(revoked.status).toBe(204); expect(await f.store.verify('Bearer ' + rotated.body.token)).toBeNull();
  });
  it('requires a pin to belong to an active verified session of this user and host', async () => {
    const other = await f.connect(randomUUID(), 'codex');
    const r = await request(app).post('/api/v1/me/hooks').set(headers()).send({ hostPlatform: 'codex', pinnedSessionId: other });
    expect(r.status).toBe(400); expect(r.body.code).toBe('invalid_pin');
  });
  it('logs an allowlisted failure summary without the error message or request data', async () => {
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const error = Object.assign(new Error('query details include a private token'), { code: '42P01' });
    jest.spyOn(f.store, 'issue').mockRejectedValueOnce(error);

    const failed = await request(app).post('/api/v1/me/hooks').set(headers()).send({
      hostPlatform: 'codex',
      zeroSessionPolicy: 'baseline',
      baselineElements: [{ type: 'skills', name: 'private baseline name' }],
    });

    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ code: 'hook_management_unavailable' });
    expect(log).toHaveBeenCalledWith('Local Hooks management failed', {
      action: 'mint', errorName: 'Error', errorCode: '42P01',
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private (?:token|baseline name)/);
  });
});
