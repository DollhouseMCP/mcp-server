/** Actual read-only boot predicate on owned databases, not HTTP/cold exclusion. */
import * as yaml from 'js-yaml';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, jest } from '@jest/globals';
import { ManagerBackedPortfolioElementStore } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { PortfolioSyncManager } from '../../../src/portfolio/PortfolioSyncManager.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { lockBillingPrincipalAdvisory } from '../../../src/billing/PostgresBilling.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../../../src/database/schema/index.js';
import type { ElementManagerDeps } from '../../../src/elements/base/BaseElementManager.js';
import { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import { DATABASE_MEMORY_ADMISSION_PROFILE } from '../../../src/storage/DatabaseMemoryAdmissionGate.js';
import type { DormantDurableMemoryComposition } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseMemoryModeEnforcingStorageLayerFactory } from '../../../src/storage/DatabaseMemoryModeEnforcingStorageLayerFactory.js';
import { DatabaseMemoryStorageLayer } from '../../../src/storage/DatabaseMemoryStorageLayer.js';
import { decodeMemoryCandidate } from '../../../src/storage/DatabaseMemoryCandidateEnvelope.js';
import { qualifyDatabaseMemoryTenant } from '../../../src/storage/DatabaseMemoryTenantQualification.js';
import { admittedMemoryContainer } from '../../helpers/storage/admitted-memory-container.js';
import { makeEquivalentFixture, type EquivalentFixture } from './fixtures/2905-equivalent-reconciliation-fixture.js';

const required = process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1' ? describe : describe.skip;
function phase(caseName: string, value: string) { console.info(`[memory-boot-qualification:${caseName}] ${value}`); }
async function owned(caseName: string, body: (f: EquivalentFixture, manager: MemoryManager, durable?: { composition: DormantDurableMemoryComposition; layer: DatabaseMemoryStorageLayer }) => Promise<void>, useDurable = false) {
  phase(caseName, 'fixture-start');
  const f = await makeEquivalentFixture();
  let directory: string | undefined;
  let root: ReturnType<typeof admittedMemoryContainer> | undefined;
  let failure: { cause: unknown } | undefined;
  let composition: DormantDurableMemoryComposition | undefined;
  let layer: DatabaseMemoryStorageLayer | undefined;
  try {
    directory = await mkdtemp(path.join(os.tmpdir(), 'memory-boot-qualification-'));
    const contextRoot = directory;
    root = admittedMemoryContainer(f.db, () => f.userId, directory,
      () => (deps: ElementManagerDeps) => {
        const isolatedDeps = { ...deps, fileWatchService: undefined };
        if (!useDurable) return new MemoryManager(isolatedDeps);
        const enforcing = new DatabaseMemoryModeEnforcingStorageLayerFactory(f.db, deps.getCurrentUserId!);
        const create = enforcing.createForElement.bind(enforcing);
        jest.spyOn(enforcing, 'createForElement').mockImplementation((type, options) => {
          const result = create(type, options);
          if (type === 'memories') layer = result as DatabaseMemoryStorageLayer;
          return result;
        });
        composition = enforcing.createDurableAdmittedMemoryManager({ ...isolatedDeps, storageLayerFactory: enforcing },
          () => ({ contextRoot, sessionId: 'owned-read-fidelity', transport: 'http' }));
        return composition.manager;
      }, true);
    await f.maintenance`UPDATE public.elements SET memory_entries_out_of_sync=false WHERE id=${f.memoryId}::uuid`;
    await f.maintenance`INSERT INTO public.memory_backend_modes(user_id,backend,protocol_version,profile,mode,generation)
      VALUES(${f.userId}::uuid,'database',1,${DATABASE_MEMORY_ADMISSION_PROFILE},'guarded',1)`;
    await f.maintenance`INSERT INTO public.memory_candidate_quotas(user_id) VALUES(${f.userId}::uuid)`;
    phase(caseName, 'fixture-end'); phase(caseName, 'lifecycle-start');
    const manager = root.manager();
    await body(f, manager, composition && layer ? { composition, layer } : undefined);
    phase(caseName, 'assertions-complete');
  } catch (cause) { failure = { cause }; }
  phase(caseName, 'cleanup-start');
  // Settle manager lifecycle before closing/dropping its database resources.
  const disposal = await Promise.allSettled([root?.container.dispose()]);
  const resources = await Promise.allSettled([f.cleanup(), directory === undefined
    ? Promise.resolve() : rm(directory, { recursive: true, force: true })]);
  const failures = [...disposal, ...resources].filter(result => result.status === 'rejected')
    .map(result => (result as PromiseRejectedResult).reason);
  if (failures.length) throw new AggregateError(failure ? [failure.cause, ...failures] : failures,
    'Owned boot qualification assertion or cleanup failed');
  jest.restoreAllMocks();
  phase(caseName, 'cleanup-end');
  if (failure) throw failure.cause;
}
function qualification(f: EquivalentFixture, manager: MemoryManager) {
  return qualifyDatabaseMemoryTenant({ appDb: f.db, systemDb: drizzle(f.maintenance, { schema }),
    tenant: f.userId, manager, checkpoint: () => undefined });
}
async function installStoredHead(f: EquivalentFixture, config: string, wrapped = false, extra = '') {
  const [header, entries] = f.raw.split('entries:');
  const fields = config + '\n' + header.trimEnd();
  const metadata = wrapped ? 'metadata:\n' + fields.split('\n').map(line => '  ' + line).join('\n') : fields;
  const raw = metadata + '\n' + extra + 'entries:' + entries;
  const parsed = yaml.load(raw) as Record<string, unknown>;
  const rest = {...parsed};
  for (const key of ['name','description','version','author','tags','entries']) delete rest[key];
  const projection = JSON.stringify(parsed.metadata ?? rest);
  const hash = createHash('sha256').update(raw).digest('hex');
  await f.maintenance`UPDATE public.elements SET raw_content=${raw}, content_hash=${hash}, byte_size=${Buffer.byteLength(raw)},
    metadata=${projection}::text::jsonb WHERE id=${f.memoryId}::uuid`;
  await f.maintenance`UPDATE public.elements SET memory_entries_out_of_sync=false WHERE id=${f.memoryId}::uuid`;
  return raw;
}

