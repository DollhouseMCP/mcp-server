import { describe, expect, it, jest } from '@jest/globals';
import { DatabaseStorageLayer } from '../../../src/storage/DatabaseStorageLayer.js';
import { DatabaseMemoryStorageLayer } from '../../../src/storage/DatabaseMemoryStorageLayer.js';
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
