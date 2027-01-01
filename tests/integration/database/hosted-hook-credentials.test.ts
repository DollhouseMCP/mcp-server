import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { sessions } from '../../../src/database/schema/sessions.js';
import { runtimeSessionPresence } from '../../../src/database/schema/webConsole.js';
import { PostgresRuntimeSessionControlStore } from '../../../src/web-console/services/runtime/PostgresRuntimeSessionControlStore.js';
import { elements } from '../../../src/database/schema/elements.js';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { PostgresSessionActivationStateAdapter } from '../../../src/web-console/modules/activations/PostgresSessionActivationStateAdapter.js';
import { PostgresSessionExecutionReader } from '../../../src/web-console/modules/executions/ExecutionStore.js';
import { CanonicalHostedHookPolicyReader } from '../../../src/web-console/modules/hooks/HostedHookPolicy.js';
import { InMemoryPortfolioElementStore } from '../../../src/web-console/stores/InMemoryPortfolioElementStore.js';
import { DatabaseConfirmationStore } from '../../../src/state/DatabaseConfirmationStore.js';
import { PermissionLevel, type CliApprovalRecord } from '../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { StaticAuditHmacKeyResolver } from '../../../src/security/auditHmacKey.js';
import { HostedHookApprovals } from '../../../src/web-console/modules/hooks/HostedHookApprovals.js';
import { ConfirmationSessionApprovalStore } from '../../../src/web-console/modules/approvals/ApprovalStore.js';
import { createHash, randomUUID } from 'node:crypto';
import { getTestDb, getTestAdminDb, ensureTestUser, ensureTestUserB, isDatabaseAvailable, closeTestDb } from './test-db-helpers.js';
import { withUserContext } from '../../../src/database/rls.js';
import { hookApprovalConsumptions, hookCredentials, hookDecisions } from '../../../src/database/schema/hookCredentials.js';
import { hookPolicyRevision, type HookApprovalGrant, type HookPolicyCheck } from '../../../src/web-console/modules/hooks/HookApprovalGrant.js';
import { hookPolicy } from '../../helpers/hostedHookFixture.js';
import { PostgresHookStore } from '../../../src/web-console/modules/hooks/PostgresHookStore.js';
import { parseListQuery } from '../../../src/web-console/modules/audit/AuditBrowse.js';
import { PostgresApprovalAuditQuery } from '../../../src/web-console/modules/audit/PostgresProductionAuditQueries.js';
import { PostgresHookWindowStore } from '../../../src/web-console/modules/hooks/PostgresHookWindowStore.js';
import { HookRateLimiter } from '../../../src/web-console/modules/hooks/HookRateLimiter.js';
import { createHookCredential, parseHookCredentialInput } from '../../../src/web-console/modules/hooks/HookTypes.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';

