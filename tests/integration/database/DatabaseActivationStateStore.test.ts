/**
 * Integration tests for DatabaseActivationStateStore.
 * Runs against real Docker PostgreSQL.
 */

import { DatabaseActivationStateStore } from '../../../src/state/DatabaseActivationStateStore.js';
import { pathTraversalPayloads } from '../../fixtures/security/activation-payloads.js';
import {
  getTestDb,
  ensureTestUser,
  cleanupTestSessions,
  closeTestDb,
  isDatabaseAvailable,
} from './test-db-helpers.js';

const TEST_SESSION_ID = 'testActivation';
let dbAvailable = false;

beforeAll(async () => {
  dbAvailable = await isDatabaseAvailable();
  if (!dbAvailable) {
    console.warn('Skipping DatabaseActivationStateStore tests — PostgreSQL not available');
  }
});

afterEach(async () => {
  if (dbAvailable) await cleanupTestSessions();
});

afterAll(async () => {
  await closeTestDb();
});

describe('DatabaseActivationStateStore', () => {
  it('should initialize and create session row', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);

    await store.initialize();
    expect(store.isEnabled()).toBe(true);
    expect(store.getSessionId()).toBe(TEST_SESSION_ID);
  });

  it('should record and retrieve activations', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();

    store.recordActivation('skill', 'test-skill');
    store.recordActivation('persona', 'test-persona', 'test-persona.md');

    const skills = store.getActivations('skill');
    expect(skills).toHaveLength(1);
    expect(skills[0].name).toBe('test-skill');

    const personas = store.getActivations('persona');
    expect(personas).toHaveLength(1);
    expect(personas[0].name).toBe('test-persona');
    expect(personas[0].filename).toBe('test-persona.md');
  });

  it('conditional deletion preserves later activations and removes only a captured lifetime', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();
    store.recordActivation('persona', 'P', 'p.md');
    const captured = store.getActivations('persona')[0];
    store.recordActivation('persona', 'P', 'p.md');
    store.recordDeactivation('persona', 'P', 'p.md', undefined, captured);
    expect(store.getActivations('persona')).toHaveLength(1);
    const current = store.getActivations('persona')[0];
    store.recordDeactivation('persona', 'P', 'p.md', undefined, current);
    expect(store.getActivations('persona')).toEqual([]);
  });

  it('should deduplicate activations', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();

    store.recordActivation('skill', 'same-skill');
    store.recordActivation('skill', 'same-skill');

    expect(store.getActivations('skill')).toHaveLength(1);
  });

  it('should persist distinct row identities and upgrade legacy agent records', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();

    const firstIdentity = { kind: 'database' as const, value: '11111111-1111-4111-8111-111111111111' };
    const secondIdentity = { kind: 'database' as const, value: '22222222-2222-4222-8222-222222222222' };
    store.recordActivation('agent', 'Legacy Agent');
    store.recordActivation('agent', 'Legacy Agent', undefined, firstIdentity);
    store.recordActivation('agent', 'Renamed Agent', undefined, firstIdentity);
    store.recordActivation('agent', 'Renamed Agent', undefined, secondIdentity);

    expect(store.getActivations('agent')).toEqual([
      expect.objectContaining({ name: 'Renamed Agent', identity: firstIdentity }),
      expect.objectContaining({ name: 'Renamed Agent', identity: secondIdentity }),
    ]);

    await store.awaitPendingWrites();
    const restored = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await restored.initialize();
    expect(restored.getActivations('agent')).toHaveLength(2);
  });

  it('persists display names but refuses unsafe names and lookup keys', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();
    store.recordActivation('skill', 'CI/CD Helper');
    for (const payload of pathTraversalPayloads) {
      store.recordActivation('skill', payload);
      store.recordActivation('persona', 'Safe', payload);
      store.recordActivation('agent', 'Safe', undefined, { kind: 'file', value: payload });
    }
    await store.awaitPendingWrites();
    const skill = [{ name: 'CI/CD Helper', activatedAt: expect.any(String) }];
    expect(store.getActivations('skill')).toEqual(skill);
    expect(store.getActivations('persona')).toEqual([]);
    expect(store.getActivations('agent')).toEqual([]);
    const states = await store.listPersistedActivationStates(TEST_SESSION_ID);
    expect(states.map(state => state.activations)).toEqual([{ skill }]);
  });

  it('should record deactivation', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();

    store.recordActivation('skill', 'to-remove');
    expect(store.getActivations('skill')).toHaveLength(1);

    store.recordDeactivation('skill', 'to-remove');
    expect(store.getActivations('skill')).toHaveLength(0);
  });

  it('should persist and restore across instances', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();

    // Write
    const store1 = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store1.initialize();
    store1.recordActivation('skill', 'persisted-skill');

    await store1.awaitPendingWrites();

    // Read back with a new instance
    const store2 = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store2.initialize();

    const skills = store2.getActivations('skill');
    expect(skills).toHaveLength(1);
    expect(skills[0].name).toBe('persisted-skill');
  });

  it('should be idempotent on double initialize', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);

    await store.initialize();
    store.recordActivation('skill', 'once');

    await store.initialize(); // second call should be no-op
    expect(store.getActivations('skill')).toHaveLength(1);
  });

  it('should clearAll', async () => {
    if (!dbAvailable) return;
    const userId = await ensureTestUser();
    const store = new DatabaseActivationStateStore(getTestDb(), userId, TEST_SESSION_ID);
    await store.initialize();

    store.recordActivation('skill', 'will-clear');
    store.clearAll();

    expect(store.getActivations('skill')).toHaveLength(0);
  });
});
