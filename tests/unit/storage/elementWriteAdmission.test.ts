import { describe, expect, it, jest } from '@jest/globals';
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
import { canonicalElementName } from '../../../src/storage/ElementNameKeys.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { DatabaseMemoryModeEnforcingStorageLayerFactory } from '../../../src/storage/DatabaseMemoryModeEnforcingStorageLayerFactory.js';
import { EntitlementDeniedError } from '../../../src/billing/EntitlementDeniedError.js';
import { DETERMINISTIC_GATEKEEPER } from '../../../src/billing/model.js';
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
      for (const name of ['from', 'where', 'limit', 'returning', 'onConflictDoUpdate', 'onConflictDoNothing', 'values']) {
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
      select: jest.fn(() => chain([{ revision: 2n }])),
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
});