describe('PostgreSQL hosted hook credentials, RLS, quotas and audit', () => {
  let available = false, a: string, b: string, store: PostgresHookStore;
  const owned: string[] = [], ownedSessions: string[] = [];
  const present: string[] = [];
  async function connect(sessionId: string) {
    const now = new Date();
    await new PostgresRuntimeSessionControlStore(getTestAdminDb()).registerPresence({
      userId: a, sessionId, replicaId: 'hook-test', accountCorrelationId: randomUUID(), transport: 'streamable-http',
      clientInfo: { name: 'codex-mcp-client' }, startedAt: now, lastActiveAt: now, leaseUntil: new Date(now.getTime() + 60_000),
    });
    present.push(sessionId);
  }
  afterEach(async () => {
    if (present.length) await getTestAdminDb().delete(runtimeSessionPresence)
      .where(inArray(runtimeSessionPresence.sessionId, present.splice(0)));
  });
  const resolver = new StaticAuditHmacKeyResolver('77'.repeat(32));
  function grantFor(state: DatabaseConfirmationStore, record: CliApprovalRecord): HookApprovalGrant {
    return { sessionId: state.getSessionId(), approvalId: record.requestId,
      inputHash: record.toolInputHash, policyRevision: hookPolicyRevision([]) };
  }
  function unchanged(...grants: HookApprovalGrant[]): HookPolicyCheck {
    return { snapshots: new Map(grants.map(grant => [grant.sessionId, []])), reader: { load: async () => [] } };
  }
  function approval(): CliApprovalRecord { return { requestId: 'cli-' + randomUUID(), toolName: 'Bash', toolInputDigest: { input_hash: 'fixture:hash' }, toolInputHash: 'fixture:hash',
    riskLevel: 'high', riskScore: 100, irreversible: false, requestedAt: new Date().toISOString(), approvedAt: new Date().toISOString(), consumed: false,
    scope: 'single', allowedScopes: ['single'], denyReason: 'Fixture only', policySource: 'hosted_hook', ttlMs: 300000 }; }
  async function confirmation(sid: string = randomUUID(), user = a) {
    const value = new DatabaseConfirmationStore(getTestAdminDb(), user, sid, resolver); await value.initialize(); ownedSessions.push(sid); return value;
  }
  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('Required PostgreSQL fixture unavailable');
    if (!available) return;
    a = await ensureTestUser(); b = await ensureTestUserB(); store = new PostgresHookStore(getTestAdminDb());
  });
  afterAll(async () => {
    if (available && owned.length) await getTestAdminDb().delete(hookCredentials).where(inArray(hookCredentials.id, owned));
    if (available) await Promise.all(ownedSessions.map(id => getTestAdminDb().delete(sessions).where(eq(sessions.sessionId, id))));
    await closeTestDb();
  });
  it('lists older active credentials ahead of a full inactive page and clears every owned inactive row under RLS', async () => {
    if (!available) return;
    const admin = getTestAdminDb(), ownerStore = new PostgresHookStore(getTestDb());
    const input = parseHookCredentialInput({ hostPlatform: 'cursor' });
    const now = Date.now();
    const { credential: active, token } = createHookCredential(a, input, 1, new Date(now - 86_400_000));
    const { credential: expired } = createHookCredential(a, input, 1, new Date(now - 31 * 86_400_000));
    const revokedAt = new Date(now);
    const revoked = Array.from({ length: 201 }, () => ({ ...createHookCredential(a, input, 1).credential, revokedAt }));
    const foreign = { ...createHookCredential(b, input, 1).credential, revokedAt };
    const rows = [active, expired, ...revoked, foreign];
    owned.push(...rows.map(row => row.id));
    await admin.insert(hookCredentials).values(rows);

    const listed = await ownerStore.list(a);
    expect(listed[0].id).toBe(active.id);
    expect(listed).toHaveLength(201);
    expect(listed.map(row => row.id)).not.toContain(foreign.id);
    expect(await ownerStore.purgeInactive(a, foreign.id)).toBe('not_found');
    expect(await ownerStore.purgeInactive(a, active.id)).toBe('active');

    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    try {
      expect(await ownerStore.purgeInactive(a, expired.id)).toBe('deleted');
      expect(await ownerStore.clearInactive(a)).toBe(revoked.length);
      expect(audit.mock.calls.map(([event]) => event)).toEqual([
        expect.objectContaining({ type: 'OPERATION_COMPLETED', severity: 'LOW', additionalData: { userId: a, id: expired.id } }),
        expect.objectContaining({ type: 'OPERATION_COMPLETED', severity: 'LOW', additionalData: { userId: a, count: revoked.length } }),
      ]);
      expect(JSON.stringify(audit.mock.calls)).not.toContain(token);
    } finally {
      audit.mockRestore();
    }
    expect((await ownerStore.list(a)).map(row => row.id)).toEqual([active.id]);
    expect((await ownerStore.list(b)).map(row => row.id)).toContain(foreign.id);
    expect(await ownerStore.purgeInactive(a, expired.id)).toBe('not_found');
    expect(await store.verify('Bearer ' + token)).not.toBeNull();
  });
  it('stores hashes only, enforces tenant RLS and composite tenant foreign keys', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'claude_code' })); owned.push(issued.credential.id);
    const verified = await store.verify('Bearer ' + issued.token); expect(verified?.userId).toBe(a);
    const rows = await withUserContext(getTestDb(), a, tx => tx.select().from(hookCredentials).where(eq(hookCredentials.id, issued.credential.id)));
    expect(rows).toHaveLength(1); expect(JSON.stringify(rows)).not.toContain(issued.token);
    expect(rows[0].lastUsedAt).toBeInstanceOf(Date);
    expect(await withUserContext(getTestDb(), b, tx => tx.select().from(hookCredentials).where(eq(hookCredentials.id, issued.credential.id)))).toEqual([]);
    expect(await store.revoke(b, issued.credential.id)).toBe(false);
    const audit = { id: randomUUID(), userId: b, credentialId: issued.credential.id, installationId: issued.credential.installationId,
      toolName: 'Bash', inputHash: 'fixture:hmac-only', decision: 'deny' as const, reasonCode: 'policy' as const, sessionIds: [], createdAt: new Date() };
    await expect(store.audit(audit)).rejects.toThrow();
    const report = { provider: 'anthropic', reqs: 17, anomalies: ['cache_wipe'] } as const;
    await store.audit({ ...audit, userId: a, model_integrity: { ...report, anomalies: [...report.anomalies] } });
    expect((await store.decisions(a)).find(d => d.id === audit.id)?.model_integrity).toEqual(report);
    const query = new PostgresApprovalAuditQuery(getTestAdminDb());
    expect(await query.getApprovalAudit('hook-' + audit.id)).toMatchObject({ model_integrity: report, result: 'deny' });
    expect(await withUserContext(getTestDb(), b, tx => tx.select().from(hookDecisions).where(eq(hookDecisions.credentialId, issued.credential.id)))).toEqual([]);
    expect(JSON.stringify(await store.decisions(a))).not.toContain(issued.token);
    const schema = await getTestAdminDb().execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'hook_decisions'`);
    expect(JSON.stringify(schema)).not.toMatch(/raw_input|command|tool_input|response|token_hash/u);
  });
  it('keeps owner histories isolated and includes both tenants and platforms in elevated Approvals', async () => {
    if (!available) return;
    const toolName = 'audit-' + randomUUID();
    const seedDecision = async (userId: string, hostPlatform: string, sessionIds: unknown) => {
      const { credential } = await store.issue(userId, parseHookCredentialInput({ hostPlatform }));
      owned.push(credential.id);
      const id = randomUUID();
      await getTestAdminDb().insert(hookDecisions).values({
        id, userId, credentialId: credential.id, installationId: credential.installationId,
        toolName, inputHash: 'private-hash', decision: 'deny', reasonCode: 'policy', sessionIds,
      });
      return id;
    };
    const custom = await seedDecision(a, 'custom', { unexpected: 'private-value' });
    const codex = await seedDecision(b, 'codex', ['one', 'two']);
    const tenant = new PostgresHookStore(getTestDb());
    // The production store can also use the system pool, where RLS alone cannot isolate owners.
    for (const reader of [tenant, store]) {
      const history = async (owner: string) => (await reader.decisions(owner)).filter(row => row.toolName === toolName);
      expect(await history(a)).toMatchObject([{ id: custom, sessionIds: [] }]);
      expect(await history(b)).toMatchObject([{ id: codex, sessionIds: ['one', 'two'] }]);
    }

    const filter = parseListQuery({ query: { tool_name: toolName, sortBy: 'decision_source', sortDir: 'asc' } } as never, 'approvals');
    const restricted = new PostgresApprovalAuditQuery(getTestDb());
    await expect(restricted.listApprovalAudit(filter)).rejects.toThrow('BYPASSRLS');
    await expect(restricted.getApprovalAudit('hook-' + custom)).rejects.toThrow('BYPASSRLS');

    const admin = new PostgresApprovalAuditQuery(getTestAdminDb());
    const { items } = await admin.listApprovalAudit(filter);
    expect(items).toMatchObject([
      { id: 'hook-' + codex, decision_source: 'hook:codex', session_id: 'multiple sessions' },
      { id: 'hook-' + custom, decision_source: 'hook:custom', session_id: 'no session' },
    ]);
    expect(JSON.stringify(items)).not.toMatch(/private-hash|private-value/u);
    const customOnly = parseListQuery({ query: { tool_name: toolName, decision_source: 'hook:custom' } } as never, 'approvals');
    expect((await admin.listApprovalAudit(customOnly)).items).toEqual([items[1]]);
    for (const item of items) expect(await admin.getApprovalAudit(item.id)).toEqual(item);
    expect(await admin.getApprovalAudit('hook-invalid')).toBeNull();
  });

  it('rotates without unpinning disconnected sessions, rejects prior tokens, expiry, revocation and single-use replay', async () => {
    if (!available) return;
    const input = parseHookCredentialInput({ hostPlatform: 'codex', pinnedSessionId: randomUUID() });
    const issued = await store.issue(a, input); owned.push(issued.credential.id);
    const rotated = await store.update(a, issued.credential.id, parseHookCredentialInput({ hostPlatform: 'codex' }), true);
    expect(rotated?.credential.pinnedSessionId).toBe(input.pinnedSessionId);
    expect(await store.verify('Bearer ' + issued.token)).toBeNull();
    expect(await store.verify('Bearer ' + rotated!.token)).not.toBeNull();
    const state = await confirmation(input.pinnedSessionId!), record = approval(); state.saveCliApproval(record.requestId, record); await state.persist();
    const c = (await store.verify('Bearer ' + rotated!.token))!, grant = grantFor(state, record);
    expect(await store.claimApprovals(c, [grant], unchanged(grant))).toBe(false);
    await connect(grant.sessionId);
    expect((await Promise.all(Array.from({ length: 8 }, () => store.claimApprovals(c, [grant], unchanged(grant))))).filter(Boolean)).toHaveLength(1);
    await store.revoke(a, issued.credential.id); expect(await store.verify('Bearer ' + rotated!.token)).toBeNull();
    const exp = await store.issue(a, input); owned.push(exp.credential.id);
    await getTestAdminDb().execute(sql`UPDATE hook_credentials SET created_at = NOW() - interval '2 days', expires_at = NOW() - interval '1 day' WHERE id = ${exp.credential.id}`);
    expect(await store.verify('Bearer ' + exp.token)).toBeNull();
  });
  it('admits a concurrent 60-call burst across independent limiter instances without CAS retry loss', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'antigravity' })); owned.push(issued.credential.id);
    const c = (await store.verify('Bearer ' + issued.token))!;
    let now = Date.now();
    const left = new HookRateLimiter(new PostgresHookWindowStore(getTestAdminDb()), () => now);
    const right = new HookRateLimiter(new PostgresHookWindowStore(getTestAdminDb()), () => now);
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? left : right).consume(c)));
    expect(results.filter(Boolean)).toHaveLength(60); expect(await left.consume(c)).toBe(false);
    now += 5001; expect(await right.consume(c)).toBe(true);
  });
  it('merges concurrent pending requests and Console decisions without replacing another writer state', async () => {
    if (!available) return;
    const left = await confirmation(), right = await confirmation(left.getSessionId());
    const one = { ...approval(), approvedAt: undefined }, two = { ...approval(), approvedAt: undefined };
    left.savePermissionPromptActive(true);
    left.saveCliApproval(one.requestId, one); right.saveCliApproval(two.requestId, two);
    await Promise.all([left.persist(), right.persist()]);
    const fresh = await confirmation(left.getSessionId()); expect(fresh.getAllCliApprovals()).toHaveLength(2);
    const consoleStore = new ConfirmationSessionApprovalStore(({ userId, sessionId }) => new DatabaseConfirmationStore(getTestAdminDb(), userId, sessionId, resolver));
    const decision = { ...one, approvedAt: new Date().toISOString() };
    right.saveConfirmation('some-live-MCP-confirmation', { operation: 'fixture', confirmedAt: new Date().toISOString(), permissionLevel: PermissionLevel.CONFIRM_SESSION, useCount: 1 });
    await Promise.all([consoleStore.save(a, left.getSessionId(), one.requestId, decision), right.persist()]);
    const latest = await confirmation(left.getSessionId());
    expect(latest.getCliApproval(one.requestId)?.approvedAt).toBe(decision.approvedAt); expect(latest.getCliApproval(two.requestId)).toBeDefined();
    expect(latest.getConfirmation('some-live-MCP-confirmation')).toBeDefined();
    const prompt = await getTestAdminDb().select({ active: sessions.permissionPromptActive }).from(sessions).where(and(eq(sessions.userId, a), eq(sessions.sessionId, left.getSessionId())));
    expect(prompt[0].active).toBe(true);
    left.saveCliApproval(one.requestId, { ...one, deniedAt: new Date().toISOString() });
    await expect(left.persist()).rejects.toThrow('Concurrent');
  });
  it('claims a union atomically and rolls every nonce back if one grant was previously consumed', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'codex' })); owned.push(issued.credential.id);
    const c = (await store.verify('Bearer ' + issued.token))!;
    const left = await confirmation(), right = await confirmation(), one = approval(), two = approval();
    left.saveCliApproval(one.requestId, one); right.saveCliApproval(two.requestId, two); await Promise.all([left.persist(), right.persist()]);
    const l = grantFor(left, one), r = grantFor(right, two);
    await connect(l.sessionId);
    expect(await store.claimApprovals(c, [l], unchanged(l))).toBe(true);
    await connect(r.sessionId);
    expect(await store.claimApprovals(c, [r], unchanged(r))).toBe(false);
    // Simulate a stale external snapshot replay: the permanent consumption
    // receipt must still prevent reuse and roll back the OTHER union claim.
    await getTestAdminDb().update(sessions).set({ cliApprovals: [[one.requestId, one]] }).where(and(eq(sessions.userId, a), eq(sessions.sessionId, left.getSessionId())));
    expect(await store.claimApprovals(c, [l, r], unchanged(l, r))).toBe(false);
    expect(await store.claimApprovals(c, [r], unchanged(l, r))).toBe(true);
    const third = await confirmation(), extra = approval(); third.saveCliApproval(extra.requestId, extra); await third.persist();
    const g = grantFor(third, extra);
    await connect(g.sessionId);
    await expect(store.claimApprovals(c, [g], unchanged(l, r, g), { id: randomUUID(), userId: a, credentialId: c.id, installationId: c.installationId, toolName: '', inputHash: 'fixture', decision: 'allow', reasonCode: 'policy', sessionIds: [l.sessionId, r.sessionId, g.sessionId], createdAt: new Date() })).rejects.toThrow();
    expect(await store.claimApprovals(c, [g], unchanged(l, r, g))).toBe(true);
  });
  it('rejects a prepared grant under a changed policy without a receipt, consumption or allow audit', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'codex' }));
    owned.push(issued.credential.id);
    const credential = (await store.verify('Bearer ' + issued.token))!;
    const state = await confirmation(), sid = state.getSessionId();
    await connect(sid);
    const approvals = new HostedHookApprovals({ auditHmac: resolver,
      confirmationStore: (user, session) => new DatabaseConfirmationStore(getTestAdminDb(), user, session, resolver) });
    const input = { tool_name: 'Bash', input: { command: 'make deploy' } };
    const policy = hookPolicy('ask');
    const pending = await approvals.prepare(credential, sid, input, policy);
    const consoleStore = new ConfirmationSessionApprovalStore(({ userId, sessionId }) =>
      new DatabaseConfirmationStore(getTestAdminDb(), userId, sessionId, resolver));
    const record = (await consoleStore.find(a, sid, pending.approvalId!))!;
    await consoleStore.save(a, sid, record.requestId, { ...record, approvedAt: new Date().toISOString() });
    const { grant } = await approvals.prepare(credential, sid, input, policy);
    expect(grant).toBeDefined();
    const audit = { id: randomUUID(), userId: a, credentialId: credential.id, installationId: credential.installationId,
      toolName: input.tool_name, inputHash: 'fixture', decision: 'allow' as const, reasonCode: 'policy' as const, sessionIds: [sid], createdAt: new Date() };
    const load = jest.fn<HookPolicyCheck['reader']['load']>().mockResolvedValue(hookPolicy('deny'));
    const check = { snapshots: new Map([[sid, policy]]), reader: { load } };
    expect(await store.claimApprovals(credential, [grant!], check, audit)).toBe(false);
    expect(load).toHaveBeenCalledWith(a, sid, undefined, expect.any(Object));
    expect((await consoleStore.find(a, sid, record.requestId))?.consumed).toBe(false);
    expect(await getTestAdminDb().select().from(hookApprovalConsumptions)
      .where(eq(hookApprovalConsumptions.approvalId, record.requestId))).toHaveLength(0);
    expect(await getTestAdminDb().select().from(hookDecisions).where(eq(hookDecisions.id, audit.id))).toHaveLength(0);
  });
  it('invalidates a prepared approval when the storage trigger advances through A → B → A', async () => {
    if (!available) return;
    const admin = getTestAdminDb(), sid = (await confirmation()).getSessionId(), name = randomUUID();
    await connect(sid);
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'codex' }));
    owned.push(issued.credential.id);
    const credential = (await store.verify('Bearer ' + issued.token))!;
    const content = (rawContent: string) => ({ rawContent, byteSize: rawContent.length,
      contentHash: createHash('sha256').update(rawContent).digest('hex') });
    const [skill] = await admin.insert(elements).values({ userId: a, elementType: 'skills', name, ...content('A') })
      .returning({ id: elements.id });
    try {
      const activations = new PostgresSessionActivationStateAdapter(admin);
      await activations.activate(sid, 'skills', name);
      const portfolio = new InMemoryPortfolioElementStore();
      const member = await portfolio.create({ userId: a, type: 'skills', name, metadata: {}, tags: [],
        displayName: null, content: 'A', now: new Date() });
      jest.spyOn(portfolio, 'findByName').mockResolvedValue({ ...member, version: 1, contentHash: content('A').contentHash });
      const reader = new CanonicalHostedHookPolicyReader({ storageDb: getTestDb(), portfolio, activations,
        executions: new PostgresSessionExecutionReader(admin), withContext: (_user, _sid, work) => work() });
      const snapshot = await reader.load(a, sid);
      const approvals = new HostedHookApprovals({ auditHmac: resolver,
        confirmationStore: (user, session) => new DatabaseConfirmationStore(admin, user, session, resolver) });
      const input = { tool_name: 'Bash', input: { command: 'make deploy' } };
      const pending = await approvals.prepare(credential, sid, input, snapshot);
      const consoleStore = new ConfirmationSessionApprovalStore(({ userId, sessionId }) =>
        new DatabaseConfirmationStore(admin, userId, sessionId, resolver));
      const record = (await consoleStore.find(a, sid, pending.approvalId!))!;
      await consoleStore.save(a, sid, record.requestId, { ...record, approvedAt: new Date().toISOString() });
      const { grant } = await approvals.prepare(credential, sid, input, snapshot);
      expect(grant).toBeDefined();
      await admin.update(elements).set(content('B')).where(eq(elements.id, skill.id));
      await admin.update(elements).set(content('A')).where(eq(elements.id, skill.id));
      const restored = await reader.load(a, sid);
      expect(snapshot[0].metadata.policyStorage).toMatchObject({ storageRevision: '1' });
      expect(restored[0].metadata.policyStorage).toMatchObject({ storageRevision: '3' });
      expect(await store.claimApprovals(credential, [grant!], { snapshots: new Map([[sid, snapshot]]), reader })).toBe(false);
      expect((await approvals.prepare(credential, sid, input, restored)).allowed).toBe(false);
      expect((await consoleStore.find(a, sid, record.requestId))?.consumed).toBe(false);
    } finally {
      await admin.delete(elements).where(eq(elements.id, skill.id));
    }
  });

  it('preserves element visibility while reloading on the sole consumption transaction', async () => {
    if (!available) return;
    const admin = getTestAdminDb(), app = getTestDb();
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'codex' }));
    owned.push(issued.credential.id);
    const credential = (await store.verify('Bearer ' + issued.token))!;
    const state = await confirmation(), sid = state.getSessionId(), record = approval();
    await connect(sid);
    state.saveCliApproval(record.requestId, record);
    await state.persist();
    const skills = new DatabaseStorageLayer(app, () => a, 'skills');
    const name = randomUUID();
    const [skill] = await admin.insert(elements).values({ userId: b, elementType: 'skills', name,
      rawContent: name, byteSize: name.length, contentHash: 'a'.repeat(64), visibility: 'public' }).returning({ id: elements.id });
    try {
      const reader = new CanonicalHostedHookPolicyReader({
        storageDb: app, activations: new PostgresSessionActivationStateAdapter(admin),
        executions: new PostgresSessionExecutionReader(admin), portfolio: new InMemoryPortfolioElementStore(),
        withContext: (_user, _sid, work) => work(),
        livePolicy: async () => [{ ...hookPolicy('ask')[0], name: await skills.readContent(skill.id) }],
      });
      const snapshot = await reader.load(a, sid);
      const check = { snapshots: new Map([[sid, snapshot]]), reader };
      const grant = { ...grantFor(state, record), policyRevision: hookPolicyRevision(snapshot) };
      const systemTransactions = jest.spyOn(admin, 'transaction');
      const appTransactions = jest.spyOn(app, 'transaction');
      await admin.update(elements).set({ visibility: 'private' }).where(eq(elements.id, skill.id));
      expect(await store.claimApprovals(credential, [grant], check)).toBe(false);
      await admin.update(elements).set({ visibility: 'public' }).where(eq(elements.id, skill.id));
      expect(await store.claimApprovals(credential, [grant], check)).toBe(true);
      expect(systemTransactions).toHaveBeenCalledTimes(2);
      expect(appTransactions).not.toHaveBeenCalled();
    } finally {
      await admin.delete(elements).where(eq(elements.id, skill.id));
    }
  });

  it('loads the exact user/session pair even through a system-role store when session names coincide', async () => {
    if (!available) return;
    const left = await confirmation(), right = await confirmation(left.getSessionId(), b), one = approval(), two = approval();
    left.saveCliApproval(one.requestId, one); right.saveCliApproval(two.requestId, two); await Promise.all([left.persist(), right.persist()]);
    const aStore = await confirmation(left.getSessionId()), bStore = await confirmation(left.getSessionId(), b);
    expect(aStore.getCliApproval(one.requestId)).toBeDefined(); expect(aStore.getCliApproval(two.requestId)).toBeUndefined();
    expect(bStore.getCliApproval(two.requestId)).toBeDefined(); expect(bStore.getCliApproval(one.requestId)).toBeUndefined();
  });

  it('persists concurrent real hosted approval requests without losing IDs or raw-input privacy', async () => {
    if (!available) return;
    const issued = await store.issue(a, parseHookCredentialInput({ hostPlatform: 'codex' })); owned.push(issued.credential.id);
    const c = (await store.verify('Bearer ' + issued.token))!, state = await confirmation();
    const approvals = new HostedHookApprovals({ auditHmac: resolver,
      confirmationStore: (user, sid) => new DatabaseConfirmationStore(getTestAdminDb(), user, sid, resolver) });
    const requested = await Promise.all(Array.from({ length: 6 }, (_, i) => approvals.prepare(c, state.getSessionId(),
      { tool_name: 'Bash', input: { command: 'make deploy PRIVATE_COMMAND_' + i } }, [])));
    const loaded = await confirmation(state.getSessionId());
    expect(loaded.getAllCliApprovals().map(r => r.requestId).sort()).toEqual(requested.map(r => r.approvalId).sort());
    const rows = await getTestAdminDb().select({ approvals: sessions.cliApprovals }).from(sessions).where(and(eq(sessions.userId, a), eq(sessions.sessionId, state.getSessionId())));
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_COMMAND_');
  });

});
