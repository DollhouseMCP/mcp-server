import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseMemoryStorageLayer } from '../../../src/storage/DatabaseMemoryStorageLayer.js';
import {
  DatabaseMemoryAdmissionGate,
  DATABASE_MEMORY_ADMISSION_PROFILE,
  type DatabaseMemoryAdmissionBinding,
} from '../../../src/storage/DatabaseMemoryAdmissionGate.js';
import { MemoryHeadUpdateAdapter } from '../../../src/storage/MemoryHeadUpdateAdapter.js';
import type { MemoryHeadToken } from '../../../src/storage/IMemoryHeadStore.js';
import type { SaveAttemptWitness } from '../../../src/storage/IStorageLayer.js';
import { canonicalElementName } from '../../../src/storage/ElementNameKeys.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseMemoryModeEnforcingStorageLayerFactory } from '../../../src/storage/DatabaseMemoryModeEnforcingStorageLayerFactory.js';
import { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import { Memory } from '../../../src/elements/memories/Memory.js';
import { MemoryUpgradeLifecycle, MemoryWriteOutcomeError } from '../../../src/lifecycle/MemoryUpgradeLifecycle.js';
import { PortfolioManager } from '../../../src/portfolio/PortfolioManager.js';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { SerializationService } from '../../../src/services/SerializationService.js';
import { ValidationRegistry } from '../../../src/services/validation/ValidationRegistry.js';
import { TriggerValidationService } from '../../../src/services/validation/TriggerValidationService.js';
import { ValidationService } from '../../../src/services/validation/ValidationService.js';
import { ElementEventDispatcher } from '../../../src/events/ElementEventDispatcher.js';
import { createTestMetadataService } from '../../helpers/di-mocks.js';
import { createEntitlementUnavailableError, EntitlementDeniedError } from '../../../src/billing/EntitlementDeniedError.js';
import { EntitlementElementWriteAdmission } from '../../../src/billing/EntitlementElementWriteAdmission.js';
import { EntitlementEnforcer } from '../../../src/billing/EntitlementEnforcer.js';
import { EntitlementReader, type EntitlementStore } from '../../../src/billing/EntitlementReader.js';
import {
  DETERMINISTIC_GATEKEEPER,
  catalogDigest,
  deriveSnapshot,
  type PlanCatalog,
} from '../../../src/billing/model.js';
import {
  NOOP_ELEMENT_WRITE_ADMISSION,
  type ElementWriteAdmissionPort,
  type ElementWriteDescriptor,
  type PreparedElementWriteAdmission,
} from '../../../src/billing/ElementWriteAdmissionPort.js';

const TEST_USER = '11111111-1111-4111-8111-111111111111';
const metadata = { author: '', version: '1', description: '', tags: [] };

/** A drizzle-shaped transaction that logs lifecycle events in order. */
function loggingDatabase(events: string[]) {
  const chain = (rows: unknown[], onInsert?: () => void) => {
    const value: Record<string, unknown> = {};
    for (const name of ['from', 'where', 'limit', 'returning', 'onConflictDoUpdate', 'onConflictDoNothing', 'set']) {
      value[name] = () => value;
    }
    value.values = () => {
      onInsert?.();
      return value;
    };
    value.then = (resolve: (rows: unknown[]) => unknown, reject: (cause: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return value;
  };
  const written = [{ id: 'row-id', updatedAt: new Date(3) }];
  const tx = {
    execute: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    select: jest.fn(() => chain([])),
    insert: jest.fn(() => chain(written, () => events.push('insert'))),
    update: jest.fn(() => chain(written)),
    delete: jest.fn(() => chain([])),
  };
  const transaction = jest.fn(async (work: (value: typeof tx) => Promise<unknown>) => {
    events.push('tx-open');
    return work(tx);
  });
  return { db: { transaction } as never, tx };
}

function recordingAdmission(events: string[], refuse = false) {
  const admitted: ElementWriteDescriptor[] = [];
  const port: ElementWriteAdmissionPort = {
    prepare: jest.fn(async () => {
      events.push('prepare');
      const prepared: PreparedElementWriteAdmission = {
        admit: async (_tx, write) => {
          events.push('admit');
          admitted.push(write);
          if (refuse) {
            throw new EntitlementDeniedError({
              allowed: false,
              status: 402,
              gatekeeper: DETERMINISTIC_GATEKEEPER,
              payload: {
                error: {
                  code: 'ENTITLEMENT_LIMIT_EXCEEDED',
                  module: 'dollhouse',
                  resource: 'elements',
                  limit: 1,
                  current: 1,
                  portalUrl: '/ui?tab=billing',
                  message: 'Plan limit exceeded',
                },
              },
            });
          }
        },
      };
      return prepared;
    }),
  };
  return { port, admitted };
}

describe('element write admission at the storage layer', () => {
  it('resolves entitlements before the transaction opens, then admits inside it before the row is written', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const { port, admitted } = recordingAdmission(events);
    const layer = new DatabaseStorageLayer(db, () => TEST_USER, 'skills', () => port);
    const content = '---\nname: "Quota Skill"\n---\nBody';

    await layer.writeContent('skills', 'Quota Skill', content, metadata);

    expect(events).toEqual(['prepare', 'tx-open', 'admit', 'insert']);
    expect(admitted).toEqual([{
      userId: TEST_USER,
      elementType: 'skills',
      elementName: canonicalElementName('Quota Skill'),
      byteSize: Buffer.byteLength(content, 'utf8'),
    }]);
  });

  it('writes nothing when admission refuses', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const { port } = recordingAdmission(events, true);
    const layer = new DatabaseStorageLayer(db, () => TEST_USER, 'skills', () => port);

    await expect(layer.writeContent('skills', 'Quota Skill', '---\nname: "Quota Skill"\n---\nBody', metadata))
      .rejects.toBeInstanceOf(EntitlementDeniedError);
    expect(events).toEqual(['prepare', 'tx-open', 'admit']);
  });

  it('admits memory writes through the same port with the memory identity and byte size', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const { port, admitted } = recordingAdmission(events);
    const layer = new DatabaseMemoryStorageLayer(db, () => TEST_USER, undefined, () => port);
    const content = 'metadata:\n  name: "Quota Memory"\nentries: []';

    await layer.writeContent('memories', 'Quota Memory', content, metadata);

    expect(events.slice(0, 3)).toEqual(['prepare', 'tx-open', 'admit']);
    expect(admitted).toEqual([{
      userId: TEST_USER,
      elementType: 'memories',
      elementName: 'Quota Memory',
      byteSize: Buffer.byteLength(content, 'utf8'),
    }]);
  });

  it('treats an unmetered write (null admission) as a plain write with no admission call', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const layer = new DatabaseStorageLayer(db, () => TEST_USER, 'skills', () => NOOP_ELEMENT_WRITE_ADMISSION);

    await layer.writeContent('skills', 'Plain', '---\nname: "Plain"\n---\nBody', metadata);

    expect(events).toEqual(['tx-open', 'insert']);
  });

  it('defaults to unmetered writes when no admission provider is supplied', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const layer = new DatabaseStorageLayer(db, () => TEST_USER, 'skills');

    await layer.writeContent('skills', 'Plain', '---\nname: "Plain"\n---\nBody', metadata);

    expect(events).toEqual(['tx-open', 'insert']);
  });

  async function createGuardedMemoryHarness(
    events: string[],
    port: ElementWriteAdmissionPort,
    onTxState?: (openCount: number) => void,
  ) {
    const ownerId = '22222222-2222-4222-8222-222222222222';
    const initialContent = 'metadata:\n  name: "Guarded Memory"\nentries: []';
    let openTransactions = 0;

    const chain = (rows: unknown[], onWrite?: () => void) => {
      const value: Record<string, unknown> = {};
      for (const name of ['from', 'where', 'limit', 'returning', 'onConflictDoUpdate', 'onConflictDoNothing', 'values', 'for']) {
        value[name] = () => value;
      }
      value.set = () => {
        onWrite?.();
        return value;
      };
      value.then = (resolve: (result: unknown[]) => unknown, reject: (cause: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject);
      return value;
    };

    const tx = {
      execute: jest.fn((query: SQL) => {
        const statement = new PgDialect().sqlToQuery(query).sql;
        if (statement.includes('pg_roles')) return Promise.resolve([{ rolsuper: false, rolbypassrls: false }]);
        if (statement.includes('memory_backend_modes')) {
          return Promise.resolve([{ protocol_version: 1, profile: DATABASE_MEMORY_ADMISSION_PROFILE, mode: 'guarded', generation: '1' }]);
        }
        return Promise.resolve([]);
      }),
      select: jest.fn(() => chain([{ revision: 2n, raw: initialContent }])),
      insert: jest.fn(() => chain([{ id: ownerId }])),
      update: jest.fn(() => chain([{ id: ownerId }], () => {
        if (!events.includes('update')) events.push('update');
      })),
      delete: jest.fn(() => chain([])),
    };
    const transaction = jest.fn(async (work: (value: typeof tx) => Promise<unknown>) => {
      openTransactions += 1;
      onTxState?.(openTransactions);
      events.push('tx-open');
      try {
        return await work(tx);
      } finally {
        openTransactions -= 1;
        onTxState?.(openTransactions);
      }
    });
    const db = { transaction } as never;

    const store = new DatabaseMemoryStorageLayer(db, () => TEST_USER, undefined, () => port);
    let gate!: DatabaseMemoryAdmissionGate;
    const adapter = new MemoryHeadUpdateAdapter({ backend: 'database', store }, () => TEST_USER, () => gate);
    const binding: DatabaseMemoryAdmissionBinding = {
      tenant: TEST_USER,
      backend: 'database',
      db,
      store,
      adapter,
      enabled: true,
      profile: DATABASE_MEMORY_ADMISSION_PROFILE,
    };
    gate = new DatabaseMemoryAdmissionGate(db, store, () => binding);

    const original: MemoryHeadToken = {
      backend: 'database',
      userId: TEST_USER,
      ownerId,
      locator: ownerId,
      name: 'Guarded Memory',
      revision: '1',
    };
    jest.spyOn(store, 'readHeadSnapshot').mockResolvedValue({ content: initialContent, token: original });

    const memory = {};
    const snapshot = await adapter.readBoundSnapshot(ownerId, TEST_USER, 'root');
    adapter.bindLoaded(memory, snapshot, 'Guarded Memory', 'root');
    adapter.beginUpdate(memory, TEST_USER, ownerId, 'Guarded Memory', 'root');
    // Reset events recorded during gate.capture() so assertions inspect the write path alone.
    events.length = 0;

    return { adapter, memory, original, initialContent };
  }

  it('resolves entitlements before opening the gate transaction on guarded memory writes', async () => {
    const events: string[] = [];
    const admitted: ElementWriteDescriptor[] = [];
    let openTransactions = 0;

    const prepare = jest.fn((_userId: string) => {
      // Must NEVER run while a gate transaction holds a pooled DB connection.
      expect(openTransactions).toBe(0);
      events.push('prepare');
      const prepared: PreparedElementWriteAdmission = {
        admit: (_tx, write) => {
          expect(openTransactions).toBe(1);
          events.push('admit');
          admitted.push(write);
          return Promise.resolve();
        },
      };
      return Promise.resolve(prepared);
    });

    const { adapter, memory, original, initialContent } = await createGuardedMemoryHarness(
      events,
      { prepare },
      count => { openTransactions = count; },
    );

    const outcome = await adapter.write(memory, TEST_USER, { name: 'Guarded Memory', content: initialContent, metadata });

    expect(outcome).toMatchObject({ status: 'committed', token: { ...original, revision: '2' } });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(TEST_USER);
    expect(events).toEqual(['prepare', 'tx-open', 'admit', 'update']);
    expect(admitted).toEqual([{
      userId: TEST_USER,
      elementType: 'memories',
      elementName: 'Guarded Memory',
      byteSize: Buffer.byteLength(initialContent, 'utf8'),
      existingElementId: original.ownerId,
    }]);
  });

  it('refuses a guarded memory write without opening a gate transaction when pre-tx admission preparation fails', async () => {
    const events: string[] = [];
    const cause = new Error('entitlement pre-read failed');
    const prepare = jest.fn((_userId: string) => {
      events.push('prepare');
      return Promise.reject(cause);
    });

    const { adapter, memory, initialContent } = await createGuardedMemoryHarness(events, { prepare });

    const outcome = await adapter.write(memory, TEST_USER, { name: 'Guarded Memory', content: initialContent, metadata });

    expect(outcome).toEqual({ status: 'refused', cause });
    expect(events).toEqual(['prepare']);
  });

  it('threads the admission provider through both factories to every layer they create', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const { port } = recordingAdmission(events);
    const provider = () => port;
    const options = { elementDir: '/unused', fileExtension: '.md', scanCooldownMs: 0 };

    for (const factory of [
      new DatabaseStorageLayerFactory(db, () => TEST_USER, provider),
      new DatabaseMemoryModeEnforcingStorageLayerFactory(db, () => TEST_USER, provider),
    ]) {
      events.length = 0;
      await (factory.createForElement('skills', options) as DatabaseStorageLayer).writeContent('skills', 'Factory Skill', '---\nname: "Factory Skill"\n---\nBody', metadata);
      expect(events.slice(0, 3)).toEqual(['prepare', 'tx-open', 'admit']);
    }
  });

  function createQuotaLimitError(): EntitlementDeniedError {
    return new EntitlementDeniedError({
      allowed: false,
      status: 402,
      gatekeeper: DETERMINISTIC_GATEKEEPER,
      payload: {
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          module: 'dollhouse',
          resource: 'storage_bytes',
          limit: 1024,
          current: 1024,
          portalUrl: '/ui?tab=billing',
          message: 'Storage quota exceeded',
        },
      },
    });
  }

  function createUnavailableError(): EntitlementDeniedError {
    return createEntitlementUnavailableError(
      '/ui?tab=billing',
      'dollhouse',
      'elements',
      'Entitlement status is currently unavailable.',
    );
  }

  it.each(['memory', 'generic'] as const)(
    'marks saveAttempt.refusedBeforeWrite on pre-tx prepare and in-tx admit denials for %s storage, but not on post-admit insert failures',
    async layerKind => {
      const type = layerKind === 'memory' ? 'memories' : 'skills';
      const content = layerKind === 'memory'
        ? 'metadata:\n  name: "Witness Memory"\nentries: []'
        : '---\nname: "Witness Skill"\n---\nBody';
      const makeLayer = (db: never, port: ElementWriteAdmissionPort) => (
        layerKind === 'memory'
          ? new DatabaseMemoryStorageLayer(db, () => TEST_USER, undefined, () => port)
          : new DatabaseStorageLayer(db, () => TEST_USER, type, () => port)
      );

      // 1. Pre-tx prepare() refusal marks refusedBeforeWrite without opening a transaction.
      const prepareEvents: string[] = [];
      const prepareDb = loggingDatabase(prepareEvents).db;
      const prepareError = createUnavailableError();
      const prepareWitness: SaveAttemptWitness = {};
      const prepareLayer = makeLayer(prepareDb, {
        prepare: () => {
          prepareEvents.push('prepare');
          return Promise.reject(prepareError);
        },
      });
      await expect(prepareLayer.writeContent(type, 'Witness', content, metadata, { saveAttempt: prepareWitness }))
        .rejects.toBe(prepareError);
      expect(prepareWitness.refusedBeforeWrite).toBe(true);
      expect(prepareEvents).toEqual(['prepare']);

      // 2. In-tx admit() refusal marks refusedBeforeWrite before any DB write executes.
      const admitEvents: string[] = [];
      const admitDb = loggingDatabase(admitEvents).db;
      const admitError = createQuotaLimitError();
      const admitWitness: SaveAttemptWitness = {};
      const admitLayer = makeLayer(admitDb, {
        prepare: () => {
          admitEvents.push('prepare');
          return Promise.resolve({
            admit: () => {
              admitEvents.push('admit');
              return Promise.reject(admitError);
            },
          });
        },
      });
      await expect(admitLayer.writeContent(type, 'Witness', content, metadata, { saveAttempt: admitWitness }))
        .rejects.toBe(admitError);
      expect(admitWitness.refusedBeforeWrite).toBe(true);
      expect(admitEvents).toEqual(['prepare', 'tx-open', 'admit']);

      // 3. Post-admit DB write failure must NOT set refusedBeforeWrite.
      const writeError = new Error('insert connection dropped');
      const failingTx = {
        execute: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
        insert: jest.fn(() => { throw writeError; }),
      };
      const failingDb = {
        transaction: jest.fn((work: (tx: typeof failingTx) => Promise<unknown>) => work(failingTx)),
      } as never;
      const postAdmitWitness: SaveAttemptWitness = {};
      const postAdmitLayer = makeLayer(failingDb, {
        prepare: () => Promise.resolve({ admit: () => Promise.resolve() }),
      });
      await expect(postAdmitLayer.writeContent(type, 'Witness', content, metadata, { saveAttempt: postAdmitWitness }))
        .rejects.toBe(writeError);
      expect(postAdmitWitness.refusedBeforeWrite).toBeUndefined();
    },
  );

  async function createOrdinaryMemoryManagerFixture(
    prefix: string,
    db: never,
    port: ElementWriteAdmissionPort,
  ) {
    const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
    const metadataService = createTestMetadataService();
    const locks = new FileLockManager();
    const files = new FileOperationsService(locks);
    const lifecycle = new MemoryUpgradeLifecycle();
    const factory = new DatabaseStorageLayerFactory(db, () => TEST_USER, () => port);
    const manager = new MemoryManager({
      portfolioManager: new PortfolioManager(files, { baseDir: directory }),
      fileLockManager: locks,
      fileOperationsService: files,
      validationRegistry: new ValidationRegistry(new ValidationService(), new TriggerValidationService(), metadataService),
      serializationService: new SerializationService(),
      metadataService,
      eventDispatcher: new ElementEventDispatcher(),
      storageLayerFactory: factory,
      memoryUpgradeLifecycle: lifecycle,
      getCurrentUserId: () => TEST_USER,
    });
    return { directory, metadataService, lifecycle, manager };
  }

  it.each([
    { label: 'in-tx 402 ENTITLEMENT_LIMIT_EXCEEDED', stage: 'admit' as const, makeError: createQuotaLimitError, expectedStatus: 402, expectedCode: 'ENTITLEMENT_LIMIT_EXCEEDED' },
    { label: 'in-tx 503 ENTITLEMENT_UNAVAILABLE', stage: 'admit' as const, makeError: createUnavailableError, expectedStatus: 503, expectedCode: 'ENTITLEMENT_UNAVAILABLE' },
    { label: 'pre-tx 503 ENTITLEMENT_UNAVAILABLE', stage: 'prepare' as const, makeError: createUnavailableError, expectedStatus: 503, expectedCode: 'ENTITLEMENT_UNAVAILABLE' },
  ])(
    'ordinary DB memory save denied by $label surfaces structured billing error without fencing MemoryUpgradeLifecycle',
    async ({ stage, makeError, expectedStatus, expectedCode }) => {
      const events: string[] = [];
      const { db } = loggingDatabase(events);
      let denial: EntitlementDeniedError | null = makeError();
      const port: ElementWriteAdmissionPort = {
        prepare: () => {
          events.push('prepare');
          if (stage === 'prepare' && denial) return Promise.reject(denial);
          return Promise.resolve({
            admit: () => {
              events.push('admit');
              if (stage === 'admit' && denial) return Promise.reject(denial);
              return Promise.resolve();
            },
          });
        },
      };
      const { directory, metadataService, lifecycle, manager } = await createOrdinaryMemoryManagerFixture(
        'memory-quota-refusal-',
        db,
        port,
      );

      try {
        const deniedMemory = new Memory({ name: 'Quota Denied Memory', description: 'Too large' }, metadataService);
        const thrown = await manager.save(deniedMemory).then(() => undefined, cause => cause);

        // Structured billing error surfaces directly (NOT wrapped as MemoryWriteOutcomeError).
        expect(thrown).toBeInstanceOf(EntitlementDeniedError);
        expect(thrown).not.toBeInstanceOf(MemoryWriteOutcomeError);
        expect((thrown as EntitlementDeniedError).decision).toMatchObject({
          status: expectedStatus,
          payload: { error: { code: expectedCode } },
        });
        expect(events).not.toContain('insert');
        expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0, writes: 0 });
        expect(manager.hasRetainedMemoryWork()).toBe(false);

        // Once quota is freed, a subsequent save in the same tenant scope succeeds and drains cleanly.
        denial = null;
        events.length = 0;
        const allowedMemory = new Memory({ name: 'Smaller Allowed Memory', description: 'Fits quota' }, metadataService);
        await manager.save(allowedMemory);
        expect(events).toEqual(['prepare', 'tx-open', 'admit', 'insert']);
        expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0, writes: 0 });

        await lifecycle.quiesceAndDrain();
        expect(lifecycle.getSummary().state).toBe('drained');
        await manager.dispose();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('unacknowledged DB memory append denied by quota reports refused-before-write without fencing subsequent saves', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    let denial: EntitlementDeniedError | null = createQuotaLimitError();
    const port: ElementWriteAdmissionPort = {
      prepare: () => Promise.resolve({
        admit: () => (denial ? Promise.reject(denial) : Promise.resolve()),
      }),
    };
    const { directory, metadataService, lifecycle, manager } = await createOrdinaryMemoryManagerFixture(
      'memory-append-quota-',
      db,
      port,
    );

    try {
      const source = new Memory({ name: 'Append Quota Memory', description: 'Existing DB row' }, metadataService);
      source.setFilePath('33333333-3333-4333-8333-333333333333');
      const candidate = source.createAppendCandidate();
      await candidate.addEntry('Oversized append entry');

      const thrown = await manager.saveUnacknowledgedAppend(candidate, source).then(() => undefined, cause => cause);
      expect(thrown).toBeInstanceOf(MemoryWriteOutcomeError);
      expect((thrown as MemoryWriteOutcomeError).outcome).toBe('refused-before-write');
      expect((thrown as MemoryWriteOutcomeError).cause).toBeInstanceOf(EntitlementDeniedError);
      expect(lifecycle.getSummary()).toMatchObject({ failedWrites: 0, retainedOwners: 0, writes: 0 });

      denial = null;
      const followUp = new Memory({ name: 'Follow-Up Memory', description: 'Admitted after quota freed' }, metadataService);
      await manager.save(followUp);
      await lifecycle.quiesceAndDrain();
      expect(lifecycle.getSummary().state).toBe('drained');
      await manager.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('classifies writeHeadIfCurrent entitlement denials as refused on MemoryHeadUpdateAdapter without a gate', async () => {
    const events: string[] = [];
    const { db } = loggingDatabase(events);
    const denial = createQuotaLimitError();
    const store = new DatabaseMemoryStorageLayer(db, () => TEST_USER, undefined, () => ({
      prepare: () => Promise.resolve({ admit: () => Promise.reject(denial) }),
    }));
    const ownerId = '44444444-4444-4444-8444-444444444444';
    const content = 'metadata:\n  name: "Head Quota Memory"\nentries: []';
    const original: MemoryHeadToken = {
      backend: 'database',
      userId: TEST_USER,
      ownerId,
      locator: ownerId,
      name: 'Head Quota Memory',
      revision: '1',
    };
    jest.spyOn(store, 'readHeadSnapshot').mockResolvedValue({ content, token: original });
    const adapter = new MemoryHeadUpdateAdapter({ backend: 'database', store }, () => TEST_USER);
    const memory = {};
    const snapshot = await adapter.readBoundSnapshot(ownerId, TEST_USER, 'root');
    adapter.bindLoaded(memory, snapshot, 'Head Quota Memory', 'root');
    adapter.beginUpdate(memory, TEST_USER, ownerId, 'Head Quota Memory', 'root');

    const outcome = await adapter.write(memory, TEST_USER, { name: 'Head Quota Memory', content, metadata });
    expect(outcome).toEqual({ status: 'refused', cause: denial });
    expect(adapter.getPendingUpdate(memory)).toMatchObject({ status: 'refused', cause: denial });
  });

  function createSingleElementQuotaAdmission(maxStorageBytes: number, admitted: ElementWriteDescriptor[]) {
    const now = new Date('2030-01-15T00:00:00Z');
    const catalog: PlanCatalog = {
      currency: 'usd',
      tiers: {
        free: { maxElements: 1, maxStorageBytes, maxSessions: 1, retentionDays: 7, supervisionCreditsMonthly: 0 },
        pro: { maxElements: 200, maxStorageBytes: 1_000_000, maxSessions: 10, retentionDays: 90, supervisionCreditsMonthly: 100 },
        team: { maxElements: 1000, maxStorageBytes: 10_000_000, maxSessions: 50, retentionDays: 180, supervisionCreditsMonthly: 500 },
        business: { maxElements: 5000, maxStorageBytes: 50_000_000, maxSessions: 200, retentionDays: 365, supervisionCreditsMonthly: 2000 },
        enterprise: { maxElements: 50_000, maxStorageBytes: 500_000_000, maxSessions: 2000, retentionDays: 3650, supervisionCreditsMonthly: 10_000 },
      },
    };
    const snapshot = deriveSnapshot(catalog, [], [], now);
    const digest = catalogDigest(catalog);
    const store: EntitlementStore = {
      policyDigest: digest,
      version: () => Promise.resolve({ version: 1, dirty: false, policyDigest: digest }),
      snapshot: () => Promise.resolve(snapshot),
      versionWithTx: () => Promise.resolve({ version: 1, dirty: false, policyDigest: digest }),
      snapshotWithTx: () => Promise.resolve(snapshot),
    };
    const inner = new EntitlementElementWriteAdmission(new EntitlementEnforcer({
      reader: new EntitlementReader(store, () => now),
      billingEnabled: true,
      portalUrl: '/ui?tab=billing',
    }));
    const port: ElementWriteAdmissionPort = {
      prepare: async userId => {
        const prepared = await inner.prepare(userId);
        if (!prepared) return null;
        return {
          admit: (tx, write) => {
            admitted.push(write);
            return prepared.admit(tx, write);
          },
        };
      },
    };
    return port;
  }

  function createRowAwareMemoryDatabase(
    existingRow: { id: string; userId: string; elementType: string; name: string; rawContent: string },
    events: string[],
  ) {
    const dialect = new PgDialect();
    const resolveSelectRows = (selection: Record<string, unknown>, predicate?: SQL): unknown[] => {
      if ('elementCount' in selection) {
        return [{ elementCount: '1', storageBytes: String(Buffer.byteLength(existingRow.rawContent, 'utf8')) }];
      }
      if ('existingBytes' in selection && predicate) {
        const compiled = dialect.sqlToQuery(predicate);
        const matchesById = compiled.sql.includes('"elements"."id"')
          && compiled.params.includes(existingRow.userId)
          && compiled.params.includes(existingRow.elementType)
          && compiled.params.includes(existingRow.id);
        const matchesByName = compiled.sql.includes('"elements"."name"')
          && compiled.params.includes(existingRow.userId)
          && compiled.params.includes(existingRow.elementType)
          && compiled.params.includes(existingRow.name);
        if (matchesById || matchesByName) {
          return [{ existingBytes: String(Buffer.byteLength(existingRow.rawContent, 'utf8')) }];
        }
        return [];
      }
      if ('revision' in selection) return [{ revision: 2n }];
      return [];
    };

    const makeWriteChain = (rows: unknown[], onSet?: () => void) => {
      const value: Record<string, unknown> = {};
      for (const name of ['from', 'where', 'limit', 'returning', 'onConflictDoUpdate', 'onConflictDoNothing', 'values', 'for']) {
        value[name] = () => value;
      }
      value.set = () => {
        onSet?.();
        return value;
      };
      value.then = (resolve: (result: unknown[]) => unknown, reject: (cause: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject);
      return value;
    };

    const tx = {
      execute: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      select: jest.fn((selection: Record<string, unknown>) => {
        let predicate: SQL | undefined;
        const value: Record<string, unknown> = {};
        value.from = () => value;
        value.where = (sqlPredicate: SQL) => {
          predicate = sqlPredicate;
          return value;
        };
        value.limit = () => value;
        value.then = (resolve: (result: unknown[]) => unknown, reject: (cause: unknown) => unknown) =>
          Promise.resolve(resolveSelectRows(selection, predicate)).then(resolve, reject);
        return value;
      }),
      insert: jest.fn(() => makeWriteChain([{ id: existingRow.id }])),
      update: jest.fn(() => makeWriteChain([{ id: existingRow.id }], () => {
        if (!events.includes('update')) events.push('update');
      })),
      delete: jest.fn(() => makeWriteChain([])),
    };
    const db = {
      transaction: jest.fn((work: (value: typeof tx) => Promise<unknown>) => work(tx)),
    } as never;
    return { db };
  }

  it('allows a name-changing writeHeadIfCurrent at the 1/1 element limit by measuring delta against existingElementId', async () => {
    const ownerId = '55555555-5555-4555-8555-555555555555';
    const initialContent = 'metadata:\n  name: "Original Head Name"\n  description: "Longer original payload"\nentries: []';
    const renamedContent = 'metadata:\n  name: "Unused Renamed Head"\nentries: []';
    const events: string[] = [];
    const admitted: ElementWriteDescriptor[] = [];
    const { db } = createRowAwareMemoryDatabase(
      { id: ownerId, userId: TEST_USER, elementType: 'memories', name: 'Original Head Name', rawContent: initialContent },
      events,
    );
    // Account is AT its 1/1 element limit and tight on storage bytes.
    const port = createSingleElementQuotaAdmission(Buffer.byteLength(initialContent, 'utf8'), admitted);
    const store = new DatabaseMemoryStorageLayer(db, () => TEST_USER, undefined, () => port);
    const original: MemoryHeadToken = {
      backend: 'database',
      userId: TEST_USER,
      ownerId,
      locator: ownerId,
      name: 'Original Head Name',
      revision: '1',
    };

    const next = await store.writeHeadIfCurrent(original, 'Unused Renamed Head', renamedContent, metadata);

    expect(next).toEqual({
      backend: 'database',
      userId: TEST_USER,
      ownerId,
      locator: ownerId,
      name: 'Unused Renamed Head',
      revision: '2',
    });
    expect(events).toEqual(['update']);
    expect(admitted).toEqual([{
      userId: TEST_USER,
      elementType: 'memories',
      elementName: 'Unused Renamed Head',
      byteSize: Buffer.byteLength(renamedContent, 'utf8'),
      existingElementId: ownerId,
    }]);
  });

  it('still refuses a name-changing writeHeadIfCurrent that exceeds storage quota with 402 and marks refused', async () => {
    const ownerId = '66666666-6666-4666-8666-666666666666';
    const initialContent = 'metadata:\n  name: "Small Head"\nentries: []';
    const oversizedContent = `metadata:\n  name: "Unused Bigger Head"\n  description: "${'x'.repeat(200)}"\nentries: []`;
    const events: string[] = [];
    const admitted: ElementWriteDescriptor[] = [];
    const { db } = createRowAwareMemoryDatabase(
      { id: ownerId, userId: TEST_USER, elementType: 'memories', name: 'Small Head', rawContent: initialContent },
      events,
    );
    const port = createSingleElementQuotaAdmission(Buffer.byteLength(initialContent, 'utf8') + 20, admitted);
    const store = new DatabaseMemoryStorageLayer(db, () => TEST_USER, undefined, () => port);
    const original: MemoryHeadToken = {
      backend: 'database',
      userId: TEST_USER,
      ownerId,
      locator: ownerId,
      name: 'Small Head',
      revision: '1',
    };
    jest.spyOn(store, 'readHeadSnapshot').mockResolvedValue({ content: initialContent, token: original });
    const adapter = new MemoryHeadUpdateAdapter({ backend: 'database', store }, () => TEST_USER);
    const memory = {};
    const snapshot = await adapter.readBoundSnapshot(ownerId, TEST_USER, 'root');
    adapter.bindLoaded(memory, snapshot, 'Small Head', 'root');
    adapter.beginUpdate(memory, TEST_USER, ownerId, 'Small Head', 'root');

    const outcome = await adapter.write(memory, TEST_USER, { name: 'Unused Bigger Head', content: oversizedContent, metadata });

    expect(outcome.status).toBe('refused');
    expect(outcome.cause).toBeInstanceOf(EntitlementDeniedError);
    expect((outcome.cause as EntitlementDeniedError).decision).toMatchObject({
      allowed: false,
      status: 402,
      payload: {
        error: {
          code: 'ENTITLEMENT_LIMIT_EXCEEDED',
          resource: 'storage_bytes',
        },
      },
    });
    expect(adapter.getPendingUpdate(memory)).toMatchObject({ status: 'refused', cause: outcome.cause });
    expect(events).toEqual([]);
    expect(admitted).toEqual([{
      userId: TEST_USER,
      elementType: 'memories',
      elementName: 'Unused Bigger Head',
      byteSize: Buffer.byteLength(oversizedContent, 'utf8'),
      existingElementId: ownerId,
    }]);
  });
});