required('actual streaming guarded tenant boot qualification', () => {
  it.each([
    {config: 'maxEntries: .nan', wrapped: true, field: 'maxEntries', value: 1000},
    {config: 'priority: .inf', wrapped: false, field: 'priority', value: 12},
    {config: 'priority: .nan', wrapped: true, field: 'priority', value: 12},
    {config: 'retentionDays: .nan', wrapped: false, field: 'retentionDays', value: 999999},
    {config: 'retention_policy: {default: .nan}', wrapped: true, field: 'retentionDays', value: 999999},
    {config: 'maxEntries: .nan', wrapped: false, field: 'maxEntries', value: 1000, extra: 'extensions: {maxEntries: .nan}\n'},
    {config: 'retentionDays: .nan', wrapped: true, field: 'retentionDays', value: 999999, extra: 'extensions: {retentionDays: .nan}\n'},
  ])('repairs $config wrapped=$wrapped extra=$extra', testCase => owned('legacy-repair', async (f, manager, durable) => {
    const {config, wrapped, field, value, extra} = testCase;
    const raw = await installStoredHead(f, config, wrapped, extra);
    const before = await f.snapshot();
    await durable!.composition.qualify(async () => { await qualification(f, manager); });
    const memory = await manager.load(f.memoryId);
    expect(await f.snapshot()).toEqual(before);
    await expect(durable!.layer.assertGuardedReadCandidate(raw, f.memoryId, f.name)).rejects.toThrow();
    if (field === 'priority') {
      const dispatch = jest.spyOn(durable!.layer, 'prepareHeadWriteInAdmission');
      await expect(memory.save()).rejects.toThrow('priority');
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.snapshot()).toEqual(before);
      Object.assign(memory.metadata, {priority: value});
    }
    await memory.save();
    const stored = await durable!.layer.readContent(f.memoryId);
    expect(stored).toContain(field + ': ' + value);
    expect(stored).not.toMatch(/\.(nan|inf)/iu);
    expect(await qualification(f, manager)).toEqual({owners: 1});
    const [row] = await f.maintenance`SELECT metadata FROM public.elements WHERE id=${f.memoryId}::uuid`;
    expect(row.metadata).toEqual((yaml.load(stored, {schema: yaml.JSON_SCHEMA}) as {metadata: object}).metadata);
    expect((await durable!.layer.getEntries(f.memoryId)).map(entry => entry.content)).toEqual(['Preserved entry']);
  }, true), 30000);

  it.each(['other: .nan', 'nested: {maxEntries: .nan}', 'extensions: {priority: .inf}',
    'extensions: {maxEntries: .nan}', 'maxEntries: .nan\nextensions: {maxEntries: .inf}'])(
    'rejects an unqualified stored number in %s', config => owned('closed-paths', async (f, manager) => {
      await installStoredHead(f, config);
      const before = await f.snapshot();
      await expect(qualification(f, manager)).rejects.toThrow();
      expect(await f.snapshot()).toEqual(before);
    }), 30000);

  it('refuses a missing projection member even where the expected value is null', () => owned('missing-null', async (f, manager) => {
    await installStoredHead(f, 'maxEntries: .nan');
    await f.maintenance`UPDATE public.elements SET metadata=metadata-'maxEntries' WHERE id=${f.memoryId}::uuid`;
    await f.maintenance`UPDATE public.elements SET memory_entries_out_of_sync=false WHERE id=${f.memoryId}::uuid`;
    const before = await f.snapshot();
    await expect(qualification(f, manager)).rejects.toThrow();
    expect(await f.snapshot()).toEqual(before);
  }), 30000);

  it.each([
    ['projection', 'maxEntries: .nan'],
    ['projection', 'maxEntries: 30'],
    ['different bytes', 'maxEntries: .nan'],
  ])('detects same-token drift of %s after boot with %s', (drift, config) =>
    owned('stored-drift', async (f, manager, durable) => {
      const raw = await installStoredHead(f, config);
      await durable!.composition.qualify(async () => { await qualification(f, manager); });
      const memory = await manager.load(f.memoryId);
      const original = await durable!.layer.readHeadSnapshot(f.memoryId);
      // Privileged fault in the disposable fixture. Preserve the token to distinguish
      // the captured-byte and projection checks from ordinary stale-version rejection.
      await f.maintenance.begin(async tx => {
        await tx`SET LOCAL session_replication_role=replica`;
        if (drift === 'projection') {
          await tx`UPDATE public.elements SET metadata=metadata||'{"maxEntries":12}'::jsonb WHERE id=${f.memoryId}::uuid`;
        } else {
          const other = raw + '\n';
          const hash = createHash('sha256').update(other).digest('hex');
          await tx`UPDATE public.elements SET raw_content=${other}, content_hash=${hash},
            byte_size=${Buffer.byteLength(other)} WHERE id=${f.memoryId}::uuid`;
        }
      });
      const before = await f.snapshot();
      expect((await durable!.layer.readHeadSnapshot(f.memoryId)).token).toEqual(original.token);
      const write = jest.spyOn(durable!.layer as any, 'writeElementRow');
      await expect(memory.save()).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
      expect(await f.snapshot()).toEqual(before);
      expect(manager.getPendingHeadUpdate(memory)).toMatchObject({status: 'refused', originalToken: original.token});
    }, true), 30000);

  it('rolls back when the prospective row is changed back to the legacy pair', () =>
    owned('strict-postwrite', async (f, manager, durable) => {
      await installStoredHead(f, 'maxEntries: .nan');
      await durable!.composition.qualify(async () => { await qualification(f, manager); });
      const memory = await manager.load(f.memoryId);
      const before = await f.snapshot();
      const original = await durable!.layer.readHeadSnapshot(f.memoryId);
      await f.maintenance`CREATE FUNCTION public.restore_old_pair() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN NEW.raw_content := OLD.raw_content; NEW.metadata := OLD.metadata;
         NEW.byte_size := OLD.byte_size; NEW.content_hash := OLD.content_hash; RETURN NEW; END'`;
      await f.maintenance`CREATE TRIGGER restore_old_pair BEFORE UPDATE OF raw_content ON public.elements
        FOR EACH ROW EXECUTE FUNCTION public.restore_old_pair()`;
      const write = jest.spyOn(durable!.layer as any, 'writeElementRow');
      await expect(memory.save()).rejects.toMatchObject({code: 'EINVALIDHEAD'});
      expect(write).toHaveBeenCalledTimes(1);
      expect(await f.snapshot()).toEqual(before);
      expect(manager.getPendingHeadUpdate(memory)).toMatchObject({status: 'refused', originalToken: original.token});
    }, true), 30000);

  it('lets a competing quota holder lock the row before the waiting repair', () =>
    owned('quota-order', async (f, manager, durable) => {
      await installStoredHead(f, 'maxEntries: .nan');
      await durable!.composition.qualify(async () => { await qualification(f, manager); });
      const memory = await manager.load(f.memoryId);
      const layer = durable!.layer;
      let signal!: () => void;
      const started = new Promise<void>(resolve => { signal = resolve; });
      const events: string[] = [];
      jest.spyOn(layer, 'prepareWriteAdmission').mockResolvedValue({
        async admit(tx, write) {
          expect(write.existingElementId).toBe(f.memoryId);
          events.push('quota requested');
          signal();
          await lockBillingPrincipalAdvisory(tx, {userId: f.userId});
          events.push('quota acquired');
        },
      });
      const lock = jest.spyOn(layer as any, 'verifyCapturedHead');
      let saving!: Promise<void>;
      await drizzle(f.competitor, {schema}).transaction(async tx => {
        await lockBillingPrincipalAdvisory(tx, {userId: f.userId});
        saving = memory.save();
        await Promise.race([started, saving.then(() => { throw new Error('Repair bypassed quota'); })]);
        expect(lock).not.toHaveBeenCalled();
        const locked = await tx.select({id: schema.elements.id}).from(schema.elements)
          .where(eq(schema.elements.id, f.memoryId)).for('update', {noWait: true});
        expect(locked).toEqual([{id: f.memoryId}]);
        events.push('competitor locked row');
      });
      await saving;
      expect(events).toEqual(['quota requested', 'competitor locked row', 'quota acquired']);
      expect(lock).toHaveBeenCalledTimes(1);
      expect(await layer.readContent(f.memoryId)).toContain('maxEntries: 1000');
      expect(await qualification(f, manager)).toEqual({owners: 1});
    }, true), 30000);

  it.each(['allow', 'deny'])('checks live quota on the previewed import bytes when the decision is %s', decision =>
    owned('metered-import', async (f, manager, durable) => {
      await installStoredHead(f, 'maxEntries: 1.5', true);
      await durable!.composition.qualify(async () => { await qualification(f, manager); });
      const store = new ManagerBackedPortfolioElementStore({getCurrentUserId: () => f.userId,
        managers: {memories: manager} as never});
      const existing = await store.findImportTarget(f.userId, 'memories', f.name);
      expect(existing).not.toBeNull();
      const before = await durable!.layer.readHeadSnapshot(f.memoryId);
      const input = {userId: f.userId, type: 'memories' as const, name: f.name, displayName: f.name,
        metadata: {description: 'Imported definition', maxEntries: 0},
        tags: ['test'], content: 'entries: []', now: new Date()};
      const write = jest.spyOn(durable!.layer as any, 'writeElementRow');
      await expect(store.prepareImport(input, null, false)).rejects.toThrow('creation');
      const preview = await store.prepareImport(input, existing, false);
      expect(write).not.toHaveBeenCalled();
      let observedBytes = 0;
      jest.spyOn(durable!.layer, 'prepareWriteAdmission').mockResolvedValue({
        async admit(tx, descriptor) {
          await lockBillingPrincipalAdvisory(tx, {userId: f.userId});
          observedBytes = descriptor.byteSize;
          if (decision === 'deny') throw new Error('Quota changed');
        },
      });
      if (decision === 'deny') {
        await expect(preview.publish()).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
        expect(await durable!.layer.readHeadSnapshot(f.memoryId)).toEqual(before);
      } else {
        const result = await preview.publish();
        expect(write).toHaveBeenCalledTimes(1);
        const stored = await durable!.layer.readContent(f.memoryId);
        expect(stored).toContain('maxEntries: 1000');
        expect(result?.contentHash).toBe(createHash('sha256').update(stored).digest('hex'));
        expect(Buffer.byteLength(stored)).toBe(preview.storageBytes);
      }
      expect(observedBytes).toBe(preview.storageBytes);
    }, true), 30000);

  it('blocks seed installation, download and upload before a guarded write', () =>
    owned('mutation-bans', async (f, manager, durable) => {
      await durable!.composition.qualify(async () => { await qualification(f, manager); });
      const before = await f.snapshot();
      const dispatch = jest.spyOn(durable!.layer, 'prepareHeadWriteInAdmission');
      const sync = new PortfolioSyncManager({} as never);
      Object.assign(sync, {memoryOperation: {provider: {assertOperation: () => undefined}, operation: {manager}}});
      await expect(sync['downloadElement'](f.name, ElementType.MEMORY)).rejects.toThrow('Guarded database memories');
      await expect(sync['uploadElement'](f.name, ElementType.MEMORY)).rejects.toThrow('Guarded database memory');
      const seed = jest.spyOn(manager, 'save');
      await manager.installSeedMemories();
      expect(seed).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.snapshot()).toEqual(before);
    }, true), 30000);

  it.each(['priority: .nan', 'priority: .inf'])('does not accept a conflicting priority index for %s', config =>
    owned('priority-index', async (f, manager) => {
      await installStoredHead(f, config);
      await f.maintenance`UPDATE public.elements SET priority=3 WHERE id=${f.memoryId}::uuid`;
      await f.maintenance`UPDATE public.elements SET memory_entries_out_of_sync=false WHERE id=${f.memoryId}::uuid`;
      const before = await f.snapshot();
      await expect(qualification(f, manager)).rejects.toThrow();
      expect(await f.snapshot()).toEqual(before);
    }), 30000);

  it.each([
    ['maxEntries: 1000', 'maxEntries: 0', 'maxEntries'],
    ['privacyLevel: private', 'privacyLevel: public', 'privacyLevel'],
    ['retentionDays: 30', 'retentionDays: 7', 'retentionDays'],
    ['onFull: error', 'onFull: evict_oldest', 'onFull'],
  ])('rejects a stale %s mirror on the prospective read', (config, mirror, field) =>
    owned('stale-mirror', async (f, manager, durable) => {
      await durable!.composition.qualify(async () => { await qualification(f, manager); });
      const old = await f.snapshot();
      const candidate = [config, 'extensions: {' + mirror + '}', f.raw].join('\n');
      const layer = durable!.layer;
      await expect(layer.assertGuardedReadCandidate(candidate, f.memoryId, f.name)).rejects.toThrow(field);
      expect(await f.snapshot()).toEqual(old);
      const valid = [config, 'extensions: {' + config + '}', f.raw].join('\n');
      await expect(layer.assertGuardedReadCandidate(valid, f.memoryId, f.name)).resolves.toBeUndefined();
    }, true), 30000);

  it('does not relax precision checks on an entry beside a legacy capacity', () =>
    owned('entry-precision', async (f, manager) => {
      const raw = await installStoredHead(f, 'maxEntries: .nan');
      const changed = raw + '\n    metadata: {confidence: 0.10000000000000000000001}';
      const hash = createHash('sha256').update(changed).digest('hex');
      await f.maintenance`UPDATE public.elements SET raw_content=${changed}, content_hash=${hash},
        byte_size=${Buffer.byteLength(changed)} WHERE id=${f.memoryId}::uuid`;
      await f.maintenance`UPDATE public.elements SET memory_entries_out_of_sync=false WHERE id=${f.memoryId}::uuid`;
      const before = await f.snapshot();
      await expect(qualification(f, manager)).rejects.toThrow();
      expect(await f.snapshot()).toEqual(before);
    }), 30000);

  it('qualifies a stored nonfinite capacity and repairs it only on save', () => owned('capacity-repair', async (f, manager, durable) => {
    const raw = 'maxEntries: .nan\n' + f.raw;
    const hash = createHash('sha256').update(raw).digest('hex');
    await f.maintenance`UPDATE public.elements SET raw_content=${raw}, content_hash=${hash}, byte_size=${Buffer.byteLength(raw)},
      metadata=metadata||'{"maxEntries":null}'::jsonb WHERE id=${f.memoryId}::uuid`;
    await f.maintenance`UPDATE public.elements SET memory_entries_out_of_sync=false WHERE id=${f.memoryId}::uuid`;
    await durable!.composition.qualify(async () => { await qualification(f, manager); });
    const memory = await manager.load(f.memoryId);
    expect(memory.metadata.maxEntries).toBe(1000);
    expect(await durable!.layer.readContent(f.memoryId)).toEqual(raw);
    await memory.save();
    expect(await durable!.layer.readContent(f.memoryId)).toContain('maxEntries: 1000');
    expect(await qualification(f, manager)).toEqual({ owners: 1 });
  }, true), 30000);

  it('preserves supported fractional values and tied raw order through an actual save and fresh read qualification', () => owned('save-restart-fidelity', async (f, manager, durable) => {
    expect(durable).toBeDefined();
    await expect(manager.load(f.memoryId)).rejects.toMatchObject({ code: 'EMEMORYADMISSION' });
    await durable!.composition.qualify(async () => { await qualification(f, manager); });
    const memory = await manager.load(f.memoryId);
    const first = await memory.addEntry('First tied insertion', [], { confidence: 0.5 });
    const second = await memory.addEntry('Second tied insertion', [], { confidence: 0.125 });
    first.timestamp = new Date('2026-10-08T12:00:00.000Z');
    second.timestamp = new Date('2026-10-08T12:00:00.000Z');
    await memory.save();
    const snapshot = await f.snapshot();
    expect(snapshot.dirty).toBe(false);
    expect(await qualification(f, manager)).toEqual({ owners: 1 });
    expect(await f.snapshot()).toEqual(snapshot);
    const entries = await durable!.layer.getEntries(f.memoryId);
    expect(entries.find(entry => entry.entryId === first.id)?.entryMetadata).toMatchObject({ confidence: 0.5 });
    expect(entries.find(entry => entry.entryId === second.id)?.entryMetadata).toMatchObject({ confidence: 0.125 });
    expect(await durable!.composition.inspectRetained()).toEqual([]);
    const raw = await durable!.layer.readContent(f.memoryId);
    expect(raw.indexOf('Second tied insertion')).toBeLessThan(raw.indexOf('First tied insertion'));
  }, true), 30000);

  it('rolls back actual synchronized child corruption before COMMIT and retains the exact attempted candidate', () => owned('post-cas-refusal', async (f, manager, durable) => {
    expect(durable).toBeDefined();
    await durable!.composition.qualify(async () => { await qualification(f, manager); });
    const memory = await manager.load(f.memoryId);
    await memory.addEntry('Sole attempted candidate', [], { confidence: 0.5 });
    // Controlled privileged fixture fault, installed only after real boot
    // verification. The trigger changes the genuine same-transaction child
    // INSERT, so the mandatory post-CAS predicate must reject its representation.
    await f.maintenance`CREATE FUNCTION public.fidelity_fault() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN NEW.content := ''Controlled SQL projection corruption''; RETURN NEW; END'`;
    await f.maintenance`CREATE TRIGGER fidelity_fault BEFORE INSERT ON public.memory_entries
      FOR EACH ROW EXECUTE FUNCTION public.fidelity_fault()`;
    const before = await f.snapshot();
    const prepared = jest.spyOn(durable!.layer, 'prepareHeadWriteInAdmission');
    const committed = jest.spyOn(manager, 'completeGuardedOperation');
    const cause = await memory.save().then(() => undefined, failure => failure);
    expect(cause).toMatchObject({ code: 'EINVALIDHEAD', message: 'Prospective memory read fidelity refused' });
    expect(prepared).toHaveBeenCalledTimes(1);
    expect(committed).not.toHaveBeenCalled();
    expect(await f.snapshot()).toEqual(before);
    const pending = manager.getPendingHeadUpdate(memory);
    expect(pending?.status).toBe('refused'); expect(pending?.cause).toBe(cause);
    const [row] = await f.maintenance`SELECT status,envelope,digest,committed_token FROM public.memory_candidate_handoffs
      WHERE user_id=${f.userId}::uuid`;
    expect(row.status).toBe('prepared'); expect(row.committed_token).toBeNull();
    const candidate = decodeMemoryCandidate({ bytes: row.envelope, digest: row.digest });
    const submitted = prepared.mock.calls[0];
    const payload = { name: candidate.name, content: candidate.content, metadata: candidate.metadata };
    expect(payload).toStrictEqual({ name: submitted[2], content: submitted[3], metadata: submitted[4] });
    expect(pending?.candidate).toStrictEqual(payload);
    const original = (candidate as typeof candidate & { handoffEvidence: { original: Record<string, unknown> } }).handoffEvidence.original;
    for (const key of ['backend', 'userId', 'ownerId', 'locator', 'name', 'revision'] as const) {
      expect(original[key]).toBe(submitted[1][key]);
    }
  }, true), 30000);

  it('qualifies exact raw/projection with an empty provisioned quota without changing any stored state', () => owned('readonly-positive', async (f, manager) => {
    const before = await f.snapshot();
    expect(await qualification(f, manager)).toEqual({ owners: 1 });
    expect(await f.snapshot()).toEqual(before);
  }), 30000);

  it('refuses a dropped quota limit and a hidden extra domain column instead of claiming the exact catalog', () => owned('catalog-negative', async (f, manager) => {
    const before = await f.snapshot();
    await f.maintenance`ALTER TABLE public.memory_candidate_quotas DROP CONSTRAINT memory_candidate_quotas_retained_rows_check`;
    await expect(qualification(f, manager)).rejects.toThrow('constraint');
    await f.maintenance`ALTER TABLE public.memory_candidate_quotas ADD CONSTRAINT memory_candidate_quotas_retained_rows_check CHECK(retained_rows BETWEEN 0 AND 64)`;
    await f.maintenance`CREATE DOMAIN public.boot_probe AS text`;
    await f.maintenance`ALTER TABLE public.memory_candidate_quotas ADD COLUMN unsupported public.boot_probe`;
    await expect(qualification(f, manager)).rejects.toThrow('relation contract');
    expect(await f.snapshot()).toEqual(before);
  }), 30000);

  it('refuses privileged malformed foreign children invisible to the ordinary tenant', () => owned('foreign-negative', async (f, manager) => {
    await f.maintenance`ALTER TABLE public.memory_entries DISABLE TRIGGER USER`;
    try {
      await f.maintenance`UPDATE public.memory_entries SET user_id=${f.foreignUserId}::uuid WHERE memory_id=${f.memoryId}::uuid`;
    } finally { await f.maintenance`ALTER TABLE public.memory_entries ENABLE TRIGGER USER`; }
    const before = await f.snapshot();
    await expect(qualification(f, manager)).rejects.toThrow('foreign, orphan or archive');
    expect(await f.snapshot()).toEqual(before);
  }), 30000);
});
