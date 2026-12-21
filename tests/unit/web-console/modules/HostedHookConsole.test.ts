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
  let registry: ConsoleModuleRegistry;
  let idempotency: InMemoryIdempotencyStore, complete: ReturnType<typeof jest.spyOn>;
  const user = randomUUID(), opaque = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 7));
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hook-console-')); f = await hostedHookFixture(home);
    const now = new Date(), sessions = new InMemoryConsoleSessionStore();
    await sessions.create({ idHash: opaque.hashOpaqueValue('fixture-session'), userId: user, authSub: 'fixture-sub',
      csrfTokenHash: opaque.hashOpaqueValue('csrf'), grantedCapabilities: ['console:self'], elevation: null, createdAt: now,
      lastUsedAt: now, idleExpiresAt: new Date(now.getTime() + 60000), absoluteExpiresAt: new Date(now.getTime() + 3600000), revokedAt: null, lastIp: null, userAgent: null });
    registry = new ConsoleModuleRegistry(); registry.register(createHookConsoleModule(f.store, f.service, 'https://console.example.test/hooks/v1/evaluate'));
    idempotency = new InMemoryIdempotencyStore(); complete = jest.spyOn(idempotency, 'complete');
    app = express(); app.use(express.json()); app.use(createHostedHookRouter(f.store, f.service));
    app.use(assembleSecuredConsoleRouter(registry, { sessionStore: sessions, identityResolver: new InMemoryConsoleIdentityResolver([{ sub: 'fixture-sub', userId: user, disabledAt: null, authzVersion: 1 }]),
      opaqueValues: opaque, consoleOrigin: 'https://console.example.test', adminAuditWriter: new InMemoryAdminAuditWriter(), idempotencyStore: idempotency,
      runtimeStore: f.runtime, idleTimeoutMs: 60000 }));
  });
  afterEach(async () => { jest.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });
  const headers = () => ({ Origin: 'https://console.example.test', 'X-Console-Request': '1', 'X-CSRF-Token': 'csrf',
    Cookie: 'dh_session=fixture-session; dh_csrf=csrf', 'Idempotency-Key': randomUUID() });
  const hooksPath = '/api/v1/me/hooks';

  it('accepts only bounded anomaly enums without changing native or wrapped permission decisions', async () => {
    const mint = await request(app).post(hooksPath).set(headers()).send({ hostPlatform: 'claude_code' });
    await f.connect(user, 'claude_code', 'deny');
    const report = { provider: 'anthropic', reqs: 15, anomalies: ['ttft_cliff'] };
    const evaluate = (model_integrity: unknown, native = false) => {
      const args = { command: 'make deploy' };
      const body = native ? { hook_event_name: 'PreToolUse', tool_input: args } : { input: args };
      return request(app).post('/hooks/v1/evaluate').set('Authorization', 'Bearer ' + mint.body.token)
        .send({ ...body, tool_name: 'Bash', model_integrity });
    };
    const plain = await evaluate(undefined);
    expect(plain.body.hookSpecificOutput.permissionDecision).toBe('deny');
    for (const native of [true, false]) {
      const response = await evaluate(report, native);
      expect(response.body.systemMessage).toContain('ttft_cliff');
      expect(response.body.hookSpecificOutput).toEqual(plain.body.hookSpecificOutput);
    }
    for (const invalid of [{ ...report, raw: '<script>' }, { ...report, anomalies: ['x'.repeat(8192)] }]) {
      expect((await evaluate(invalid)).body).toEqual(plain.body);
    }
    const feed = await request(app).get(hooksPath + '/decisions').set('Cookie', 'dh_session=fixture-session');
    const reports = feed.body.decisions.flatMap((item: { model_integrity?: unknown }) => item.model_integrity ?? []);
    expect(reports).toEqual([report, report]);
    expect(JSON.stringify(feed.body)).not.toContain('<script>');
  });

  it('binds custom evaluation, decision visibility and revocation to the issuing user and platform', async () => {
    const mint = await request(app).post(hooksPath).set(headers()).send({ hostPlatform: 'custom' });
    expect(mint.status).toBe(201);
    const { credential, token } = mint.body;
    const evaluate = (platform = 'custom') => request(app).post('/hooks/v1/evaluate')
      .set('Authorization', 'Bearer ' + token).send({ platform, tool_name: 'Bash', input: { command: 'make deploy' } });
    await f.connect(randomUUID(), 'custom', 'allow');
    await f.connect(user, 'claude_code', 'allow');
    expect((await evaluate()).status).toBe(503);
    expect((await evaluate('generic')).status).toBe(400);
    const session = await f.connect(user, 'generic', 'ask');
    const response = await evaluate();
    expect(response.body).toMatchObject({ _dollhouseHook: { version: 1, installationId: credential.installationId },
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
    const feed = await request(app).get(hooksPath + '/decisions').set('Cookie', 'dh_session=fixture-session');
    expect(feed.body.decisions).toContainEqual(expect.objectContaining({
      installationId: credential.installationId, decision: 'ask', reasonCode: 'policy', sessionIds: [session],
    }));
    expect(JSON.stringify(feed.body)).not.toContain('make deploy');
    expect(await f.store.decisions(randomUUID())).toEqual([]);
    expect((await request(app).delete(hooksPath + '/' + credential.id).set(headers())).status).toBe(204);
    expect((await evaluate()).status).toBe(503);
  });

  it('manifests both cleanup routes as private owner deletes before the generic revoke route', () => {
    const paths = [hooksPath + '/inactive', hooksPath + '/:id/purge', hooksPath + '/:id'];
    const routes = registry.createRouteManifest().routes.filter(route => route.method === 'DELETE');
    expect(routes.map(route => route.path)).toEqual(paths);
    for (const route of routes) {
      expect(route).toMatchObject({ moduleId: 'hooks', audience: 'self', requiredCapability: 'console:self',
        ownership: 'authenticated_user', elevation: 'none', privacyClass: 'self_private', idempotency: 'required' });
    }
    const descriptor = createHookConsoleModule(f.store, f.service, 'https://console.example.test/hooks/v1/evaluate');
    expect(descriptor.routes.filter(route => route.method === 'DELETE').map(route => route.entitlement))
      .toEqual(paths.map(() => ({ module: 'dollhouse', operation: 'delete' })));
  });

  it.each(['/inactive', '/00000000-0000-0000-0000-000000000000/purge'])(
    'requires a Console cookie, CSRF and idempotency for DELETE %s', async suffix => {
      const issued = await f.issue(user);
      const path = hooksPath + suffix;
      expect((await request(app).delete(path).set('Authorization', 'Bearer ' + issued.token)).status).toBe(401);
      expect((await request(app).delete(path).set({ ...headers(), 'X-CSRF-Token': 'wrong' })).status).toBe(403);
      const withoutIdempotency = request(app).delete(path).set(headers()).unset('Idempotency-Key');
      expect((await withoutIdempotency).status).toBe(422);
    });

  it('validates purge IDs, rejects active installations and purges only owned inactive rows', async () => {
    const active = await f.issue(user), foreign = await f.issue(randomUUID());
    const purge = (id: string) => request(app).delete(hooksPath + '/' + id + '/purge').set(headers());
    expect((await purge('not-a-uuid')).status).toBe(400);
    await f.store.revoke(foreign.bound.userId, foreign.bound.id);
    expect((await purge(foreign.bound.id)).status).toBe(404);
    const conflict = await purge(active.bound.id);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({ code: 'hook_still_active', message: 'Revoke this installation before removing it.' });
    expect(await f.store.verify('Bearer ' + active.token)).not.toBeNull();
    await f.store.revoke(user, active.bound.id);
    expect((await purge(active.bound.id)).status).toBe(204);
    expect((await purge(active.bound.id)).status).toBe(404);
  });

  it('replays the bulk delete count for the same key and preserves owned active installations', async () => {
    const active = await f.issue(user), revoked = await f.issue(user), expired = await f.issue(user);
    await f.store.revoke(user, revoked.bound.id);
    f.store.rows.get(expired.bound.id)!.expiresAt = new Date(0);
    const key = headers();
    const clear = () => request(app).delete(hooksPath + '/inactive').set(key);
    const result = await clear();
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ deletedCount: 2 });
    expect((await clear()).body).toEqual(result.body);
    expect((await f.store.list(user)).map(row => row.id)).toEqual([active.bound.id]);
  });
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
